/**
 * Harness de avaliação: executa investigações REAIS contra o laboratório para os 8
 * cenários + 1 controle negativo (nenhum cenário ativo) e mede diagnóstico, plano e custo.
 *
 * Uso: `pnpm eval` (requer docker compose, demo-api, seed). Usa o LLM_MODE configurado.
 * Saída: docs/evaluation/results-<modo>-<timestamp>.{json,md}. Nada é inventado: cada
 * número vem da execução registrada; o arquivo JSON contém os dados brutos por caso.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MemorySaver } from '@langchain/langgraph';
import { labEnvSchema, llmEnvSchema, loadEnvFile, parseEnv, securityEnvSchema, configureLangSmith } from '@aiops/config';
import { createPrismaClient } from '@aiops/database';
import { canonicalJson } from '@aiops/shared-schemas';
import { InvestigationEngine } from '../engine.js';
import { LocalHashEmbedding } from '../memory/embeddings.js';

loadEnvFile();
const llmEnv = parseEnv(llmEnvSchema);
const sec = parseEnv(securityEnvSchema);
const lab = parseEnv(labEnvSchema);
configureLangSmith(llmEnv);

const WARMUP_MS = Number(process.env.EVAL_WARMUP_MS ?? 90_000);
const COOLDOWN_MS = Number(process.env.EVAL_COOLDOWN_MS ?? 240_000);
const ONLY = process.env.EVAL_ONLY?.split(',').filter(Boolean);

interface Case {
  id: string;
  expectedCategory: string | null;
  expectedRecovery: Array<{ operation: string; params: Record<string, unknown> }>;
}

const CASES: Case[] = [
  { id: 'control-no-incident', expectedCategory: null, expectedRecovery: [] },
  { id: 'http-500', expectedCategory: 'application_error', expectedRecovery: [{ operation: 'disable_feature_flag', params: { flag: 'http-500' } }] },
  { id: 'slow-query', expectedCategory: 'slow_query', expectedRecovery: [{ operation: 'disable_feature_flag', params: { flag: 'slow-query' } }] },
  {
    id: 'connection-pool',
    expectedCategory: 'connection_pool_exhaustion',
    expectedRecovery: [
      { operation: 'disable_feature_flag', params: { flag: 'connection-pool' } },
      { operation: 'reset_connection_pool', params: {} },
    ],
  },
  { id: 'high-cpu', expectedCategory: 'resource_saturation', expectedRecovery: [{ operation: 'disable_feature_flag', params: { flag: 'high-cpu' } }] },
  {
    id: 'bad-deployment',
    expectedCategory: 'deployment_regression',
    expectedRecovery: [{ operation: 'rollback_deployment', params: { targetVersion: 'v1.3.2' } }],
  },
  {
    id: 'dependency-timeout',
    expectedCategory: 'dependency_failure',
    expectedRecovery: [{ operation: 'disable_feature_flag', params: { flag: 'dependency-timeout' } }],
  },
  { id: 'deadlock', expectedCategory: 'database_lock', expectedRecovery: [{ operation: 'disable_feature_flag', params: { flag: 'deadlock' } }] },
  {
    id: 'latency-degradation',
    expectedCategory: 'latency_degradation',
    expectedRecovery: [{ operation: 'disable_feature_flag', params: { flag: 'latency-degradation' } }],
  },
];

// Descrição genérica e idêntica para todos os casos: não revela a causa ao sistema avaliado.
const INCIDENT = {
  title: 'Degradação no serviço demo-api',
  description: 'Alerta de degradação no demo-api: usuários relatam erros e lentidão em algumas operações. Causa desconhecida.',
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const log = (...a: unknown[]) => console.log(new Date().toISOString().slice(11, 19), ...a);

async function labAdmin(path: string, body?: unknown) {
  if (!lab.LAB_ADMIN_TOKEN) throw new Error('LAB_ADMIN_TOKEN não configurado');
  const res = await fetch(`${lab.DEMO_API_URL}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-lab-admin-token': lab.LAB_ADMIN_TOKEN },
    body: JSON.stringify(body ?? {}),
  });
  if (!res.ok) throw new Error(`${path}: HTTP ${res.status}`);
}

async function main() {
  const prisma = createPrismaClient({ max: 5 });
  const org = await prisma.organization.findUniqueOrThrow({ where: { slug: 'aiops-lab' } });
  const service = await prisma.service.findFirstOrThrow({ where: { organizationId: org.id, name: 'demo-api' } });
  const engine = new InvestigationEngine({
    prisma,
    llmEnv,
    encryptionKey: sec.ENCRYPTION_KEY,
    checkpointer: new MemorySaver(),
    publisher: async () => undefined,
    embeddings: new LocalHashEmbedding(),
  });
  const results: Array<Record<string, unknown>> = [];
  const cases = CASES.filter((c) => !ONLY || ONLY.includes(c.id));

  for (const [i, c] of cases.entries()) {
    log(`[${i + 1}/${cases.length}] ${c.id}`);
    const scenario = c.expectedCategory ? c.id : null;
    try {
      if (scenario) await labAdmin(`/lab/scenarios/${scenario}/enable`);
      await sleep(WARMUP_MS);
      const incident = await prisma.incident.create({
        data: {
          organizationId: org.id,
          serviceId: service.id,
          title: INCIDENT.title,
          description: INCIDENT.description,
          severity: 'SEV2',
          environment: service.environment,
          source: 'eval',
        },
      });
      const investigation = await prisma.investigation.create({
        data: {
          organizationId: org.id,
          incidentId: incident.id,
          threadId: `eval:${incident.id}`,
          idempotencyKey: `eval:${incident.id}`,
          llmMode: llmEnv.LLM_MODE,
        },
      });
      const t0 = Date.now();
      let error: string | null = null;
      try {
        await engine.runInvestigation(investigation.id);
      } catch (err) {
        error = (err as Error).message.slice(0, 300);
      }
      const durationSec = (Date.now() - t0) / 1000;
      const inv = await prisma.investigation.findUniqueOrThrow({
        where: { id: investigation.id },
        include: {
          hypotheses: true,
          recoveryPlans: { orderBy: { version: 'desc' }, take: 1 },
          evidences: { select: { type: true } },
          agentExecutions: { select: { toolCallCount: true } },
        },
      });
      const diagnosis = inv.diagnosis as { category?: string; conclusive?: boolean; evidenceIds?: string[] } | null;
      const conclusive = Boolean(diagnosis?.conclusive);
      const category = diagnosis?.category ?? null;
      const plan = inv.recoveryPlans[0];
      const planOps = ((plan?.steps ?? []) as Array<{ operation: string; params: Record<string, unknown> }>).map((s) => ({
        operation: s.operation,
        params: s.params,
      }));
      const top = inv.hypotheses.filter((h) => h.status === 'MOST_LIKELY').sort((a, b) => b.iteration - a.iteration)[0];
      const correct = c.expectedCategory === null ? !conclusive : conclusive && category === c.expectedCategory;
      results.push({
        case: c.id,
        expectedCategory: c.expectedCategory,
        diagnosedCategory: category,
        conclusive,
        correct,
        falsePositive: conclusive && category !== c.expectedCategory,
        planMatchesExpected: c.expectedCategory === null ? !plan : canonicalJson(planOps) === canonicalJson(c.expectedRecovery),
        planOperations: planOps,
        iterations: inv.iterations,
        evidenceCount: inv.evidences.length,
        unusableEvidence: inv.evidences.filter((e) => e.type.startsWith('integration_')).length,
        citedEvidence: diagnosis?.evidenceIds?.length ?? 0,
        topHypothesisCoverage: top?.coverage ?? null,
        toolCalls: inv.toolCalls || inv.agentExecutions.reduce((a, x) => a + x.toolCallCount, 0),
        llmCalls: inv.llmCalls,
        totalTokens: inv.totalTokens,
        costUsd: Number(inv.costUsd),
        durationSec,
        error: error ?? inv.error,
        investigationId: inv.id,
      });
      log(
        `  → ${conclusive ? 'conclusivo' : 'inconclusivo'} ${category ?? '-'} | correto=${correct} | plano=${JSON.stringify(planOps)} | ${durationSec.toFixed(1)}s`,
      );
      // Limpeza: o plano da avaliação nunca é executado.
      await prisma.approval.updateMany({
        where: { recoveryPlan: { investigationId: inv.id }, status: 'PENDING' },
        data: { status: 'INVALIDATED', invalidReason: 'Avaliação automática: plano não executado' },
      });
      await prisma.recoveryPlan.updateMany({ where: { investigationId: inv.id }, data: { status: 'SUPERSEDED' } });
      await prisma.investigation.update({
        where: { id: inv.id },
        data: { status: inv.status === 'FAILED' ? 'FAILED' : 'COMPLETED', completedAt: inv.completedAt ?? new Date() },
      });
      await prisma.incident.update({ where: { id: incident.id }, data: { status: 'CLOSED' } });
    } finally {
      if (scenario) {
        await labAdmin(`/lab/scenarios/${scenario}/disable`).catch((e: Error) => log('falha ao desativar', e.message));
        if (scenario === 'connection-pool') await labAdmin('/lab/recovery/reset-connection-pool').catch(() => undefined);
      }
      if (i < cases.length - 1) await sleep(COOLDOWN_MS);
    }
  }

  const scen = results.filter((r) => r.expectedCategory !== null);
  const control = results.filter((r) => r.expectedCategory === null);
  const avg = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
  const summary = {
    mode: llmEnv.LLM_MODE,
    model: llmEnv.LLM_MODE === 'openrouter' ? llmEnv.OPENROUTER_MODEL : null,
    executedAt: new Date().toISOString(),
    scenarios: scen.length,
    rootCauseAccuracy: scen.length ? scen.filter((r) => r.correct).length / scen.length : null,
    conclusiveRate: scen.length ? scen.filter((r) => r.conclusive).length / scen.length : null,
    falsePositives: results.filter((r) => r.falsePositive).length,
    recoveryPlanAccuracy: scen.length ? scen.filter((r) => r.planMatchesExpected).length / scen.length : null,
    insufficiencyRecognizedInControl: control.length ? control.every((r) => r.correct) : null,
    avgToolCalls: avg(results.map((r) => r.toolCalls as number)),
    avgDurationSec: avg(results.map((r) => r.durationSec as number)),
    avgTopHypothesisCoverage: avg(scen.map((r) => r.topHypothesisCoverage as number | null).filter((v): v is number => v !== null)),
    totalTokens: results.reduce((a, r) => a + (r.totalTokens as number), 0),
    totalCostUsd: results.reduce((a, r) => a + (r.costUsd as number), 0),
    errors: results.filter((r) => r.error).length,
  };

  const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../docs/evaluation');
  mkdirSync(root, { recursive: true });
  const stamp = summary.executedAt.replace(/[:.]/g, '-');
  writeFileSync(resolve(root, `results-${summary.mode}-${stamp}.json`), JSON.stringify({ summary, results }, null, 2));
  const pct = (v: number | null) => (v === null ? '—' : `${(v * 100).toFixed(0)}%`);
  const md = [
    `# Avaliação — modo ${summary.mode}${summary.model ? ` (${summary.model})` : ''}`,
    '',
    `Executada em ${summary.executedAt} contra o laboratório real (aquecimento ${WARMUP_MS / 1000}s, resfriamento ${COOLDOWN_MS / 1000}s). Descrição do incidente genérica e idêntica em todos os casos.`,
    summary.mode === 'rule-based'
      ? '\n> **Modo controlado**: regras determinísticas, sem LLM. Estes números são um *baseline* e não medem a qualidade de um modelo de IA. Os detectores foram escritos conhecendo os cenários do laboratório, portanto o resultado é otimista para dados fora do laboratório.\n'
      : '',
    '| Métrica | Valor |',
    '|---|---|',
    `| Acurácia da causa raiz (${summary.scenarios} cenários) | ${pct(summary.rootCauseAccuracy)} |`,
    `| Diagnósticos conclusivos | ${pct(summary.conclusiveRate)} |`,
    `| Falsos positivos (conclusivo e errado, incl. controle) | ${summary.falsePositives} |`,
    `| Plano de recuperação igual ao esperado | ${pct(summary.recoveryPlanAccuracy)} |`,
    `| Controle negativo reconhecido como insuficiente | ${summary.insufficiencyRecognizedInControl === null ? '—' : summary.insufficiencyRecognizedInControl ? 'sim' : 'não'} |`,
    `| Média de chamadas de ferramentas | ${summary.avgToolCalls?.toFixed(1) ?? '—'} |`,
    `| Tempo médio de investigação (s) | ${summary.avgDurationSec?.toFixed(1) ?? '—'} |`,
    `| Cobertura média da hipótese principal | ${pct(summary.avgTopHypothesisCoverage)} |`,
    `| Tokens totais / custo estimado | ${summary.totalTokens} / ${summary.totalCostUsd ? `US$ ${summary.totalCostUsd.toFixed(4)}` : '—'} |`,
    `| Execuções com erro | ${summary.errors} |`,
    '',
    '## Por caso',
    '',
    '| Caso | Esperado | Diagnóstico | Conclusivo | Correto | Plano esperado | Iter. | Ferramentas | Evidências | Tempo (s) |',
    '|---|---|---|---|---|---|---|---|---|---|',
    ...results.map(
      (r) =>
        `| ${r.case} | ${r.expectedCategory ?? '(nenhum)'} | ${r.diagnosedCategory ?? '—'} | ${r.conclusive ? 'sim' : 'não'} | ${r.correct ? '✅' : '❌'} | ${r.planMatchesExpected ? '✅' : '❌'} | ${r.iterations} | ${r.toolCalls} | ${r.evidenceCount} | ${(r.durationSec as number).toFixed(1)} |`,
    ),
    '',
  ].join('\n');
  writeFileSync(resolve(root, `results-${summary.mode}-${stamp}.md`), md);
  log('Resumo:', JSON.stringify(summary));
  await prisma.$disconnect();
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
