import { pbkdf2Sync } from 'node:crypto';
import type { Database } from '../lab/db.js';
import { BAD_VERSION, type Deployments } from '../lab/deployments.js';
import { logger } from '../lab/logger.js';
import { cacheRequests, dependencyDuration } from '../lab/metrics.js';
import type { ScenarioState } from '../lab/scenarios.js';

export class HttpError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

interface Product {
  id: number;
  sku: string;
  name: string;
  price: string | null;
  currency: string;
}

/**
 * Lógica de negócio do serviço de demonstração. Cada cenário altera um caminho
 * real de código: os sinais (erros, latência, conexões, CPU, locks) são produzidos
 * de fato e capturados por Prometheus, Loki e Postgres.
 */
export class ShopService {
  private catalogCache: { at: number; data: unknown } | null = null;
  private leaked: Array<{ release: (destroy?: boolean | Error) => void }> = [];
  private cpuTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly db: Database,
    private readonly flags: ScenarioState,
    private readonly deployments: Deployments,
  ) {}

  /** Loop de CPU (cenário high-cpu): hashing síncrono no event loop. */
  syncCpuWorker(): void {
    const on = this.flags.isOn('high-cpu');
    if (on && !this.cpuTimer) {
      this.cpuTimer = setInterval(() => {
        const started = Date.now();
        while (Date.now() - started < 350) pbkdf2Sync('thumbnail', 'salt', 20_000, 64, 'sha512');
      }, 400);
      logger.info({ component: 'thumbnail-worker' }, 'Thumbnail worker iniciado em modo síncrono');
    } else if (!on && this.cpuTimer) {
      clearInterval(this.cpuTimer);
      this.cpuTimer = null;
      logger.info({ component: 'thumbnail-worker' }, 'Thumbnail worker parado');
    }
  }

  async checkout(customerId: number) {
    const skus = this.flags.isOn('http-500') ? ['SKU-2', 'SKU-13'] : ['SKU-2', 'SKU-7'];
    const { rows } = await this.db.query<Product>('products_by_sku', 'SELECT * FROM lab_products WHERE sku = ANY($1)', [skus]);
    const total = rows.reduce((sum, p) => sum + this.priceOf(p), 0);
    return { customerId, items: rows.length, total };
  }

  private priceOf(p: Product): number {
    // Bug latente: assume que todo produto tem preço. SKU-13 não tem.
    const price = (p.price === null ? undefined : { value: Number(p.price) }) as { value: number } | undefined;
    return (price as { value: number }).value;
  }

  async listOrders(customerId: number, search?: string) {
    if (this.flags.isOn('slow-query')) {
      const term = search ?? 'a1';
      const { rows } = await this.db.query(
        'orders_search',
        `SELECT o.id, o.status, o.amount, o.created_at
           FROM lab_orders o
          WHERE o.notes ILIKE '%' || $1 || '%' OR o.customer_id = $2
          ORDER BY md5(o.notes || o.id::text)
          LIMIT 20`,
        [term, customerId],
      );
      return rows;
    }
    const { rows } = await this.db.query(
      'orders_by_customer',
      'SELECT id, status, amount, created_at FROM lab_orders WHERE customer_id = $1 ORDER BY created_at DESC LIMIT 20',
      [customerId],
    );
    return rows;
  }

  async exportOrders() {
    const client = await this.db.connect();
    const { rows } = await client.query('SELECT count(*)::int AS n FROM lab_orders WHERE status = $1', ['paid']);
    if (this.flags.isOn('connection-pool')) {
      // Vazamento: em caso de "exportação em streaming" a conexão nunca é devolvida.
      this.leaked.push(client);
    } else {
      client.release();
    }
    return { exported: rows[0]?.n ?? 0 };
  }

  /**
   * Usado por reset_connection_pool. As conexões vazadas continuam retiradas do pool antigo,
   * e `pool.end()` não encerra clientes retirados: é preciso destruí-las explicitamente
   * (`release(true)` fecha a conexão no Postgres), senão ficam ociosas indefinidamente.
   */
  destroyLeakedConnections(): number {
    const n = this.leaked.length;
    for (const client of this.leaked) {
      try {
        client.release(true);
      } catch {
        // cliente já encerrado (ex.: conexão terminada pelo servidor)
      }
    }
    this.leaked = [];
    return n;
  }

  async catalog() {
    if (this.deployments.version === BAD_VERSION.version) {
      // Regressão do v1.4.0: código de moeda inválido.
      const formatter = new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRLX' });
      return { formatted: formatter.format(10) };
    }
    const bypassCache = this.flags.isOn('latency-degradation');
    if (!bypassCache && this.catalogCache && Date.now() - this.catalogCache.at < 30_000) {
      cacheRequests.inc({ result: 'hit' });
      return this.catalogCache.data;
    }
    cacheRequests.inc({ result: 'miss' });
    const since = this.flags.enabledSince('latency-degradation');
    // Degradação progressiva: a janela agregada cresce com o tempo desde a ativação.
    const rowsToScan = bypassCache && since ? Math.min(20_000 + (Date.now() - since.getTime()) * 40, 300_000) : 20_000;
    const { rows } = await this.db.query(
      'catalog_aggregate',
      `SELECT status, count(*)::int AS orders, sum(amount)::float AS revenue
         FROM (SELECT status, amount FROM lab_orders ORDER BY id DESC LIMIT $1) t
        GROUP BY status`,
      [Math.floor(rowsToScan)],
    );
    const data = { categories: rows, currency: 'BRL' };
    this.catalogCache = { at: Date.now(), data };
    return data;
  }

  async shippingQuote(carrierBaseUrl: string) {
    const started = process.hrtime.bigint();
    const ctrl = new AbortController();
    const timeout = setTimeout(() => ctrl.abort(), 3000);
    try {
      const res = await fetch(`${carrierBaseUrl}/deps/carrier-api/quote`, { signal: ctrl.signal });
      const body = (await res.json()) as { price: number };
      dependencyDuration.observe({ dependency: 'carrier-api', outcome: 'success' }, elapsed(started));
      return { carrier: 'carrier-api', price: body.price };
    } catch (err) {
      const aborted = (err as Error).name === 'AbortError';
      dependencyDuration.observe({ dependency: 'carrier-api', outcome: aborted ? 'timeout' : 'error' }, elapsed(started));
      if (aborted) throw new HttpError(504, 'Carrier API timeout after 3000ms');
      throw err;
    } finally {
      clearTimeout(timeout);
    }
  }

  /** Dependência "externa" simulada localmente (não toca infraestrutura de terceiros). */
  async carrierApi(): Promise<{ price: number }> {
    const delay = this.flags.isOn('dependency-timeout') ? 8000 : 40 + Math.random() * 60;
    await new Promise((r) => setTimeout(r, delay));
    return { price: 19.9 };
  }

  async transferStock(direction: 'forward' | 'backward') {
    if (this.flags.isOn('deadlock')) {
      // O job de rebalanceamento de estoque roda em paralelo, travando as linhas na ordem inversa.
      const [main] = await Promise.allSettled([this.runTransfer(direction), this.runTransfer(direction === 'forward' ? 'backward' : 'forward')]);
      if (main.status === 'rejected') throw main.reason;
      return main.value;
    }
    return this.runTransfer(direction);
  }

  private async runTransfer(direction: 'forward' | 'backward') {
    const client = await this.db.connect();
    const [first, second] = direction === 'forward' ? [1, 2] : [2, 1];
    const ordered = !this.flags.isOn('deadlock');
    const ids = ordered ? [1, 2] : [first, second];
    try {
      await client.query('BEGIN');
      await client.query('UPDATE lab_inventory SET quantity = quantity - 1 WHERE id = $1', [ids[0]]);
      if (!ordered) await new Promise((r) => setTimeout(r, 150));
      await client.query('UPDATE lab_inventory SET quantity = quantity + 1 WHERE id = $1', [ids[1]]);
      await client.query('COMMIT');
      return { transferred: true };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }
}

function elapsed(start: bigint): number {
  return Number(process.hrtime.bigint() - start) / 1e9;
}
