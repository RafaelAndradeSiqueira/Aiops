import type { z } from 'zod';
import type { AgentResult, HypothesisCategory, RecoveryPlanDraft, RootCauseAnalysis, SupervisorPlan } from '@aiops/shared-schemas';
import type { CallContext, ChatMessage, LlmClient, ToolSpec, Usage } from './types.js';

/**
 * MODO CONTROLADO (LLM_MODE=rule-based): substitui o LLM por regras determinísticas
 * explícitas sobre as evidências REAIS coletadas pelas ferramentas MCP. Serve para
 * demonstrar e testar o fluxo completo sem credenciais e como baseline da avaliação.
 * Toda investigação nesse modo é marcada com llmMode="rule-based" na interface.
 */
type Ev = NonNullable<CallContext['evidence']>[number];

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

const get = (o: unknown, path: string): unknown =>
  path.split('.').reduce<unknown>((acc, k) => (acc && typeof acc === 'object' ? (acc as Record<string, unknown>)[k] : undefined), o);
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** Detectores determinísticos sobre os dados de cada evidência. */
export function detectSignals(evidence: readonly Ev[]): Signal[] {
  const out: Signal[] = [];
  const add = (e: Ev, category: HypothesisCategory, title: string, description: string, strength = 1) =>
    out.push({ category, title, description, evidenceId: e.id, agent: e.agent, strength });
  for (const e of evidence) {
    const d = e.data as Record<string, unknown> | null;
    if (!d) continue;
    if (e.resource.startsWith('errors:')) {
      const windowEnd = Date.parse(String(get(d, 'window.end') ?? '')) || Date.now();
      for (const g of (d.groups as Array<{
        sampleMessage: string;
        count: number;
        routes: string[];
        firstSeen: string;
        lastSeen?: string;
        previousWindowCount: number;
      }>) ?? []) {
        // Erro que parou de ocorrer antes do fim da janela não é sinal do incidente ativo.
        if (g.lastSeen && windowEnd - Date.parse(g.lastSeen) > 3 * 60_000) continue;
        const m = g.sampleMessage;
        const where = `${g.count} ocorrências em ${g.routes.join(', ') || 'rotas não identificadas'} (janela anterior: ${g.previousWindowCount})`;
        if (/deadlock/i.test(m)) add(e, 'database_lock', 'Deadlocks em transações', `Erros "deadlock detected": ${where}`, 2);
        else if (/pool exhausted|timeout exceeded when trying to connect/i.test(m))
          add(e, 'connection_pool_exhaustion', 'Pool de conexões esgotado', `Falhas ao obter conexão do pool: ${where}`, 2);
        else if (/timeout after|carrier/i.test(m)) add(e, 'dependency_failure', 'Timeout em dependência externa', `${m}: ${where}`, 2);
        else if (/RangeError|Invalid currency/i.test(m))
          add(e, 'application_error', 'RangeError na formatação de moeda', `${m}: ${where}; primeira ocorrência ${g.firstSeen}`, 2);
        else if (/TypeError|Cannot read properties/i.test(m)) add(e, 'application_error', 'TypeError não tratado', `${m}: ${where}`, 2);
      }
    }
    if (e.resource.startsWith('logs:')) {
      const slow = ((d.lines as Array<{ fields: { http?: { route?: string; durationMs?: number } } }>) ?? []).filter(
        (l) => (l.fields.http?.durationMs ?? 0) > 1500,
      );
      if (slow.length >= 3) {
        const routes = [...new Set(slow.map((l) => l.fields.http?.route))].join(', ');
        add(e, 'latency_degradation', 'Requisições lentas nos logs', `${slow.length} requisições acima de 1,5s (${routes})`, 1);
      }
    }
    if (e.resource.startsWith('service:')) {
      const cpu = num(get(d, 'metrics.cpu_cores.avg'));
      const lag = num(get(d, 'metrics.event_loop_lag_p99_seconds.avg'));
      if (cpu !== null && cpu > 0.5)
        add(
          e,
          'resource_saturation',
          'CPU elevada no processo',
          `Uso médio de CPU de ${cpu.toFixed(2)} cores${lag ? `, lag p99 do event loop ${lag.toFixed(2)}s` : ''}`,
          cpu > 0.8 ? 3 : 2,
        );
      const routes = (get(d, 'p95LatencyByRouteSeconds') as Array<{ route: string; p95: number }>) ?? [];
      const slowRoutes = routes.filter((r) => r.p95 > 1 && r.route !== '/deps/carrier-api/quote');
      if (slowRoutes.length > 0 && slowRoutes.length <= 2) {
        for (const r of slowRoutes) {
          const cat: HypothesisCategory = r.route === '/api/orders' ? 'slow_query' : r.route === '/api/catalog' ? 'latency_degradation' : 'latency_degradation';
          add(e, cat, `Latência elevada em ${r.route}`, `p95 de ${r.p95.toFixed(2)}s em ${r.route}`, 1);
        }
      }
    }
    if (e.resource === 'query' && /cache_requests_total/.test(String(d.query))) {
      const res = (d.result as Array<{ labels: { result?: string }; value: number }>) ?? [];
      const hit = res.find((r) => r.labels.result === 'hit')?.value ?? 0;
      const miss = res.find((r) => r.labels.result === 'miss')?.value ?? 0;
      if (miss > 0 && hit / (hit + miss) < 0.2)
        add(
          e,
          'latency_degradation',
          'Cache do catálogo ineficaz',
          `Taxa de acerto do cache ${((hit / (hit + miss)) * 100).toFixed(1)}% (${miss.toFixed(2)} misses/s)`,
          2,
        );
    }
    if (e.resource === 'query' && /http_requests_total/.test(String(d.query)) && /status=~/.test(String(d.query))) {
      const byStatus: Record<string, HypothesisCategory> = {
        '409': 'database_lock',
        '503': 'connection_pool_exhaustion',
        '504': 'dependency_failure',
        '500': 'application_error',
      };
      for (const r of (d.result as Array<{ labels: { route?: string; status?: string }; value: number }>) ?? []) {
        const cat = byStatus[r.labels.status ?? ''];
        if (cat && r.value >= 0.05)
          add(
            e,
            cat,
            `HTTP ${r.labels.status} em ${r.labels.route}`,
            `${r.value.toFixed(2)} respostas ${r.labels.status}/s em ${r.labels.route} (média de 2 min)`,
            1,
          );
      }
    }
    if (e.resource === 'deployments') {
      const items = (d.items as Array<{ version: string; minutesAgo: number; changedFiles: string[]; active: boolean; kind: string }>) ?? [];
      const recent = items.find((i) => i.active && i.minutesAgo <= 60 && i.kind === 'deploy');
      if (recent)
        add(
          e,
          'deployment_regression',
          `Deploy recente ${recent.version}`,
          `Versão ${recent.version} implantada há ${recent.minutesAgo} min alterando ${recent.changedFiles.join(', ')}`,
          1,
        );
    }
    if (e.resource === 'pg_stat_activity') {
      const rows = (d.longLivedConnections as Array<{ application: string }>) ?? [];
      const leaked = rows.filter((r) => /^demo-api-gen/.test(r.application ?? '')).length;
      if (leaked >= 5) add(e, 'connection_pool_exhaustion', 'Conexões ociosas presas', `${leaked} conexões da aplicação ociosas há mais de 10s`, 2);
    }
    if (e.resource === 'pg_stat_statements') {
      const running = (d.currentlyRunning as Array<{ running_seconds: number; query: string }>) ?? [];
      const longRunning = running.filter((r) => r.running_seconds > 0.8 && !/pg_sleep/.test(r.query));
      if (longRunning.length)
        add(
          e,
          'slow_query',
          'Consultas longas em execução',
          `${longRunning.length} consulta(s) rodando há mais de 0,8s: ${longRunning[0]!.query.slice(0, 120)}`,
          2,
        );
    }
    if (e.resource === 'pg_locks') {
      const pairs = (d.blockingPairs as unknown[]) ?? [];
      if (pairs.length) add(e, 'database_lock', 'Sessões bloqueadas por locks', `${pairs.length} sessão(ões) aguardando locks`, 1);
    }
  }
  return out;
}

const OBJECTIVES: Record<string, string> = {
  log_analyst: 'Identificar erros recorrentes, stack traces e padrões temporais nos logs do serviço.',
  metrics_analyst: 'Medir taxa de erro, latência, CPU e memória do serviço e compará-las com o período anterior.',
  deployment_analyst: 'Verificar deployments recentes e correlacioná-los temporalmente com o início do incidente.',
  database_analyst: 'Avaliar conexões, consultas lentas e locks no banco do serviço.',
};

function agentResult(agent: string, evidence: readonly Ev[]): AgentResult {
  const signals = detectSignals(evidence.filter((e) => e.agent === agent));
  const findings = signals.map((s) => ({
    title: s.title,
    description: s.description,
    severity: s.strength >= 2 ? ('high' as const) : ('medium' as const),
    evidenceIds: [s.evidenceId],
    confidence: Math.min(0.9, 0.4 + 0.2 * s.strength),
  }));
  return {
    agentName: agent as AgentResult['agentName'],
    status: findings.length ? 'completed' : evidence.length ? 'partial' : 'failed',
    summary: findings.length
      ? `Regras detectaram ${findings.length} sinal(is): ${signals.map((s) => s.title).join('; ')}`
      : 'Nenhum sinal anômalo detectado pelas regras nas evidências coletadas.',
    findings,
    suggestedNextSteps: [],
    needsMoreInvestigation: findings.length === 0,
  };
}

function rootCause(evidence: readonly Ev[]): RootCauseAnalysis {
  const signals = detectSignals(evidence);
  const deploy = signals.find((s) => s.category === 'deployment_regression');
  const rangeError = signals.find((s) => /RangeError/.test(s.title));
  const groups = new Map<HypothesisCategory, Signal[]>();
  for (const s of signals) {
    // Erro de aplicação que surge logo após um deploy recente é tratado como regressão de deploy.
    // (inclui as respostas 500 medidas, que são o mesmo sintoma).
    const cat = deploy && rangeError && s.category === 'application_error' ? 'deployment_regression' : s.category;
    groups.set(cat, [...(groups.get(cat) ?? []), s]);
  }
  if (!deploy) groups.delete('deployment_regression');
  else if (!rangeError && (groups.get('deployment_regression')?.length ?? 0) === 1) {
    // Deploy recente sem erro associado: correlação temporal apenas, peso reduzido.
    groups.set(
      'deployment_regression',
      groups.get('deployment_regression')!.map((s) => ({ ...s, strength: 0.5 })),
    );
  }
  const ranked = [...groups.entries()]
    .map(([category, sigs]) => ({ category, sigs, weight: sigs.reduce((a, s) => a + s.strength, 0) + new Set(sigs.map((s) => s.agent)).size }))
    .sort((a, b) => b.weight - a.weight)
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
  const hypotheses = ranked.map((r, i) => ({
    title: r.sigs[0]!.title,
    description: r.sigs
      .map((s) => s.description)
      .join(' | ')
      .slice(0, 3900),
    category: r.category,
    supportingEvidenceIds: [...new Set(r.sigs.map((s) => s.evidenceId))],
    contradictingEvidenceIds: i === 0 ? [] : [...new Set(ranked[0]!.sigs.map((s) => s.evidenceId))].slice(0, 2),
    confidence: Math.min(0.9, 0.3 + 0.12 * r.weight),
  }));
  const top = ranked[0]!;
  return {
    hypotheses,
    mostLikelyIndex: 0,
    explanation:
      `Regras determinísticas: ${top.sigs.length} sinal(is) de ${new Set(top.sigs.map((s) => s.agent)).size} fonte(s) apontam para ${top.category}. ${top.sigs.map((s) => s.description).join(' | ')}`.slice(
        0,
        5900,
      ),
    limitations: ['Modo controlado (regras determinísticas), sem raciocínio por LLM; cobre apenas padrões conhecidos do laboratório.'],
    sufficientEvidence: top.weight >= 3,
    additionalInvestigation: [],
  };
}

function recoveryPlan(category: string, evidence: readonly Ev[]): RecoveryPlanDraft {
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
  const flag = (f: string, rationale: string): RecoveryPlanDraft => ({
    ...base,
    summary: `Desativar a flag ${f}`,
    riskLevel: 'low',
    steps: [{ operation: 'disable_feature_flag', params: { flag: f as 'http-500' }, rationale }],
  });
  switch (category) {
    case 'deployment_regression': {
      const deployments = evidence.find((e) => e.resource === 'deployments')?.data as { items?: Array<{ version: string; active: boolean }> } | undefined;
      const prev = deployments?.items?.find((i) => !i.active)?.version ?? 'v1.3.2';
      return {
        ...base,
        summary: `Rollback para ${prev}`,
        riskLevel: 'medium',
        steps: [{ operation: 'rollback_deployment', params: { targetVersion: prev }, rationale: 'Reverter a versão que introduziu a regressão' }],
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

  async chat(messages: ChatMessage[], _tools: ToolSpec[], ctx: CallContext) {
    const service = String(ctx.meta?.service ?? '');
    const seq = TOOL_SEQUENCES[ctx.agent]?.(service) ?? [];
    const done = messages.filter((m) => m.role === 'tool').length;
    const next = seq[done];
    if (!next) return { message: { role: 'assistant' as const, content: 'Coleta concluída.' }, usage: ZERO };
    return {
      message: { role: 'assistant' as const, content: '', toolCalls: [{ id: `rb_${ctx.agent}_${done}`, name: next.name, args: next.args }] },
      usage: ZERO,
    };
  }

  async structured<S extends z.ZodType>(_messages: ChatMessage[], schema: S, name: string, ctx: CallContext) {
    const evidence = ctx.evidence ?? [];
    let value: unknown;
    if (name === 'investigation_plan') {
      value = {
        summary: 'Plano padrão do modo controlado: acionar todos os analistas.',
        tasks: Object.entries(OBJECTIVES).map(([agent, objective]) => ({ agent: agent as SupervisorPlan['tasks'][number]['agent'], objective })),
      } satisfies SupervisorPlan;
    } else if (name === 'agent_result') {
      value = agentResult(ctx.agent, evidence);
    } else if (name === 'root_cause_analysis') {
      value = rootCause(evidence);
    } else if (name === 'recovery_plan') {
      const diagnosis = ctx.meta?.diagnosis as { category: string } | undefined;
      value = recoveryPlan(diagnosis?.category ?? 'unknown', evidence);
    } else {
      throw new Error(`Saída estruturada não suportada no modo controlado: ${name}`);
    }
    return { value: schema.parse(value) as z.infer<S>, usage: ZERO };
  }
}
