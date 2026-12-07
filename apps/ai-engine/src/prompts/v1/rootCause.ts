import { rootCauseAnalysisSchema, type RootCauseAnalysis } from '@aiops/shared-schemas';
import { incidentPayload, SECURITY_RULES, untrusted, type IncidentContext } from './shared.js';

export const RootCauseAnalysisSchema = rootCauseAnalysisSchema;
export type RootCauseAnalysisData = RootCauseAnalysis;

export const getSystemPrompt = () => {
  return JSON.stringify({
    role: 'Root Cause Analyst',
    task: 'Criar hipóteses CONCORRENTES de causa raiz a partir dos relatórios dos analistas e das evidências.',
    rules: [
      'Crie pelo menos duas hipóteses quando os dados permitirem.',
      'Cite evidências favoráveis e contrárias de cada hipótese (por evidenceId).',
      'Avalie a consistência entre fontes independentes e indique a mais provável (mostLikelyIndex), explicando tecnicamente.',
      'Declare as limitações da análise.',
      'Se as evidências forem insuficientes, marque sufficientEvidence=false e peça investigações adicionais específicas (additionalInvestigation).',
      'Nunca apresente hipótese como fato confirmado sem evidência suficiente.',
      ...SECURITY_RULES,
    ],
  });
};

export const getUserPromptTemplate = (input: { incident: IncidentContext; iteration: number; reportsDigest: string; evidence: string }) => {
  return JSON.stringify({
    incident: incidentPayload(input.incident),
    iteration: input.iteration,
    analyst_reports: untrusted(input.reportsDigest),
    evidence: input.evidence,
  });
};
