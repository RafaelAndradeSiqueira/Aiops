import { createHash } from 'node:crypto';
import { EMBEDDING_DIMENSIONS } from '@aiops/database';

export interface EmbeddingProvider {
  readonly model: string;
  embed(text: string): Promise<number[]>;
}

export class LocalHashEmbedding implements EmbeddingProvider {
  readonly model = `local-hash-v1-${EMBEDDING_DIMENSIONS}`;

  async embed(text: string): Promise<number[]> {
    const vector = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
    const tokens = text
      .toLowerCase()
      .normalize('NFD')
      .replace(/[̀-ͯ]/g, '')
      .split(/[^a-z0-9_]+/)
      .filter((token) => token.length > 2);
    const features = [...tokens, ...tokens.slice(1).map((token, index) => `${tokens[index]}_${token}`)];

    for (const feature of features) {
      const digest = createHash('sha256').update(feature).digest();
      const bucket = digest.readUInt32BE(0) % EMBEDDING_DIMENSIONS;

      vector[bucket]! += (digest[4]! & 1) === 0 ? 1 : -1;
    }

    const norm = Math.sqrt(vector.reduce((sum, component) => sum + component * component, 0)) || 1;

    return vector.map((component) => component / norm);
  }
}

export class OpenRouterEmbedding implements EmbeddingProvider {
  constructor(
    readonly model: string,
    private readonly apiKey: string,
    private readonly baseURL: string,
  ) {}

  async embed(text: string): Promise<number[]> {
    const response = await fetch(`${this.baseURL.replace(/\/$/, '')}/embeddings`, {
      method: 'POST',
      headers: { authorization: `Bearer ${this.apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: this.model, input: text.slice(0, 8000), dimensions: EMBEDDING_DIMENSIONS }),
      signal: AbortSignal.timeout(30_000),
    });

    if (!response.ok) throw new Error(`Falha no provedor de embeddings: HTTP ${response.status}`);
    const body = (await response.json()) as { data: Array<{ embedding: number[] }> };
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
