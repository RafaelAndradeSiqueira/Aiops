import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { api, can } from '../api.js';
import type { Role } from '@aiops/shared-types';
import { Link } from '../router.js';
import { Badge, Card, Empty, fmtDate, Loading } from '../ui.js';

export function ApprovalActions({ id, role, planHash }: { id: string; role?: Role | undefined; planHash: string }) {
  const qc = useQueryClient();
  const [comment, setComment] = useState('');
  const [confirm, setConfirm] = useState<'approve' | 'reject' | null>(null);
  const m = useMutation({
    mutationFn: (kind: 'approve' | 'reject') => api(`/approvals/${id}/${kind}`, { method: 'POST', body: { comment: comment || undefined } }),
    onSuccess: () => {
      setConfirm(null);
      void qc.invalidateQueries();
    },
  });

  if (!can(role, 'approvals:decide')) return <span className="muted small"> Somente OWNER/ADMIN podem decidir.</span>;

  return (
    <div className="approval-actions">
      {!confirm ? (
        <>
          <button className="primary" onClick={() => setConfirm('approve')}>
            Aprovar…
          </button>
          <button className="danger" onClick={() => setConfirm('reject')}>
            Rejeitar…
          </button>
        </>
      ) : (
        <div className="confirm">
          <p>
            {confirm === 'approve' ? 'Aprovar a execução EXATA deste plano' : 'Rejeitar este plano'} (hash <code>{planHash.slice(0, 12)}…</code>)?{' '}
            {confirm === 'approve' && 'O executor revalidará papel, prazo, hash e pré-condições antes de agir.'}
          </p>
          <input placeholder="Comentário (opcional)" value={comment} onChange={(e) => setComment(e.target.value)} />
          <button className={confirm === 'approve' ? 'primary' : 'danger'} disabled={m.isPending} onClick={() => m.mutate(confirm)}>
            Confirmar
          </button>
          <button onClick={() => setConfirm(null)}>Cancelar</button>
        </div>
      )}
      {m.error && <p className="error">{(m.error as Error).message}</p>}
    </div>
  );
}

interface Approval {
  id: string;
  status: string;
  requestedAt: string;
  expiresAt: string;
  decidedAt: string | null;
  invalidReason: string | null;
  planHash: string;
  planVersion: number;
  environment: string;
  recoveryPlan: {
    id: string;
    summary: string;
    riskLevel: string;
    steps: Array<{ operation: string; params: unknown }>;
    investigationId: string;
    investigation: { incident: { id: string; title: string; severity: string } };
  };
}

export function ApprovalsPage({ role }: { role?: Role | undefined }) {
  const [status, setStatus] = useState('PENDING');
  const q = useQuery({
    queryKey: ['approvals', status],
    queryFn: () => api<Approval[]>(`/approvals${status ? `?status=${status}` : ''}`),
    refetchInterval: 10_000,
  });

  return (
    <>
      <h1>Aprovações</h1>
      <p className="muted">Nenhuma operação é executada sem aprovação explícita de um OWNER/ADMIN. A aprovação vale apenas para o plano com o hash exibido.</p>
      <Card
        actions={
          <select value={status} onChange={(e) => setStatus(e.target.value)} aria-label="Filtrar status">
            <option value="">Todas</option>
            {['PENDING', 'APPROVED', 'REJECTED', 'EXECUTED', 'EXPIRED', 'INVALIDATED'].map((s) => (
              <option key={s}>{s}</option>
            ))}
          </select>
        }
      >
        {!q.data ? (
          <Loading error={q.error} />
        ) : q.data.length === 0 ? (
          <Empty>Nenhuma aprovação.</Empty>
        ) : (
          q.data.map((a) => (
            <div key={a.id} className="approval-card">
              <div>
                <Badge value={a.status} /> <Badge value={`risco ${a.recoveryPlan.riskLevel}`} kind={a.recoveryPlan.riskLevel} />{' '}
                <strong>
                  <Link to={`/investigations/${a.recoveryPlan.investigationId}`}>{a.recoveryPlan.investigation.incident.title}</Link>
                </strong>
                <span className="muted small">
                  {' '}
                  · {a.environment} · plano v{a.planVersion} · solicitado {fmtDate(a.requestedAt)} · expira {fmtDate(a.expiresAt)}
                </span>
              </div>
              <p>{a.recoveryPlan.summary}</p>
              <ol className="small">
                {a.recoveryPlan.steps.map((s, n) => (
                  <li key={n}>
                    <code>{s.operation}</code> <code className="muted">{JSON.stringify(s.params)}</code>
                  </li>
                ))}
              </ol>
              {a.invalidReason && <p className="error small">{a.invalidReason}</p>}
              {a.status === 'PENDING' && <ApprovalActions id={a.id} role={role} planHash={a.planHash} />}
            </div>
          ))
        )}
      </Card>
    </>
  );
}
