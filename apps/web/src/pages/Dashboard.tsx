import { useQuery } from '@tanstack/react-query';
import { api } from '../api.js';
import { Link } from '../router.js';
import { Badge, Card, Empty, formatDate, Loading } from '../ui.js';

interface Dashboard {
  incidents: { open: number; byStatus: Record<string, number>; openBySeverity: Record<string, number> };
  pendingApprovals: number;
  investigations: {
    completed: number;
    avgDurationSeconds: number | null;
    avgToolCalls: number | null;
    totalTokens: number;
    estimatedCostUsd: number;
    byLlmMode: Record<string, number>;
  };
  mttrMinutes: number | null;
  recentIncidents: Array<{ id: string; title: string; severity: string; status: string; detectedAt: string; service: { name: string } }>;
}

const formatNumber = (value: number | null, digits = 1) => (value === null ? '—' : value.toFixed(digits));

export function DashboardPage() {
  const dashboardQuery = useQuery({ queryKey: ['dashboard'], queryFn: () => api<Dashboard>('/reports/dashboard'), refetchInterval: 10_000 });

  if (!dashboardQuery.data) return <Loading error={dashboardQuery.error} />;
  const dashboard = dashboardQuery.data;

  return (
    <>
      <h1>Painel</h1>
      <div className="stats">
        <div className="stat">
          <span>Incidentes abertos</span>
          <strong>{dashboard.incidents.open}</strong>
        </div>
        <div className="stat">
          <span>Aprovações pendentes</span>
          <strong>{dashboard.pendingApprovals}</strong>
        </div>
        <div className="stat">
          <span>Investigações concluídas</span>
          <strong>{dashboard.investigations.completed}</strong>
        </div>
        <div className="stat">
          <span>Duração média (s)</span>
          <strong>{formatNumber(dashboard.investigations.avgDurationSeconds)}</strong>
        </div>
        <div className="stat">
          <span>MTTR (min)</span>
          <strong>{formatNumber(dashboard.mttrMinutes)}</strong>
        </div>
        <div className="stat">
          <span>Tokens LLM</span>
          <strong>{dashboard.investigations.totalTokens}</strong>
        </div>
      </div>
      <p className="muted small">
        Investigações por modo:{' '}
        {Object.entries(dashboard.investigations.byLlmMode)
          .map(([mode, count]) => `${mode === 'rule-based' ? 'modo controlado (sem LLM)' : mode}: ${count}`)
          .join(' · ') || '—'}
        . Médias calculadas apenas sobre execuções registradas.
      </p>
      <Card title="Incidentes recentes">
        {dashboard.recentIncidents.length === 0 ? (
          <Empty>Nenhum incidente.</Empty>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Título</th>
                <th>Serviço</th>
                <th>Severidade</th>
                <th>Status</th>
                <th>Detectado</th>
              </tr>
            </thead>
            <tbody>
              {dashboard.recentIncidents.map((incident) => (
                <tr key={incident.id}>
                  <td>
                    <Link to={`/incidents/${incident.id}`}>{incident.title}</Link>
                  </td>
                  <td>{incident.service.name}</td>
                  <td>
                    <Badge value={incident.severity} />
                  </td>
                  <td>
                    <Badge value={incident.status} />
                  </td>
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
