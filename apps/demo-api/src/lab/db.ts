import pg from 'pg';
import { logger } from './logger.js';
import { dbErrors, dbPoolConnections, dbPoolMax, dbQueryDuration } from './metrics.js';

const POOL_MAX = Number(process.env.LAB_DB_POOL_MAX ?? 10);
const guardedClients = new WeakSet<pg.PoolClient>();

export interface DatabaseOptions {
  /** Pool administrativo (flags, deployments, recuperação) separado do pool da aplicação. */
  admin?: boolean;
}

/**
 * Gerencia o pool de conexões do serviço. O pool pode ser recriado pela operação
 * de recuperação `reset_connection_pool` (conexões vazadas são descartadas).
 */
export class Database {
  private pool: pg.Pool;
  private generation = 0;

  private readonly max: number;

  constructor(
    private readonly connectionString: string,
    private readonly opts: DatabaseOptions = {},
  ) {
    this.max = opts.admin ? 2 : POOL_MAX;
    this.pool = this.createPool();
    if (!opts.admin) setInterval(() => this.reportPoolMetrics(), 1000).unref();
  }

  private createPool(): pg.Pool {
    this.generation += 1;
    const pool = new pg.Pool({
      connectionString: this.connectionString,
      max: this.max,
      connectionTimeoutMillis: 2000,
      idleTimeoutMillis: 10_000,
      application_name: this.opts.admin ? 'demo-api-admin' : `demo-api-gen${this.generation}`,
    });
    pool.on('error', (err) => logger.error({ err, component: 'db-pool' }, 'Erro em conexão ociosa do pool'));
    if (!this.opts.admin) dbPoolMax.set(this.max);
    return pool;
  }

  get poolGeneration(): number {
    return this.generation;
  }

  stats() {
    return {
      max: this.max,
      total: this.pool.totalCount,
      idle: this.pool.idleCount,
      waiting: this.pool.waitingCount,
      inUse: this.pool.totalCount - this.pool.idleCount,
    };
  }

  private reportPoolMetrics() {
    const s = this.stats();
    dbPoolConnections.set({ state: 'total' }, s.total);
    dbPoolConnections.set({ state: 'idle' }, s.idle);
    dbPoolConnections.set({ state: 'in_use' }, s.inUse);
    dbPoolConnections.set({ state: 'waiting' }, s.waiting);
  }

  async query<T extends pg.QueryResultRow = pg.QueryResultRow>(name: string, text: string, params: unknown[] = []): Promise<pg.QueryResult<T>> {
    const end = dbQueryDuration.startTimer({ query: name });
    try {
      return await this.pool.query<T>(text, params);
    } catch (err) {
      dbErrors.inc({ code: (err as { code?: string }).code ?? classify(err) });
      throw err;
    } finally {
      end();
    }
  }

  /** Obtém um cliente dedicado (para transações ou para simular vazamento). */
  async connect(): Promise<pg.PoolClient> {
    try {
      const client = await this.pool.connect();
      // Clientes retirados do pool (em uso ou vazados pelo cenário connection-pool) não são cobertos
      // pelo handler do pool: um erro assíncrono (ex.: 57P01 quando o Postgres reinicia) sem listener
      // derrubaria o processo. O cliente é reutilizado pelo pool, então o listener é anexado uma vez.
      if (!guardedClients.has(client)) {
        guardedClients.add(client);
        client.on('error', (err) => {
          dbErrors.inc({ code: (err as { code?: string }).code ?? 'CLIENT_ERROR' });
          logger.error({ err, component: 'db-client' }, 'Erro assíncrono em conexão retirada do pool');
        });
      }
      return client;
    } catch (err) {
      dbErrors.inc({ code: classify(err) });
      throw err;
    }
  }

  /** Recria o pool: encerra o pool antigo (inclusive conexões vazadas) e cria um novo. */
  async resetPool(): Promise<{ previous: ReturnType<Database['stats']>; generation: number }> {
    const previous = this.stats();
    const old = this.pool;
    this.pool = this.createPool();
    void old.end().catch((err) => logger.warn({ err }, 'Falha ao encerrar pool antigo'));
    return { previous, generation: this.generation };
  }
}

function classify(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  if (msg.includes('timeout exceeded when trying to connect')) return 'POOL_TIMEOUT';
  return 'UNKNOWN';
}

/** Cria tabelas do laboratório e dados iniciais (idempotente). */
export async function migrateLab(db: Database): Promise<void> {
  await db.query(
    'migrate',
    `
    CREATE TABLE IF NOT EXISTS lab_orders (
      id BIGSERIAL PRIMARY KEY,
      customer_id INT NOT NULL,
      status TEXT NOT NULL,
      amount NUMERIC(10,2) NOT NULL,
      notes TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS lab_orders_customer_idx ON lab_orders(customer_id);
    CREATE TABLE IF NOT EXISTS lab_products (
      id SERIAL PRIMARY KEY,
      sku TEXT UNIQUE NOT NULL,
      name TEXT NOT NULL,
      price NUMERIC(10,2),
      currency TEXT NOT NULL DEFAULT 'BRL'
    );
    CREATE TABLE IF NOT EXISTS lab_inventory (
      id INT PRIMARY KEY,
      sku TEXT NOT NULL,
      quantity INT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS lab_flags (
      name TEXT PRIMARY KEY,
      enabled BOOLEAN NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS lab_deployments (
      id SERIAL PRIMARY KEY,
      version TEXT UNIQUE NOT NULL,
      commit_sha TEXT NOT NULL,
      author TEXT NOT NULL,
      description TEXT NOT NULL,
      changed_files JSONB NOT NULL DEFAULT '[]',
      deployed_at TIMESTAMPTZ NOT NULL,
      status TEXT NOT NULL DEFAULT 'succeeded',
      active BOOLEAN NOT NULL DEFAULT false,
      kind TEXT NOT NULL DEFAULT 'deploy'
    );
  `,
  );

  const { rows } = await db.query<{ n: string }>('seed-check', 'SELECT count(*)::text AS n FROM lab_orders');
  if (Number(rows[0]?.n ?? 0) === 0) {
    logger.info('Populando tabelas do laboratório (execução única)');
    await db.query(
      'seed',
      `INSERT INTO lab_orders (customer_id, status, amount, notes, created_at)
       SELECT (random()*5000)::int, (ARRAY['paid','pending','shipped','cancelled'])[1+(random()*3)::int],
              (random()*500)::numeric(10,2), md5(random()::text) || ' ' || md5(random()::text),
              now() - (random() * interval '180 days')
       FROM generate_series(1, 300000)`,
    );
    await db.query(
      'seed',
      `INSERT INTO lab_products (sku, name, price, currency)
       SELECT 'SKU-' || g, 'Produto ' || g, CASE WHEN g = 13 THEN NULL ELSE (10 + g)::numeric END, 'BRL'
       FROM generate_series(1, 50) g ON CONFLICT DO NOTHING`,
    );
    await db.query('seed', `INSERT INTO lab_inventory (id, sku, quantity) VALUES (1,'SKU-1',1000),(2,'SKU-2',1000) ON CONFLICT DO NOTHING`);
    await db.query('analyze', 'ANALYZE lab_orders');
  }

  const deployments = await db.query<{ n: string }>('seed-check', 'SELECT count(*)::text AS n FROM lab_deployments');
  if (Number(deployments.rows[0]?.n ?? 0) === 0) {
    await db.query(
      'seed',
      `INSERT INTO lab_deployments (version, commit_sha, author, description, changed_files, deployed_at, active) VALUES
       ('v1.3.0','a1c9e0f','marina.dev','Novo endpoint de exportação de pedidos','["src/orders/export.ts","src/orders/orders.controller.ts"]', now() - interval '10 days', false),
       ('v1.3.1','b72d4aa','joao.ops','Ajuste de timeout do carrier client para 3s','["src/shipping/carrier.client.ts"]', now() - interval '3 days', false),
       ('v1.3.2','c0ffee1','ana.backend','Refatoração do cache do catálogo','["src/catalog/catalog.cache.ts","src/catalog/catalog.service.ts"]', now() - interval '26 hours', true)`,
    );
  }
}
