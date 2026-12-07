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
  env: Record<string, string>;
}

export function resolveServerEntry(name: McpServerName): string {
  const serverJs = fileURLToPath(import.meta.resolve(`@aiops/mcp-${name}`));

  return join(dirname(serverJs), 'index.js');
}

function baseEnv(): Record<string, string> {
  const keep = ['PATH', 'Path', 'SystemRoot', 'TEMP', 'TMP', 'HOME', 'USERPROFILE', 'NODE_OPTIONS'];

  return Object.fromEntries(
    keep.filter((variableName) => process.env[variableName]).map((variableName) => [variableName, process.env[variableName] as string]),
  );
}

export interface HubToolResult {
  envelope: ToolEnvelope;
  durationMs: number;
}

export class McpHub {
  private clients = new Map<string, Client>();
  private tools = new Map<string, ToolSpec & { server: string; tool: string }>();

  static async launch(servers: McpServerLaunch[], options: { timeoutMs?: number } = {}): Promise<McpHub> {
    const hub = new McpHub(options.timeoutMs);

    try {
      await Promise.all(
        servers.map((server) =>
          hub.connect(
            server.name,
            new StdioClientTransport({
              command: process.execPath,
              args: [resolveServerEntry(server.name)],
              env: { ...baseEnv(), ...server.env },
              stderr: 'pipe',
            }),
          ),
        ),
      );
    } catch (launchError) {
      await hub.close();
      throw launchError;
    }

    return hub;
  }

  constructor(private readonly timeoutMs = 25_000) {}

  async connect(name: string, transport: Transport): Promise<void> {
    const serverClient = new Client({ name: `aiops-engine:${name}`, version: '0.1.0' });

    await serverClient.connect(transport);
    this.clients.set(name, serverClient);
    const { tools } = await serverClient.listTools();

    for (const listedTool of tools) {
      const qualifiedName = qualifiedToolName(name, listedTool.name);

      this.tools.set(qualifiedName, {
        name: qualifiedName,
        server: name,
        tool: listedTool.name,
        description: listedTool.description ?? listedTool.name,
        parameters: listedTool.inputSchema as Record<string, unknown>,
      });
    }
  }

  specs(allowlist: readonly string[]): ToolSpec[] {
    return allowlist.flatMap((qualifiedName) => {
      const registeredTool = this.tools.get(qualifiedName);

      return registeredTool ? [{ name: registeredTool.name, description: registeredTool.description, parameters: registeredTool.parameters }] : [];
    });
  }

  has(qualified: string) {
    return this.tools.has(qualified);
  }

  async call(toolName: string, toolArguments: Record<string, unknown>): Promise<HubToolResult> {
    const registeredTool = this.tools.get(toolName);

    if (!registeredTool) throw new Error(`Ferramenta desconhecida: ${toolName}`);
    const serverClient = this.clients.get(registeredTool.server)!;
    const startedAt = Date.now();
    const toolResponse = await serverClient.callTool({ name: registeredTool.tool, arguments: toolArguments }, undefined, { timeout: this.timeoutMs });
    const toolEnvelope = (toolResponse.structuredContent as ToolEnvelope | undefined) ?? parseText(toolResponse.content);

    return { envelope: toolEnvelope, durationMs: Date.now() - startedAt };
  }

  async close(): Promise<void> {
    await Promise.allSettled([...this.clients.values()].map((serverClient) => serverClient.close()));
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
