import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { api, eventsUrl } from '../api.js';
import type { Role } from '@aiops/shared-types';
import { Link } from '../router.js';
import { Badge, Card, Empty, formatDate, Loading, ModeBadge } from '../ui.js';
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

function summarize(event: LiveEvent): string {
  const payload = event.data;

  if (event.type === 'agent.tool_call') return `${payload.agent ?? ''} → ${payload.tool} (${payload.status})`;
  if (event.type === 'agent.started' || event.type === 'agent.completed') return String(payload.agent ?? payload.agentName ?? '');
  if (event.type === 'evidence.collected') return `${payload.evidenceId} · ${payload.tool} (${payload.status})`;
  if (event.type === 'recovery.step_result') return `${payload.operation}: ${payload.ok ? 'ok' : 'falhou'}`;
  if (event.type === 'recovery.verified') return payload.passed ? 'aprovada' : 'reprovada';

  return '';
}

function useLiveEvents(id: string, onEvent: () => void) {
  const [events, setEvents] = useState<LiveEvent[]>([]);
  const [connected, setConnected] = useState(false);

  useEffect(() => {
    setEvents([]);
    setConnected(false);
    const eventSource = new EventSource(eventsUrl(id));

    eventSource.addEventListener('ready', () => setConnected(true));
    eventSource.addEventListener('investigation', (message) => {
      const liveEvent = JSON.parse((message as MessageEvent<string>).data) as LiveEvent;

      setEvents((previous) => [...previous.slice(-300), liveEvent]);
      onEvent();
    });
    eventSource.onerror = () => setConnected(false);

    return () => eventSource.close();
  }, [id]);

  return { events, connected };
}

type RecoveryPlan = Investigation['recoveryPlans'][number];

function RecoveryPlanCard({ plan, role }: { plan: RecoveryPlan; role?: Role | undefined }) {
  return (
    <Card
      title={
        <>
          Plano de recuperação v{plan.version} <Badge value={plan.status} /> <Badge value={`risco ${plan.riskLevel}`} kind={plan.riskLevel} />
        </>
      }
    >
      <p>{plan.summary}</p>
      <ol>
        {plan.steps.map((step, index) => (
          <li key={index}>
            <code>{step.operation}</code> <code className="muted">{JSON.stringify(step.params)}</code>
            {step.rationale && <div className="muted small">{step.rationale}</div>}
          </li>
        ))}
      </ol>
      <dl className="kv small">
        <dt>Impacto esperado</dt>
        <dd>{plan.expectedImpact}</dd>
        <dt>Pré-condições</dt>
        <dd>{plan.preconditions.join('; ') || '—'}</dd>
        <dt>Riscos</dt>
        <dd>{plan.risks.join('; ') || '—'}</dd>
        <dt>Verificação</dt>
        <dd>{plan.verification.map((check) => check.description).join('; ') || '—'}</dd>
        <dt>Rollback</dt>
        <dd>{plan.rollbackStrategy}</dd>
        <dt>Hash</dt>
        <dd>
          <code className="hash">{plan.planHash}</code>
        </dd>
      </dl>
      {plan.approvals.map((approval) => (
        <div key={approval.id} className="approval-row">
          <Badge value={approval.status} />{' '}
          <span className="muted small">
            expira {formatDate(approval.expiresAt)}
            {approval.invalidReason ? ` · ${approval.invalidReason}` : ''}
          </span>
          {approval.status === 'PENDING' && <ApprovalActions id={approval.id} role={role} planHash={plan.planHash} />}
        </div>
      ))}
      {plan.executionResult != null && (
        <details>
          <summary>Resultado da execução</summary>
          <pre>{JSON.stringify(plan.executionResult, null, 2)}</pre>
        </details>
      )}
    </Card>
  );
}

export function InvestigationPage({ id, role }: { id: string; role?: Role | undefined }) {
  const queryClient = useQueryClient();
  const investigationQuery = useQuery({ queryKey: ['investigation', id], queryFn: () => api<Investigation>(`/investigations/${id}`), refetchInterval: 15_000 });
  const evidenceQuery = useQuery({ queryKey: ['evidences', id], queryFn: () => api<Evidence[]>(`/investigations/${id}/evidences`) });
  const [open, setOpen] = useState<string | null>(null);
  const live = useLiveEvents(id, () => {
    void queryClient.invalidateQueries({ queryKey: ['investigation', id] });
    void queryClient.invalidateQueries({ queryKey: ['evidences', id] });
  });

  if (!investigationQuery.data) return <Loading error={investigationQuery.error} />;
  const investigation = investigationQuery.data;
  const diagnosis = investigation.diagnosis;
  const evidenceById = new Map((evidenceQuery.data ?? []).map((evidence) => [evidence.id, evidence]));
  const evidenceLink = (evidenceId: string) => (
    <button
      key={evidenceId}
      className={`chip ${evidenceById.has(evidenceId) ? '' : 'chip-missing'}`}
      onClick={() => setOpen(open === evidenceId ? null : evidenceId)}
      title={evidenceById.get(evidenceId)?.sourceReference ?? 'evidência não encontrada'}
    >
      {evidenceId}
    </button>
  );
  const stats: Array<[string, string | number]> = [
    ['Iterações', investigation.iterations],
    [investigation.llmMode === 'rule-based' ? 'Chamadas ao motor de regras' : 'Chamadas LLM', investigation.llmCalls],
    ['Ferramentas', investigation.toolCalls],
    ['Evidências', investigation._count.evidences],
    ['Tokens', investigation.totalTokens],
    ['Custo estimado', Number(investigation.costUsd) ? `US$ ${Number(investigation.costUsd).toFixed(4)}` : '—'],
  ];

  return (
    <>
      <p className="crumbs">
        <Link to="/incidents">Incidentes</Link> / <Link to={`/incidents/${investigation.incident.id}`}>{investigation.incident.title}</Link> /
      </p>
      <h1>
        Investigação <Badge value={investigation.status} /> <ModeBadge mode={investigation.llmMode} model={investigation.model} />
      </h1>
      {investigation.llmMode === 'rule-based' && (
        <p className="notice">
          Esta investigação rodou em <strong>modo controlado</strong>: regras determinísticas sobre dados reais do laboratório, sem LLM. Serve para demonstração
          e baseline; não mede a qualidade de um modelo.
        </p>
      )}
      {investigation.error && <p className="error">{investigation.error}</p>}
      <div className="stats">
        {stats.map(([label, value]) => (
          <div key={label} className="stat">
            <span>{label}</span>
            <strong>{value}</strong>
          </div>
        ))}
      </div>

      <div className="grid-2">
        <div>
          <Card title="Diagnóstico">
            {!diagnosis ? (
              <Empty>Ainda sem diagnóstico.</Empty>
            ) : (
              <>
                <h3>
                  {diagnosis.title} <Badge value={diagnosis.conclusive ? 'conclusivo' : 'não conclusivo'} kind={diagnosis.conclusive ? 'ok' : 'warn'} />
                </h3>
                <p className="muted small">
                  Categoria {diagnosis.category} · confiança declarada {diagnosis.confidence.toFixed(2)}
                </p>
                <p className="pre">{diagnosis.explanation}</p>
                <div className="chips">Evidências: {diagnosis.evidenceIds.map(evidenceLink)}</div>
                {diagnosis.limitations.length > 0 && (
                  <ul className="small">
                    {diagnosis.limitations.map((limitation) => (
                      <li key={limitation}>{limitation}</li>
                    ))}
                  </ul>
                )}
              </>
            )}
          </Card>

          <Card title="Hipóteses (validadas deterministicamente)">
            {investigation.hypotheses.length === 0 ? (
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
                  {investigation.hypotheses.map((hypothesis) => (
                    <tr key={hypothesis.id}>
                      <td>
                        {hypothesis.rank}
                        <span className="muted small"> it{hypothesis.iteration}</span>
                      </td>
                      <td>
                        <strong>{hypothesis.title}</strong>
                        <div className="muted small">{hypothesis.category}</div>
                      </td>
                      <td>{hypothesis.score.toFixed(2)}</td>
                      <td>{(hypothesis.coverage * 100).toFixed(0)}%</td>
                      <td className="chips">
                        {hypothesis.supportingEvidenceIds.map(evidenceLink)}
                        {hypothesis.contradictingEvidenceIds.length > 0 && <span className="muted small"> contra: </span>}
                        {hypothesis.contradictingEvidenceIds.map(evidenceLink)}
                      </td>
                      <td>
                        <Badge value={hypothesis.status} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </Card>

          {investigation.recoveryPlans.map((plan) => (
            <RecoveryPlanCard key={plan.id} plan={plan} role={role} />
          ))}

          <Card title="Agentes">
            {investigation.agentExecutions.map((execution) => (
              <details key={execution.id} className="agent">
                <summary>
                  <strong>{execution.agentName}</strong> <span className="muted small">it{execution.iteration}</span> <Badge value={execution.status} />{' '}
                  <span className="muted small">{execution.toolCallCount} ferramenta(s)</span>
                </summary>
                {execution.objective && <p className="muted small">Objetivo: {execution.objective}</p>}
                <p>{execution.summary}</p>
                {execution.output?.findings?.map((finding, index) => (
                  <div key={index} className="finding">
                    <Badge value={finding.severity} /> <strong>{finding.title}</strong> — {finding.description}{' '}
                    <span className="chips">{finding.evidenceIds.map(evidenceLink)}</span>
                  </div>
                ))}
                <ul className="small">
                  {execution.toolCalls.map((toolCall, index) => (
                    <li key={index}>
                      <code>{toolCall.tool}</code> {toolCall.status} {toolCall.evidenceId && evidenceLink(toolCall.evidenceId)}{' '}
                      <span className="muted">{toolCall.durationMs} ms</span>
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
                {live.events.map((event, index) => (
                  <li key={index}>
                    <span className="muted small">{new Date(event.at).toLocaleTimeString('pt-BR')}</span> {LIVE_LABEL[event.type] ?? event.type}{' '}
                    <span className="muted small">{summarize(event)}</span>
                  </li>
                ))}
              </ol>
            )}
          </Card>
          <Card title={`Evidências (${evidenceQuery.data?.length ?? 0})`}>
            {(evidenceQuery.data ?? []).map((evidence) => (
              <details key={evidence.id} open={open === evidence.id} className="evidence">
                <summary>
                  <code>{evidence.id}</code> {evidence.provider} · {evidence.type} <span className="muted small">{evidence.agentExecution?.agentName}</span>
                </summary>
                <p className="muted small">
                  Fonte: {evidence.sourceReference} · {formatDate(evidence.timestamp)}
                </p>
                <pre>{JSON.stringify(evidence.content, null, 2).slice(0, 6000)}</pre>
              </details>
            ))}
          </Card>
        </div>
      </div>
    </>
  );
}
