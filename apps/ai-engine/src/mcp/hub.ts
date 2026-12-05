import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { qualifiedToolName, type ToolEnvelope } from '@aiops/shared-schemas';
import type { ToolSpec } from '../llm/types.js';

export type McpServerName = 'observability' | 'logs' | 'github' | 'sentry' | 'database' | 'deployment' | 'recovery';

export interface McpServerLaunch {
  name: McpServerName;
  /** Variáveis de ambiente do processo filho (somente as integrações desta organização). */
  env: Record<string, string>;
}

/** Resolve o entrypoint stdio (dist/index.js) de um pacote de servidor MCP. */
export function resolveServerEntry(name: McpServerName): string {
  const serverJs = fileURLToPath(import.meta.resolve(`@aiops/mcp-${name}`));
  return join(dirname(serverJs), 'index.js');
}

/** Variáveis mínimas herdadas pelo processo filho (nunca o ambiente completo do worker). */
function baseEnv(): Record<string, string> {
  const keep = ['PATH', 'Path', 'SystemRoot', 'TEMP', 'TMP', 'HOME', 'USERPROFILE', 'NODE_OPTIONS'];
  return Object.fromEntries(keep.filter((k) => process.env[k]).map((k) => [k, process.env[k] as string]));
}

export interface HubToolResult {
  envelope: ToolEnvelope;
  durationMs: number;
}

/**
 * Hub de clientes MCP de uma investigação. Mantém uma sessão por servidor de domínio
 * e expõe as ferramentas com nome qualificado `servidor__ferramenta`.
 */
export class McpHub {
  private clients = new Map<string, Client>();
  private tools = new Map<string, ToolSpec & { server: string; tool: string }>();

  static async launch(servers: McpServerLaunch[], opts: { timeoutMs?: number } = {}): Promise<McpHub> {
    const hub = new McpHub(opts.timeoutMs);
    try {
      await Promise.all(
        servers.map((s) =>
          hub.connect(
            s.name,
            new StdioClientTransport({ command: process.execPath, args: [resolveServerEntry(s.name)], env: { ...baseEnv(), ...s.env }, stderr: 'pipe' }),
          ),
        ),
      );
    } catch (err) {
      await hub.close();
      throw err;
    }
    return hub;
  }

  constructor(private readonly timeoutMs = 25_000) {}

  async connect(name: string, transport: Transport): Promise<void> {
    const client = new Client({ name: `aiops-engine:${name}`, version: '0.1.0' });
    await client.connect(transport);
    this.clients.set(name, client);
    const { tools } = await client.listTools();
    for (const t of tools) {
      const q = qualifiedToolName(name, t.name);
      this.tools.set(q, { name: q, server: name, tool: t.name, description: t.description ?? t.name, parameters: t.inputSchema as Record<string, unknown> });
    }
  }

  /** Especificações das ferramentas permitidas (filtradas pela allowlist do agente). */
  specs(allowlist: readonly string[]): ToolSpec[] {
    return allowlist.flatMap((n) => {
      const t = this.tools.get(n);
      return t ? [{ name: t.name, description: t.description, parameters: t.parameters }] : [];
    });
  }

  has(qualified: string) {
    return this.tools.has(qualified);
  }

  async call(qualified: string, args: Record<string, unknown>): Promise<HubToolResult> {
    const t = this.tools.get(qualified);
    if (!t) throw new Error(`Ferramenta desconhecida: ${qualified}`);
    const client = this.clients.get(t.server)!;
    const started = Date.now();
    const res = await client.callTool({ name: t.tool, arguments: args }, undefined, { timeout: this.timeoutMs });
    const envelope = (res.structuredContent as ToolEnvelope | undefined) ?? parseText(res.content);
    return { envelope, durationMs: Date.now() - started };
  }

  async close(): Promise<void> {
    await Promise.allSettled([...this.clients.values()].map((c) => c.close()));
    this.clients.clear();
  }
}

function parseText(content: unknown): ToolEnvelope {
  const first = Array.isArray(content) ? (content[0] as { type?: string; text?: string } | undefined) : undefined;
  try {
    return JSON.parse(first?.text ?? '') as ToolEnvelope;
  } catch {
    return { status: 'error', provider: 'unknown', resource: 'unknown', sourceReference: '', data: null, message: 'Resposta MCP sem conteúdo estruturado' };
  }
}
