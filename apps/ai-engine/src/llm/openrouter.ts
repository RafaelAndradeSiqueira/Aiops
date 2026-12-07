import { AIMessage, HumanMessage, SystemMessage, ToolMessage, type BaseMessage } from 'langchain';
import type { z } from 'zod';
import type { ModelConfig } from '../config.js';
import { OpenRouterService } from '../services/openRouterService.js';
import type { CallContext, ChatMessage, LlmClient, ToolSpec, Usage } from './types.js';

export function toLangChainMessages(messages: ChatMessage[]): BaseMessage[] {
  return messages.map((m) => {
    switch (m.role) {
      case 'system':
        return new SystemMessage({ content: m.content });
      case 'user':
        return new HumanMessage({ content: m.content });
      case 'assistant':
        return new AIMessage({
          content: m.content,
          tool_calls: (m.toolCalls ?? []).map((t) => ({ id: t.id, name: t.name, args: t.args, type: 'tool_call' as const })),
        });
      case 'tool':
        return new ToolMessage({ content: m.content, tool_call_id: m.toolCallId ?? '' });
    }
  });
}

/**
 * Adaptador do `OpenRouterService` para a interface `LlmClient` do motor. A interface continua
 * existindo para que o orçamento (`withBudget`) e o modo controlado (`rule-based`) funcionem
 * com os mesmos agentes e grafos.
 */
export class OpenRouterLlmClient implements LlmClient {
  readonly mode = 'openrouter' as const;
  readonly model: string;
  private readonly service: OpenRouterService;

  constructor(config: ModelConfig, service?: OpenRouterService) {
    this.service = service ?? new OpenRouterService(config);
    this.model = config.models.join(' → ');
  }

  async chat(messages: ChatMessage[], tools: ToolSpec[], ctx: CallContext) {
    const { message, usage } = await this.service.chatWithTools(toLangChainMessages(messages), tools, {
      runName: `${ctx.agent}:${ctx.purpose}`,
      tags: [ctx.agent],
      metadata: ctx.meta,
    });
    const content = typeof message.content === 'string' ? message.content : JSON.stringify(message.content);
    return {
      message: {
        role: 'assistant' as const,
        content,
        toolCalls: (message.tool_calls ?? []).map((t, i) => ({ id: t.id ?? `call_${i}`, name: t.name, args: (t.args ?? {}) as Record<string, unknown> })),
      },
      usage,
    };
  }

  async structured<S extends z.ZodType>(messages: ChatMessage[], schema: S, name: string, ctx: CallContext) {
    const result = await this.service.generateStructuredFromMessages(toLangChainMessages(messages), schema, {
      runName: `${ctx.agent}:${name}`,
      tags: [ctx.agent],
      metadata: ctx.meta,
    });
    if (!result.success) {
      // Erro com o uso registrado: o orçamento contabiliza tokens também das tentativas inválidas.
      const err = new Error(`Saída estruturada inválida (${name}): ${result.error}`) as Error & { usage?: Usage };
      err.usage = result.usage;
      throw err;
    }
    return { value: result.data, usage: result.usage };
  }
}
