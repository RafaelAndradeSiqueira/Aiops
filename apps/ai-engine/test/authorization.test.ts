import { describe, expect, it } from 'vitest';
import { computePlanHash, operationParamsOf } from '@aiops/shared-schemas';
import { checkExecutionAuthorization, type ExecutionSnapshot } from '../src/recovery/authorization.js';

const ORG = '11111111-1111-4111-8111-111111111111';
const OTHER_ORG = '22222222-2222-4222-8222-222222222222';
const SERVICE = '33333333-3333-4333-8333-333333333333';
const PLAN = '44444444-4444-4444-8444-444444444444';

function snapshot(
  overrides: {
    approval?: Partial<ExecutionSnapshot['approval']>;
    plan?: Partial<ExecutionSnapshot['plan']>;
    rest?: Partial<Omit<ExecutionSnapshot, 'approval' | 'plan'>>;
  } = {},
): ExecutionSnapshot {
  const steps = [{ operation: 'rollback_deployment', params: { targetVersion: 'v1.3.2' } }];
  const planHash = computePlanHash({ organizationId: ORG, serviceId: SERVICE, environment: 'lab', planId: PLAN, planVersion: 1, steps: steps as never });
  const now = new Date('2026-12-05T12:00:00Z');

  return {
    now,
    approval: {
      id: 'a1',
      organizationId: ORG,
      status: 'APPROVED',
      planHash,
      planVersion: 1,
      serviceId: SERVICE,
      environment: 'lab',
      expiresAt: new Date(now.getTime() + 60_000),
      decidedById: 'u1',
      operationParams: operationParamsOf(steps),
      ...overrides.approval,
    },
    plan: {
      id: PLAN,
      organizationId: ORG,
      version: 1,
      latestVersion: 1,
      serviceId: SERVICE,
      environment: 'lab',
      steps,
      planHash,
      status: 'APPROVED',
      ...overrides.plan,
    },
    approverRole: 'ADMIN',
    investigationStatus: 'AWAITING_APPROVAL',
    incidentStatus: 'AWAITING_APPROVAL',
    ...overrides.rest,
  };
}

const denied = (candidate: ExecutionSnapshot) => {
  const result = checkExecutionAuthorization(candidate);

  expect(result.ok).toBe(false);

  return result.ok ? '' : result.reason;
};

describe('checkExecutionAuthorization (regra obrigatória antes de qualquer execução)', () => {
  it('autoriza somente o caso íntegro', () => {
    const result = checkExecutionAuthorization(snapshot());

    expect(result.ok).toBe(true);
  });

  it('bloqueia sem aprovação APPROVED (pendente, rejeitada, invalidada)', () => {
    for (const status of ['PENDING', 'REJECTED', 'INVALIDATED', 'EXPIRED', 'EXECUTED']) {
      expect(denied(snapshot({ approval: { status } }))).toMatch(/APPROVED/);
    }
  });

  it('bloqueia aprovação expirada', () => {
    expect(denied(snapshot({ approval: { expiresAt: new Date('2026-12-05T11:59:59Z') } }))).toMatch(/expirada/);
  });

  it('bloqueia quando o aprovador perdeu o papel ou não é mais membro', () => {
    expect(denied(snapshot({ rest: { approverRole: 'RESPONDER' } }))).toMatch(/não pode aprovar/);
    expect(denied(snapshot({ rest: { approverRole: 'VIEWER' } }))).toMatch(/não pode aprovar/);
    expect(denied(snapshot({ rest: { approverRole: null } }))).toMatch(/membro/);
  });

  it('bloqueia aprovação de outra organização', () => {
    expect(denied(snapshot({ approval: { organizationId: OTHER_ORG } }))).toMatch(/Organização/);
  });

  it('bloqueia hash divergente (plano alterado após a aprovação)', () => {
    const tampered = snapshot({ plan: { steps: [{ operation: 'rollback_deployment', params: { targetVersion: 'v1.0.0' } }] } });

    expect(denied(tampered)).toMatch(/Hash/);
    expect(denied(snapshot({ approval: { planHash: 'f'.repeat(64) } }))).toMatch(/Hash do plano difere/);
  });

  it('bloqueia versão substituída, escopo e parâmetros divergentes', () => {
    expect(denied(snapshot({ plan: { latestVersion: 2 } }))).toMatch(/substituído/);
    expect(denied(snapshot({ approval: { planVersion: 2 } }))).toMatch(/Versão/);
    expect(denied(snapshot({ approval: { environment: 'production' } }))).toMatch(/ambiente/);
    expect(denied(snapshot({ approval: { operationParams: [{ operation: 'rollback_deployment', params: { targetVersion: 'v9.9.9' } }] } }))).toMatch(
      /Parâmetros/,
    );
  });

  it('bloqueia operação fora do catálogo fechado (ex.: shell ou SQL livre)', () => {
    const steps = [{ operation: 'run_shell', params: { cmd: 'rm -rf /' } }];

    expect(denied(snapshot({ plan: { steps } }))).toMatch(/catálogo/);
    const sql = [{ operation: 'disable_feature_flag', params: { flag: "x'; DROP TABLE users; --" } }];

    expect(denied(snapshot({ plan: { steps: sql } }))).toMatch(/catálogo/);
  });

  it('bloqueia incidente já resolvido e investigação em estado inválido', () => {
    expect(denied(snapshot({ rest: { incidentStatus: 'RESOLVED' } }))).toMatch(/RESOLVED/);
    expect(denied(snapshot({ rest: { investigationStatus: 'COMPLETED' } }))).toMatch(/Investigação/);
    expect(denied(snapshot({ plan: { status: 'PENDING_APPROVAL' } }))).toMatch(/Plano em estado/);
  });

  it('o hash muda com qualquer alteração de escopo', () => {
    const base = {
      organizationId: ORG,
      serviceId: SERVICE,
      environment: 'lab',
      planId: PLAN,
      planVersion: 1,
      steps: [{ operation: 'reset_connection_pool', params: {} }] as never,
    };
    const hash = computePlanHash(base);

    expect(computePlanHash({ ...base, environment: 'production' })).not.toBe(hash);
    expect(computePlanHash({ ...base, organizationId: OTHER_ORG })).not.toBe(hash);
    expect(computePlanHash({ ...base, planVersion: 2 })).not.toBe(hash);
    expect(computePlanHash({ ...base })).toBe(hash);
  });
});
