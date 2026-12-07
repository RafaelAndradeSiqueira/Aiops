import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { api, can } from '../api.js';
import type { Role } from '@aiops/shared-types';
import { Card, Empty, formatDate, Loading } from '../ui.js';

interface Log {
  id: string;
  actorType: string;
  actorId: string | null;
  action: string;
  resourceType: string;
  resourceId: string | null;
  data: unknown;
  createdAt: string;
}

export function AuditPage({ role }: { role?: Role | undefined }) {
  const [page, setPage] = useState(1);
  const [action, setAction] = useState('');
  const auditLog = useQuery({
    queryKey: ['audit', page, action],
    queryFn: () =>
      api<{ items: Log[]; total: number; pageSize: number }>(`/audit-logs?page=${page}&pageSize=50${action ? `&action=${encodeURIComponent(action)}` : ''}`),
    enabled: can(role, 'audit:read'),
  });

  if (!can(role, 'audit:read')) return <p className="muted">A auditoria é visível apenas para OWNER/ADMIN.</p>;

  return (
    <>
      <h1>Auditoria</h1>
      <Card
        actions={
          <input placeholder="Filtrar ação (prefixo, ex.: approval.)" value={action} onChange={(event) => (setAction(event.target.value), setPage(1))} />
        }
      >
        {!auditLog.data ? (
          <Loading error={auditLog.error} />
        ) : auditLog.data.items.length === 0 ? (
          <Empty>Sem registros.</Empty>
        ) : (
          <>
            <table>
              <thead>
                <tr>
                  <th>Quando</th>
                  <th>Ator</th>
                  <th>Ação</th>
                  <th>Recurso</th>
                  <th>Dados</th>
                </tr>
              </thead>
              <tbody>
                {auditLog.data.items.map((entry) => (
                  <tr key={entry.id}>
                    <td className="small">{formatDate(entry.createdAt)}</td>
                    <td className="small">
                      {entry.actorType} {entry.actorId?.slice(0, 8)}
                    </td>
                    <td>
                      <code>{entry.action}</code>
                    </td>
                    <td className="small">
                      {entry.resourceType} {entry.resourceId?.slice(0, 8)}
                    </td>
                    <td>
                      <code className="small">{JSON.stringify(entry.data).slice(0, 160)}</code>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            <div className="pager">
              <button disabled={page <= 1} onClick={() => setPage(page - 1)}>
                Anterior
              </button>
              <span className="muted small">
                página {page} de {Math.max(1, Math.ceil(auditLog.data.total / auditLog.data.pageSize))}
              </span>
              <button disabled={page * auditLog.data.pageSize >= auditLog.data.total} onClick={() => setPage(page + 1)}>
                Próxima
              </button>
            </div>
          </>
        )}
      </Card>
    </>
  );
}
