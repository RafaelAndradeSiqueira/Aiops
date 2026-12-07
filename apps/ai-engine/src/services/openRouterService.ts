import { ChatOpenAI } from '@langchain/openai';
import { AIMessage, createAgent, HumanMessage, providerStrategy, SystemMessage, toolStrategy, type BaseMessage, type TypedToolStrategy } from 'langchain';
import type { ChatGeneration, LLMResult } from '@langchain/core/outputs';
import type { z } from 'zod';
import type { ModelConfig } from '../config.js';
import type { ToolSpec, Usage } from '../llm/types.js';

export interface CallOptions {
  runName?: string;
  tags?: string[];
  metadata?: Record<string, unknown>;
}

export type StructuredResult<T> = { success: true; data: T; usage: Usage } | { success: false; error: string; usage: Usage };

const AGENT_RECURSION_LIMIT = 5;

export class OpenRouterService {
  private readonly config: ModelConfig;
  private readonly llmClient: ChatOpenAI;

  constructor(config: ModelConfig) {
    this.config = config;
    this.llmClient = new ChatOpenAI({
      apiKey: this.config.apiKey,
      model: this.config.models[0],
      temperature: this.config.temperature,
      timeout: this.config.timeoutMs,
      maxRetries: this.config.maxRetries,
      configuration: {
        baseURL: this.config.baseURL,
        defaultHeaders: {
          ...(this.config.httpReferer ? { 'HTTP-Referer': this.config.httpReferer } : {}),
          'X-Title': this.config.xTitle,
        },
      },
      modelKwargs: {
        models: this.config.models,
        provider: this.config.provider,
      },
    });
  }

  get model(): string {
    return this.config.models[0] ?? 'desconhecido';
  }

  async generateStructured<S extends z.ZodType>(
    systemPrompt: string,
    userPrompt: string,
    schema: S,
    options?: CallOptions,
  ): Promise<StructuredResult<z.infer<S>>> {
    return this.generateStructuredFromMessages([new SystemMessage({ content: systemPrompt }), new HumanMessage({ content: userPrompt })], schema, options);
  }

  async generateStructuredFromMessages<S extends z.ZodType>(messages: BaseMessage[], schema: S, options?: CallOptions): Promise<StructuredResult<z.infer<S>>> {
    const usage: Usage = { inputTokens: 0, outputTokens: 0 };
    const usageCounter = {
      handleLLMEnd(output: LLMResult) {
        for (const gen of output.generations.flat() as Array<Partial<ChatGeneration>>) {
          const u = gen.message && AIMessage.isInstance(gen.message) ? gen.message.usage_metadata : undefined;

          usage.inputTokens += u?.input_tokens ?? 0;
          usage.outputTokens += u?.output_tokens ?? 0;
        }
      },
    };

    try {
      const domainSchema: z.ZodType = schema;
      const runConfig = {
        runName: options?.runName,
        tags: options?.tags,
        metadata: options?.metadata,
        callbacks: [usageCounter],
        recursionLimit: AGENT_RECURSION_LIMIT,
      };
      const data =
        this.config.structuredStrategy === 'tool'
          ? await createAgent({
              model: this.llmClient,
              tools: [],
              responseFormat: toolStrategy(domainSchema, { handleError: false }) as TypedToolStrategy<Record<string, unknown>>,
            }).invoke({ messages }, runConfig)
          : await createAgent({ model: this.llmClient, tools: [], responseFormat: providerStrategy(domainSchema) }).invoke({ messages }, runConfig);
      const parsed = schema.safeParse(data.structuredResponse);

      if (!parsed.success) {
        const issues = parsed.error.issues
          .slice(0, 5)
          .map((i) => `${i.path.join('.')}: ${i.message}`)
          .join('; ');

        return { success: false, error: `Saída estruturada inválida: ${issues}`, usage };
      }

      return { success: true, data: parsed.data as z.infer<S>, usage };
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : 'Unknown error', usage };
    }
  }

  async chatWithTools(messages: BaseMessage[], tools: ToolSpec[], options?: CallOptions): Promise<{ message: AIMessage; usage: Usage }> {
    const bound = tools.length
      ? this.llmClient.bindTools(
          tools.map((t) => ({ type: 'function' as const, function: { name: t.name, description: t.description, parameters: t.parameters } })),
        )
      : this.llmClient;
    const message = (await bound.invoke(messages, { runName: options?.runName, tags: options?.tags, metadata: options?.metadata })) as AIMessage;

    return { message, usage: { inputTokens: message.usage_metadata?.input_tokens ?? 0, outputTokens: message.usage_metadata?.output_tokens ?? 0 } };
  }
}
