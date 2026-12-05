import { configureLangSmith, type LlmEnv } from '@aiops/config';
import { OpenRouterLlmClient } from './openrouter.js';
import { RuleBasedLlmClient } from './rule-based.js';
import type { LlmClient } from './types.js';

/** Ponto único de configuração do provedor de LLM (trocar modelo = trocar env). */
export function createLlmClient(env: LlmEnv): LlmClient {
  configureLangSmith(env);
  if (env.LLM_MODE === 'rule-based') return new RuleBasedLlmClient();
  if (!env.OPENROUTER_API_KEY) throw new Error('OPENROUTER_API_KEY não configurada (ou use LLM_MODE=rule-based)');
  return new OpenRouterLlmClient({
    apiKey: env.OPENROUTER_API_KEY,
    model: env.OPENROUTER_MODEL,
    baseURL: env.OPENROUTER_BASE_URL,
    timeoutMs: env.LLM_TIMEOUT_MS,
    maxRetries: env.LLM_MAX_RETRIES,
  });
}
