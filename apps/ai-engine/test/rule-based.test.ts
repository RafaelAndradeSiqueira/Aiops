import { describe, expect, it } from 'vitest';
import { detectSignals } from '../src/llm/rule-based.js';

const end = '2026-12-05T12:00:00.000Z';
const errors = (groups: object[]) => ({
  id: 'ev_err00001',
  agent: 'log_analyst',
  provider: 'loki',
  resource: 'errors:demo-api',
  data: { window: { start: '2026-12-05T11:50:00.000Z', end }, groups },
});

describe('Detectores do modo controlado', () => {
  it('ignora grupos de erro que pararam de ocorrer antes do fim da janela', () => {
    const signals = detectSignals([
      errors([
        {
          sampleMessage: 'RangeError: Invalid currency code : BRLX',
          count: 140,
          routes: ['/api/catalog'],
          firstSeen: '2026-12-05T11:50:00Z',
          lastSeen: '2026-12-05T11:52:00Z',
          previousWindowCount: 0,
        },
        {
          sampleMessage: 'deadlock detected',
          count: 38,
          routes: ['/api/inventory/transfer'],
          firstSeen: '2026-12-05T11:55:00Z',
          lastSeen: '2026-12-05T11:59:30Z',
          previousWindowCount: 0,
        },
      ]),
    ]);

    expect(signals.map((signal) => signal.category)).toEqual(['database_lock']);
  });

  it('mapeia erros HTTP por rota/status medidos no Prometheus (limiar de 0,05/s)', () => {
    const signals = detectSignals([
      {
        id: 'ev_q0000001',
        agent: 'metrics_analyst',
        provider: 'prometheus',
        resource: 'query',
        data: {
          query: 'sum by (route, status) (rate(http_requests_total{job="demo-api",status=~"4..|5.."}[5m]))',
          result: [
            { labels: { route: '/api/inventory/transfer', status: '409' }, value: 0.4 },
            { labels: { route: '/api/catalog', status: '500' }, value: 0.01 },
            { labels: { route: '/api/x', status: '404' }, value: 3 },
          ],
        },
      },
    ]);

    expect(signals).toHaveLength(1);
    expect(signals[0]!.category).toBe('database_lock');
  });

  it('não gera sinal sem dados', () => {
    expect(detectSignals([{ id: 'ev_1', agent: 'x', provider: 'p', resource: 'errors:demo-api', data: null }])).toEqual([]);
  });
});
