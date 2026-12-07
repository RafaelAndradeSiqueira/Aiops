import type { LlmEnv } from '@aiops/config';

/**
 * Configuração do modelo (mesmo formato do projeto de referência `03-medical-appointment-template`).
 * Diferença deliberada: os valores vêm do ambiente já validado por Zod (`@aiops/config`), nunca de
 * constantes no código, e a ausência da chave é um erro explícito (não um `console.assert`).
 */
export type ModelConfig = {
  apiKey: string;
  baseURL: string;
  httpReferer: string;
  xTitle: string;

  provider: {
    sort: {
      by: 'price' | 'throughput' | 'latency';
      partition: string;
    };
  };

  /** Primeiro = modelo principal; os demais são fallbacks repassados à OpenRouter em `models`. */
  models: string[];
  temperature: number;
  timeoutMs: number;
  maxRetries: number;
  structuredStrategy: 'provider' | 'tool';
};

export function buildModelConfig(env: LlmEnv): ModelConfig {
  if (!env.OPENROUTER_API_KEY) throw new Error('OPENROUTER_API_KEY não configurada (ou use LLM_MODE=rule-based)');
  const fallbacks = env.OPENROUTER_FALLBACK_MODELS.split(',')
    .map((m) => m.trim())
    .filter(Boolean);
  return {
    apiKey: env.OPENROUTER_API_KEY,
    baseURL: env.OPENROUTER_BASE_URL,
    httpReferer: env.OPENROUTER_HTTP_REFERER,
    xTitle: env.OPENROUTER_APP_TITLE,
    models: [...new Set([env.OPENROUTER_MODEL, ...fallbacks])],
    provider: {
      sort: {
        by: env.OPENROUTER_PROVIDER_SORT,
        partition: 'none',
      },
    },
    temperature: env.LLM_TEMPERATURE,
    timeoutMs: env.LLM_TIMEOUT_MS,
    maxRetries: env.LLM_MAX_RETRIES,
    structuredStrategy: env.LLM_STRUCTURED_STRATEGY,
  };
}
