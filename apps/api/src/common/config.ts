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
  });

export type ApiEnv = z.infer<typeof apiEnvSchema>;

/** Validado na inicialização: a API não sobe com configuração inválida. */
export const env: ApiEnv = parseEnv(apiEnvSchema);
export const ENV = Symbol('ENV');
