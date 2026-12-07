import { llmEnvSchema } from '@aiops/config';
import type { ChatOpenAI } from '@langchain/openai';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { buildModelConfig } from '../src/config.js';
import { OpenRouterService } from '../src/services/openRouterService.js';
import { Budget, withBudget, type LlmClient } from '../src/llm/types.js';

// Chave fictícia usada só neste teste; nenhuma requisição sai da máquina.
const FAKE_KEY = 'sk-or-teste-local-0000';

const env = (over: Record<string, string> = {}) =>
  llmEnvSchema.parse({
    LLM_MODE: 'openrouter',
    OPENROUTER_API_KEY: FAKE_KEY,
    OPENROUTER_MODEL: 'anthropic/claude-sonnet-4.5',
    ...over,
  });

const inner = (s: OpenRouterService) => (s as unknown as { llmClient: ChatOpenAI }).llmClient;

describe('buildModelConfig', () => {
  it('monta modelo principal + fallbacks (sem duplicatas) e roteamento de provedor', () => {
    const cfg = buildModelConfig(
      env({ OPENROUTER_FALLBACK_MODELS: ' openai/gpt-4.1-mini, anthropic/claude-sonnet-4.5 ,,google/gemini-2.5-flash', OPENROUTER_PROVIDER_SORT: 'price' }),
    );
    expect(cfg.models).toEqual(['anthropic/claude-sonnet-4.5', 'openai/gpt-4.1-mini', 'google/gemini-2.5-flash']);
    expect(cfg.provider).toEqual({ sort: { by: 'price', partition: 'none' } });
    expect(cfg.structuredStrategy).toBe('provider');
    expect(cfg.temperature).toBe(0);
  });

  it('falha explicitamente sem OPENROUTER_API_KEY', () => {
    expect(() => buildModelConfig(env({ OPENROUTER_API_KEY: '' }))).toThrow(/OPENROUTER_API_KEY/);
  });
});

describe('OpenRouterService', () => {
  it('configura o ChatOpenAI para a OpenRouter com models/provider no corpo da requisição', () => {
    const service = new OpenRouterService(
      buildModelConfig(env({ OPENROUTER_FALLBACK_MODELS: 'openai/gpt-4.1-mini', OPENROUTER_HTTP_REFERER: 'http://localhost:5173' })),
    );
    const llm = inner(service);
    const params = llm.invocationParams({}) as unknown as Record<string, unknown>;
    expect(params.model).toBe('anthropic/claude-sonnet-4.5');
    expect(params.models).toEqual(['anthropic/claude-sonnet-4.5', 'openai/gpt-4.1-mini']);
    expect(params.provider).toEqual({ sort: { by: 'throughput', partition: 'none' } });
    const client = (llm as unknown as { clientConfig: { baseURL: string; defaultHeaders: Record<string, string> } }).clientConfig;
    expect(client.baseURL).toBe('https://openrouter.ai/api/v1');
    expect(client.defaultHeaders).toEqual({ 'HTTP-Referer': 'http://localhost:5173', 'X-Title': 'AIOps Commander' });
  });

  it('generateStructured devolve {success:false} em falha de rede, sem lançar nem vazar a chave', async () => {
    // Porta local fechada: a conexão é recusada imediatamente.
    const service = new OpenRouterService({ ...buildModelConfig(env()), baseURL: 'http://127.0.0.1:9/api/v1', maxRetries: 0, timeoutMs: 3000 });
    const result = await service.generateStructured('sistema', 'usuário', z.object({ ok: z.boolean() }));
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error).not.toContain(FAKE_KEY);
    expect(result.usage).toEqual({ inputTokens: 0, outputTokens: 0 });
  });

  it.each(['provider', 'tool'] as const)('contabiliza os tokens de uma resposta rejeitada e faz uma única requisição (estratégia %s)', async (strategy) => {
    let requests = 0;
    // Servidor local no formato da API de chat: responde conteúdo fora do schema, com uso informado.
    const server = createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        requests++;
        res.setHeader('content-type', 'application/json');
        res.end(
          JSON.stringify({
            id: 'x',
            object: 'chat.completion',
            created: 0,
            model: 'fake',
            choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: '{"ok":"isto não é boolean"}' } }],
            usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
          }),
        );
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    try {
      const port = (server.address() as AddressInfo).port;
      const service = new OpenRouterService({
        ...buildModelConfig(env()),
        baseURL: `http://127.0.0.1:${port}/v1`,
        maxRetries: 0,
        structuredStrategy: strategy,
      });
      const result = await service.generateStructured('sistema', 'usuário', z.object({ ok: z.boolean() }));
      expect(result.success).toBe(false);
      expect(result.usage).toEqual({ inputTokens: 100, outputTokens: 20 });
      expect(requests).toBe(1);
    } finally {
      server.close();
    }
  });
});

describe('withBudget', () => {
  it('registra no orçamento os tokens de uma chamada estruturada que falhou', async () => {
    const budget = new Budget({ maxLlmCalls: 5, maxTokens: 10_000 });
    const failing: LlmClient = {
      mode: 'openrouter',
      model: 'fake',
      chat: async () => {
        throw new Error('não usado');
      },
      structured: async () => {
        throw Object.assign(new Error('Saída estruturada inválida'), { usage: { inputTokens: 300, outputTokens: 40 } });
      },
    };
    await expect(withBudget(failing, budget).structured([], z.object({}), 'x', { agent: 'supervisor', purpose: 'structured' })).rejects.toThrow(/inválida/);
    expect(budget.llmCalls).toBe(1);
    expect(budget.totalTokens).toBe(340);
  });
});
