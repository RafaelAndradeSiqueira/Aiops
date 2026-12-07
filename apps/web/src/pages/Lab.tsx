import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { Role } from '@aiops/shared-types';
import { api, can } from '../api.js';
import { Badge, Card, Empty, formatDate, Loading } from '../ui.js';

interface Scenario {
  id: string;
  title: string;
  description: string;
  category: string;
  enabled: boolean;
  since: string | null;
}

interface LabEnvironment {
  id: string;
  name: string;
  reachable: boolean;
  error?: string;
  scenarios: Scenario[];
}

function ScenarioRow({ environment, scenario, canTrigger }: { environment: LabEnvironment; scenario: Scenario; canTrigger: boolean }) {
  const queryClient = useQueryClient();
  const action = scenario.enabled ? 'disable' : 'enable';
  const toggle = useMutation({
    mutationFn: () => api(`/lab/environments/${environment.id}/scenarios/${scenario.id}/${action}`, { method: 'POST' }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['lab-scenarios'] }),
  });

  const confirmAndToggle = () => {
    if (action === 'enable' && !window.confirm(`Disparar "${scenario.title}" em ${environment.name}? O ambiente passa a falhar até o cenário ser desligado.`))
      return;
    toggle.mutate();
  };

  return (
    <tr>
      <td>
        <strong>{scenario.title}</strong>
        <div className="muted small">{scenario.description}</div>
        {toggle.error && <div className="error small">{(toggle.error as Error).message}</div>}
      </td>
      <td>
        <code className="small">{scenario.category}</code>
      </td>
      <td>
        {scenario.enabled ? <Badge value="ativo" kind="failed" /> : <Badge value="desligado" kind="ok" />}
        {scenario.enabled && scenario.since && <div className="muted small">desde {formatDate(scenario.since)}</div>}
      </td>
      <td>
        {canTrigger && (
          <button className={scenario.enabled ? '' : 'danger'} disabled={toggle.isPending} onClick={confirmAndToggle}>
            {toggle.isPending ? 'Enviando…' : scenario.enabled ? 'Desligar' : 'Disparar'}
          </button>
        )}
      </td>
    </tr>
  );
}

export function LabPage({ role }: { role?: Role | undefined }) {
  const environments = useQuery({ queryKey: ['lab-scenarios'], queryFn: () => api<LabEnvironment[]>('/lab/scenarios'), refetchInterval: 10_000 });
  const canTrigger = can(role, 'lab:trigger');

  return (
    <>
      <h1>Laboratório de falhas</h1>
      <p className="muted">
        Dispare um problema real num ambiente de laboratório e acompanhe a plataforma investigando. Depois de disparar, abra um incidente para o serviço afetado
        e inicie a investigação.
        {!canTrigger && ' Apenas OWNER/ADMIN podem disparar ou desligar cenários.'}
      </p>
      {!environments.data ? (
        <Loading error={environments.error} />
      ) : environments.data.length === 0 ? (
        <Empty>Nenhum ambiente de laboratório. Cadastre uma integração do tipo LAB_RECOVERY em Integrações.</Empty>
      ) : (
        environments.data.map((environment) => (
          <Card key={environment.id} title={environment.name}>
            {!environment.reachable ? (
              <p className="error">Ambiente indisponível: {environment.error}</p>
            ) : (
              <table>
                <thead>
                  <tr>
                    <th>Cenário</th>
                    <th>Categoria</th>
                    <th>Estado</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {environment.scenarios.map((scenario) => (
                    <ScenarioRow key={scenario.id} environment={environment} scenario={scenario} canTrigger={canTrigger} />
                  ))}
                </tbody>
              </table>
            )}
          </Card>
        ))
      )}
    </>
  );
}
