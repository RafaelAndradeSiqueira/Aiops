import { logger } from './logger.js';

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
  const bag = routes.flatMap((route) => Array.from({ length: route.weight }, () => route));
  let inflight = 0;
  const timer = setInterval(() => {
    for (let i = 0; i < 3; i++) {
      if (inflight > 40) return;
      const route = bag[rand(0, bag.length - 1)]!;

      inflight++;
      fetch(baseUrl + route.path(), { method: route.method, signal: AbortSignal.timeout(15_000) })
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
