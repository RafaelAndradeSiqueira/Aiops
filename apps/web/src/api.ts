/** Cliente HTTP da API. O token fica em sessionStorage (some ao fechar a aba); nenhum segredo de integração chega ao frontend. */
export const API_URL = (import.meta.env.VITE_API_URL as string | undefined) ?? 'http://localhost:3000';

export interface Session {
  accessToken: string;
  user: { id: string; email: string; name: string };
  organizations: Array<{ id: string; name: string; slug: string; role: 'OWNER' | 'ADMIN' | 'RESPONDER' | 'VIEWER' }>;
  orgId: string;
}

const KEY = 'aiops.session';
export const loadSession = (): Session | null => {
  try {
    return JSON.parse(sessionStorage.getItem(KEY) ?? 'null') as Session | null;
  } catch {
    return null;
  }
};
export const saveSession = (s: Session | null) => (s ? sessionStorage.setItem(KEY, JSON.stringify(s)) : sessionStorage.removeItem(KEY));

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

export async function api<T>(path: string, init: { method?: string; body?: unknown; raw?: boolean } = {}): Promise<T> {
  const s = loadSession();
  const res = await fetch(`${API_URL}${path}`, {
    method: init.method ?? 'GET',
    headers: {
      'content-type': 'application/json',
      ...(s ? { authorization: `Bearer ${s.accessToken}`, 'x-organization-id': s.orgId } : {}),
    },
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
  });
  if (res.status === 401 && s) {
    saveSession(null);
    location.hash = '#/login';
  }
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { message?: string | string[] };
    throw new ApiError(res.status, Array.isArray(body.message) ? body.message.join('; ') : (body.message ?? `HTTP ${res.status}`));
  }
  if (res.status === 204) return undefined as T;
  return (init.raw ? res.text() : res.json()) as Promise<T>;
}

export function eventsUrl(investigationId: string) {
  const s = loadSession()!;
  // EventSource não envia headers: token e organização vão na query apenas nesta rota (AllowQueryToken).
  return `${API_URL}/investigations/${investigationId}/events?access_token=${encodeURIComponent(s.accessToken)}&org=${encodeURIComponent(s.orgId)}`;
}

export const canDo = (role: string | undefined, perm: 'write' | 'decide' | 'admin' | 'start') =>
  perm === 'start' || perm === 'write' ? ['OWNER', 'ADMIN', 'RESPONDER'].includes(role ?? '') : ['OWNER', 'ADMIN'].includes(role ?? '');
