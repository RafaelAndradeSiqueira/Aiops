import type { ToolEnvelope } from '@aiops/shared-schemas';
import { MemorySaver } from '@langchain/langgraph';
import { describe, expect, it } from 'vitest';
import { buildInvestigationGraph } from '../src/graph/investigation/graph.js';
import { RuleBasedLlmClient } from '../src/llm/rule-based.js';
import { Budget } from '../src/llm/types.js';
import type { McpHub } from '../src/mcp/hub.js';
import type { EngineRepository } from '../src/persistence/ports.js';

/** Repositório em memória que registra as chamadas feitas pelos nós. */
function memoryRepo() {
  const started: Array<{ investigationId: string; agent: string; iteration: number; objective: string }> = [];
  const events: string[] = [];
  let exec = 0;
  const repo: EngineRepository = {
    agentStarted: async (input) => {
      started.push(input);
      return `exec_${++exec}`;
    },
    agentFinished: async () => {},
    saveEvidence: async () => {},
    savePlan: async () => {},
    saveHypotheses: async () => {},
    saveDiagnosis: async () => {},
    createRecoveryPlan: async () => ({ planId: 'plan_1', version: 1, planHash: 'h', serviceId: 's', environment: 'lab' }),
    updateUsage: async () => {},
    publish: async (_id, type) => {
      events.push(type);
    },
  };
  return { repo, started, events };
}

/** Hub falso: toda ferramenta de leitura responde ok, sem sinais de falha. */
function quietHub(): McpHub {
  return {
    specs: (allow: readonly string[]) => allow.map((name) => ({ name, description: name, parameters: {} })),
    has: (name: string) => !name.startsWith('recovery__'),
    call: async (name: string) => ({
      envelope: { status: 'ok', provider: 'fake', resource: name, sourceReference: `fake://${name}`, data: { result: [] } } as ToolEnvelope,
      durationMs: 1,
    }),
  } as unknown as McpHub;
}

const incident = {
  incidentId: 'inc_1',
  title: 'Erros 500',
  description: 'Clientes relatam falhas',
  severity: 'SEV2',
  environment: 'lab',
  detectedAt: new Date().toISOString(),
  service: { name: 'demo-api', environment: 'lab', telemetry: { prometheusJob: 'demo-api' }, repository: null },
  similarIncidents: [],
};

describe('Incident Investigation Graph (estado zod + nós em fábricas)', () => {
  it('distribui os investigadores via Send, acumula relatórios/evidências e respeita o limite de iterações', async () => {
    const { repo, started, events } = memoryRepo();
    const graph = buildInvestigationGraph(
      {
        llm: new RuleBasedLlmClient(),
        budget: new Budget({ maxLlmCalls: 200, maxTokens: 1_000_000 }),
        hub: quietHub(),
        repo,
        integrationIds: {},
        maxIterations: 2,
        maxToolCalls: 4,
      },
      new MemorySaver(),
    );
    const config = { configurable: { thread_id: 'inv_1' }, recursionLimit: 60 };
    const out = await graph.invoke({ investigationId: 'inv_1', incident }, config);

    // Payload do Send chegou íntegro a cada investigador (nada removido pela validação zod do estado).
    const firstRound = started.filter((s) => s.iteration === 1);
    expect(new Set(firstRound.map((s) => s.agent))).toEqual(new Set(['log_analyst', 'metrics_analyst', 'deployment_analyst', 'database_analyst']));
    expect(firstRound.every((s) => s.investigationId === 'inv_1' && s.objective.length > 0)).toBe(true);

    // Sem sinais de falha: não há diagnóstico conclusivo, então reinvestiga até o limite e encerra inconclusiva.
    expect(out.outcome).toBe('inconclusive');
    expect(out.iteration).toBe(2);
    expect(events).toContain('investigation.reinvestigate');

    // Reducers concat: um relatório por execução de agente, evidências de todas as rodadas.
    expect(out.reports).toHaveLength(started.length);
    expect(out.evidence.length).toBeGreaterThan(0);
    expect(new Set(out.evidence.map((e) => e.id)).size).toBe(out.evidence.length);

    // O estado persistido no checkpointer é o mesmo devolvido pelo invoke.
    const saved = await graph.getState(config);
    expect(saved.values.outcome).toBe('inconclusive');
    expect(saved.values.reports).toHaveLength(started.length);
  });
});
