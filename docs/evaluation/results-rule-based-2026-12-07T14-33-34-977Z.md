# Avaliação — modo rule-based

Executada em 2026-12-07T14:33:34.977Z contra o laboratório real (aquecimento 90s, resfriamento 240s). Descrição do incidente genérica e idêntica em todos os casos.

> **Modo controlado**: regras determinísticas, sem LLM. Estes números são um *baseline* e não medem a qualidade de um modelo de IA. Os detectores foram escritos conhecendo os cenários do laboratório, portanto o resultado é otimista para dados fora do laboratório.

| Métrica | Valor |
|---|---|
| Acurácia da causa raiz (8 cenários) | 63% |
| Diagnósticos conclusivos | 88% |
| Falsos positivos (conclusivo e errado, incl. controle) | 3 |
| Plano de recuperação igual ao esperado | 63% |
| Controle negativo reconhecido como insuficiente | não |
| Média de chamadas de ferramentas | 10.0 |
| Tempo médio de investigação (s) | 3.3 |
| Cobertura média da hipótese principal | 54% |
| Tokens totais / custo estimado | 0 / — |
| Execuções com erro | 0 |

## Por caso

| Caso | Esperado | Diagnóstico | Conclusivo | Correto | Plano esperado | Iter. | Ferramentas | Evidências | Tempo (s) |
|---|---|---|---|---|---|---|---|---|---|
| control-no-incident | (nenhum) | application_error | sim | ❌ | ❌ | 1 | 9 | 9 | 3.3 |
| http-500 | application_error | application_error | sim | ✅ | ✅ | 1 | 9 | 9 | 3.0 |
| slow-query | slow_query | unknown | não | ❌ | ❌ | 2 | 18 | 18 | 3.1 |
| connection-pool | connection_pool_exhaustion | connection_pool_exhaustion | sim | ✅ | ✅ | 1 | 9 | 9 | 3.3 |
| high-cpu | resource_saturation | connection_pool_exhaustion | sim | ❌ | ❌ | 1 | 9 | 9 | 4.3 |
| bad-deployment | deployment_regression | deployment_regression | sim | ✅ | ✅ | 1 | 9 | 9 | 3.1 |
| dependency-timeout | dependency_failure | dependency_failure | sim | ✅ | ✅ | 1 | 9 | 9 | 3.0 |
| deadlock | database_lock | database_lock | sim | ✅ | ✅ | 1 | 9 | 9 | 3.3 |
| latency-degradation | latency_degradation | connection_pool_exhaustion | sim | ❌ | ❌ | 1 | 9 | 9 | 3.3 |
