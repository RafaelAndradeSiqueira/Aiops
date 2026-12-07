import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { api, eventsUrl } from '../api.js';
import type { Role } from '@aiops/shared-types';
import { Link } from '../router.js';
import { Badge, Card, Empty, fmtDate, Loading, ModeBadge } from '../ui.js';
import { ApprovalActions } from './Approvals.js';

interface Investigation {
  id: string;
  status: string;
  llmMode: string;
  model: string | null;
  iterations: number;
  llmCalls: number;
  toolCalls: number;
  totalTokens: number;
  costUsd: string;
  error: string | null;
  summary: string | null;
  startedAt: string | null;
  completedAt: string | null;
  diagnosis: {
    title: string;
    category: string;
    explanation: string;
    confidence: number;
    evidenceIds: string[];
    limitations: string[];
    conclusive: boolean;
  } | null;
  incident: { id: string; title: string; severity: string; service: { name: string; environment: string } };
  agentExecutions: Array<{
    id: string;
    agentName: string;
    iteration: number;
    status: string;
    objective: string | null;
    summary: string | null;
    toolCallCount: number;
    output: { findings?: Array<{ title: string; description: string; severity: string; evidenceIds: string[]; confidence: number }> } | null;
    toolCalls: Array<{ tool: string; status: string; evidenceId: string | null; durationMs: number }>;
  }>;
  hypotheses: Array<{
    id: string;
    iteration: number;
    rank: number;
    title: string;
    description: string;
    category: string;
    supportingEvidenceIds: string[];
    contradictingEvidenceIds: string[];
    confidence: number;
    coverage: number;
    score: number;
    status: string;
  }>;
  recoveryPlans: Array<{
    id: string;
    version: number;
    summary: string;
    steps: Array<{ operation: string; params: Record<string, unknown>; rationale?: string }>;
    preconditions: string[];
    risks: string[];
    riskLevel: string;
    expectedImpact: string;
    verification: Array<{ kind: string; description: string }>;
    rollbackStrategy: string;
    planHash: string;
    status: string;
    executionResult: unknown;
    approvals: Array<{ id: string; status: string; expiresAt: string; decidedAt: string | null; invalidReason: string | null }>;
  }>;
  _count: { evidences: number };
}
interface Evidence {
  id: string;
  provider: string;
  resource: string;
  type: string;
  timestamp: string;
  sourceReference: string;
  content: unknown;
  agentExecution: { agentName: string } | null;
}
interface LiveEvent {
  type: string;
  at: string;
  data: Record<string, unknown>;
}

const LIVE_LABEL: Record<string, string> = {
  'investigation.started': 'Investigação iniciada',
  'investigation.plan': 'Plano do Supervisor',
  'agent.started': 'Agente iniciado',
  'agent.tool_call': 'Ferramenta chamada',
  'agent.completed': 'Agente concluído',
  'agent.failed': 'Agente falhou',
  'evidence.collected': 'Evidência coletada',
  'hypotheses.ranked': 'Hipóteses ranqueadas',
  'diagnosis.ready': 'Diagnóstico',
  'investigation.reinvestigate': 'Nova rodada de investigação',
  'recovery.plan_ready': 'Plano de recuperação',
  'approval.pending': 'Aguardando aprovação humana',
  'approval.decided': 'Decisão registrada',
  'recovery.executing': 'Executando recuperação',
  'recovery.step_result': 'Resultado da operação',
  'recovery.verified': 'Verificação pós-recuperação',
  'investigation.completed': 'Concluído',
  'investigation.failed': 'Falhou',
  'investigation.retrying': 'Nova tentativa',
  'verification.stability': 'Verificação de estabilidade',
};

function summarize(e: LiveEvent): string {
  const d = e.data;

  if (e.type === 'agent.tool_call') return `${d.agent ?? ''} → ${d.tool} (${d.status})`;
  if (e.type === 'agent.started' || e.type === 'agent.completed') return String(d.agent ?? d.agentName ?? '');
  if (e.type === 'evidence.collected') return `${d.evidenceId} · ${d.tool} (${d.status})`;
  if (e.type === 'recovery.step_result') return `${d.operation}: ${d.ok ? 'ok' : 'falhou'}`;
  if (e.type === 'recovery.verified') return d.passed ? 'aprovada' : 'reprovada';

  return '';
}

function useLiveEvents(id: string, onEvent: () => void) {
  const [events, setEvents] = useState<LiveEvent[]>([]);
  const [connected, setConnected] = useState(false);

  useEffect(() => {
    setEvents([]);
    setConnected(false);
    const es = new EventSource(eventsUrl(id));

    es.addEventListener('ready', () => setConnected(true));
    es.addEventListener('investigation', (m) => {
      const e = JSON.parse((m as MessageEvent<string>).data) as LiveEvent;

      setEvents((prev) => [...prev.slice(-300), e]);
      onEvent();
    });
    es.onerror = () => setConnected(false);

    return () => es.close();
  }, [id]);

  return { events, connected };
}

export function InvestigationPage({ id, role }: { id: string; role?: Role | undefined }) {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['investigation', id], queryFn: () => api<Investigation>(`/investigations/${id}`), refetchInterval: 15_000 });
  const ev = useQuery({ queryKey: ['evidences', id], queryFn: () => api<Evidence[]>(`/investigations/${id}/evidences`) });
  const [open, setOpen] = useState<string | null>(null);
  const live = useLiveEvents(id, () => {
    void qc.invalidateQueries({ queryKey: ['investigation', id] });
    void qc.invalidateQueries({ queryKey: ['evidences', id] });
  });

  if (!q.data) return <Loading error={q.error} />;
  const inv = q.data;
  const d = inv.diagnosis;
  const evById = new Map((ev.data ?? []).map((e) => [e.id, e]));
  const evLink = (eid: string) => (
    <button
      key={eid}
      className={`chip ${evById.has(eid) ? '' : 'chip-missing'}`}
      onClick={() => setOpen(open === eid ? null : eid)}
      title={evById.get(eid)?.sourceReference ?? 'evidência não encontrada'}
    >
      {eid}
    </button>
  );

  return (
    <>
      <p className="crumbs">
        <Link to="/incidents">Incidentes</Link> / <Link to={`/incidents/${inv.incident.id}`}>{inv.incident.title}</Link> /
      </p>
      <h1>
        Investigação <Badge value={inv.status} /> <ModeBadge mode={inv.llmMode} model={inv.model} />
      </h1>
      {inv.llmMode === 'rule-based' && (
        <p className="notice">
          Esta investigação rodou em <strong>modo controlado</strong>: regras determinísticas sobre dados reais do laboratório, sem LLM. Serve para demonstração
          e baseline; não mede a qualidade de um modelo.
        </p>
      )}
      {inv.error && <p className="error">{inv.error}</p>}
      <div className="stats">
        <div className="stat">
          <span>Iterações</span>
          <strong>{inv.iterations}</strong>
        </div>
        <div className="stat">
          <span>{inv.llmMode === 'rule-based' ? 'Chamadas ao motor de regras' : 'Chamadas LLM'}</span>
          <strong>{inv.llmCalls}</strong>
        </div>
        <div className="stat">
          <span>Ferramentas</span>
          <strong>{inv.toolCalls}</strong>
        </div>
        <div className="stat">
          <span>Evidências</span>
          <strong>{inv._count.evidences}</strong>
        </div>
        <div className="stat">
          <span>Tokens</span>
          <strong>{inv.totalTokens}</strong>
        </div>
        <div className="stat">
          <span>Custo estimado</span>
          <strong>{Number(inv.costUsd) ? `US$ ${Number(inv.costUsd).toFixed(4)}` : '—'}</strong>
        </div>
      </div>

      <div className="grid-2">
        <div>
          <Card title="Diagnóstico">
            {!d ? (
              <Empty>Ainda sem diagnóstico.</Empty>
            ) : (
              <>
                <h3>
                  {d.title} <Badge value={d.conclusive ? 'conclusivo' : 'não conclusivo'} kind={d.conclusive ? 'ok' : 'warn'} />
                </h3>
                <p className="muted small">
                  Categoria {d.category} · confiança declarada {d.confidence.toFixed(2)}
                </p>
                <p className="pre">{d.explanation}</p>
                <div className="chips">Evidências: {d.evidenceIds.map(evLink)}</div>
                {d.limitations.length > 0 && (
                  <ul className="small">
                    {d.limitations.map((l) => (
                      <li key={l}>{l}</li>
                    ))}
                  </ul>
                )}
              </>
            )}
          </Card>

          <Card title="Hipóteses (validadas deterministicamente)">
            {inv.hypotheses.length === 0 ? (
              <Empty>Nenhuma hipótese ainda.</Empty>
            ) : (
              <table>
                <thead>
                  <tr>
                    <th>#</th>
                    <th>Hipótese</th>
                    <th>Score</th>
                    <th>Cobertura</th>
                    <th>Evidências</th>
                    <th>Status</th>
                  </tr>
                </thead>
                <tbody>
                  {inv.hypotheses.map((h) => (
                    <tr key={h.id}>
                      <td>
                        {h.rank}
                        <span className="muted small"> it{h.iteration}</span>
                      </td>
                      <td>
                        <strong>{h.title}</strong>
                        <div className="muted small">{h.category}</div>
                      </td>
                      <td>{h.score.toFixed(2)}</td>
                      <td>{(h.coverage * 100).toFixed(0)}%</td>
                      <td className="chips">
                        {h.supportingEvidenceIds.map(evLink)}
                        {h.contradictingEvidenceIds.length > 0 && <span className="muted small"> contra: </span>}
                        {h.contradictingEvidenceIds.map(evLink)}
                      </td>
                      <td>
                        <Badge value={h.status} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </Card>

          {inv.recoveryPlans.map((p) => (
            <Card
              key={p.id}
              title={
                <>
                  Plano de recuperação v{p.version} <Badge value={p.status} /> <Badge value={`risco ${p.riskLevel}`} kind={p.riskLevel} />
                </>
              }
            >
              <p>{p.summary}</p>
              <ol>
                {p.steps.map((s, n) => (
                  <li key={n}>
                    <code>{s.operation}</code> <code className="muted">{JSON.stringify(s.params)}</code>
                    {s.rationale && <div className="muted small">{s.rationale}</div>}
                  </li>
                ))}
              </ol>
              <dl className="kv small">
                <dt>Impacto esperado</dt>
                <dd>{p.expectedImpact}</dd>
                <dt>Pré-condições</dt>
                <dd>{p.preconditions.join('; ') || '—'}</dd>
                <dt>Riscos</dt>
                <dd>{p.risks.join('; ') || '—'}</dd>
                <dt>Verificação</dt>
                <dd>{p.verification.map((v) => v.description).join('; ') || '—'}</dd>
                <dt>Rollback</dt>
                <dd>{p.rollbackStrategy}</dd>
                <dt>Hash</dt>
                <dd>
                  <code className="hash">{p.planHash}</code>
                </dd>
              </dl>
              {p.approvals.map((a) => (
                <div key={a.id} className="approval-row">
                  <Badge value={a.status} />{' '}
                  <span className="muted small">
                    expira {fmtDate(a.expiresAt)}
                    {a.invalidReason ? ` · ${a.invalidReason}` : ''}
                  </span>
                  {a.status === 'PENDING' && <ApprovalActions id={a.id} role={role} planHash={p.planHash} />}
                </div>
              ))}
              {p.executionResult != null && (
                <details>
                  <summary>Resultado da execução</summary>
                  <pre>{JSON.stringify(p.executionResult, null, 2)}</pre>
                </details>
              )}
            </Card>
          ))}

          <Card title="Agentes">
            {inv.agentExecutions.map((a) => (
              <details key={a.id} className="agent">
                <summary>
                  <strong>{a.agentName}</strong> <span className="muted small">it{a.iteration}</span> <Badge value={a.status} />{' '}
                  <span className="muted small">{a.toolCallCount} ferramenta(s)</span>
                </summary>
                {a.objective && <p className="muted small">Objetivo: {a.objective}</p>}
                <p>{a.summary}</p>
                {a.output?.findings?.map((f, n) => (
                  <div key={n} className="finding">
                    <Badge value={f.severity} /> <strong>{f.title}</strong> — {f.description} <span className="chips">{f.evidenceIds.map(evLink)}</span>
                  </div>
                ))}
                <ul className="small">
                  {a.toolCalls.map((t, n) => (
                    <li key={n}>
                      <code>{t.tool}</code> {t.status} {t.evidenceId && evLink(t.evidenceId)} <span className="muted">{t.durationMs} ms</span>
                    </li>
                  ))}
                </ul>
              </details>
            ))}
          </Card>
        </div>

        <div>
          <Card
            title={
              <>
                Ao vivo <span className={`dot ${live.connected ? 'on' : ''}`} />
              </>
            }
          >
            {live.events.length === 0 ? (
              <Empty>Aguardando eventos… (eventos anteriores à abertura desta página não são reenviados; o estado persistido está ao lado)</Empty>
            ) : (
              <ol className="feed">
                {live.events.map((e, n) => (
                  <li key={n}>
                    <span className="muted small">{new Date(e.at).toLocaleTimeString('pt-BR')}</span> {LIVE_LABEL[e.type] ?? e.type}{' '}
                    <span className="muted small">{summarize(e)}</span>
                  </li>
                ))}
              </ol>
            )}
          </Card>
          <Card title={`Evidências (${ev.data?.length ?? 0})`}>
            {(ev.data ?? []).map((e) => (
              <details key={e.id} open={open === e.id} className="evidence">
                <summary>
                  <code>{e.id}</code> {e.provider} · {e.type} <span className="muted small">{e.agentExecution?.agentName}</span>
                </summary>
                <p className="muted small">
                  Fonte: {e.sourceReference} · {fmtDate(e.timestamp)}
                </p>
                <pre>{JSON.stringify(e.content, null, 2).slice(0, 6000)}</pre>
              </details>
            ))}
          </Card>
        </div>
      </div>
    </>
  );
}
