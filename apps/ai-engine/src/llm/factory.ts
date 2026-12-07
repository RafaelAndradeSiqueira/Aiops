import { configureLangSmith, type LlmEnv } from '@aiops/config';
import { buildModelConfig } from '../config.js';
import { OpenRouterLlmClient } from './openrouter.js';
import { RuleBasedLlmClient } from './rule-based.js';
import type { LlmClient } from './types.js';

/** Ponto único de configuração do provedor de LLM (trocar modelo = trocar env). */
export function createLlmClient(env: LlmEnv): LlmClient {
  configureLangSmith(env);
  if (env.LLM_MODE === 'rule-based') return new RuleBasedLlmClient();
  return new OpenRouterLlmClient(buildModelConfig(env));
}
