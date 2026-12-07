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

const INCIDENT = {
  title: 'Degradação no serviço demo-api',
  description: 'Alerta de degradação no demo-api: usuários relatam erros e lentidão em algumas operações. Causa desconhecida.',
};

const sleep = (milliseconds: number) => new Promise((done) => setTimeout(done, milliseconds));
const log = (...parts: unknown[]) => console.log(new Date().toISOString().slice(11, 19), ...parts);

async function labAdmin(path: string, body?: unknown) {
  if (!lab.LAB_ADMIN_TOKEN) throw new Error('LAB_ADMIN_TOKEN não configurado');
  const response = await fetch(`${lab.DEMO_API_URL}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-lab-admin-token': lab.LAB_ADMIN_TOKEN },
    body: JSON.stringify(body ?? {}),
  });

  if (!response.ok) throw new Error(`${path}: HTTP ${response.status}`);
}

async function main() {
  const prisma = createPrismaClient({ max: 5 });
  const organization = await prisma.organization.findUniqueOrThrow({ where: { slug: 'aiops-lab' } });
  const service = await prisma.service.findFirstOrThrow({ where: { organizationId: organization.id, name: 'demo-api' } });
  const engine = new InvestigationEngine({
    prisma,
    llmEnv,
    encryptionKey: sec.ENCRYPTION_KEY,
    checkpointer: new MemorySaver(),
    publisher: async () => undefined,
    embeddings: new LocalHashEmbedding(),
  });
  const results: Array<Record<string, unknown>> = [];
  const cases = CASES.filter((evalCase) => !ONLY || ONLY.includes(evalCase.id));

  for (const [index, evalCase] of cases.entries()) {
    log(`[${index + 1}/${cases.length}] ${evalCase.id}`);
    const scenario = evalCase.expectedCategory ? evalCase.id : null;

    try {
      if (scenario) await labAdmin(`/lab/scenarios/${scenario}/enable`);
      await sleep(WARMUP_MS);
      const incident = await prisma.incident.create({
        data: {
          organizationId: organization.id,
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
          organizationId: organization.id,
          incidentId: incident.id,
          threadId: `eval:${incident.id}`,
          idempotencyKey: `eval:${incident.id}`,
          llmMode: llmEnv.LLM_MODE,
        },
      });
      const startedAt = Date.now();
      let error: string | null = null;

      try {
        await engine.runInvestigation(investigation.id);
      } catch (runError) {
        error = (runError as Error).message.slice(0, 300);
      }

      const durationSec = (Date.now() - startedAt) / 1000;
      const completed = await prisma.investigation.findUniqueOrThrow({
        where: { id: investigation.id },
        include: {
          hypotheses: true,
          recoveryPlans: { orderBy: { version: 'desc' }, take: 1 },
          evidences: { select: { type: true } },
          agentExecutions: { select: { toolCallCount: true } },
        },
      });
      const diagnosis = completed.diagnosis as { category?: string; conclusive?: boolean; evidenceIds?: string[] } | null;
      const conclusive = Boolean(diagnosis?.conclusive);
      const category = diagnosis?.category ?? null;
      const plan = completed.recoveryPlans[0];
      const planOperations = ((plan?.steps ?? []) as Array<{ operation: string; params: Record<string, unknown> }>).map((step) => ({
        operation: step.operation,
        params: step.params,
      }));
      const topHypothesis = completed.hypotheses
        .filter((hypothesis) => hypothesis.status === 'MOST_LIKELY')
        .sort((left, right) => right.iteration - left.iteration)[0];
      const correct = evalCase.expectedCategory === null ? !conclusive : conclusive && category === evalCase.expectedCategory;

      results.push({
        case: evalCase.id,
        expectedCategory: evalCase.expectedCategory,
        diagnosedCategory: category,
        conclusive,
        correct,
        falsePositive: conclusive && category !== evalCase.expectedCategory,
        planMatchesExpected: evalCase.expectedCategory === null ? !plan : canonicalJson(planOperations) === canonicalJson(evalCase.expectedRecovery),
        planOperations,
        iterations: completed.iterations,
        evidenceCount: completed.evidences.length,
        unusableEvidence: completed.evidences.filter((evidence) => evidence.type.startsWith('integration_')).length,
        citedEvidence: diagnosis?.evidenceIds?.length ?? 0,
        topHypothesisCoverage: topHypothesis?.coverage ?? null,
        toolCalls: completed.toolCalls || completed.agentExecutions.reduce((total, execution) => total + execution.toolCallCount, 0),
        llmCalls: completed.llmCalls,
        totalTokens: completed.totalTokens,
        costUsd: Number(completed.costUsd),
        durationSec,
        error: error ?? completed.error,
        investigationId: completed.id,
      });
      log(
        `  → ${conclusive ? 'conclusivo' : 'inconclusivo'} ${category ?? '-'} | correto=${correct} | plano=${JSON.stringify(planOperations)} | ${durationSec.toFixed(1)}s`,
      );
      await prisma.approval.updateMany({
        where: { recoveryPlan: { investigationId: completed.id }, status: 'PENDING' },
        data: { status: 'INVALIDATED', invalidReason: 'Avaliação automática: plano não executado' },
      });
      await prisma.recoveryPlan.updateMany({ where: { investigationId: completed.id }, data: { status: 'SUPERSEDED' } });
      await prisma.investigation.update({
        where: { id: completed.id },
        data: { status: completed.status === 'FAILED' ? 'FAILED' : 'COMPLETED', completedAt: completed.completedAt ?? new Date() },
      });
      await prisma.incident.update({ where: { id: incident.id }, data: { status: 'CLOSED' } });
    } finally {
      if (scenario) {
        await labAdmin(`/lab/scenarios/${scenario}/disable`).catch((disableError: Error) => log('falha ao desativar', disableError.message));
        if (scenario === 'connection-pool') await labAdmin('/lab/recovery/reset-connection-pool').catch(() => undefined);
      }

      if (index < cases.length - 1) await sleep(COOLDOWN_MS);
    }
  }

  const scenarioResults = results.filter((result) => result.expectedCategory !== null);
  const control = results.filter((result) => result.expectedCategory === null);
  const avg = (values: number[]) => (values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null);
  const summary = {
    mode: llmEnv.LLM_MODE,
    model: llmEnv.LLM_MODE === 'openrouter' ? llmEnv.OPENROUTER_MODEL : null,
    executedAt: new Date().toISOString(),
    scenarios: scenarioResults.length,
    rootCauseAccuracy: scenarioResults.length ? scenarioResults.filter((result) => result.correct).length / scenarioResults.length : null,
    conclusiveRate: scenarioResults.length ? scenarioResults.filter((result) => result.conclusive).length / scenarioResults.length : null,
    falsePositives: results.filter((result) => result.falsePositive).length,
    recoveryPlanAccuracy: scenarioResults.length ? scenarioResults.filter((result) => result.planMatchesExpected).length / scenarioResults.length : null,
    insufficiencyRecognizedInControl: control.length ? control.every((result) => result.correct) : null,
    avgToolCalls: avg(results.map((result) => result.toolCalls as number)),
    avgDurationSec: avg(results.map((result) => result.durationSec as number)),
    avgTopHypothesisCoverage: avg(
      scenarioResults.map((result) => result.topHypothesisCoverage as number | null).filter((coverage): coverage is number => coverage !== null),
    ),
    totalTokens: results.reduce((total, result) => total + (result.totalTokens as number), 0),
    totalCostUsd: results.reduce((total, result) => total + (result.costUsd as number), 0),
    errors: results.filter((result) => result.error).length,
  };

  const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../docs/evaluation');

  mkdirSync(root, { recursive: true });
  const stamp = summary.executedAt.replace(/[:.]/g, '-');

  writeFileSync(resolve(root, `results-${summary.mode}-${stamp}.json`), JSON.stringify({ summary, results }, null, 2));
  const percent = (ratio: number | null) => (ratio === null ? '—' : `${(ratio * 100).toFixed(0)}%`);
  const markdown = [
    `# Avaliação — modo ${summary.mode}${summary.model ? ` (${summary.model})` : ''}`,
    '',
    `Executada em ${summary.executedAt} contra o laboratório real (aquecimento ${WARMUP_MS / 1000}s, resfriamento ${COOLDOWN_MS / 1000}s). Descrição do incidente genérica e idêntica em todos os casos.`,
    summary.mode === 'rule-based'
      ? '\n> **Modo controlado**: regras determinísticas, sem LLM. Estes números são um *baseline* e não medem a qualidade de um modelo de IA. Os detectores foram escritos conhecendo os cenários do laboratório, portanto o resultado é otimista para dados fora do laboratório.\n'
      : '',
    '| Métrica | Valor |',
    '|---|---|',
    `| Acurácia da causa raiz (${summary.scenarios} cenários) | ${percent(summary.rootCauseAccuracy)} |`,
    `| Diagnósticos conclusivos | ${percent(summary.conclusiveRate)} |`,
    `| Falsos positivos (conclusivo e errado, incl. controle) | ${summary.falsePositives} |`,
    `| Plano de recuperação igual ao esperado | ${percent(summary.recoveryPlanAccuracy)} |`,
    `| Controle negativo reconhecido como insuficiente | ${summary.insufficiencyRecognizedInControl === null ? '—' : summary.insufficiencyRecognizedInControl ? 'sim' : 'não'} |`,
    `| Média de chamadas de ferramentas | ${summary.avgToolCalls?.toFixed(1) ?? '—'} |`,
    `| Tempo médio de investigação (s) | ${summary.avgDurationSec?.toFixed(1) ?? '—'} |`,
    `| Cobertura média da hipótese principal | ${percent(summary.avgTopHypothesisCoverage)} |`,
    `| Tokens totais / custo estimado | ${summary.totalTokens} / ${summary.totalCostUsd ? `US$ ${summary.totalCostUsd.toFixed(4)}` : '—'} |`,
    `| Execuções com erro | ${summary.errors} |`,
    '',
    '## Por caso',
    '',
    '| Caso | Esperado | Diagnóstico | Conclusivo | Correto | Plano esperado | Iter. | Ferramentas | Evidências | Tempo (s) |',
    '|---|---|---|---|---|---|---|---|---|---|',
    ...results.map(
      (result) =>
        `| ${result.case} | ${result.expectedCategory ?? '(nenhum)'} | ${result.diagnosedCategory ?? '—'} | ${result.conclusive ? 'sim' : 'não'} | ${result.correct ? '✅' : '❌'} | ${result.planMatchesExpected ? '✅' : '❌'} | ${result.iterations} | ${result.toolCalls} | ${result.evidenceCount} | ${(result.durationSec as number).toFixed(1)} |`,
    ),
    '',
  ].join('\n');

  writeFileSync(resolve(root, `results-${summary.mode}-${stamp}.md`), markdown);
  log('Resumo:', JSON.stringify(summary));
  await prisma.$disconnect();
  process.exit(0);
}

main().catch((fatalError) => {
  console.error(fatalError);
  process.exit(1);
});
