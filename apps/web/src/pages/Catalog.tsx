import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { api, can } from '../api.js';
import { ENVIRONMENTS, type Role } from '@aiops/shared-types';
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

export function CatalogPage({ role }: { role?: Role | undefined }) {
  const qc = useQueryClient();
  const projects = useQuery({ queryKey: ['projects'], queryFn: () => api<Project[]>('/projects') });
  const services = useQuery({ queryKey: ['services'], queryFn: () => api<Service[]>('/services') });
  const canEdit = can(role, 'projects:write');
  const [projectForm, setProjectForm] = useState({ name: '', description: '' });
  const [serviceForm, setServiceForm] = useState({ projectId: '', name: '', environment: 'production', healthUrl: '', prometheusJob: '', lokiService: '' });
  const createProject = useMutation({
    mutationFn: () => api('/projects', { method: 'POST', body: { name: projectForm.name, description: projectForm.description || undefined } }),
    onSuccess: () => (setProjectForm({ name: '', description: '' }), qc.invalidateQueries({ queryKey: ['projects'] })),
  });
  const createService = useMutation({
    mutationFn: () =>
      api('/services', {
        method: 'POST',
        body: {
          projectId: serviceForm.projectId,
          name: serviceForm.name,
          environment: serviceForm.environment,
          healthUrl: serviceForm.healthUrl || undefined,
          telemetry: { prometheusJob: serviceForm.prometheusJob || serviceForm.name, lokiService: serviceForm.lokiService || serviceForm.name },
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
              {projects.data.map((item) => (
                <tr key={item.id}>
                  <td>{item.name}</td>
                  <td>{item.description ?? '—'}</td>
                  <td>{item._count.services}</td>
                  <td>{item._count.integrations}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {canEdit && (
          <form className="inline-form" onSubmit={(e: FormEvent) => (e.preventDefault(), createProject.mutate())}>
            <input
              required
              minLength={2}
              placeholder="Novo projeto"
              value={projectForm.name}
              onChange={(e) => setProjectForm({ ...projectForm, name: e.target.value })}
            />
            <input placeholder="Descrição" value={projectForm.description} onChange={(e) => setProjectForm({ ...projectForm, description: e.target.value })} />
            <button className="primary">Criar</button>
            {createProject.error && <span className="error">{(createProject.error as Error).message}</span>}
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
              {services.data.map((item) => (
                <tr key={item.id}>
                  <td>{item.name}</td>
                  <td>{item.project.name}</td>
                  <td>{item.environment}</td>
                  <td className="small">
                    {Object.entries(item.telemetry)
                      .map(([k, v]) => `${k}=${v}`)
                      .join(' · ')}
                  </td>
                  <td className="small">{item.healthUrl ?? '—'}</td>
                  <td>
                    {item.openIncidents} {item.worstOpenSeverity && <Badge value={item.worstOpenSeverity} />}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {canEdit && (
          <form className="form-grid" onSubmit={(e: FormEvent) => (e.preventDefault(), createService.mutate())}>
            <label>
              Projeto
              <select required value={serviceForm.projectId} onChange={(e) => setServiceForm({ ...serviceForm, projectId: e.target.value })}>
                <option value="">Selecione…</option>
                {projects.data?.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.name}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Nome
              <input
                required
                pattern="[a-z0-9][a-z0-9\-_.]{1,62}"
                value={serviceForm.name}
                onChange={(e) => setServiceForm({ ...serviceForm, name: e.target.value })}
              />
            </label>
            <label>
              Ambiente
              <select value={serviceForm.environment} onChange={(e) => setServiceForm({ ...serviceForm, environment: e.target.value })}>
                {ENVIRONMENTS.map((environment) => (
                  <option key={environment}>{environment}</option>
                ))}
              </select>
            </label>
            <label>
              Health URL (hosts permitidos)
              <input value={serviceForm.healthUrl} onChange={(e) => setServiceForm({ ...serviceForm, healthUrl: e.target.value })} />
            </label>
            <label>
              Job Prometheus
              <input
                value={serviceForm.prometheusJob}
                onChange={(e) => setServiceForm({ ...serviceForm, prometheusJob: e.target.value })}
                placeholder="= nome"
              />
            </label>
            <label>
              Serviço no Loki
              <input value={serviceForm.lokiService} onChange={(e) => setServiceForm({ ...serviceForm, lokiService: e.target.value })} placeholder="= nome" />
            </label>
            {createService.error && <p className="error wide">{(createService.error as Error).message}</p>}
            <div className="wide">
              <button className="primary">Cadastrar serviço</button>
            </div>
          </form>
        )}
      </Card>
    </>
  );
}
