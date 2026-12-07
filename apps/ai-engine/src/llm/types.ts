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

/** Contexto passado ao cliente (útil para o modo rule-based e para tags de tracing). */
export interface CallContext {
  agent: string;
  purpose: 'tools' | 'structured';
  /** Evidências coletadas até agora (somente para o modo rule-based). */
  evidence?: ReadonlyArray<{ id: string; resource: string; provider: string; data: unknown; agent: string }>;
  meta?: Record<string, unknown>;
}

/**
 * Abstração mínima sobre o provedor de LLM. Isola o motor do SDK concreto,
 * permite trocar o modelo por configuração e executar testes sem credenciais.
 */
export interface LlmClient {
  readonly mode: 'openrouter' | 'rule-based' | 'scripted';
  readonly model: string;
  chat(messages: ChatMessage[], tools: ToolSpec[], ctx: CallContext): Promise<{ message: ChatMessage; usage: Usage }>;
  structured<S extends z.ZodType>(messages: ChatMessage[], schema: S, name: string, ctx: CallContext): Promise<{ value: z.infer<S>; usage: Usage }>;
}

export class BudgetExceededError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BudgetExceededError';
  }
}

/** Controle de custos/limites por investigação. */
export class Budget {
  llmCalls = 0;
  toolCalls = 0;
  inputTokens = 0;
  outputTokens = 0;

  constructor(readonly limits: { maxLlmCalls: number; maxTokens: number; pricePerMTokIn?: number; pricePerMTokOut?: number }) {}

  get totalTokens() {
    return this.inputTokens + this.outputTokens;
  }

  /** Custo estimado em USD (somente se os preços por milhão de tokens forem configurados). */
  get costUsd(): number | null {
    const { pricePerMTokIn: pi, pricePerMTokOut: po } = this.limits;
    if (pi === undefined || po === undefined) return null;
    return (this.inputTokens * pi + this.outputTokens * po) / 1_000_000;
  }

  beforeCall() {
    if (this.llmCalls >= this.limits.maxLlmCalls) throw new BudgetExceededError(`Limite de ${this.limits.maxLlmCalls} chamadas ao LLM atingido`);
    if (this.totalTokens >= this.limits.maxTokens) throw new BudgetExceededError(`Limite de ${this.limits.maxTokens} tokens atingido`);
    this.llmCalls += 1;
  }

  record(u: Usage) {
    this.inputTokens += u.inputTokens;
    this.outputTokens += u.outputTokens;
  }

  snapshot() {
    return { llmCalls: this.llmCalls, toolCalls: this.toolCalls, totalTokens: this.totalTokens, costUsd: this.costUsd };
  }
}

/** Envolve um LlmClient aplicando o orçamento a cada chamada. */
export function withBudget(client: LlmClient, budget: Budget): LlmClient {
  return {
    mode: client.mode,
    model: client.model,
    async chat(messages, tools, ctx) {
      budget.beforeCall();
      const r = await client.chat(messages, tools, ctx);
      budget.record(r.usage);
      return r;
    },
    async structured(messages, schema, name, ctx) {
      budget.beforeCall();
      try {
        const r = await client.structured(messages, schema, name, ctx);
        budget.record(r.usage);
        return r;
      } catch (err) {
        // Tokens consumidos por uma chamada que falhou (ex.: saída inválida) também contam.
        const usage = (err as { usage?: Usage }).usage;
        if (usage) budget.record(usage);
        throw err;
      }
    },
  };
}
