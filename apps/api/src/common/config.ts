import { baseEnvSchema, databaseEnvSchema, loadEnvFile, parseEnv, redisEnvSchema, securityEnvSchema, z } from '@aiops/config';

loadEnvFile();

const apiEnvSchema = baseEnvSchema
  .extend(databaseEnvSchema.shape)
  .extend(redisEnvSchema.shape)
  .extend(securityEnvSchema.shape)
  .extend({
    API_PORT: z.coerce.number().int().default(3000),
    WEB_ORIGIN: z.string().default('http://localhost:5173'),
    APPROVAL_TTL_MINUTES: z.coerce.number().int().min(5).max(1440).default(60),
    INTEGRATION_ALLOWED_HOSTS: z.string().optional(),
    HEALTHCHECK_ALLOWED_HOSTS: z.string().optional(),
    LLM_MODE: z.enum(['openrouter', 'rule-based']).default('openrouter'),
    OPENROUTER_MODEL: z.string().optional(),
  });

export type ApiEnv = z.infer<typeof apiEnvSchema>;

export const env: ApiEnv = parseEnv(apiEnvSchema);
