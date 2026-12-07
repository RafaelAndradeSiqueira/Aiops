import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { config as loadDotenv } from 'dotenv';
import { z } from 'zod';

/** Procura o `.env` subindo a partir do diretório atual (o monorepo tem um único `.env` na raiz). */
export function loadEnvFile(start = process.cwd()): string | undefined {
  let dir = resolve(start);
  for (let i = 0; i < 6; i++) {
    const candidate = resolve(dir, '.env');
    if (existsSync(candidate)) {
      loadDotenv({ path: candidate, quiet: true });
      return candidate;
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return undefined;
}

const emptyToUndefined = (v: unknown) => (typeof v === 'string' && v.trim() === '' ? undefined : v);
const optionalString = z.preprocess(emptyToUndefined, z.string().optional());
const optionalUrl = z.preprocess(emptyToUndefined, z.url().optional());
const intWithDefault = (d: number) => z.preprocess(emptyToUndefined, z.coerce.number().int().positive().default(d));

export const baseEnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
});

export const databaseEnvSchema = z.object({
  DATABASE_URL: z.string().min(1, 'DATABASE_URL é obrigatório'),
});

export const redisEnvSchema = z.object({
  REDIS_URL: z.string().min(1).default('redis://localhost:6379'),
});

export const securityEnvSchema = z.object({
  JWT_SECRET: z.string().min(32, 'JWT_SECRET deve ter ao menos 32 caracteres'),
  JWT_EXPIRES_IN: z.string().default('8h'),
  ENCRYPTION_KEY: z.string().refine((v) => Buffer.from(v, 'base64').length === 32, 'ENCRYPTION_KEY deve ser 32 bytes em base64'),
});

export const llmEnvSchema = z
  .object({
    LLM_MODE: z.enum(['openrouter', 'rule-based']).default('openrouter'),
    OPENROUTER_API_KEY: optionalString,
    OPENROUTER_MODEL: z.preprocess(emptyToUndefined, z.string().default('anthropic/claude-sonnet-4.5')),
    OPENROUTER_BASE_URL: z.preprocess(emptyToUndefined, z.url().default('https://openrouter.ai/api/v1')),
    /** Modelos de fallback (separados por vírgula), enviados à OpenRouter em `models` após o principal. */
    OPENROUTER_FALLBACK_MODELS: z.preprocess(emptyToUndefined, z.string().default('')),
    /** Roteamento de provedores da OpenRouter: provider.sort.by (price | throughput | latency). */
    OPENROUTER_PROVIDER_SORT: z.preprocess(emptyToUndefined, z.enum(['price', 'throughput', 'latency']).default('throughput')),
    OPENROUTER_HTTP_REFERER: z.preprocess(emptyToUndefined, z.string().default('')),
    OPENROUTER_APP_TITLE: z.preprocess(emptyToUndefined, z.string().default('AIOps Commander')),
    LLM_TEMPERATURE: z.preprocess(emptyToUndefined, z.coerce.number().min(0).max(2).default(0)),
    /** provider = saída estruturada nativa do modelo (providerStrategy); tool = via tool calling (toolStrategy). */
    LLM_STRUCTURED_STRATEGY: z.enum(['provider', 'tool']).default('provider'),
    LLM_TIMEOUT_MS: intWithDefault(60_000),
    LLM_MAX_RETRIES: z.preprocess(emptyToUndefined, z.coerce.number().int().min(0).max(5).default(2)),
    INVESTIGATION_MAX_ITERATIONS: intWithDefault(2),
    INVESTIGATION_MAX_LLM_CALLS: intWithDefault(40),
    INVESTIGATION_MAX_TOKENS: intWithDefault(400_000),
    AGENT_MAX_TOOL_CALLS: intWithDefault(6),
    EMBEDDINGS_PROVIDER: z.enum(['local-hash', 'openrouter']).default('local-hash'),
    EMBEDDINGS_MODEL: z.preprocess(emptyToUndefined, z.string().default('openai/text-embedding-3-small')),
    LANGSMITH_API_KEY: optionalString,
    LANGCHAIN_TRACING_V2: z.preprocess(emptyToUndefined, z.string().default('false')),
    LANGCHAIN_ENDPOINT: optionalUrl,
    LANGCHAIN_PROJECT: z.preprocess(emptyToUndefined, z.string().default('aiops-commander')),
  })
  .superRefine((env, ctx) => {
    if (env.LLM_MODE === 'openrouter' && !env.OPENROUTER_API_KEY) {
      ctx.addIssue({
        code: 'custom',
        path: ['OPENROUTER_API_KEY'],
        message: 'OPENROUTER_API_KEY é obrigatório quando LLM_MODE=openrouter',
      });
    }
  });

export const labEnvSchema = z.object({
  DEMO_API_URL: z.preprocess(emptyToUndefined, z.url().default('http://localhost:4000')),
  LAB_ADMIN_TOKEN: optionalString,
  LOKI_URL: z.preprocess(emptyToUndefined, z.url().default('http://localhost:3100')),
  PROMETHEUS_URL: z.preprocess(emptyToUndefined, z.url().default('http://localhost:9090')),
  LAB_READONLY_DATABASE_URL: optionalString,
});

export type LlmEnv = z.infer<typeof llmEnvSchema>;

export class EnvValidationError extends Error {
  constructor(public readonly issues: string[]) {
    super(`Configuração de ambiente inválida:\n - ${issues.join('\n - ')}`);
    this.name = 'EnvValidationError';
  }
}

/**
 * Valida as variáveis de ambiente contra um schema Zod. Nunca inclui valores
 * nas mensagens de erro (apenas nomes de variáveis), para não vazar segredos.
 */
export function parseEnv<S extends z.ZodType>(schema: S, source: NodeJS.ProcessEnv = process.env): z.infer<S> {
  const result = schema.safeParse(source);
  if (!result.success) {
    throw new EnvValidationError(result.error.issues.map((i) => `${i.path.join('.') || '(raiz)'}: ${i.message}`));
  }
  return result.data;
}

/** Ativa o tracing do LangSmith apenas se houver chave configurada. */
export function configureLangSmith(env: LlmEnv): { enabled: boolean } {
  const enabled = Boolean(env.LANGSMITH_API_KEY) && env.LANGCHAIN_TRACING_V2 === 'true';
  process.env.LANGCHAIN_TRACING_V2 = enabled ? 'true' : 'false';
  process.env.LANGSMITH_TRACING = enabled ? 'true' : 'false';
  if (enabled) {
    process.env.LANGSMITH_API_KEY = env.LANGSMITH_API_KEY;
    process.env.LANGSMITH_PROJECT = env.LANGCHAIN_PROJECT;
    if (env.LANGCHAIN_ENDPOINT) process.env.LANGSMITH_ENDPOINT = env.LANGCHAIN_ENDPOINT;
  }
  return { enabled };
}

export { z };
