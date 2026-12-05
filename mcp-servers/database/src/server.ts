import { defineTool, McpServer, NotConfiguredError, z } from '@aiops/mcp-common';
import pg from 'pg';

/**
 * Database MCP — SOMENTE LEITURA.
 * Usa um role com pg_monitor e default_transaction_read_only=on; além disso, cada
 * consulta roda em transação READ ONLY com statement_timeout. Nenhuma ferramenta
 * aceita SQL vindo do LLM: todas as consultas são fixas e parametrizadas.
 */
export class ReadOnlyPostgres {
  private pool: pg.Pool;
  readonly reference: string;

  constructor(connectionString: string) {
    this.pool = new pg.Pool({ connectionString, max: 2, connectionTimeoutMillis: 3000, application_name: 'aiops-mcp-database' });
    const u = new URL(connectionString);
    this.reference = `postgres://${u.hostname}:${u.port || 5432}${u.pathname}`;
  }

  async query<T extends pg.QueryResultRow>(sql: string, params: unknown[] = []): Promise<T[]> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN READ ONLY');
      await client.query("SET LOCAL statement_timeout = '5s'");
      const res = await client.query<T>(sql, params);
      await client.query('COMMIT');
      return res.rows;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  close() {
    return this.pool.end();
  }
}

export function createDatabaseServer(env: NodeJS.ProcessEnv = process.env, db?: ReadOnlyPostgres): McpServer {
  const server = new McpServer({ name: 'aiops-database', version: '0.1.0' });
  let instance = db;
  const get = () => {
    if (instance) return instance;
    if (!env.DATABASE_READONLY_URL) throw new NotConfiguredError('Integração Postgres não configurada (DATABASE_READONLY_URL ausente)');
    instance = new ReadOnlyPostgres(env.DATABASE_READONLY_URL);
    return instance;
  };
  const now = () => new Date().toISOString();

  defineTool(server, 'database', 'postgres', {
    name: 'get_connection_stats',
    title: 'Estatísticas de conexões',
    description:
      'Conexões ativas no banco agrupadas por aplicação e estado, conexões aguardando lock, transações ociosas e limite max_connections. Útil para diagnosticar esgotamento de connection pool.',
    input: {},
    handler: async () => {
      const d = get();
      const [byApp, settings, longIdle] = await Promise.all([
        d.query(
          `SELECT coalesce(nullif(application_name,''),'(sem nome)') AS application, coalesce(state,'unknown') AS state,
                  count(*)::int AS connections,
                  count(*) FILTER (WHERE wait_event_type = 'Lock')::int AS waiting_on_lock,
                  max(extract(epoch FROM now() - state_change))::int AS max_seconds_in_state
             FROM pg_stat_activity WHERE datname = current_database() AND backend_type = 'client backend'
            GROUP BY 1,2 ORDER BY connections DESC`,
        ),
        d.query(`SELECT current_setting('max_connections')::int AS max_connections, (SELECT count(*)::int FROM pg_stat_activity) AS total_connections`),
        d.query(
          `SELECT application_name AS application, state, extract(epoch FROM now() - state_change)::int AS seconds_in_state, left(query, 160) AS last_query
             FROM pg_stat_activity
            WHERE datname = current_database() AND state IN ('idle in transaction','idle') AND backend_type = 'client backend'
              AND now() - state_change > interval '10 seconds'
            ORDER BY state_change ASC LIMIT 15`,
        ),
      ]);
      return {
        provider: 'postgres',
        resource: 'pg_stat_activity',
        sourceReference: `${d.reference}#pg_stat_activity@${now()}`,
        data: { byApplication: byApp, server: settings[0], longLivedConnections: longIdle },
      };
    },
  });

  defineTool(server, 'database', 'postgres', {
    name: 'get_slow_queries',
    title: 'Consultas lentas',
    description: 'Consultas com maior tempo médio (pg_stat_statements) e consultas em execução há mais tempo (pg_stat_activity).',
    input: { limit: z.number().int().min(1).max(20).default(8), minMeanMs: z.number().min(0).max(600000).default(50) },
    handler: async ({ limit, minMeanMs }) => {
      const d = get();
      let statements: unknown[] = [];
      let statementsNote: string | undefined;
      try {
        statements = await d.query(
          `SELECT left(query, 300) AS query, calls::int, round(mean_exec_time::numeric, 1)::float AS mean_ms,
                  round(max_exec_time::numeric, 1)::float AS max_ms, round(total_exec_time::numeric, 0)::float AS total_ms, rows::bigint AS rows
             FROM pg_stat_statements s JOIN pg_database db ON db.oid = s.dbid
            WHERE db.datname = current_database() AND mean_exec_time >= $1 AND query NOT ILIKE '%pg_stat%'
            ORDER BY mean_exec_time DESC LIMIT $2`,
          [minMeanMs, limit],
        );
      } catch (err) {
        statementsNote = `pg_stat_statements indisponível: ${(err as Error).message}`;
      }
      const running = await d.query(
        `SELECT pid, application_name AS application, state, wait_event_type, extract(epoch FROM now() - query_start)::float AS running_seconds, left(query, 300) AS query
           FROM pg_stat_activity
          WHERE datname = current_database() AND state = 'active' AND pid <> pg_backend_pid() AND now() - query_start > interval '200 milliseconds'
          ORDER BY query_start ASC LIMIT $1`,
        [limit],
      );
      return {
        provider: 'postgres',
        resource: 'pg_stat_statements',
        sourceReference: `${d.reference}#pg_stat_statements@${now()}`,
        data: { topByMeanTime: statements, statementsNote, currentlyRunning: running },
      };
    },
  });

  defineTool(server, 'database', 'postgres', {
    name: 'get_database_metrics',
    title: 'Métricas do banco',
    description:
      'Contadores de pg_stat_database (commits, rollbacks, deadlocks, cache hit ratio, arquivos temporários) e tamanho do banco. Contadores são cumulativos desde stats_reset.',
    input: {},
    handler: async () => {
      const d = get();
      const rows = await d.query(
        `SELECT xact_commit::bigint AS commits, xact_rollback::bigint AS rollbacks, deadlocks::bigint, conflicts::bigint,
                temp_files::bigint, temp_bytes::bigint,
                round(100.0 * blks_hit / nullif(blks_hit + blks_read, 0), 2)::float AS cache_hit_pct,
                numbackends::int AS backends, stats_reset, pg_database_size(current_database())::bigint AS size_bytes
           FROM pg_stat_database WHERE datname = current_database()`,
      );
      return {
        provider: 'postgres',
        resource: 'pg_stat_database',
        sourceReference: `${d.reference}#pg_stat_database@${now()}`,
        data: { sampledAt: now(), ...rows[0] },
      };
    },
  });

  defineTool(server, 'database', 'postgres', {
    name: 'get_database_locks',
    title: 'Locks e bloqueios',
    description: 'Pares de sessões bloqueadas/bloqueadoras (pg_blocking_pids), locks não concedidos agrupados por tipo/relação, e total de deadlocks.',
    input: {},
    handler: async () => {
      const d = get();
      const [blocking, ungranted, deadlocks] = await Promise.all([
        d.query(
          `SELECT a.pid AS blocked_pid, a.application_name AS blocked_app, left(a.query, 200) AS blocked_query,
                  extract(epoch FROM now() - a.query_start)::float AS blocked_seconds,
                  b.pid AS blocking_pid, b.application_name AS blocking_app, b.state AS blocking_state, left(b.query, 200) AS blocking_query
             FROM pg_stat_activity a
             JOIN LATERAL unnest(pg_blocking_pids(a.pid)) AS bp(pid) ON true
             JOIN pg_stat_activity b ON b.pid = bp.pid
            WHERE a.datname = current_database() LIMIT 20`,
        ),
        d.query(
          `SELECT l.locktype, l.mode, coalesce(c.relname, '-') AS relation, count(*)::int AS waiting
             FROM pg_locks l LEFT JOIN pg_class c ON c.oid = l.relation
            WHERE NOT l.granted GROUP BY 1,2,3 ORDER BY waiting DESC LIMIT 20`,
        ),
        d.query(`SELECT deadlocks::bigint AS deadlocks_total, stats_reset FROM pg_stat_database WHERE datname = current_database()`),
      ]);
      return {
        provider: 'postgres',
        resource: 'pg_locks',
        sourceReference: `${d.reference}#pg_locks@${now()}`,
        data: { sampledAt: now(), blockingPairs: blocking, ungrantedLocks: ungranted, ...deadlocks[0] },
      };
    },
  });

  return server;
}
