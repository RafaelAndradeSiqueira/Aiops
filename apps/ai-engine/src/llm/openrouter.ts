import { configureLangSmith, type LlmEnv } from '@aiops/config';
import type { ChatGeneration, LLMResult } from '@langchain/core/outputs';
import { ChatOpenAI } from '@langchain/openai';
import {
  AIMessage,
  createAgent,
  HumanMessage,
  providerStrategy,
  SystemMessage,
  ToolMessage,
  toolStrategy,
  type BaseMessage,
  type TypedToolStrategy,
} from 'langchain';
import type { z } from 'zod';
import { RuleBasedLlmClient } from './rule-based.js';
import type { CallContext, ChatMessage, LlmClient, ToolSpec, Usage } from './types.js';

export interface ModelConfig {
  apiKey: string;
  baseURL: string;
  httpReferer: string;
  xTitle: string;
  provider: { sort: { by: 'price' | 'throughput' | 'latency'; partition: string } };
  models: string[];
  temperature: number;
  timeoutMs: number;
  maxRetries: number;
  structuredStrategy: 'provider' | 'tool';
}

const AGENT_RECURSION_LIMIT = 5;

export function buildModelConfig(env: LlmEnv): ModelConfig {
  if (!env.OPENROUTER_API_KEY) throw new Error('OPENROUTER_API_KEY não configurada (ou use LLM_MODE=rule-based)');
  const fallbacks = env.OPENROUTER_FALLBACK_MODELS.split(',')
    .map((model) => model.trim())
    .filter(Boolean);

  return {
    apiKey: env.OPENROUTER_API_KEY,
    baseURL: env.OPENROUTER_BASE_URL,
    httpReferer: env.OPENROUTER_HTTP_REFERER,
    xTitle: env.OPENROUTER_APP_TITLE,
    models: [...new Set([env.OPENROUTER_MODEL, ...fallbacks])],
    provider: { sort: { by: env.OPENROUTER_PROVIDER_SORT, partition: 'none' } },
    temperature: env.LLM_TEMPERATURE,
    timeoutMs: env.LLM_TIMEOUT_MS,
    maxRetries: env.LLM_MAX_RETRIES,
    structuredStrategy: env.LLM_STRUCTURED_STRATEGY,
  };
}

export function createLlmClient(env: LlmEnv): LlmClient {
  configureLangSmith(env);
  if (env.LLM_MODE === 'rule-based') return new RuleBasedLlmClient();

  return new OpenRouterLlmClient(buildModelConfig(env));
}

function toLangChainMessages(messages: ChatMessage[]): BaseMessage[] {
  return messages.map((message) => {
    switch (message.role) {
      case 'system':
        return new SystemMessage({ content: message.content });
      case 'user':
        return new HumanMessage({ content: message.content });
      case 'assistant':
        return new AIMessage({
          content: message.content,
          tool_calls: (message.toolCalls ?? []).map((toolCall) => ({ id: toolCall.id, name: toolCall.name, args: toolCall.args, type: 'tool_call' as const })),
        });
      case 'tool':
        return new ToolMessage({ content: message.content, tool_call_id: message.toolCallId ?? '' });
    }
  });
}

const tokensOf = (message: AIMessage): Usage => ({
  inputTokens: message.usage_metadata?.input_tokens ?? 0,
  outputTokens: message.usage_metadata?.output_tokens ?? 0,
});

export class OpenRouterLlmClient implements LlmClient {
  readonly mode = 'openrouter' as const;
  readonly model: string;
  private readonly chatModel: ChatOpenAI;

  constructor(private readonly config: ModelConfig) {
    this.model = config.models.join(' → ');
    this.chatModel = new ChatOpenAI({
      apiKey: config.apiKey,
      model: config.models[0],
      temperature: config.temperature,
      timeout: config.timeoutMs,
      maxRetries: config.maxRetries,
      configuration: {
        baseURL: config.baseURL,
        defaultHeaders: { ...(config.httpReferer ? { 'HTTP-Referer': config.httpReferer } : {}), 'X-Title': config.xTitle },
      },
      modelKwargs: { models: config.models, provider: config.provider },
    });
  }

  async chat(messages: ChatMessage[], tools: ToolSpec[], callContext: CallContext) {
    const model = tools.length
      ? this.chatModel.bindTools(
          tools.map((tool) => ({ type: 'function' as const, function: { name: tool.name, description: tool.description, parameters: tool.parameters } })),
        )
      : this.chatModel;
    const message = (await model.invoke(toLangChainMessages(messages), {
      runName: `${callContext.agent}:${callContext.purpose}`,
      tags: [callContext.agent],
      metadata: callContext.meta,
    })) as AIMessage;

    return {
      message: {
        role: 'assistant' as const,
        content: typeof message.content === 'string' ? message.content : JSON.stringify(message.content),
        toolCalls: (message.tool_calls ?? []).map((toolCall, index) => ({
          id: toolCall.id ?? `call_${index}`,
          name: toolCall.name,
          args: (toolCall.args ?? {}) as Record<string, unknown>,
        })),
      },
      usage: tokensOf(message),
    };
  }

  async structured<S extends z.ZodType>(messages: ChatMessage[], schema: S, name: string, callContext: CallContext) {
    const usage: Usage = { inputTokens: 0, outputTokens: 0 };
    const usageCounter = {
      handleLLMEnd(llmResult: LLMResult) {
        for (const generation of llmResult.generations.flat() as Array<Partial<ChatGeneration>>) {
          if (!generation.message || !AIMessage.isInstance(generation.message)) continue;
          const tokens = tokensOf(generation.message);

          usage.inputTokens += tokens.inputTokens;
          usage.outputTokens += tokens.outputTokens;
        }
      },
    };
    const fail = (reason: string) => Object.assign(new Error(`Saída estruturada inválida (${name}): ${reason}`), { usage });
    const domainSchema: z.ZodType = schema;
    const input = { messages: toLangChainMessages(messages) };
    const runConfig = {
      runName: `${callContext.agent}:${name}`,
      tags: [callContext.agent],
      metadata: callContext.meta,
      callbacks: [usageCounter],
      recursionLimit: AGENT_RECURSION_LIMIT,
    };
    let structuredResponse: unknown;

    try {
      const result =
        this.config.structuredStrategy === 'tool'
          ? await createAgent({
              model: this.chatModel,
              tools: [],
              responseFormat: toolStrategy(domainSchema, { handleError: false }) as TypedToolStrategy<Record<string, unknown>>,
            }).invoke(input, runConfig)
          : await createAgent({ model: this.chatModel, tools: [], responseFormat: providerStrategy(domainSchema) }).invoke(input, runConfig);

      structuredResponse = result.structuredResponse;
    } catch (requestError) {
      throw fail(requestError instanceof Error ? requestError.message : 'erro desconhecido');
    }

    const parsed = schema.safeParse(structuredResponse);

    if (!parsed.success) {
      throw fail(
        parsed.error.issues
          .slice(0, 5)
          .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
          .join('; '),
      );
    }

    return { value: parsed.data as z.infer<S>, usage };
  }
}
