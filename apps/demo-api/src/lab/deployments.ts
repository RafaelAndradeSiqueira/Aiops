import type { Database } from './db.js';
import { logger } from './logger.js';
import { appInfo } from './metrics.js';

export interface DeploymentRow {
  id: number;
  version: string;
  commit_sha: string;
  author: string;
  description: string;
  changed_files: string[];
  deployed_at: Date;
  status: string;
  active: boolean;
  kind: string;
}

/** Versão "defeituosa" usada pelo cenário bad-deployment. */
export const BAD_VERSION = {
  version: 'v1.4.0',
  commit: 'd15ea5e',
  author: 'lucas.frontend',
  description: 'Internacionalização do formatador de moeda do catálogo',
  files: ['src/catalog/currency.ts', 'src/catalog/catalog.service.ts', 'src/i18n/locales.ts'],
};

/** Registro de deployments do serviço (fonte do Deployment MCP no laboratório). */
export class Deployments {
  private activeVersion = 'unknown';
  private activeCommit = 'unknown';

  constructor(private readonly db: Database) {}

  async load(): Promise<void> {
    const { rows } = await this.db.query<DeploymentRow>(
      'deployments',
      'SELECT * FROM lab_deployments WHERE active ORDER BY deployed_at DESC LIMIT 1',
    );
    this.setActive(rows[0]?.version ?? 'unknown', rows[0]?.commit_sha ?? 'unknown');
  }

  private setActive(version: string, commit: string) {
    appInfo.reset();
    appInfo.set({ version, commit }, 1);
    this.activeVersion = version;
    this.activeCommit = commit;
  }

  get version(): string {
    return this.activeVersion;
  }

  async list(limit = 20): Promise<DeploymentRow[]> {
    const { rows } = await this.db.query<DeploymentRow>(
      'deployments',
      'SELECT * FROM lab_deployments ORDER BY deployed_at DESC LIMIT $1',
      [Math.min(Math.max(limit, 1), 100)],
    );
    return rows;
  }

  async get(version: string): Promise<DeploymentRow | undefined> {
    const { rows } = await this.db.query<DeploymentRow>('deployments', 'SELECT * FROM lab_deployments WHERE version = $1', [
      version,
    ]);
    return rows[0];
  }

  async deploy(d: { version: string; commit: string; author: string; description: string; files: string[]; kind?: string }) {
    await this.db.query('deployments', 'UPDATE lab_deployments SET active = false WHERE active');
    await this.db.query(
      'deployments',
      `INSERT INTO lab_deployments (version, commit_sha, author, description, changed_files, deployed_at, active, kind)
       VALUES ($1,$2,$3,$4,$5,now(),true,$6)
       ON CONFLICT (version) DO UPDATE SET deployed_at = now(), active = true, kind = EXCLUDED.kind,
         commit_sha = EXCLUDED.commit_sha, description = EXCLUDED.description, changed_files = EXCLUDED.changed_files`,
      [d.version, d.commit, d.author, d.description, JSON.stringify(d.files), d.kind ?? 'deploy'],
    );
    this.setActive(d.version, d.commit);
    logger.info(
      { event: 'deployment', version: d.version, commit: d.commit, kind: d.kind ?? 'deploy', changedFiles: d.files },
      `Deployment ${d.version} (${d.commit}) ativo`,
    );
  }

  /** Rollback: reativa uma versão anterior existente no histórico. */
  async rollback(targetVersion: string): Promise<DeploymentRow> {
    const target = await this.get(targetVersion);
    if (!target) throw new Error(`Versão ${targetVersion} não existe no histórico`);
    if (target.version === this.activeVersion) throw new Error(`Versão ${targetVersion} já está ativa`);
    await this.db.query('deployments', 'UPDATE lab_deployments SET active = false WHERE active');
    await this.db.query('deployments', 'UPDATE lab_deployments SET active = true WHERE version = $1', [targetVersion]);
    this.setActive(target.version, target.commit_sha);
    logger.info({ event: 'rollback', version: targetVersion }, `Rollback para ${targetVersion} concluído`);
    return target;
  }
}
