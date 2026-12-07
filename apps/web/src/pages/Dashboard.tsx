import { useQuery } from '@tanstack/react-query';
import { api } from '../api.js';
import { Link } from '../router.js';
import { Badge, Card, Empty, fmtDate, Loading } from '../ui.js';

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

const n = (v: number | null, d = 1) => (v === null ? '—' : v.toFixed(d));

export function DashboardPage() {
  const q = useQuery({ queryKey: ['dashboard'], queryFn: () => api<Dashboard>('/reports/dashboard'), refetchInterval: 10_000 });

  if (!q.data) return <Loading error={q.error} />;
  const d = q.data;

  return (
    <>
      <h1>Painel</h1>
      <div className="stats">
        <div className="stat">
          <span>Incidentes abertos</span>
          <strong>{d.incidents.open}</strong>
        </div>
        <div className="stat">
          <span>Aprovações pendentes</span>
          <strong>{d.pendingApprovals}</strong>
        </div>
        <div className="stat">
          <span>Investigações concluídas</span>
          <strong>{d.investigations.completed}</strong>
        </div>
        <div className="stat">
          <span>Duração média (s)</span>
          <strong>{n(d.investigations.avgDurationSeconds)}</strong>
        </div>
        <div className="stat">
          <span>MTTR (min)</span>
          <strong>{n(d.mttrMinutes)}</strong>
        </div>
        <div className="stat">
          <span>Tokens LLM</span>
          <strong>{d.investigations.totalTokens}</strong>
        </div>
      </div>
      <p className="muted small">
        Investigações por modo:{' '}
        {Object.entries(d.investigations.byLlmMode)
          .map(([k, v]) => `${k === 'rule-based' ? 'modo controlado (sem LLM)' : k}: ${v}`)
          .join(' · ') || '—'}
        . Médias calculadas apenas sobre execuções registradas.
      </p>
      <Card title="Incidentes recentes">
        {d.recentIncidents.length === 0 ? (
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
              {d.recentIncidents.map((i) => (
                <tr key={i.id}>
                  <td>
                    <Link to={`/incidents/${i.id}`}>{i.title}</Link>
                  </td>
                  <td>{i.service.name}</td>
                  <td>
                    <Badge value={i.severity} />
                  </td>
                  <td>
                    <Badge value={i.status} />
                  </td>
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
