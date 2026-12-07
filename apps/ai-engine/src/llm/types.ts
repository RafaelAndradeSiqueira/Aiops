import type { z } from 'zod';

export type ChatRole = 'system' | 'user' | 'assistant' | 'tool';

export interface ToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

export interface ChatMessage {
  role: ChatRole;
  content: string;
  toolCalls?: ToolCall[];
  toolCallId?: string;
}

export interface ToolSpec {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface Usage {
  inputTokens: number;
  outputTokens: number;
}

export interface CallContext {
  agent: string;
  purpose: 'tools' | 'structured';
  evidence?: ReadonlyArray<{ id: string; resource: string; provider: string; data: unknown; agent: string }>;
  meta?: Record<string, unknown>;
}

export interface LlmClient {
  readonly mode: 'openrouter' | 'rule-based' | 'scripted';
  readonly model: string;
  chat(messages: ChatMessage[], tools: ToolSpec[], callContext: CallContext): Promise<{ message: ChatMessage; usage: Usage }>;
  structured<S extends z.ZodType>(messages: ChatMessage[], schema: S, name: string, callContext: CallContext): Promise<{ value: z.infer<S>; usage: Usage }>;
}

export class BudgetExceededError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BudgetExceededError';
  }
}

export class Budget {
  llmCalls = 0;
  toolCalls = 0;
  inputTokens = 0;
  outputTokens = 0;

  constructor(readonly limits: { maxLlmCalls: number; maxTokens: number; pricePerMTokIn?: number; pricePerMTokOut?: number }) {}

  get totalTokens() {
    return this.inputTokens + this.outputTokens;
  }

  get costUsd(): number | null {
    const { pricePerMTokIn: inputPrice, pricePerMTokOut: outputPrice } = this.limits;

    if (inputPrice === undefined || outputPrice === undefined) return null;

    return (this.inputTokens * inputPrice + this.outputTokens * outputPrice) / 1_000_000;
  }

  beforeCall() {
    if (this.llmCalls >= this.limits.maxLlmCalls) throw new BudgetExceededError(`Limite de ${this.limits.maxLlmCalls} chamadas ao LLM atingido`);
    if (this.totalTokens >= this.limits.maxTokens) throw new BudgetExceededError(`Limite de ${this.limits.maxTokens} tokens atingido`);
    this.llmCalls += 1;
  }

  record(usage: Usage) {
    this.inputTokens += usage.inputTokens;
    this.outputTokens += usage.outputTokens;
  }

  snapshot() {
    return { llmCalls: this.llmCalls, toolCalls: this.toolCalls, totalTokens: this.totalTokens, costUsd: this.costUsd };
  }
}

export function withBudget(innerClient: LlmClient, budget: Budget): LlmClient {
  return {
    mode: innerClient.mode,
    model: innerClient.model,
    async chat(messages, tools, callContext) {
      budget.beforeCall();
      const response = await innerClient.chat(messages, tools, callContext);

      budget.record(response.usage);

      return response;
    },
    async structured(messages, schema, name, callContext) {
      budget.beforeCall();

      try {
        const response = await innerClient.structured(messages, schema, name, callContext);

        budget.record(response.usage);

        return response;
      } catch (structuredError) {
        const usage = (structuredError as { usage?: Usage }).usage;

        if (usage) budget.record(usage);
        throw structuredError;
      }
    },
  };
}
