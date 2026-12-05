import { createHash } from 'node:crypto';
import { EMBEDDING_DIMENSIONS } from '@aiops/database';

export interface EmbeddingProvider {
  /** Identificador gravado junto ao vetor; buscas só comparam vetores do mesmo modelo. */
  readonly model: string;
  embed(text: string): Promise<number[]>;
}

/**
 * Embedding LÉXICO determinístico (feature hashing de tokens e bigramas, L2 normalizado).
 * Não é semântico; serve como estratégia local sem custo e sem dependência externa.
 */
export class LocalHashEmbedding implements EmbeddingProvider {
  readonly model = `local-hash-v1-${EMBEDDING_DIMENSIONS}`;

  async embed(text: string): Promise<number[]> {
    const v = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
    const tokens = text
      .toLowerCase()
      .normalize('NFD')
      .replace(/[̀-ͯ]/g, '')
      .split(/[^a-z0-9_]+/)
      .filter((t) => t.length > 2);
    const features = [...tokens, ...tokens.slice(1).map((t, i) => `${tokens[i]}_${t}`)];
    for (const f of features) {
      const h = createHash('sha256').update(f).digest();
      const idx = h.readUInt32BE(0) % EMBEDDING_DIMENSIONS;
      v[idx]! += (h[4]! & 1) === 0 ? 1 : -1;
    }
    const norm = Math.sqrt(v.reduce((a, x) => a + x * x, 0)) || 1;
    return v.map((x) => x / norm);
  }
}

/** Embeddings via OpenRouter (endpoint compatível com OpenAI /embeddings). */
export class OpenRouterEmbedding implements EmbeddingProvider {
  constructor(
    readonly model: string,
    private readonly apiKey: string,
    private readonly baseURL: string,
  ) {}

  async embed(text: string): Promise<number[]> {
    const res = await fetch(`${this.baseURL.replace(/\/$/, '')}/embeddings`, {
      method: 'POST',
      headers: { authorization: `Bearer ${this.apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: this.model, input: text.slice(0, 8000), dimensions: EMBEDDING_DIMENSIONS }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) throw new Error(`Falha no provedor de embeddings: HTTP ${res.status}`);
    const body = (await res.json()) as { data: Array<{ embedding: number[] }> };
    const vec = body.data[0]?.embedding;
    if (!vec || vec.length !== EMBEDDING_DIMENSIONS) throw new Error(`Embedding com dimensão inesperada (${vec?.length})`);
    return vec;
  }
}

export function createEmbeddingProvider(env: {
  EMBEDDINGS_PROVIDER: string;
  EMBEDDINGS_MODEL: string;
  OPENROUTER_API_KEY?: string | undefined;
  OPENROUTER_BASE_URL: string;
}): EmbeddingProvider {
  if (env.EMBEDDINGS_PROVIDER === 'openrouter') {
    if (!env.OPENROUTER_API_KEY) throw new Error('EMBEDDINGS_PROVIDER=openrouter requer OPENROUTER_API_KEY');
    return new OpenRouterEmbedding(env.EMBEDDINGS_MODEL, env.OPENROUTER_API_KEY, env.OPENROUTER_BASE_URL);
  }
  return new LocalHashEmbedding();
}
