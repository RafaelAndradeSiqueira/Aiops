import { randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { PrismaService } from '../src/common/prisma.service.js';

const PASSWORD = process.env.SEED_PASSWORD ?? 'aiops-lab-2026';
let app: INestApplication;
let http: ReturnType<typeof request>;
let prisma: PrismaService['client'];
const tokens: Record<string, string> = {};
let labOrg: string;
let otherOrg: string;
let serviceId: string;
const cleanup: string[] = [];

async function login(email: string) {
  const loginResponse = await http.post('/auth/login').send({ email, password: PASSWORD }).expect(200);

  return loginResponse.body as { accessToken: string; organizations: Array<{ id: string; slug: string }> };
}

const authHeaders = (who: string, org = labOrg) => ({ authorization: `Bearer ${tokens[who]}`, 'x-organization-id': org });

beforeAll(async () => {
  app = await createApp();
  await app.init();
  http = request(app.getHttpServer());
  prisma = app.get(PrismaService).client;

  for (const who of ['owner', 'responder', 'viewer']) {
    const session = await login(`${who}@aiops.local`);

    tokens[who] = session.accessToken;
    labOrg = session.organizations.find((organization) => organization.slug === 'aiops-lab')!.id;
  }

  const outsider = await login('outsider@outra.local');

  tokens.outsider = outsider.accessToken;
  otherOrg = outsider.organizations[0]!.id;
  serviceId = (await prisma.service.findFirstOrThrow({ where: { organizationId: labOrg, name: 'demo-api' } })).id;
});

afterAll(async () => {
  if (cleanup.length) await prisma.incident.deleteMany({ where: { id: { in: cleanup } } });
  await app?.close();
});

describe('Autenticação', () => {
  it('rejeita credenciais inválidas sem revelar se o e-mail existe', async () => {
    const wrongPassword = await http.post('/auth/login').send({ email: 'owner@aiops.local', password: 'senha-errada-123' });
    const unknownUser = await http.post('/auth/login').send({ email: 'naoexiste@aiops.local', password: 'senha-errada-123' });

    expect(wrongPassword.status).toBe(401);
    expect(unknownUser.status).toBe(401);
    expect(wrongPassword.body.message).toBe(unknownUser.body.message);
  });
  it('exige token e rejeita token adulterado', async () => {
    await http.get('/incidents').set({ 'x-organization-id': labOrg }).expect(401);
    await http
      .get('/incidents')
      .set({ authorization: `Bearer ${tokens.owner}x`, 'x-organization-id': labOrg })
      .expect(401);
  });
  it('valida o corpo (whitelist)', async () => {
    await http.post('/auth/login').send({ email: 'x', password: '1' }).expect(400);
  });
});

describe('Isolamento multi-tenant', () => {
  it('usuário de outra organização não acessa a organização do laboratório', async () => {
    await http.get('/incidents').set(authHeaders('outsider', labOrg)).expect(403);
    await http.get('/integrations').set(authHeaders('outsider', labOrg)).expect(403);
  });
  it('recurso de outra organização é invisível (404), mesmo com id válido', async () => {
    await http.get(`/services/${serviceId}`).set(authHeaders('outsider', otherOrg)).expect(404);
    const servicesResponse = await http.get('/services').set(authHeaders('outsider', otherOrg)).expect(200);

    expect(servicesResponse.body.map((service: { id: string }) => service.id)).not.toContain(serviceId);
  });
  it('organizationId no corpo é ignorado/rejeitado', async () => {
    await http
      .post('/incidents')
      .set(authHeaders('owner'))
      .send({ serviceId, title: 'teste tenancy', description: 'descrição teste', severity: 'SEV4', organizationId: otherOrg })
      .expect(400);
  });
});

describe('RBAC', () => {
  it('VIEWER lê mas não escreve', async () => {
    await http.get('/incidents').set(authHeaders('viewer')).expect(200);
    await http
      .post('/incidents')
      .set(authHeaders('viewer'))
      .send({ serviceId, title: 'viewer tenta', description: 'descrição teste', severity: 'SEV4' })
      .expect(403);
  });
  it('RESPONDER não decide aprovações nem lê auditoria', async () => {
    await http.post(`/approvals/${randomUUID()}/approve`).set(authHeaders('responder')).send({}).expect(403);
    await http.get('/audit-logs').set(authHeaders('responder')).expect(403);
    await http.get('/audit-logs').set(authHeaders('owner')).expect(200);
  });
});

describe('Integrações', () => {
  it('nunca retornam segredos', async () => {
    const integrationsResponse = await http.get('/integrations').set(authHeaders('owner')).expect(200);
    const body = JSON.stringify(integrationsResponse.body);

    expect(body).not.toMatch(/postgres(ql)?:\/\/[^"]*:[^"]*@/);
    expect(body).not.toContain(process.env.LAB_ADMIN_TOKEN ?? '__sem_token__');
    expect(body).not.toContain('secretsEncrypted');
  });
  it('trocar endpoint exige reenviar todos os segredos (sem mescla)', async () => {
    const list = await http.get('/integrations').set(authHeaders('owner')).expect(200);
    const labIntegration = list.body.items.find((integration: { provider: string }) => integration.provider === 'LAB_RECOVERY');
    const patch = (body: object) => http.patch(`/integrations/${labIntegration.id}`).set(authHeaders('owner')).send(body);

    expect((await patch({ config: { url: 'http://127.0.0.1:4000' } })).status).toBe(400);
    expect((await patch({ config: { url: 'http://127.0.0.1:4000' }, secrets: {} })).status).toBe(400);
    expect((await patch({ config: { url: 'http://metadata.internal' }, secrets: { adminToken: 'x' } })).status).toBe(400);
  });
});

describe('Laboratório', () => {
  it('lista os ambientes sem expor token nem o gabarito dos cenários', async () => {
    const labResponse = await http.get('/lab/scenarios').set(authHeaders('viewer')).expect(200);
    const body = JSON.stringify(labResponse.body);

    expect(Array.isArray(labResponse.body)).toBe(true);
    expect(body).not.toContain(process.env.LAB_ADMIN_TOKEN ?? '__sem_token__');
    expect(body).not.toContain('rootCause');
    expect(body).not.toContain('expectedRecovery');
  });
  it('só OWNER/ADMIN disparam cenários, com parâmetros validados', async () => {
    const list = await http.get('/integrations').set(authHeaders('owner')).expect(200);
    const labIntegration = list.body.items.find((integration: { provider: string }) => integration.provider === 'LAB_RECOVERY');
    const toggle = (role: string, path: string) => http.post(`/lab/environments/${path}`).set(authHeaders(role)).send({});

    await toggle('responder', `${labIntegration.id}/scenarios/http-500/enable`).expect(403);
    await toggle('viewer', `${labIntegration.id}/scenarios/http-500/enable`).expect(403);
    await toggle('owner', `${labIntegration.id}/scenarios/http-500/explode`).expect(400);
    await toggle('owner', `${labIntegration.id}/scenarios/..%2Fhealth/enable`).expect(400);
    await toggle('owner', `${randomUUID()}/scenarios/http-500/enable`).expect(404);
    await toggle('outsider', `${labIntegration.id}/scenarios/http-500/enable`).expect(403);
  });
});

describe('Aprovações', () => {
  async function pendingApproval(options: { tamperHash?: boolean; expired?: boolean } = {}) {
    const incident = await prisma.incident.create({
      data: {
        organizationId: labOrg,
        serviceId,
        title: 'teste aprovação',
        description: 'criado pelo teste',
        severity: 'SEV4',
        environment: 'lab',
        status: 'AWAITING_APPROVAL',
      },
    });

    cleanup.push(incident.id);
    const investigationId = randomUUID();
    const investigation = await prisma.investigation.create({
      data: {
        id: investigationId,
        organizationId: labOrg,
        incidentId: incident.id,
        threadId: `test:${investigationId}`,
        idempotencyKey: `test:${investigationId}`,
        llmMode: 'rule-based',
        status: 'AWAITING_APPROVAL',
      },
    });
    const { computePlanHash } = await import('@aiops/shared-schemas');
    const planId = randomUUID();
    const steps = [{ operation: 'reset_connection_pool', params: {} }];
    const realHash = computePlanHash({ organizationId: labOrg, serviceId, environment: 'lab', planId, planVersion: 1, steps: steps as never });
    const planHash = options.tamperHash ? 'a'.repeat(64) : realHash;

    await prisma.recoveryPlan.create({
      data: {
        id: planId,
        organizationId: labOrg,
        investigationId: investigation.id,
        serviceId,
        environment: 'lab',
        version: 1,
        summary: 's',
        steps,
        preconditions: [],
        risks: [],
        riskLevel: 'low',
        expectedImpact: 'x',
        verification: [],
        rollbackStrategy: 'x',
        planHash,
        status: 'PENDING_APPROVAL',
      },
    });

    return prisma.approval.create({
      data: {
        organizationId: labOrg,
        recoveryPlanId: planId,
        planHash,
        planVersion: 1,
        serviceId,
        environment: 'lab',
        operationParams: steps,
        expiresAt: new Date(Date.now() + (options.expired ? -1000 : 600_000)),
      },
    });
  }

  it('invalida aprovação quando o hash não confere com o conteúdo do plano', async () => {
    const approval = await pendingApproval({ tamperHash: true });
    const approveResponse = await http.post(`/approvals/${approval.id}/approve`).set(authHeaders('owner')).send({}).expect(409);

    expect(approveResponse.body.message).toMatch(/hash/);
    expect((await prisma.approval.findUniqueOrThrow({ where: { id: approval.id } })).status).toBe('INVALIDATED');
  });

  it('marca como expirada e não aprova após o prazo', async () => {
    const approval = await pendingApproval({ expired: true });

    await http.post(`/approvals/${approval.id}/approve`).set(authHeaders('owner')).send({}).expect(409);
    expect((await prisma.approval.findUniqueOrThrow({ where: { id: approval.id } })).status).toBe('EXPIRED');
  });

  it('aprovação de outra organização não é encontrada', async () => {
    const approval = await pendingApproval();

    await http.post(`/approvals/${approval.id}/approve`).set(authHeaders('outsider', otherOrg)).send({}).expect(404);
    await http.post(`/approvals/${approval.id}/reject`).set(authHeaders('owner')).send({ comment: 'limpeza do teste' }).expect(200);
    await http.post(`/approvals/${approval.id}/reject`).set(authHeaders('owner')).send({}).expect(409);
  });
});
