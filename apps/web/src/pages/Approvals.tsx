import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { api, can } from '../api.js';
import type { Role } from '@aiops/shared-types';
import { Link } from '../router.js';
import { Badge, Card, Empty, formatDate, Loading } from '../ui.js';

export function ApprovalActions({ id, role, planHash }: { id: string; role?: Role | undefined; planHash: string }) {
  const queryClient = useQueryClient();
  const [comment, setComment] = useState('');
  const [confirm, setConfirm] = useState<'approve' | 'reject' | null>(null);
  const decision = useMutation({
    mutationFn: (kind: 'approve' | 'reject') => api(`/approvals/${id}/${kind}`, { method: 'POST', body: { comment: comment || undefined } }),
    onSuccess: () => {
      setConfirm(null);
      void queryClient.invalidateQueries();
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
          <input placeholder="Comentário (opcional)" value={comment} onChange={(event) => setComment(event.target.value)} />
          <button className={confirm === 'approve' ? 'primary' : 'danger'} disabled={decision.isPending} onClick={() => decision.mutate(confirm)}>
            Confirmar
          </button>
          <button onClick={() => setConfirm(null)}>Cancelar</button>
        </div>
      )}
      {decision.error && <p className="error">{(decision.error as Error).message}</p>}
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
  const approvals = useQuery({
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
          <select value={status} onChange={(event) => setStatus(event.target.value)} aria-label="Filtrar status">
            <option value="">Todas</option>
            {['PENDING', 'APPROVED', 'REJECTED', 'EXECUTED', 'EXPIRED', 'INVALIDATED'].map((statusOption) => (
              <option key={statusOption}>{statusOption}</option>
            ))}
          </select>
        }
      >
        {!approvals.data ? (
          <Loading error={approvals.error} />
        ) : approvals.data.length === 0 ? (
          <Empty>Nenhuma aprovação.</Empty>
        ) : (
          approvals.data.map((approval) => (
            <div key={approval.id} className="approval-card">
              <div>
                <Badge value={approval.status} /> <Badge value={`risco ${approval.recoveryPlan.riskLevel}`} kind={approval.recoveryPlan.riskLevel} />{' '}
                <strong>
                  <Link to={`/investigations/${approval.recoveryPlan.investigationId}`}>{approval.recoveryPlan.investigation.incident.title}</Link>
                </strong>
                <span className="muted small">
                  {' '}
                  · {approval.environment} · plano v{approval.planVersion} · solicitado {formatDate(approval.requestedAt)} · expira{' '}
                  {formatDate(approval.expiresAt)}
                </span>
              </div>
              <p>{approval.recoveryPlan.summary}</p>
              <ol className="small">
                {approval.recoveryPlan.steps.map((step, index) => (
                  <li key={index}>
                    <code>{step.operation}</code> <code className="muted">{JSON.stringify(step.params)}</code>
                  </li>
                ))}
              </ol>
              {approval.invalidReason && <p className="error small">{approval.invalidReason}</p>}
              {approval.status === 'PENDING' && <ApprovalActions id={approval.id} role={role} planHash={approval.planHash} />}
            </div>
          ))
        )}
      </Card>
    </>
  );
}
