import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { api, can } from '../api.js';
import { INCIDENT_STATUSES, SEVERITIES, type Role } from '@aiops/shared-types';
import { go, Link } from '../router.js';
import { Badge, bindField, Card, Empty, formatDate, Loading, ModeBadge } from '../ui.js';

interface IncidentRow {
  id: string;
  title: string;
  severity: string;
  status: string;
  detectedAt: string;
  service: { name: string; environment: string };
  investigations: Array<{ id: string; status: string; llmMode: string }>;
}
interface Service {
  id: string;
  name: string;
  environment: string;
}

function CreateIncident({ onDone }: { onDone: () => void }) {
  const services = useQuery({ queryKey: ['services'], queryFn: () => api<Service[]>('/services') });
  const [form, setForm] = useState({ serviceId: '', title: '', description: '', severity: 'SEV2' });
  const createIncident = useMutation({
    mutationFn: () => api<{ id: string }>('/incidents', { method: 'POST', body: form }),
    onSuccess: (created) => (onDone(), go(`/incidents/${created.id}`)),
  });
  const submit = (event: FormEvent) => (event.preventDefault(), createIncident.mutate());

  return (
    <form className="form-grid" onSubmit={submit}>
      <label>
        Serviço
        <select required {...bindField(form, setForm, 'serviceId')}>
          <option value="">Selecione…</option>
          {services.data?.map((service) => (
            <option key={service.id} value={service.id}>
              {service.name} ({service.environment})
            </option>
          ))}
        </select>
      </label>
      <label>
        Severidade
        <select {...bindField(form, setForm, 'severity')}>
          {SEVERITIES.map((severity) => (
            <option key={severity}>{severity}</option>
          ))}
        </select>
      </label>
      <label className="wide">
        Título
        <input required minLength={5} {...bindField(form, setForm, 'title')} />
      </label>
      <label className="wide">
        Descrição (sintomas observados)
        <textarea required minLength={5} rows={3} {...bindField(form, setForm, 'description')} />
      </label>
      {createIncident.error && <p className="error wide">{(createIncident.error as Error).message}</p>}
      <div className="wide">
        <button className="primary" disabled={createIncident.isPending}>
          Abrir incidente
        </button>
      </div>
    </form>
  );
}

export function IncidentsPage({ role }: { role?: Role | undefined }) {
  const [status, setStatus] = useState('');
  const [creating, setCreating] = useState(false);
  const queryClient = useQueryClient();
  const incidents = useQuery({
    queryKey: ['incidents', status],
    queryFn: () => api<{ items: IncidentRow[]; total: number }>(`/incidents?pageSize=50${status ? `&status=${status}` : ''}`),
    refetchInterval: 10_000,
  });

  return (
    <>
      <h1>Incidentes</h1>
      <Card
        title={`${incidents.data?.total ?? 0} incidente(s)`}
        actions={
          <>
            <select value={status} onChange={(event) => setStatus(event.target.value)} aria-label="Filtrar status">
              <option value="">Todos os status</option>
              {INCIDENT_STATUSES.map((status) => (
                <option key={status}>{status}</option>
              ))}
            </select>
            {can(role, 'incidents:write') && (
              <button className="primary" onClick={() => setCreating(!creating)}>
                {creating ? 'Cancelar' : 'Novo incidente'}
              </button>
            )}
          </>
        }
      >
        {creating && <CreateIncident onDone={() => (setCreating(false), queryClient.invalidateQueries({ queryKey: ['incidents'] }))} />}
        {!incidents.data ? (
          <Loading error={incidents.error} />
        ) : incidents.data.items.length === 0 ? (
          <Empty>Nenhum incidente encontrado.</Empty>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Título</th>
                <th>Serviço</th>
                <th>Severidade</th>
                <th>Status</th>
                <th>Última investigação</th>
                <th>Detectado</th>
              </tr>
            </thead>
            <tbody>
              {incidents.data.items.map((incident) => (
                <tr key={incident.id}>
                  <td>
                    <Link to={`/incidents/${incident.id}`}>{incident.title}</Link>
                  </td>
                  <td>
                    {incident.service.name} <span className="muted small">{incident.service.environment}</span>
                  </td>
                  <td>
                    <Badge value={incident.severity} />
                  </td>
                  <td>
                    <Badge value={incident.status} />
                  </td>
                  <td>{incident.investigations[0] ? <Badge value={incident.investigations[0].status} /> : '—'}</td>
                  <td>{formatDate(incident.detectedAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>
    </>
  );
}

interface IncidentDetail {
  id: string;
  title: string;
  description: string;
  severity: string;
  status: string;
  environment: string;
  detectedAt: string;
  resolvedAt: string | null;
  service: { name: string; project: { name: string } };
  investigations: Array<{
    id: string;
    status: string;
    llmMode: string;
    model: string | null;
    summary: string | null;
    createdAt: string;
    toolCalls: number;
    llmCalls: number;
    totalTokens: number;
  }>;
  history: Array<{ id: string; eventType: string; message: string; createdAt: string }>;
}

export function IncidentDetailPage({ id, role }: { id: string; role?: Role | undefined }) {
  const queryClient = useQueryClient();
  const incidentQuery = useQuery({ queryKey: ['incident', id], queryFn: () => api<IncidentDetail>(`/incidents/${id}`), refetchInterval: 5000 });
  const start = useMutation({
    mutationFn: () => api<{ id: string }>(`/incidents/${id}/investigations`, { method: 'POST', body: { idempotencyKey: `ui-${id}-${Date.now()}` } }),
    onSuccess: (started) => go(`/investigations/${started.id}`),
  });
  const close = useMutation({
    mutationFn: () => api(`/incidents/${id}`, { method: 'PATCH', body: { status: 'CLOSED' } }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['incident', id] }),
  });

  const downloadReport = async () => {
    const markdown = await api<string>(`/reports/incidents/${id}?format=markdown`, { raw: true });
    const blob = new Blob([markdown], { type: 'text/markdown' });
    const link = document.createElement('a');

    link.href = URL.createObjectURL(blob);
    link.download = `incidente-${id}.md`;
    link.click();
  };

  if (!incidentQuery.data) return <Loading error={incidentQuery.error} />;
  const incident = incidentQuery.data;
  const active = incident.investigations.some((investigation) => ['QUEUED', 'RUNNING', 'AWAITING_APPROVAL', 'EXECUTING'].includes(investigation.status));
  const closed = ['RESOLVED', 'CLOSED'].includes(incident.status);

  return (
    <>
      <p className="crumbs">
        <Link to="/incidents">Incidentes</Link> /
      </p>
      <h1>
        {incident.title} <Badge value={incident.severity} /> <Badge value={incident.status} />
      </h1>
      <Card
        title="Detalhes"
        actions={
          <>
            {can(role, 'investigations:start') && !closed && (
              <button
                className="primary"
                disabled={active || start.isPending}
                onClick={() => start.mutate()}
                title={active ? 'Já existe investigação ativa' : ''}
              >
                Iniciar investigação
              </button>
            )}
            {can(role, 'incidents:write') && !closed && !active && <button onClick={() => close.mutate()}>Fechar</button>}
            <button onClick={downloadReport}>Relatório (.md)</button>
          </>
        }
      >
        {start.error && <p className="error">{(start.error as Error).message}</p>}
        <dl className="kv">
          <dt>Serviço</dt>
          <dd>
            {incident.service.name} · {incident.environment} · projeto {incident.service.project.name}
          </dd>
          <dt>Detectado</dt>
          <dd>{formatDate(incident.detectedAt)}</dd>
          <dt>Resolvido</dt>
          <dd>{formatDate(incident.resolvedAt)}</dd>
        </dl>
        <p className="pre">{incident.description}</p>
      </Card>
      <Card title="Investigações">
        {incident.investigations.length === 0 ? (
          <Empty>Nenhuma investigação iniciada.</Empty>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Início</th>
                <th>Status</th>
                <th>Modo</th>
                <th>Resumo</th>
                <th>Ferramentas</th>
                <th>Tokens</th>
              </tr>
            </thead>
            <tbody>
              {incident.investigations.map((investigation) => (
                <tr key={investigation.id}>
                  <td>
                    <Link to={`/investigations/${investigation.id}`}>{formatDate(investigation.createdAt)}</Link>
                  </td>
                  <td>
                    <Badge value={investigation.status} />
                  </td>
                  <td>
                    <ModeBadge mode={investigation.llmMode} model={investigation.model} />
                  </td>
                  <td>{investigation.summary ?? '—'}</td>
                  <td>{investigation.toolCalls}</td>
                  <td>{investigation.totalTokens}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>
      <Card title="Linha do tempo">
        <ol className="timeline">
          {incident.history.map((entry) => (
            <li key={entry.id}>
              <span className="muted small">{formatDate(entry.createdAt)}</span> <code>{entry.eventType}</code> {entry.message}
            </li>
          ))}
        </ol>
      </Card>
    </>
  );
}
