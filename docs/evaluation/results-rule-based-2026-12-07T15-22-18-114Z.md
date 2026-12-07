# Avaliação — modo rule-based

Executada em 2026-12-07T15:22:18.114Z contra o laboratório real (aquecimento 90s, resfriamento 240s). Descrição do incidente genérica e idêntica em todos os casos.

> **Modo controlado**: regras determinísticas, sem LLM. Estes números são um *baseline* e não medem a qualidade de um modelo de IA. Os detectores foram escritos conhecendo os cenários do laboratório, portanto o resultado é otimista para dados fora do laboratório.

| Métrica | Valor |
|---|---|
| Acurácia da causa raiz (8 cenários) | 63% |
| Diagnósticos conclusivos | 63% |
| Falsos positivos (conclusivo e errado, incl. controle) | 0 |
| Plano de recuperação igual ao esperado | 63% |
| Controle negativo reconhecido como insuficiente | sim |
| Média de chamadas de ferramentas | 13.0 |
| Tempo médio de investigação (s) | 4.0 |
| Cobertura média da hipótese principal | 60% |
| Tokens totais / custo estimado | 0 / — |
| Execuções com erro | 0 |

## Por caso

| Caso | Esperado | Diagnóstico | Conclusivo | Correto | Plano esperado | Iter. | Ferramentas | Evidências | Tempo (s) |
|---|---|---|---|---|---|---|---|---|---|
| control-no-incident | (nenhum) | unknown | não | ✅ | ✅ | 2 | 18 | 18 | 3.5 |
| http-500 | application_error | application_error | sim | ✅ | ✅ | 1 | 9 | 9 | 3.3 |
| slow-query | slow_query | unknown | não | ❌ | ❌ | 2 | 18 | 18 | 3.2 |
| connection-pool | connection_pool_exhaustion | connection_pool_exhaustion | sim | ✅ | ✅ | 1 | 9 | 9 | 3.5 |
| high-cpu | resource_saturation | unknown | não | ❌ | ❌ | 2 | 18 | 18 | 8.6 |
| bad-deployment | deployment_regression | deployment_regression | sim | ✅ | ✅ | 1 | 9 | 9 | 3.4 |
| dependency-timeout | dependency_failure | dependency_failure | sim | ✅ | ✅ | 1 | 9 | 9 | 3.4 |
| deadlock | database_lock | database_lock | sim | ✅ | ✅ | 1 | 9 | 9 | 3.5 |
| latency-degradation | latency_degradation | unknown | não | ❌ | ❌ | 2 | 18 | 18 | 3.4 |
