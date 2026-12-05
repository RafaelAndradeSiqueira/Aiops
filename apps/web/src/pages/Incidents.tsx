import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { api, API_URL, canDo, loadSession } from '../api.js';
import { go, Link } from '../router.js';
import { Badge, Card, Empty, fmtDate, Loading, ModeBadge } from '../ui.js';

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
  const m = useMutation({
    mutationFn: () => api<{ id: string }>('/incidents', { method: 'POST', body: form }),
    onSuccess: (r) => (onDone(), go(`/incidents/${r.id}`)),
  });
  const submit = (e: FormEvent) => (e.preventDefault(), m.mutate());
  return (
    <form className="form-grid" onSubmit={submit}>
      <label>
        Serviço
        <select required value={form.serviceId} onChange={(e) => setForm({ ...form, serviceId: e.target.value })}>
          <option value="">Selecione…</option>
          {services.data?.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name} ({s.environment})
            </option>
          ))}
        </select>
      </label>
      <label>
        Severidade
        <select value={form.severity} onChange={(e) => setForm({ ...form, severity: e.target.value })}>
          {['SEV1', 'SEV2', 'SEV3', 'SEV4'].map((s) => (
            <option key={s}>{s}</option>
          ))}
        </select>
      </label>
      <label className="wide">
        Título
        <input required minLength={5} value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} />
      </label>
      <label className="wide">
        Descrição (sintomas observados)
        <textarea required minLength={5} rows={3} value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} />
      </label>
      {m.error && <p className="error wide">{(m.error as Error).message}</p>}
      <div className="wide">
        <button className="primary" disabled={m.isPending}>
          Abrir incidente
        </button>
      </div>
    </form>
  );
}

export function IncidentsPage({ role }: { role?: string }) {
  const [status, setStatus] = useState('');
  const [creating, setCreating] = useState(false);
  const qc = useQueryClient();
  const q = useQuery({
    queryKey: ['incidents', status],
    queryFn: () => api<{ items: IncidentRow[]; total: number }>(`/incidents?pageSize=50${status ? `&status=${status}` : ''}`),
    refetchInterval: 10_000,
  });
  return (
    <>
      <h1>Incidentes</h1>
      <Card
        title={`${q.data?.total ?? 0} incidente(s)`}
        actions={
          <>
            <select value={status} onChange={(e) => setStatus(e.target.value)} aria-label="Filtrar status">
              <option value="">Todos os status</option>
              {['OPEN', 'INVESTIGATING', 'AWAITING_APPROVAL', 'RECOVERING', 'RESOLVED', 'CLOSED'].map((s) => (
                <option key={s}>{s}</option>
              ))}
            </select>
            {canDo(role, 'write') && (
              <button className="primary" onClick={() => setCreating(!creating)}>
                {creating ? 'Cancelar' : 'Novo incidente'}
              </button>
            )}
          </>
        }
      >
        {creating && <CreateIncident onDone={() => (setCreating(false), qc.invalidateQueries({ queryKey: ['incidents'] }))} />}
        {!q.data ? (
          <Loading error={q.error} />
        ) : q.data.items.length === 0 ? (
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
              {q.data.items.map((i) => (
                <tr key={i.id}>
                  <td>
                    <Link to={`/incidents/${i.id}`}>{i.title}</Link>
                  </td>
                  <td>
                    {i.service.name} <span className="muted small">{i.service.environment}</span>
                  </td>
                  <td>
                    <Badge value={i.severity} />
                  </td>
                  <td>
                    <Badge value={i.status} />
                  </td>
                  <td>{i.investigations[0] ? <Badge value={i.investigations[0].status} /> : '—'}</td>
                  <td>{fmtDate(i.detectedAt)}</td>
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

export function IncidentDetailPage({ id, role }: { id: string; role?: string }) {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['incident', id], queryFn: () => api<IncidentDetail>(`/incidents/${id}`), refetchInterval: 5000 });
  const start = useMutation({
    mutationFn: () => api<{ id: string }>(`/incidents/${id}/investigations`, { method: 'POST', body: { idempotencyKey: `ui-${id}-${Date.now()}` } }),
    onSuccess: (r) => go(`/investigations/${r.id}`),
  });
  const close = useMutation({
    mutationFn: () => api(`/incidents/${id}`, { method: 'PATCH', body: { status: 'CLOSED' } }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['incident', id] }),
  });
  const report = async () => {
    const s = loadSession()!;
    const res = await fetch(`${API_URL}/reports/incidents/${id}?format=markdown`, {
      headers: { authorization: `Bearer ${s.accessToken}`, 'x-organization-id': s.orgId },
    });
    const blob = new Blob([await res.text()], { type: 'text/markdown' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `incidente-${id}.md`;
    a.click();
  };
  if (!q.data) return <Loading error={q.error} />;
  const i = q.data;
  const active = i.investigations.some((v) => ['QUEUED', 'RUNNING', 'AWAITING_APPROVAL', 'EXECUTING'].includes(v.status));
  const closed = ['RESOLVED', 'CLOSED'].includes(i.status);
  return (
    <>
      <p className="crumbs">
        <Link to="/incidents">Incidentes</Link> /
      </p>
      <h1>
        {i.title} <Badge value={i.severity} /> <Badge value={i.status} />
      </h1>
      <Card
        title="Detalhes"
        actions={
          <>
            {canDo(role, 'start') && !closed && (
              <button
                className="primary"
                disabled={active || start.isPending}
                onClick={() => start.mutate()}
                title={active ? 'Já existe investigação ativa' : ''}
              >
                Iniciar investigação
              </button>
            )}
            {canDo(role, 'write') && !closed && !active && <button onClick={() => close.mutate()}>Fechar</button>}
            <button onClick={report}>Relatório (.md)</button>
          </>
        }
      >
        {start.error && <p className="error">{(start.error as Error).message}</p>}
        <dl className="kv">
          <dt>Serviço</dt>
          <dd>
            {i.service.name} · {i.environment} · projeto {i.service.project.name}
          </dd>
          <dt>Detectado</dt>
          <dd>{fmtDate(i.detectedAt)}</dd>
          <dt>Resolvido</dt>
          <dd>{fmtDate(i.resolvedAt)}</dd>
        </dl>
        <p className="pre">{i.description}</p>
      </Card>
      <Card title="Investigações">
        {i.investigations.length === 0 ? (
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
              {i.investigations.map((v) => (
                <tr key={v.id}>
                  <td>
                    <Link to={`/investigations/${v.id}`}>{fmtDate(v.createdAt)}</Link>
                  </td>
                  <td>
                    <Badge value={v.status} />
                  </td>
                  <td>
                    <ModeBadge mode={v.llmMode} model={v.model} />
                  </td>
                  <td>{v.summary ?? '—'}</td>
                  <td>{v.toolCalls}</td>
                  <td>{v.totalTokens}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>
      <Card title="Linha do tempo">
        <ol className="timeline">
          {i.history.map((h) => (
            <li key={h.id}>
              <span className="muted small">{fmtDate(h.createdAt)}</span> <code>{h.eventType}</code> {h.message}
            </li>
          ))}
        </ol>
      </Card>
    </>
  );
}
