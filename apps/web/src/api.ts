import { hasPermission, type Permission, type Role } from '@aiops/shared-types';

export const API_URL = (import.meta.env.VITE_API_URL as string | undefined) ?? 'http://localhost:3000';

export interface Session {
  accessToken: string;
  user: { id: string; email: string; name: string };
  organizations: Array<{ id: string; name: string; slug: string; role: Role }>;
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

export const saveSession = (session: Session | null) => (session ? sessionStorage.setItem(KEY, JSON.stringify(session)) : sessionStorage.removeItem(KEY));

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

export async function api<T>(path: string, init: { method?: string; body?: unknown; raw?: boolean } = {}): Promise<T> {
  const session = loadSession();
  const response = await fetch(`${API_URL}${path}`, {
    method: init.method ?? 'GET',
    headers: {
      'content-type': 'application/json',
      ...(session ? { authorization: `Bearer ${session.accessToken}`, 'x-organization-id': session.orgId } : {}),
    },
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
  });

  if (response.status === 401 && session) {
    saveSession(null);
    location.hash = '#/login';
  }

  if (!response.ok) {
    const body = (await response.json().catch(() => ({}))) as { message?: string | string[] };

    throw new ApiError(response.status, Array.isArray(body.message) ? body.message.join('; ') : (body.message ?? `HTTP ${response.status}`));
  }

  if (response.status === 204) return undefined as T;

  return (init.raw ? response.text() : response.json()) as Promise<T>;
}

export function eventsUrl(investigationId: string) {
  const session = loadSession()!;

  return `${API_URL}/investigations/${investigationId}/events?access_token=${encodeURIComponent(session.accessToken)}&org=${encodeURIComponent(session.orgId)}`;
}

export const can = (role: Role | undefined, permission: Permission) => role !== undefined && hasPermission(role, permission);
