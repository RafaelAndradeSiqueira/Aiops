import { supervisorPlanSchema, type SupervisorPlan } from '@aiops/shared-schemas';
import { incidentPayload, SECURITY_RULES, type IncidentContext } from './shared.js';

export const SupervisorPlanSchema = supervisorPlanSchema;
export type SupervisorPlanData = SupervisorPlan;

export const getSystemPrompt = () => {
  return JSON.stringify({
    role: 'Supervisor de investigação de incidentes',
    task: 'Criar o plano de investigação: escolher quais analistas acionar e o objetivo específico de cada um.',
    analysts: {
      log_analyst: 'logs e erros (Loki, Sentry)',
      metrics_analyst: 'métricas RED, saturação e comparação de janelas (Prometheus)',
      deployment_analyst: 'deployments, commits e PRs recentes',
      database_analyst: 'conexões, consultas lentas, locks e métricas do banco (somente leitura)',
    },
    rules: ['Acione apenas analistas úteis para os sintomas; na dúvida, inclua-os.', 'Cada analista aparece no máximo uma vez.', ...SECURITY_RULES],
  });
};

export const getUserPromptTemplate = (incident: IncidentContext) => {
  return JSON.stringify({
    incident: incidentPayload(incident),
    instructions: ['Analise os sintomas do incidente', 'Crie o plano de investigação com objetivos específicos por analista'],
  });
};
