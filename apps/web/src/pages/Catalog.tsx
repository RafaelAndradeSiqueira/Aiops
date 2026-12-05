import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { api, canDo } from '../api.js';
import { Badge, Card, Empty, Loading } from '../ui.js';

interface Project {
  id: string;
  name: string;
  description: string | null;
  _count: { services: number; integrations: number };
}
interface Service {
  id: string;
  name: string;
  environment: string;
  healthUrl: string | null;
  telemetry: Record<string, string>;
  project: { name: string };
  openIncidents: number;
  worstOpenSeverity: string | null;
}

export function CatalogPage({ role }: { role?: string }) {
  const qc = useQueryClient();
  const projects = useQuery({ queryKey: ['projects'], queryFn: () => api<Project[]>('/projects') });
  const services = useQuery({ queryKey: ['services'], queryFn: () => api<Service[]>('/services') });
  const admin = canDo(role, 'admin');
  const [p, setP] = useState({ name: '', description: '' });
  const [s, setS] = useState({ projectId: '', name: '', environment: 'production', healthUrl: '', prometheusJob: '', lokiService: '' });
  const createP = useMutation({
    mutationFn: () => api('/projects', { method: 'POST', body: { name: p.name, description: p.description || undefined } }),
    onSuccess: () => (setP({ name: '', description: '' }), qc.invalidateQueries({ queryKey: ['projects'] })),
  });
  const createS = useMutation({
    mutationFn: () =>
      api('/services', {
        method: 'POST',
        body: {
          projectId: s.projectId,
          name: s.name,
          environment: s.environment,
          healthUrl: s.healthUrl || undefined,
          telemetry: { prometheusJob: s.prometheusJob || s.name, lokiService: s.lokiService || s.name },
        },
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['services'] }),
  });
  return (
    <>
      <h1>Projetos e serviços</h1>
      <Card title="Projetos">
        {!projects.data ? (
          <Loading error={projects.error} />
        ) : projects.data.length === 0 ? (
          <Empty>Nenhum projeto.</Empty>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Nome</th>
                <th>Descrição</th>
                <th>Serviços</th>
                <th>Integrações</th>
              </tr>
            </thead>
            <tbody>
              {projects.data.map((x) => (
                <tr key={x.id}>
                  <td>{x.name}</td>
                  <td>{x.description ?? '—'}</td>
                  <td>{x._count.services}</td>
                  <td>{x._count.integrations}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {admin && (
          <form className="inline-form" onSubmit={(e: FormEvent) => (e.preventDefault(), createP.mutate())}>
            <input required minLength={2} placeholder="Novo projeto" value={p.name} onChange={(e) => setP({ ...p, name: e.target.value })} />
            <input placeholder="Descrição" value={p.description} onChange={(e) => setP({ ...p, description: e.target.value })} />
            <button className="primary">Criar</button>
            {createP.error && <span className="error">{(createP.error as Error).message}</span>}
          </form>
        )}
      </Card>
      <Card title="Serviços">
        {!services.data ? (
          <Loading error={services.error} />
        ) : services.data.length === 0 ? (
          <Empty>Nenhum serviço.</Empty>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Serviço</th>
                <th>Projeto</th>
                <th>Ambiente</th>
                <th>Telemetria</th>
                <th>Health</th>
                <th>Incidentes abertos</th>
              </tr>
            </thead>
            <tbody>
              {services.data.map((x) => (
                <tr key={x.id}>
                  <td>{x.name}</td>
                  <td>{x.project.name}</td>
                  <td>{x.environment}</td>
                  <td className="small">
                    {Object.entries(x.telemetry)
                      .map(([k, v]) => `${k}=${v}`)
                      .join(' · ')}
                  </td>
                  <td className="small">{x.healthUrl ?? '—'}</td>
                  <td>
                    {x.openIncidents} {x.worstOpenSeverity && <Badge value={x.worstOpenSeverity} />}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {admin && (
          <form className="form-grid" onSubmit={(e: FormEvent) => (e.preventDefault(), createS.mutate())}>
            <label>
              Projeto
              <select required value={s.projectId} onChange={(e) => setS({ ...s, projectId: e.target.value })}>
                <option value="">Selecione…</option>
                {projects.data?.map((x) => (
                  <option key={x.id} value={x.id}>
                    {x.name}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Nome
              <input required pattern="[a-z0-9][a-z0-9\-_.]{1,62}" value={s.name} onChange={(e) => setS({ ...s, name: e.target.value })} />
            </label>
            <label>
              Ambiente
              <select value={s.environment} onChange={(e) => setS({ ...s, environment: e.target.value })}>
                {['production', 'staging', 'development', 'lab'].map((x) => (
                  <option key={x}>{x}</option>
                ))}
              </select>
            </label>
            <label>
              Health URL (hosts permitidos)
              <input value={s.healthUrl} onChange={(e) => setS({ ...s, healthUrl: e.target.value })} />
            </label>
            <label>
              Job Prometheus
              <input value={s.prometheusJob} onChange={(e) => setS({ ...s, prometheusJob: e.target.value })} placeholder="= nome" />
            </label>
            <label>
              Serviço no Loki
              <input value={s.lokiService} onChange={(e) => setS({ ...s, lokiService: e.target.value })} placeholder="= nome" />
            </label>
            {createS.error && <p className="error wide">{(createS.error as Error).message}</p>}
            <div className="wide">
              <button className="primary">Cadastrar serviço</button>
            </div>
          </form>
        )}
      </Card>
    </>
  );
}
