import { logger } from './logger.js';

/**
 * Gerador de tráfego sintético contra o próprio serviço, para que métricas e
 * logs existam continuamente (como em produção). Desative com LAB_TRAFFIC=off.
 */
export function startTraffic(baseUrl: string): () => void {
  if (process.env.LAB_TRAFFIC === 'off') return () => {};
  const routes: Array<{ method: 'GET' | 'POST'; path: () => string; weight: number }> = [
    { method: 'GET', path: () => `/api/checkout?customerId=${rand(1, 5000)}`, weight: 3 },
    { method: 'GET', path: () => `/api/orders?customerId=${rand(1, 5000)}`, weight: 3 },
    { method: 'GET', path: () => '/api/catalog', weight: 3 },
    { method: 'GET', path: () => '/api/shipping/quote', weight: 1 },
    { method: 'POST', path: () => '/api/orders/export', weight: 1 },
    { method: 'POST', path: () => `/api/inventory/transfer?direction=${Math.random() < 0.5 ? 'forward' : 'backward'}`, weight: 2 },
  ];
  const bag = routes.flatMap((r) => Array.from({ length: r.weight }, () => r));
  let inflight = 0;
  const timer = setInterval(() => {
    for (let i = 0; i < 3; i++) {
      if (inflight > 40) return;
      const r = bag[rand(0, bag.length - 1)]!;
      inflight++;
      fetch(baseUrl + r.path(), { method: r.method, signal: AbortSignal.timeout(15_000) })
        .catch(() => undefined)
        .finally(() => inflight--);
    }
  }, 500);
  timer.unref();
  logger.info({ component: 'traffic' }, 'Gerador de tráfego sintético iniciado (~6 req/s)');
  return () => clearInterval(timer);
}

function rand(min: number, max: number) {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}
