import { ChatOpenAI } from '@langchain/openai';
import { AIMessage, createAgent, HumanMessage, providerStrategy, SystemMessage, toolStrategy, type BaseMessage, type TypedToolStrategy } from 'langchain';
import type { ChatGeneration, LLMResult } from '@langchain/core/outputs';
import type { z } from 'zod';
import type { ModelConfig } from '../config.js';
import type { ToolSpec, Usage } from '../llm/types.js';

export interface CallOptions {
  /** Nome da execução no LangSmith (ex.: `supervisor:investigation_plan`). */
  runName?: string;
  tags?: string[];
  metadata?: Record<string, unknown>;
}

export type StructuredResult<T> = { success: true; data: T; usage: Usage } | { success: false; error: string; usage: Usage };

const ZERO: Usage = { inputTokens: 0, outputTokens: 0 };

/** Agente de saída estruturada sem tools: uma chamada ao modelo e fim. Margem pequena para os nós internos. */
const AGENT_RECURSION_LIMIT = 5;

function usageOf(messages: BaseMessage[]): Usage {
  return messages.reduce<Usage>((acc, m) => {
    const u = AIMessage.isInstance(m) ? m.usage_metadata : undefined;
    return { inputTokens: acc.inputTokens + (u?.input_tokens ?? 0), outputTokens: acc.outputTokens + (u?.output_tokens ?? 0) };
  }, ZERO);
}

/**
 * Serviço OpenRouter (mesmo padrão do projeto de referência): um `ChatOpenAI` apontado para a
 * OpenRouter, com `models` (principal + fallbacks) e `provider` (roteamento) em `modelKwargs`,
 * e saída estruturada via `createAgent` + `providerStrategy` (ou `toolStrategy`).
 *
 * Credenciais vêm exclusivamente do ambiente (ModelConfig) e nunca aparecem em erros ou logs.
 * O tracing do LangSmith é automático quando habilitado (ver configureLangSmith).
 */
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

  /** Saída estruturada a partir de um prompt de sistema e um de usuário (assinatura da referência). */
  async generateStructured<S extends z.ZodType>(
    systemPrompt: string,
    userPrompt: string,
    schema: S,
    options?: CallOptions,
  ): Promise<StructuredResult<z.infer<S>>> {
    return this.generateStructuredFromMessages([new SystemMessage({ content: systemPrompt }), new HumanMessage({ content: userPrompt })], schema, options);
  }

  /** Saída estruturada a partir de um histórico completo (ex.: relatório final após o loop de ferramentas). */
  async generateStructuredFromMessages<S extends z.ZodType>(messages: BaseMessage[], schema: S, options?: CallOptions): Promise<StructuredResult<z.infer<S>>> {
    // Conta o uso de TODA chamada ao modelo feita dentro do agente, inclusive quando a execução
    // falha depois (validação, timeout): o orçamento da investigação nunca pode ser subestimado.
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
      // Schema de domínio tratado como ZodType genérico: a validação tipada acontece no safeParse abaixo.
      const domainSchema: z.ZodType = schema;
      // Uma única requisição ao modelo por chamada orçada: sem retentativas internas do agente
      // (handleError: false) e com recursionLimit baixo. A nova tentativa, quando houver, é feita
      // por structuredWithRetry e passa de novo pelo orçamento.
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
      // Defesa em profundidade: revalida com o schema do domínio (o LLM nunca é a fonte da verdade).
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

  /**
   * Uma rodada de tool calling. As ferramentas NÃO são executadas aqui: o chamador recebe os
   * tool_calls e aplica allowlist, orçamento e registro de evidências antes de executá-las.
   * Por isso este fluxo não usa `createAgent` com tools (que executaria as ferramentas sozinho).
   */
  async chatWithTools(messages: BaseMessage[], tools: ToolSpec[], options?: CallOptions): Promise<{ message: AIMessage; usage: Usage }> {
    const bound = tools.length
      ? this.llmClient.bindTools(
          tools.map((t) => ({ type: 'function' as const, function: { name: t.name, description: t.description, parameters: t.parameters } })),
        )
      : this.llmClient;
    const message = (await bound.invoke(messages, { runName: options?.runName, tags: options?.tags, metadata: options?.metadata })) as AIMessage;
    return { message, usage: usageOf([message]) };
  }
}
