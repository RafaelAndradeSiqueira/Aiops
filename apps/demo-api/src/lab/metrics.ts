import client from 'prom-client';

export const registry = new client.Registry();
client.collectDefaultMetrics({ register: registry, eventLoopMonitoringPrecision: 20 });

export const httpRequests = new client.Counter({
  name: 'http_requests_total',
  help: 'Total de requisições HTTP',
  labelNames: ['method', 'route', 'status'] as const,
  registers: [registry],
});

export const httpDuration = new client.Histogram({
  name: 'http_request_duration_seconds',
  help: 'Latência das requisições HTTP',
  labelNames: ['method', 'route', 'status'] as const,
  buckets: [0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2, 3, 5, 10],
  registers: [registry],
});

export const dbPoolConnections = new client.Gauge({
  name: 'db_pool_connections',
  help: 'Conexões do pool do Postgres por estado',
  labelNames: ['state'] as const,
  registers: [registry],
});

export const dbPoolMax = new client.Gauge({
  name: 'db_pool_max_connections',
  help: 'Tamanho máximo do pool',
  registers: [registry],
});

export const dbQueryDuration = new client.Histogram({
  name: 'db_query_duration_seconds',
  help: 'Duração das consultas ao banco',
  labelNames: ['query'] as const,
  buckets: [0.005, 0.01, 0.05, 0.1, 0.25, 0.5, 1, 2, 5],
  registers: [registry],
});

export const dbErrors = new client.Counter({
  name: 'db_errors_total',
  help: 'Erros de banco por código',
  labelNames: ['code'] as const,
  registers: [registry],
});

export const dependencyDuration = new client.Histogram({
  name: 'dependency_request_duration_seconds',
  help: 'Latência de dependências externas',
  labelNames: ['dependency', 'outcome'] as const,
  buckets: [0.05, 0.1, 0.25, 0.5, 1, 2, 3, 5, 10],
  registers: [registry],
});

export const cacheRequests = new client.Counter({
  name: 'cache_requests_total',
  help: 'Requisições ao cache do catálogo',
  labelNames: ['result'] as const,
  registers: [registry],
});

export const appInfo = new client.Gauge({
  name: 'app_build_info',
  help: 'Versão implantada do serviço (valor 1 para a versão ativa)',
  labelNames: ['version', 'commit'] as const,
  registers: [registry],
});
