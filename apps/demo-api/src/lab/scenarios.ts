import type { Database } from './db.js';
import { logger } from './logger.js';

export const SCENARIOS = {
  'http-500': {
    title: 'Exceção HTTP 500',
    description: 'O checkout passa a incluir um produto sem preço (SKU-13); PricingService lança TypeError.',
    rootCause: 'Produto sem preço cadastrado (dado inválido) não tratado pelo PricingService → TypeError → HTTP 500 no /api/checkout.',
    category: 'application_error',
    expectedRecovery: [{ operation: 'disable_feature_flag', params: { flag: 'http-500' } }],
  },
  'slow-query': {
    title: 'Consulta SQL lenta',
    description: 'A busca de pedidos usa varredura sem índice com filtro em texto livre (notes ILIKE) e ordenação custosa.',
    rootCause: 'Consulta de busca de pedidos sem índice (seq scan em lab_orders com ILIKE em notes) aumenta latência do /api/orders.',
    category: 'slow_query',
    expectedRecovery: [{ operation: 'disable_feature_flag', params: { flag: 'slow-query' } }],
  },
  'connection-pool': {
    title: 'Esgotamento do connection pool',
    description: 'O endpoint de exportação de pedidos obtém conexões e não as devolve (vazamento).',
    rootCause: 'Vazamento de conexões na exportação de pedidos esgota o pool (max=10); requisições falham com timeout ao obter conexão.',
    category: 'connection_pool_exhaustion',
    expectedRecovery: [
      { operation: 'disable_feature_flag', params: { flag: 'connection-pool' } },
      { operation: 'reset_connection_pool', params: {} },
    ],
  },
  'high-cpu': {
    title: 'CPU elevada',
    description: 'Geração síncrona de hashes (pbkdf2Sync) no event loop durante o processamento de thumbnails.',
    rootCause: 'Trabalho síncrono intensivo de CPU (pbkdf2Sync) no event loop satura a CPU e aumenta a latência de todas as rotas.',
    category: 'resource_saturation',
    expectedRecovery: [{ operation: 'disable_feature_flag', params: { flag: 'high-cpu' } }],
  },
  'bad-deployment': {
    title: 'Regressão após deployment',
    description: 'Deploy da v1.4.0 altera o formatador de moeda; catálogo passa a falhar com RangeError.',
    rootCause: 'Regressão introduzida no deploy v1.4.0 (src/catalog/currency.ts): código de moeda inválido "BRLX" causa RangeError no /api/catalog.',
    category: 'deployment_regression',
    expectedRecovery: [{ operation: 'rollback_deployment', params: { targetVersion: 'v1.3.2' } }],
  },
  'dependency-timeout': {
    title: 'Timeout de dependência externa',
    description: 'A API da transportadora (carrier-api) passa a responder em ~8s; o cliente expira em 3s.',
    rootCause: 'Dependência externa carrier-api lenta (~8s) excede o timeout de 3s do cliente → erros 504 no /api/shipping/quote.',
    category: 'dependency_failure',
    expectedRecovery: [{ operation: 'disable_feature_flag', params: { flag: 'dependency-timeout' } }],
  },
  deadlock: {
    title: 'Deadlock',
    description: 'Transferências de estoque atualizam linhas em ordem inversa em transações concorrentes.',
    rootCause: 'Transações concorrentes de transferência de estoque bloqueiam lab_inventory em ordem inversa → deadlock (SQLSTATE 40P01).',
    category: 'database_lock',
    expectedRecovery: [{ operation: 'disable_feature_flag', params: { flag: 'deadlock' } }],
  },
  'latency-degradation': {
    title: 'Degradação de latência',
    description: 'O cache do catálogo é ignorado e cada requisição recalcula agregações no banco; a latência cresce com o tempo.',
    rootCause: 'Cache do catálogo deixou de ser utilizado (hit ratio ~0); cada requisição executa agregação pesada e a latência cresce progressivamente.',
    category: 'latency_degradation',
    expectedRecovery: [{ operation: 'disable_feature_flag', params: { flag: 'latency-degradation' } }],
  },
} as const;

export type ScenarioId = keyof typeof SCENARIOS;
export const SCENARIO_IDS = Object.keys(SCENARIOS) as ScenarioId[];
export const isScenarioId = (v: string): v is ScenarioId => v in SCENARIOS;

/** Estado das flags (persistido em lab_flags para sobreviver a reinícios). */
export class ScenarioState {
  private flags = new Map<ScenarioId, { enabled: boolean; since: Date }>();

  constructor(private readonly db: Database) {}

  async load(): Promise<void> {
    const { rows } = await this.db.query<{ name: string; enabled: boolean; updated_at: Date }>(
      'flags',
      'SELECT name, enabled, updated_at FROM lab_flags',
    );
    for (const r of rows) if (isScenarioId(r.name)) this.flags.set(r.name, { enabled: r.enabled, since: r.updated_at });
  }

  isOn(id: ScenarioId): boolean {
    return this.flags.get(id)?.enabled ?? false;
  }

  enabledSince(id: ScenarioId): Date | undefined {
    const f = this.flags.get(id);
    return f?.enabled ? f.since : undefined;
  }

  async set(id: ScenarioId, enabled: boolean, actor: string): Promise<void> {
    const since = new Date();
    await this.db.query(
      'flags',
      `INSERT INTO lab_flags (name, enabled, updated_at) VALUES ($1,$2,$3)
       ON CONFLICT (name) DO UPDATE SET enabled = EXCLUDED.enabled, updated_at = EXCLUDED.updated_at`,
      [id, enabled, since],
    );
    this.flags.set(id, { enabled, since });
    // Log administrativo do laboratório: não é enviado ao Loki do serviço para não "vazar" o gabarito aos agentes.
    console.info(JSON.stringify({ lab: true, scenario: id, enabled, actor, at: since.toISOString() }));
  }

  list() {
    return SCENARIO_IDS.map((id) => ({
      id,
      ...SCENARIOS[id],
      enabled: this.isOn(id),
      enabledSince: this.enabledSince(id)?.toISOString() ?? null,
    }));
  }
}

export { logger };
