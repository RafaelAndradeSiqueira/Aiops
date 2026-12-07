import type { z } from 'zod';
import type { AgentResult, HypothesisCategory, RecoveryPlanDraft, RootCauseAnalysis, SupervisorPlan } from '@aiops/shared-schemas';
import type { CallContext, ChatMessage, LlmClient, ToolSpec, Usage } from './types.js';

type EvidenceItem = NonNullable<CallContext['evidence']>[number];

interface Signal {
  category: HypothesisCategory;
  title: string;
  description: string;
  evidenceId: string;
  agent: string;
  strength: number;
}

const ZERO: Usage = { inputTokens: 0, outputTokens: 0 };

const TOOL_SEQUENCES: Record<string, (service: string) => Array<{ name: string; args: Record<string, unknown> }>> = {
  log_analyst: (service) => [
    { name: 'logs__aggregate_errors', args: { service, windowMinutes: 10 } },
    { name: 'logs__search_logs', args: { service, level: 'warn', minutesAgo: 10, limit: 40 } },
  ],
  metrics_analyst: (service) => [
    { name: 'observability__get_service_metrics', args: { service, windowMinutes: 10 } },
    { name: 'observability__query_metrics', args: { promql: `sum by (result) (rate(cache_requests_total{job="${service}"}[5m]))` } },
    { name: 'observability__query_metrics', args: { promql: `sum by (route, status) (rate(http_requests_total{job="${service}",status=~"4..|5.."}[2m]))` } },
  ],
  deployment_analyst: () => [{ name: 'deployment__get_deployment_history', args: { limit: 5 } }],
  database_analyst: () => [
    { name: 'database__get_connection_stats', args: {} },
    { name: 'database__get_slow_queries', args: { limit: 5, minMeanMs: 100 } },
    { name: 'database__get_database_locks', args: {} },
  ],
};

const ERROR_PATTERNS: Array<{
  pattern: RegExp;
  category: HypothesisCategory;
  title: string;
  describe: (message: string, where: string, firstSeen: string) => string;
}> = [
  { pattern: /deadlock/i, category: 'database_lock', title: 'Deadlocks em transações', describe: (_message, where) => `Erros "deadlock detected": ${where}` },
  {
    pattern: /pool exhausted|timeout exceeded when trying to connect/i,
    category: 'connection_pool_exhaustion',
    title: 'Pool de conexões esgotado',
    describe: (_message, where) => `Falhas ao obter conexão do pool: ${where}`,
  },
  {
    pattern: /timeout after|carrier/i,
    category: 'dependency_failure',
    title: 'Timeout em dependência externa',
    describe: (message, where) => `${message}: ${where}`,
  },
  {
    pattern: /RangeError|Invalid currency/i,
    category: 'application_error',
    title: 'RangeError na formatação de moeda',
    describe: (message, where, firstSeen) => `${message}: ${where}; primeira ocorrência ${firstSeen}`,
  },
  {
    pattern: /TypeError|Cannot read properties/i,
    category: 'application_error',
    title: 'TypeError não tratado',
    describe: (message, where) => `${message}: ${where}`,
  },
];

const get = (source: unknown, path: string): unknown =>
  path
    .split('.')
    .reduce<unknown>((current, segment) => (current && typeof current === 'object' ? (current as Record<string, unknown>)[segment] : undefined), source);
const finiteNumber = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : null);

export function detectSignals(evidence: readonly EvidenceItem[]): Signal[] {
  const signals: Signal[] = [];
  const add = (record: EvidenceItem, category: HypothesisCategory, title: string, description: string, strength = 1) =>
    signals.push({ category, title, description, evidenceId: record.id, agent: record.agent, strength });

  for (const record of evidence) {
    const payload = record.data as Record<string, unknown> | null;

    if (!payload) continue;

    if (record.resource.startsWith('errors:')) {
      const windowEnd = Date.parse(String(get(payload, 'window.end') ?? '')) || Date.now();

      for (const group of (payload.groups as Array<{
        sampleMessage: string;
        count: number;
        routes: string[];
        firstSeen: string;
        lastSeen?: string;
        previousWindowCount: number;
      }>) ?? []) {
        if (group.lastSeen && windowEnd - Date.parse(group.lastSeen) > 3 * 60_000) continue;
        const message = group.sampleMessage;
        const where = `${group.count} ocorrências em ${group.routes.join(', ') || 'rotas não identificadas'} (janela anterior: ${group.previousWindowCount})`;

        const known = ERROR_PATTERNS.find(({ pattern }) => pattern.test(message));

        if (known) add(record, known.category, known.title, known.describe(message, where, group.firstSeen), 2);
      }
    }

    if (record.resource.startsWith('logs:')) {
      const slow = ((payload.lines as Array<{ fields: { http?: { route?: string; durationMs?: number } } }>) ?? []).filter(
        (line) => (line.fields.http?.durationMs ?? 0) > 1500,
      );

      if (slow.length >= 3) {
        const routes = [...new Set(slow.map((line) => line.fields.http?.route))].join(', ');

        add(record, 'latency_degradation', 'Requisições lentas nos logs', `${slow.length} requisições acima de 1,5s (${routes})`, 1);
      }
    }

    if (record.resource.startsWith('service:')) {
      const cpu = finiteNumber(get(payload, 'metrics.cpu_cores.avg'));
      const lag = finiteNumber(get(payload, 'metrics.event_loop_lag_p99_seconds.avg'));

      if (cpu !== null && cpu > 0.5)
        add(
          record,
          'resource_saturation',
          'CPU elevada no processo',
          `Uso médio de CPU de ${cpu.toFixed(2)} cores${lag ? `, lag p99 do event loop ${lag.toFixed(2)}s` : ''}`,
          cpu > 0.8 ? 3 : 2,
        );
      const routes = (get(payload, 'p95LatencyByRouteSeconds') as Array<{ route: string; p95: number }>) ?? [];
      const slowRoutes = routes.filter((routeLatency) => routeLatency.p95 > 1 && routeLatency.route !== '/deps/carrier-api/quote');

      if (slowRoutes.length > 0 && slowRoutes.length <= 2) {
        for (const routeLatency of slowRoutes) {
          const category: HypothesisCategory = routeLatency.route === '/api/orders' ? 'slow_query' : 'latency_degradation';

          add(record, category, `Latência elevada em ${routeLatency.route}`, `p95 de ${routeLatency.p95.toFixed(2)}s em ${routeLatency.route}`, 1);
        }
      }
    }

    if (record.resource === 'query' && /cache_requests_total/.test(String(payload.query))) {
      const cacheResults = (payload.result as Array<{ labels: { result?: string }; value: number }>) ?? [];
      const hit = cacheResults.find((entry) => entry.labels.result === 'hit')?.value ?? 0;
      const miss = cacheResults.find((entry) => entry.labels.result === 'miss')?.value ?? 0;

      if (miss > 0 && hit / (hit + miss) < 0.2)
        add(
          record,
          'latency_degradation',
          'Cache do catálogo ineficaz',
          `Taxa de acerto do cache ${((hit / (hit + miss)) * 100).toFixed(1)}% (${miss.toFixed(2)} misses/s)`,
          2,
        );
    }

    if (record.resource === 'query' && /http_requests_total/.test(String(payload.query)) && /status=~/.test(String(payload.query))) {
      const byStatus: Record<string, HypothesisCategory> = {
        '409': 'database_lock',
        '503': 'connection_pool_exhaustion',
        '504': 'dependency_failure',
        '500': 'application_error',
      };

      for (const series of (payload.result as Array<{ labels: { route?: string; status?: string }; value: number }>) ?? []) {
        const category = byStatus[series.labels.status ?? ''];

        if (category && series.value >= 0.05)
          add(
            record,
            category,
            `HTTP ${series.labels.status} em ${series.labels.route}`,
            `${series.value.toFixed(2)} respostas ${series.labels.status}/s em ${series.labels.route} (média de 2 min)`,
            1,
          );
      }
    }

    if (record.resource === 'deployments') {
      const items = (payload.items as Array<{ version: string; minutesAgo: number; changedFiles: string[]; active: boolean; kind: string }>) ?? [];
      const recent = items.find((deployment) => deployment.active && deployment.minutesAgo <= 60 && deployment.kind === 'deploy');

      if (recent)
        add(
          record,
          'deployment_regression',
          `Deploy recente ${recent.version}`,
          `Versão ${recent.version} implantada há ${recent.minutesAgo} min alterando ${recent.changedFiles.join(', ')}`,
          1,
        );
    }

    if (record.resource === 'pg_stat_activity') {
      const rows = (payload.longLivedConnections as Array<{ application: string }>) ?? [];
      const leaked = rows.filter((connection) => /^demo-api-gen/.test(connection.application ?? '')).length;

      if (leaked >= 5) add(record, 'connection_pool_exhaustion', 'Conexões ociosas presas', `${leaked} conexões da aplicação ociosas há mais de 10s`, 2);
    }

    if (record.resource === 'pg_stat_statements') {
      const running = (payload.currentlyRunning as Array<{ running_seconds: number; query: string }>) ?? [];
      const longRunning = running.filter((runningQuery) => runningQuery.running_seconds > 0.8 && !/pg_sleep/.test(runningQuery.query));

      if (longRunning.length)
        add(
          record,
          'slow_query',
          'Consultas longas em execução',
          `${longRunning.length} consulta(s) rodando há mais de 0,8s: ${longRunning[0]!.query.slice(0, 120)}`,
          2,
        );
    }

    if (record.resource === 'pg_locks') {
      const pairs = (payload.blockingPairs as unknown[]) ?? [];

      if (pairs.length) add(record, 'database_lock', 'Sessões bloqueadas por locks', `${pairs.length} sessão(ões) aguardando locks`, 1);
    }
  }

  return signals;
}

const OBJECTIVES: Record<string, string> = {
  log_analyst: 'Identificar erros recorrentes, stack traces e padrões temporais nos logs do serviço.',
  metrics_analyst: 'Medir taxa de erro, latência, CPU e memória do serviço e compará-las com o período anterior.',
  deployment_analyst: 'Verificar deployments recentes e correlacioná-los temporalmente com o início do incidente.',
  database_analyst: 'Avaliar conexões, consultas lentas e locks no banco do serviço.',
};

function agentResult(agent: string, evidence: readonly EvidenceItem[]): AgentResult {
  const signals = detectSignals(evidence.filter((record) => record.agent === agent));
  const findings = signals.map((signal) => ({
    title: signal.title,
    description: signal.description,
    severity: signal.strength >= 2 ? ('high' as const) : ('medium' as const),
    evidenceIds: [signal.evidenceId],
    confidence: Math.min(0.9, 0.4 + 0.2 * signal.strength),
  }));

  return {
    agentName: agent as AgentResult['agentName'],
    status: findings.length ? 'completed' : evidence.length ? 'partial' : 'failed',
    summary: findings.length
      ? `Regras detectaram ${findings.length} sinal(is): ${signals.map((signal) => signal.title).join('; ')}`
      : 'Nenhum sinal anômalo detectado pelas regras nas evidências coletadas.',
    findings,
    suggestedNextSteps: [],
    needsMoreInvestigation: findings.length === 0,
  };
}

function rootCause(evidence: readonly EvidenceItem[]): RootCauseAnalysis {
  const signals = detectSignals(evidence);
  const deploy = signals.find((signal) => signal.category === 'deployment_regression');
  const rangeError = signals.find((signal) => /RangeError/.test(signal.title));
  const groups = new Map<HypothesisCategory, Signal[]>();

  for (const signal of signals) {
    const cat = deploy && rangeError && signal.category === 'application_error' ? 'deployment_regression' : signal.category;

    groups.set(cat, [...(groups.get(cat) ?? []), signal]);
  }

  if (!deploy) groups.delete('deployment_regression');
  else if (!rangeError && (groups.get('deployment_regression')?.length ?? 0) === 1) {
    groups.set(
      'deployment_regression',
      groups.get('deployment_regression')!.map((signal) => ({ ...signal, strength: 0.5 })),
    );
  }

  const ranked = [...groups.entries()]
    .map(([category, sigs]) => ({
      category,
      sigs,
      weight: sigs.reduce((total, signal) => total + signal.strength, 0) + new Set(sigs.map((signal) => signal.agent)).size,
    }))
    .sort((left, right) => right.weight - left.weight)
    .slice(0, 4);

  if (ranked.length === 0) {
    return {
      hypotheses: [
        {
          title: 'Causa indeterminada',
          description: 'Nenhuma regra identificou sinais conclusivos nas evidências.',
          category: 'unknown',
          supportingEvidenceIds: [],
          contradictingEvidenceIds: [],
          confidence: 0.1,
        },
      ],
      mostLikelyIndex: null,
      explanation: 'Evidências insuficientes no modo controlado.',
      limitations: ['Modo controlado (regras determinísticas), sem raciocínio por LLM.'],
      sufficientEvidence: false,
      additionalInvestigation: [],
    };
  }

  const hypotheses = ranked.map((candidate, rank) => ({
    title: candidate.sigs[0]!.title,
    description: candidate.sigs
      .map((signal) => signal.description)
      .join(' | ')
      .slice(0, 3900),
    category: candidate.category,
    supportingEvidenceIds: [...new Set(candidate.sigs.map((signal) => signal.evidenceId))],
    contradictingEvidenceIds: rank === 0 ? [] : [...new Set(ranked[0]!.sigs.map((signal) => signal.evidenceId))].slice(0, 2),
    confidence: Math.min(0.9, 0.3 + 0.12 * candidate.weight),
  }));
  const top = ranked[0]!;

  return {
    hypotheses,
    mostLikelyIndex: 0,
    explanation:
      `Regras determinísticas: ${top.sigs.length} sinal(is) de ${new Set(top.sigs.map((signal) => signal.agent)).size} fonte(s) apontam para ${top.category}. ${top.sigs.map((signal) => signal.description).join(' | ')}`.slice(
        0,
        5900,
      ),
    limitations: ['Modo controlado (regras determinísticas), sem raciocínio por LLM; cobre apenas padrões conhecidos do laboratório.'],
    sufficientEvidence: top.weight >= 3,
    additionalInvestigation: [],
  };
}

function recoveryPlan(category: string, evidence: readonly EvidenceItem[]): RecoveryPlanDraft {
  const verification = [
    { description: 'Taxa de erro 5xx abaixo de 2%', kind: 'error_rate_below' as const, threshold: 0.02 },
    { description: 'Endpoint de saúde respondendo OK', kind: 'health_endpoint_ok' as const },
  ];
  const base = {
    preconditions: ['Serviço acessível pelo endpoint de recuperação do laboratório'],
    risks: ['A operação pode não resolver o incidente se o diagnóstico estiver incorreto'],
    expectedImpact: 'Redução da taxa de erro e da latência ao nível anterior ao incidente',
    verification,
    rollbackStrategy: 'Reativar a flag/versão anterior caso a verificação indique piora',
  };
  const flag = (scenario: string, rationale: string): RecoveryPlanDraft => ({
    ...base,
    summary: `Desativar a flag ${scenario}`,
    riskLevel: 'low',
    steps: [{ operation: 'disable_feature_flag', params: { flag: scenario as 'http-500' }, rationale }],
  });

  switch (category) {
    case 'deployment_regression': {
      const deployments = evidence.find((record) => record.resource === 'deployments')?.data as
        { items?: Array<{ version: string; active: boolean }> } | undefined;
      const previousVersion = deployments?.items?.find((deployment) => !deployment.active)?.version ?? 'v1.3.2';

      return {
        ...base,
        summary: `Rollback para ${previousVersion}`,
        riskLevel: 'medium',
        steps: [{ operation: 'rollback_deployment', params: { targetVersion: previousVersion }, rationale: 'Reverter a versão que introduziu a regressão' }],
        rollbackStrategy: 'Reimplantar a versão atual após correção',
      };
    }

    case 'connection_pool_exhaustion':
      return {
        ...base,
        summary: 'Desativar exportação com vazamento e recriar o pool',
        riskLevel: 'medium',
        steps: [
          { operation: 'disable_feature_flag', params: { flag: 'connection-pool' }, rationale: 'Interromper o vazamento de conexões' },
          { operation: 'reset_connection_pool', params: {}, rationale: 'Liberar as conexões presas' },
        ],
      };
    case 'database_lock':
      return flag('deadlock', 'Interromper o job concorrente que trava linhas em ordem inversa');
    case 'dependency_failure':
      return flag('dependency-timeout', 'Desativar a integração lenta com a transportadora');
    case 'resource_saturation':
      return flag('high-cpu', 'Desativar o processamento síncrono intensivo de CPU');
    case 'slow_query':
      return flag('slow-query', 'Desativar a busca sem índice');
    case 'latency_degradation':
      return flag('latency-degradation', 'Restaurar o uso do cache do catálogo');
    default:
      return flag('http-500', 'Desativar o caminho de código que gera exceções');
  }
}

export class RuleBasedLlmClient implements LlmClient {
  readonly mode = 'rule-based' as const;
  readonly model = 'rule-based-v1';

  async chat(messages: ChatMessage[], _tools: ToolSpec[], callContext: CallContext) {
    const service = String(callContext.meta?.service ?? '');
    const seq = TOOL_SEQUENCES[callContext.agent]?.(service) ?? [];
    const done = messages.filter((message) => message.role === 'tool').length;
    const next = seq[done];

    if (!next) return { message: { role: 'assistant' as const, content: 'Coleta concluída.' }, usage: ZERO };

    return {
      message: { role: 'assistant' as const, content: '', toolCalls: [{ id: `rb_${callContext.agent}_${done}`, name: next.name, args: next.args }] },
      usage: ZERO,
    };
  }

  async structured<S extends z.ZodType>(_messages: ChatMessage[], schema: S, name: string, callContext: CallContext) {
    const evidence = callContext.evidence ?? [];
    let value: unknown;

    if (name === 'investigation_plan') {
      value = {
        summary: 'Plano padrão do modo controlado: acionar todos os analistas.',
        tasks: Object.entries(OBJECTIVES).map(([agent, objective]) => ({ agent: agent as SupervisorPlan['tasks'][number]['agent'], objective })),
      } satisfies SupervisorPlan;
    } else if (name === 'agent_result') {
      value = agentResult(callContext.agent, evidence);
    } else if (name === 'root_cause_analysis') {
      value = rootCause(evidence);
    } else if (name === 'recovery_plan') {
      const diagnosis = callContext.meta?.diagnosis as { category: string } | undefined;

      value = recoveryPlan(diagnosis?.category ?? 'unknown', evidence);
    } else {
      throw new Error(`Saída estruturada não suportada no modo controlado: ${name}`);
    }

    return { value: schema.parse(value) as z.infer<S>, usage: ZERO };
  }
}
