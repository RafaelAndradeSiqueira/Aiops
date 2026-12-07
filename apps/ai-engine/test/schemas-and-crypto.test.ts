import { randomBytes } from 'node:crypto';
import { decryptJson, decryptSecret, encryptJson, encryptSecret } from '@aiops/database';
import {
  integrationAllowedHosts,
  isAllowedHealthUrl,
  isAllowedIntegrationUrl,
  recoveryOperationSchema,
  validatePostgresConnectionString,
} from '@aiops/shared-schemas';
import { describe, expect, it } from 'vitest';

describe('Catálogo fechado de operações de recuperação', () => {
  it('aceita apenas operações e parâmetros do catálogo', () => {
    expect(recoveryOperationSchema.safeParse({ operation: 'rollback_deployment', params: { targetVersion: 'v1.3.2' } }).success).toBe(true);
    expect(recoveryOperationSchema.safeParse({ operation: 'disable_feature_flag', params: { flag: 'deadlock' } }).success).toBe(true);
    expect(recoveryOperationSchema.safeParse({ operation: 'rollback_deployment', params: { targetVersion: 'latest; rm -rf /' } }).success).toBe(false);
    expect(recoveryOperationSchema.safeParse({ operation: 'execute_sql', params: { sql: 'DELETE FROM users' } }).success).toBe(false);
    expect(recoveryOperationSchema.safeParse({ operation: 'disable_feature_flag', params: { flag: 'qualquer' } }).success).toBe(false);
  });
});

describe('Proteções de SSRF', () => {
  const hosts = ['localhost', '127.0.0.1'];

  it('health check somente para hosts permitidos e sem credenciais na URL', () => {
    expect(isAllowedHealthUrl('http://localhost:4000/health', hosts)).toBe(true);
    expect(isAllowedHealthUrl('http://169.254.169.254/latest/meta-data', hosts)).toBe(false);
    expect(isAllowedHealthUrl('file:///etc/passwd', hosts)).toBe(false);
    expect(isAllowedHealthUrl('http://user:pw@localhost/health', hosts)).toBe(false);
    expect(isAllowedHealthUrl('http://localhost.evil.com/health', hosts)).toBe(false);
  });

  it('integrações: allowlist exata ou por sufixo de domínio', () => {
    const allow = integrationAllowedHosts(undefined);

    expect(isAllowedIntegrationUrl('https://api.github.com', allow)).toBe(true);
    expect(isAllowedIntegrationUrl('https://us.sentry.io', allow)).toBe(true);
    expect(isAllowedIntegrationUrl('https://evilsentry.io', allow)).toBe(false);
    expect(isAllowedIntegrationUrl('http://10.0.0.5:9090', allow)).toBe(false);
  });

  it('connection string Postgres: host permitido e sem parâmetros perigosos', () => {
    const allow = ['localhost'];

    expect(validatePostgresConnectionString('postgresql://ro:pw@localhost:5433/aiops_lab', allow).ok).toBe(true);
    expect(validatePostgresConnectionString('postgresql://ro:pw@10.0.0.1/db', allow).ok).toBe(false);
    expect(validatePostgresConnectionString('postgresql://ro:pw@localhost/db?sslrootcert=/etc/shadow', allow).ok).toBe(false);
    expect(validatePostgresConnectionString('postgresql://ro:pw@localhost/db?host=/var/run/postgresql', allow).ok).toBe(false);
    expect(validatePostgresConnectionString('mysql://x@localhost/db', allow).ok).toBe(false);
  });
});

describe('Criptografia de segredos (AES-256-GCM)', () => {
  const key = randomBytes(32).toString('base64');

  it('round-trip e formato sem texto claro', () => {
    const enc = encryptSecret('token-super-secreto', key);

    expect(enc).not.toContain('token-super-secreto');
    expect(decryptSecret(enc, key)).toBe('token-super-secreto');
    expect(decryptJson(encryptJson({ a: '1' }, key), key)).toEqual({ a: '1' });
  });

  it('falha com chave errada ou conteúdo adulterado', () => {
    const enc = encryptSecret('x', key);

    expect(() => decryptSecret(enc, randomBytes(32).toString('base64'))).toThrow();
    const parts = enc.split('.');
    const ciphertext = Buffer.from(parts[3]!, 'base64');

    ciphertext[0] = ciphertext[0]! ^ 0xff;
    parts[3] = ciphertext.toString('base64');
    expect(() => decryptSecret(parts.join('.'), key)).toThrow();
  });
});
