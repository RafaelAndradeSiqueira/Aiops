# Resultados da avaliação — interpretação

Os arquivos `results-*.{json,md}` foram gerados pelo harness e **não foram editados**. Este documento só interpreta os números.

**Modo avaliado:** `rule-based`, regras determinísticas sem LLM. Não houve avaliação em modo OpenRouter, porque não havia chave disponível. **Nenhum número abaixo mede a qualidade de um modelo de IA.**

## Execução 2 (referência) — `results-rule-based-2026-12-07T15-22-18-114Z`

Executada com o laboratório limpo: todos os cenários desligados havia mais de 40 min e nenhuma conexão presa no Postgres.

| Métrica | Valor |
|---|---|
| Acurácia da causa raiz | **5/8 (63%)** |
| Diagnósticos conclusivos | 5/8 |
| Falsos positivos (conclusivo e errado) | **0** |
| Plano de recuperação igual ao esperado | 5/8 |
| Controle negativo reconhecido como insuficiente | sim |
| Chamadas de ferramenta (média) | 13 |
| Tempo médio de investigação | 4,0 s |

**Acertos:** `http-500`, `connection-pool`, `bad-deployment`, `dependency-timeout` e `deadlock`. Em todos, a categoria e o plano saíram exatamente como esperado.

**Erros:** `slow-query`, `high-cpu` e `latency-degradation`. Os três foram **inconclusivos**, ou seja, o sistema esgotou as 2 iterações, declarou evidência insuficiente e **não gerou plano**. Nenhuma ação errada chegou a ser proposta.

Causas, verificadas nas evidências registradas no banco:
- **`slow-query`:** a consulta lenta aparece no `pg_stat_statements` (`ILIKE` em `lab_orders`, máximo de cerca de 400 ms). O detector, porém, só considera consultas **em execução** há mais de 0,8 s. Além disso, o `pg_stat_statements` cumulativo é dominado pelo `INSERT` do seed (cerca de 2,9 s), que é ruído.
- **`high-cpu`:** o detector usa a CPU **média** da janela de 10 min. O cenário ficou ativo só nos últimos 90 s, então a média foi de 0,11 core, contra um último valor de 0,80 core. O sinal ficou diluído.
- **`latency-degradation`:** a degradação é progressiva. Em 90 s de aquecimento, o maior p95 por rota foi de 0,21 s (`/api/catalog`), bem abaixo do limiar do detector (p95 > 1 s por rota).

Os detectores **não foram ajustados** depois de ver esses resultados. Ajustá-los aos casos que falharam seria sobreajuste ao laboratório. As correções possíveis (sinais por janela curta ou pelo último valor, `pg_stat_statements` com reset ou delta) ficam como próximos passos.

## Execução 1 (contaminada) — `results-rule-based-2026-12-07T14-33-34-977Z`

5/8 corretos e **3 falsos positivos**. Ela foi mantida no repositório porque revelou dois problemas reais:

1. **Controle negativo com falso positivo (`application_error`).** A flag `http-500` tinha ficado ativa desde a sessão anterior e foi desligada cerca de 2,5 min antes da investigação de controle. Isso está abaixo do corte de 3 min que o detector usa para ignorar erros cessados. O sistema detectou um incidente que de fato tinha acabado de ocorrer: foi uma falha do **procedimento de avaliação**, não do diagnóstico.
2. **`high-cpu` e `latency-degradation` diagnosticados como `connection_pool_exhaustion`.** Isso revelou um **bug real na operação de recuperação `reset_connection_pool` do laboratório**. Ela descartava as referências às conexões vazadas, mas `pool.end()` não encerra clientes retirados do pool. Com isso, 10 conexões continuaram abertas no Postgres por mais de 30 min, e o detector "conexões ociosas presas" disparou nos casos seguintes.
   - Corrigido no commit `97f4289`: as conexões vazadas agora são destruídas com `release(true)`.
   - Verificado manualmente: após o reset, nenhuma conexão da geração antiga do pool permanece.
   - Na execução 2, após o caso `connection-pool`, só restavam as conexões do pool novo.

Esse segundo erro também mostra o risco desse tipo de falha. O plano gerado teria desligado a flag errada e resetado o pool. A barreira contra a execução é a **aprovação humana**, que exibe o plano, as evidências e o hash antes de qualquer ação.

## O que estes números não dizem

- **Uma execução por caso:** não há variância nem intervalo de confiança.
- **Detectores conhecem o laboratório:** foram escritos sabendo quais são os cenários, então o resultado é otimista para sistemas reais.
- **Tempo de investigação:** cerca de 4 s, só porque não há chamadas de LLM. Com OpenRouter, o tempo será dominado pela latência do modelo.
- **Tokens e custo:** 0, pelo mesmo motivo.
