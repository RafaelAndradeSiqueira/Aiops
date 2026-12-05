/**
 * Seed do ambiente LOCAL de desenvolvimento/laboratório (idempotente).
 * Cria duas organizações (para demonstrar isolamento), usuários de teste com papéis
 * distintos, o projeto/serviço do laboratório e as integrações locais.
 * Senha de teste de todos os usuários: SEED_PASSWORD (padrão "aiops-lab-2026").
 */
import bcrypt from 'bcryptjs';
import { config } from 'dotenv';
import { createPrismaClient, encryptJson, type Role } from '../src/index.js';

config({ path: '../../.env', quiet: true });

const prisma = createPrismaClient();
const key = process.env.ENCRYPTION_KEY;
if (!key) throw new Error('ENCRYPTION_KEY não configurada');
const password = process.env.SEED_PASSWORD ?? 'aiops-lab-2026';

async function user(email: string, name: string) {
  const passwordHash = await bcrypt.hash(password, 10);
  return prisma.user.upsert({ where: { email }, create: { email, name, passwordHash }, update: {} });
}

async function member(organizationId: string, userId: string, role: Role) {
  await prisma.organizationMember.upsert({
    where: { organizationId_userId: { organizationId, userId } },
    create: { organizationId, userId, role },
    update: { role },
  });
}

async function integration(
  organizationId: string,
  projectId: string,
  provider: 'PROMETHEUS' | 'LOKI' | 'POSTGRES' | 'LAB_DEPLOYMENTS' | 'LAB_RECOVERY' | 'GITHUB' | 'SENTRY',
  name: string,
  cfg: Record<string, string>,
  secrets?: Record<string, string>,
) {
  const secretsEncrypted = secrets ? encryptJson(secrets, key!) : null;
  await prisma.integration.upsert({
    where: { organizationId_name: { organizationId, name } },
    create: { organizationId, projectId, provider, name, config: cfg, secretsEncrypted, status: 'UNKNOWN' },
    update: { config: cfg, secretsEncrypted },
  });
}

async function main() {
  const lab = await prisma.organization.upsert({ where: { slug: 'aiops-lab' }, create: { name: 'AIOps Lab', slug: 'aiops-lab' }, update: {} });
  const other = await prisma.organization.upsert({ where: { slug: 'outra-org' }, create: { name: 'Outra Organização', slug: 'outra-org' }, update: {} });

  const owner = await user('owner@aiops.local', 'Olívia Owner');
  const admin = await user('admin@aiops.local', 'Alex Admin');
  const responder = await user('responder@aiops.local', 'Renata Responder');
  const viewer = await user('viewer@aiops.local', 'Vítor Viewer');
  const outsider = await user('outsider@outra.local', 'Otto Outsider');
  await member(lab.id, owner.id, 'OWNER');
  await member(lab.id, admin.id, 'ADMIN');
  await member(lab.id, responder.id, 'RESPONDER');
  await member(lab.id, viewer.id, 'VIEWER');
  await member(other.id, outsider.id, 'OWNER');

  const project = await prisma.project.upsert({
    where: { organizationId_name: { organizationId: lab.id, name: 'Loja Demo' } },
    create: { organizationId: lab.id, name: 'Loja Demo', description: 'Aplicação de laboratório com cenários de incidente reproduzíveis' },
    update: {},
  });
  const demoUrl = process.env.DEMO_API_URL ?? 'http://localhost:4000';
  await prisma.service.upsert({
    where: { projectId_name_environment: { projectId: project.id, name: 'demo-api', environment: 'lab' } },
    create: {
      organizationId: lab.id,
      projectId: project.id,
      name: 'demo-api',
      environment: 'lab',
      description: 'API de e-commerce do laboratório',
      telemetry: { prometheusJob: 'demo-api', lokiService: 'demo-api' },
      healthUrl: `${demoUrl}/health`,
    },
    update: { telemetry: { prometheusJob: 'demo-api', lokiService: 'demo-api' }, healthUrl: `${demoUrl}/health` },
  });

  await integration(lab.id, project.id, 'PROMETHEUS', 'Prometheus (lab)', { url: process.env.PROMETHEUS_URL ?? 'http://localhost:9090' });
  await integration(lab.id, project.id, 'LOKI', 'Loki (lab)', { url: process.env.LOKI_URL ?? 'http://localhost:3100' });
  if (process.env.LAB_READONLY_DATABASE_URL)
    await integration(lab.id, project.id, 'POSTGRES', 'Postgres do lab (read-only)', {}, { connectionString: process.env.LAB_READONLY_DATABASE_URL });
  await integration(lab.id, project.id, 'LAB_DEPLOYMENTS', 'Deployments (lab)', { url: demoUrl });
  if (process.env.LAB_ADMIN_TOKEN)
    await integration(lab.id, project.id, 'LAB_RECOVERY', 'Recuperação (lab)', { url: demoUrl }, { adminToken: process.env.LAB_ADMIN_TOKEN });
  if (process.env.GITHUB_TOKEN && process.env.GITHUB_REPO)
    await integration(lab.id, project.id, 'GITHUB', 'GitHub', { repo: process.env.GITHUB_REPO }, { token: process.env.GITHUB_TOKEN });
  if (process.env.SENTRY_AUTH_TOKEN && process.env.SENTRY_ORG && process.env.SENTRY_PROJECT)
    await integration(
      lab.id,
      project.id,
      'SENTRY',
      'Sentry',
      { org: process.env.SENTRY_ORG, project: process.env.SENTRY_PROJECT },
      { token: process.env.SENTRY_AUTH_TOKEN },
    );

  // Projeto da outra organização (usado para provar isolamento multi-tenant)
  await prisma.project.upsert({
    where: { organizationId_name: { organizationId: other.id, name: 'Projeto Secreto' } },
    create: { organizationId: other.id, name: 'Projeto Secreto' },
    update: {},
  });

  console.log(`Seed concluído. Organizações: ${lab.slug}, ${other.slug}. Usuários: owner/admin/responder/viewer@aiops.local, outsider@outra.local`);
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
