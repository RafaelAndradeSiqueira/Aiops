import { llmEnvSchema } from '@aiops/config';
import type { ChatOpenAI } from '@langchain/openai';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { buildModelConfig, OpenRouterLlmClient } from '../src/llm/openrouter.js';
import { Budget, withBudget, type LlmClient } from '../src/llm/types.js';

const FAKE_KEY = 'sk-or-teste-local-0000';

const envFor = (over: Record<string, string> = {}) =>
  llmEnvSchema.parse({
    LLM_MODE: 'openrouter',
    OPENROUTER_API_KEY: FAKE_KEY,
    OPENROUTER_MODEL: 'anthropic/claude-sonnet-4.5',
    ...over,
  });

const chatModelOf = (client: OpenRouterLlmClient) => (client as unknown as { chatModel: ChatOpenAI }).chatModel;

const askStructured = (client: OpenRouterLlmClient) =>
  client
    .structured(
      [
        { role: 'system', content: 'sistema' },
        { role: 'user', content: 'usuário' },
      ],
      z.object({ ok: z.boolean() }),
      'teste',
      { agent: 'supervisor', purpose: 'structured' },
    )
    .then(
      () => {
        throw new Error('esperava falha na saída estruturada');
      },
      (structuredError: Error & { usage?: unknown }) => structuredError,
    );

describe('buildModelConfig', () => {
  it('monta modelo principal + fallbacks (sem duplicatas) e roteamento de provedor', () => {
    const modelConfig = buildModelConfig(
      envFor({ OPENROUTER_FALLBACK_MODELS: ' openai/gpt-4.1-mini, anthropic/claude-sonnet-4.5 ,,google/gemini-2.5-flash', OPENROUTER_PROVIDER_SORT: 'price' }),
    );

    expect(modelConfig.models).toEqual(['anthropic/claude-sonnet-4.5', 'openai/gpt-4.1-mini', 'google/gemini-2.5-flash']);
    expect(modelConfig.provider).toEqual({ sort: { by: 'price', partition: 'none' } });
    expect(modelConfig.structuredStrategy).toBe('provider');
    expect(modelConfig.temperature).toBe(0);
  });

  it('falha explicitamente sem OPENROUTER_API_KEY', () => {
    expect(() => buildModelConfig(envFor({ OPENROUTER_API_KEY: '' }))).toThrow(/OPENROUTER_API_KEY/);
  });
});

describe('OpenRouterLlmClient', () => {
  it('configura o ChatOpenAI para a OpenRouter com models/provider no corpo da requisição', () => {
    const client = new OpenRouterLlmClient(
      buildModelConfig(envFor({ OPENROUTER_FALLBACK_MODELS: 'openai/gpt-4.1-mini', OPENROUTER_HTTP_REFERER: 'http://localhost:5173' })),
    );
    const llm = chatModelOf(client);
    const params = llm.invocationParams({}) as unknown as Record<string, unknown>;

    expect(params.model).toBe('anthropic/claude-sonnet-4.5');
    expect(params.models).toEqual(['anthropic/claude-sonnet-4.5', 'openai/gpt-4.1-mini']);
    expect(params.provider).toEqual({ sort: { by: 'throughput', partition: 'none' } });
    const clientConfig = (llm as unknown as { clientConfig: { baseURL: string; defaultHeaders: Record<string, string> } }).clientConfig;

    expect(clientConfig.baseURL).toBe('https://openrouter.ai/api/v1');
    expect(clientConfig.defaultHeaders).toEqual({ 'HTTP-Referer': 'http://localhost:5173', 'X-Title': 'AIOps Commander' });
  });

  it('structured falha com erro controlado em falha de rede, sem vazar a chave', async () => {
    const client = new OpenRouterLlmClient({ ...buildModelConfig(envFor()), baseURL: 'http://127.0.0.1:9/api/v1', maxRetries: 0, timeoutMs: 3000 });
    const structuredError = await askStructured(client);

    expect(structuredError.message).toMatch(/Saída estruturada inválida/);
    expect(structuredError.message).not.toContain(FAKE_KEY);
    expect(structuredError.usage).toEqual({ inputTokens: 0, outputTokens: 0 });
  });

  it.each(['provider', 'tool'] as const)('contabiliza os tokens de uma resposta rejeitada e faz uma única requisição (estratégia %s)', async (strategy) => {
    let requests = 0;
    const server = createServer((request, response) => {
      request.resume();
      request.on('end', () => {
        requests++;
        response.setHeader('content-type', 'application/json');
        response.end(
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

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

    try {
      const port = (server.address() as AddressInfo).port;
      const client = new OpenRouterLlmClient({
        ...buildModelConfig(envFor()),
        baseURL: `http://127.0.0.1:${port}/v1`,
        maxRetries: 0,
        structuredStrategy: strategy,
      });
      const structuredError = await askStructured(client);

      expect(structuredError.message).toMatch(/Saída estruturada inválida/);
      expect(structuredError.usage).toEqual({ inputTokens: 100, outputTokens: 20 });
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
