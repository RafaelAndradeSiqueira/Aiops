import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { api, can } from '../api.js';
import type { Role } from '@aiops/shared-types';
import { Badge, Card, Empty, fmtDate, Loading } from '../ui.js';

interface Integration {
  id: string;
  provider: string;
  name: string;
  config: Record<string, string>;
  configuredSecrets: string[];
  status: string;
  statusMessage: string | null;
  lastCheckedAt: string | null;
}
interface List {
  providers: Record<string, { config: string[]; secrets: string[] }>;
  items: Integration[];
}

export function IntegrationsPage({ role }: { role?: Role | undefined }) {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['integrations'], queryFn: () => api<List>('/integrations') });
  const admin = can(role, 'integrations:write');
  const test = useMutation({
    mutationFn: (id: string) => api(`/integrations/${id}/test`, { method: 'POST' }),
    onSettled: () => qc.invalidateQueries({ queryKey: ['integrations'] }),
  });
  const [provider, setProvider] = useState('');
  const [name, setName] = useState('');
  const [fields, setFields] = useState<Record<string, string>>({});
  const spec = provider && q.data ? q.data.providers[provider] : undefined;
  const create = useMutation({
    mutationFn: () => {
      const pick = (keys: string[]) => Object.fromEntries(keys.filter((k) => fields[k]).map((k) => [k, fields[k]!]));

      return api('/integrations', { method: 'POST', body: { provider, name, config: pick(spec!.config), secrets: pick(spec!.secrets) } });
    },
    onSuccess: () => (setFields({}), setName(''), setProvider(''), qc.invalidateQueries({ queryKey: ['integrations'] })),
  });

  if (!q.data) return <Loading error={q.error} />;

  return (
    <>
      <h1>Integrações</h1>
      <p className="muted">
        Segredos são gravados criptografados (AES-256-GCM) e nunca retornam ao navegador; apenas os nomes das chaves configuradas são exibidos. Integrações
        ausentes aparecem como não configuradas — nada é simulado.
      </p>
      <Card>
        {q.data.items.length === 0 ? (
          <Empty>Nenhuma integração.</Empty>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Provedor</th>
                <th>Nome</th>
                <th>Configuração</th>
                <th>Segredos</th>
                <th>Status</th>
                <th>Verificado</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {q.data.items.map((i) => (
                <tr key={i.id}>
                  <td>{i.provider}</td>
                  <td>{i.name}</td>
                  <td className="small">
                    {Object.entries(i.config)
                      .map(([k, v]) => `${k}=${v}`)
                      .join(' · ') || '—'}
                  </td>
                  <td className="small">{i.configuredSecrets.map((s) => `${s} ●●●●`).join(', ') || '—'}</td>
                  <td>
                    <Badge value={i.status} /> <span className="muted small">{i.statusMessage}</span>
                  </td>
                  <td className="small">{fmtDate(i.lastCheckedAt)}</td>
                  <td>
                    {admin && (
                      <button disabled={test.isPending} onClick={() => test.mutate(i.id)}>
                        Testar
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>
      {admin && (
        <Card title="Nova integração">
          <form className="form-grid" onSubmit={(e: FormEvent) => (e.preventDefault(), create.mutate())}>
            <label>
              Provedor
              <select required value={provider} onChange={(e) => (setProvider(e.target.value), setFields({}))}>
                <option value="">Selecione…</option>
                {Object.keys(q.data.providers).map((p) => (
                  <option key={p}>{p}</option>
                ))}
              </select>
            </label>
            <label>
              Nome
              <input required minLength={2} value={name} onChange={(e) => setName(e.target.value)} />
            </label>
            {spec?.config.map((k) => (
              <label key={k}>
                {k}
                <input value={fields[k] ?? ''} onChange={(e) => setFields({ ...fields, [k]: e.target.value })} />
              </label>
            ))}
            {spec?.secrets.map((k) => (
              <label key={k}>
                {k} (segredo)
                <input type="password" autoComplete="off" value={fields[k] ?? ''} onChange={(e) => setFields({ ...fields, [k]: e.target.value })} />
              </label>
            ))}
            {create.error && <p className="error wide">{(create.error as Error).message}</p>}
            <div className="wide">
              <button className="primary" disabled={!spec}>
                Salvar
              </button>
            </div>
          </form>
        </Card>
      )}
    </>
  );
}
