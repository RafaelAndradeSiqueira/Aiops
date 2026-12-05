import { AIMessage, HumanMessage, SystemMessage, ToolMessage, type BaseMessage } from '@langchain/core/messages';
import { ChatOpenAI } from '@langchain/openai';
import type { z } from 'zod';
import type { CallContext, ChatMessage, LlmClient, ToolSpec, Usage } from './types.js';

export interface OpenRouterOptions {
  apiKey: string;
  model: string;
  baseURL: string;
  timeoutMs: number;
  maxRetries: number;
}

function toLangChain(messages: ChatMessage[]): BaseMessage[] {
  return messages.map((m) => {
    switch (m.role) {
      case 'system':
        return new SystemMessage(m.content);
      case 'user':
        return new HumanMessage(m.content);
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

function usageOf(msg: AIMessage | undefined): Usage {
  const u = msg?.usage_metadata;
  return { inputTokens: u?.input_tokens ?? 0, outputTokens: u?.output_tokens ?? 0 };
}

/**
 * Cliente OpenRouter (API compatível com OpenAI) via LangChain. O tracing do
 * LangSmith é automático quando LANGSMITH_TRACING=true (ver configureLangSmith).
 * Credenciais vêm exclusivamente do ambiente e nunca são logadas.
 */
export class OpenRouterLlmClient implements LlmClient {
  readonly mode = 'openrouter' as const;
  readonly model: string;
  private readonly chatModel: ChatOpenAI;

  constructor(opts: OpenRouterOptions) {
    this.model = opts.model;
    this.chatModel = new ChatOpenAI({
      model: opts.model,
      apiKey: opts.apiKey,
      temperature: 0,
      timeout: opts.timeoutMs,
      maxRetries: opts.maxRetries,
      configuration: {
        baseURL: opts.baseURL,
        defaultHeaders: { 'HTTP-Referer': 'https://github.com/aiops-commander', 'X-Title': 'AIOps Commander' },
      },
    });
  }

  async chat(messages: ChatMessage[], tools: ToolSpec[], ctx: CallContext) {
    const bound = tools.length
      ? this.chatModel.bindTools(
          tools.map((t) => ({ type: 'function' as const, function: { name: t.name, description: t.description, parameters: t.parameters } })),
        )
      : this.chatModel;
    const res = (await bound.invoke(toLangChain(messages), { runName: `${ctx.agent}:${ctx.purpose}`, tags: [ctx.agent], metadata: ctx.meta })) as AIMessage;
    const content = typeof res.content === 'string' ? res.content : JSON.stringify(res.content);
    return {
      message: {
        role: 'assistant' as const,
        content,
        toolCalls: (res.tool_calls ?? []).map((t, i) => ({ id: t.id ?? `call_${i}`, name: t.name, args: (t.args ?? {}) as Record<string, unknown> })),
      },
      usage: usageOf(res),
    };
  }

  async structured<S extends z.ZodType>(messages: ChatMessage[], schema: S, name: string, ctx: CallContext) {
    const runnable = this.chatModel.withStructuredOutput(schema as unknown as z.ZodObject, { name, includeRaw: true, method: 'functionCalling' });
    const res = (await runnable.invoke(toLangChain(messages), { runName: `${ctx.agent}:${name}`, tags: [ctx.agent], metadata: ctx.meta })) as {
      raw: AIMessage;
      parsed: unknown;
    };
    const usage = usageOf(res.raw);
    const parsed = schema.safeParse(res.parsed);
    if (!parsed.success) {
      const err = new Error(
        `Saída estruturada inválida (${name}): ${parsed.error.issues
          .slice(0, 5)
          .map((i) => `${i.path.join('.')}: ${i.message}`)
          .join('; ')}`,
      );
      (err as Error & { usage?: Usage }).usage = usage;
      throw err;
    }
    return { value: parsed.data as z.infer<S>, usage };
  }
}
