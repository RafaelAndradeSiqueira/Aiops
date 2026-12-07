import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { api, can } from '../api.js';
import type { Role } from '@aiops/shared-types';
import { Badge, Card, Empty, formatDate, Loading } from '../ui.js';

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
  const queryClient = useQueryClient();
  const integrations = useQuery({ queryKey: ['integrations'], queryFn: () => api<List>('/integrations') });
  const admin = can(role, 'integrations:write');
  const test = useMutation({
    mutationFn: (id: string) => api(`/integrations/${id}/test`, { method: 'POST' }),
    onSettled: () => queryClient.invalidateQueries({ queryKey: ['integrations'] }),
  });
  const [provider, setProvider] = useState('');
  const [name, setName] = useState('');
  const [fields, setFields] = useState<Record<string, string>>({});
  const spec = provider && integrations.data ? integrations.data.providers[provider] : undefined;
  const create = useMutation({
    mutationFn: () => {
      const pick = (keys: string[]) => Object.fromEntries(keys.filter((key) => fields[key]).map((key) => [key, fields[key]!]));

      return api('/integrations', { method: 'POST', body: { provider, name, config: pick(spec!.config), secrets: pick(spec!.secrets) } });
    },
    onSuccess: () => (setFields({}), setName(''), setProvider(''), queryClient.invalidateQueries({ queryKey: ['integrations'] })),
  });

  if (!integrations.data) return <Loading error={integrations.error} />;

  return (
    <>
      <h1>Integrações</h1>
      <p className="muted">
        Segredos são gravados criptografados (AES-256-GCM) e nunca retornam ao navegador; apenas os nomes das chaves configuradas são exibidos. Integrações
        ausentes aparecem como não configuradas — nada é simulado.
      </p>
      <Card>
        {integrations.data.items.length === 0 ? (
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
              {integrations.data.items.map((integration) => (
                <tr key={integration.id}>
                  <td>{integration.provider}</td>
                  <td>{integration.name}</td>
                  <td className="small">
                    {Object.entries(integration.config)
                      .map(([key, value]) => `${key}=${value}`)
                      .join(' · ') || '—'}
                  </td>
                  <td className="small">{integration.configuredSecrets.map((secretName) => `${secretName} ●●●●`).join(', ') || '—'}</td>
                  <td>
                    <Badge value={integration.status} /> <span className="muted small">{integration.statusMessage}</span>
                  </td>
                  <td className="small">{formatDate(integration.lastCheckedAt)}</td>
                  <td>
                    {admin && (
                      <button disabled={test.isPending} onClick={() => test.mutate(integration.id)}>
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
          <form className="form-grid" onSubmit={(event: FormEvent) => (event.preventDefault(), create.mutate())}>
            <label>
              Provedor
              <select required value={provider} onChange={(event) => (setProvider(event.target.value), setFields({}))}>
                <option value="">Selecione…</option>
                {Object.keys(integrations.data.providers).map((providerName) => (
                  <option key={providerName}>{providerName}</option>
                ))}
              </select>
            </label>
            <label>
              Nome
              <input required minLength={2} value={name} onChange={(event) => setName(event.target.value)} />
            </label>
            {spec?.config.map((field) => (
              <label key={field}>
                {field}
                <input value={fields[field] ?? ''} onChange={(event) => setFields({ ...fields, [field]: event.target.value })} />
              </label>
            ))}
            {spec?.secrets.map((field) => (
              <label key={field}>
                {field} (segredo)
                <input
                  type="password"
                  autoComplete="off"
                  value={fields[field] ?? ''}
                  onChange={(event) => setFields({ ...fields, [field]: event.target.value })}
                />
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
