# Avaliação

Harness: `apps/ai-engine/src/eval/run.ts`. Comando: `pnpm eval`.

## Metodologia

- **9 casos:**
  - 1 **controle negativo**, sem nenhum cenário ativo. O esperado é um diagnóstico inconclusivo.
  - Os **8 cenários** do laboratório: `http-500`, `slow-query`, `connection-pool`, `high-cpu`, `bad-deployment`, `dependency-timeout`, `deadlock` e `latency-degradation`.
- **Ciclo de cada caso:**
  1. Ativa o cenário pelo endpoint administrativo do laboratório.
  2. Aguarda o aquecimento (`EVAL_WARMUP_MS`, padrão 90 s), com o tráfego sintético do demo-api gerando sinais reais no Prometheus e no Loki.
  3. Cria um incidente e roda a investigação completa (o mesmo `InvestigationEngine` dos workers, com `MemorySaver`).
  4. Desativa o cenário e aguarda o resfriamento (`EVAL_COOLDOWN_MS`, padrão 240 s).
- **Descrição do incidente:** é **genérica e idêntica** em todos os casos ("usuários relatam erros e lentidão…"). O nome do cenário nunca entra no incidente.
- **Sem efeito colateral:** os planos gerados **não são executados**. A aprovação fica `INVALIDATED`, o plano `SUPERSEDED` e o incidente `CLOSED`. A avaliação mede diagnóstico e plano, não a execução, que foi verificada à parte nos fluxos E2E manuais.
- **Métricas registradas por caso** (`results-*.json`): categoria esperada × diagnosticada, conclusividade, acerto, plano esperado × gerado, iterações, chamadas de ferramenta, evidências, cobertura da hipótese principal, duração, tokens e custo.
- **Agregados:**
  - acurácia da causa raiz (acerto = conclusivo **e** categoria correta);
  - taxa de diagnósticos conclusivos;
  - falsos positivos (conclusivo e errado, incluindo o controle);
  - acerto do plano (operações e parâmetros iguais aos esperados, comparados por JSON canônico);
  - reconhecimento de insuficiência no controle;
  - médias de chamadas, tempo e cobertura;
  - tokens e custo.

## Limitações da metodologia

- **Uma execução por caso.** Não há repetição nem intervalo de confiança: os números são pontuais.
- **O modo rule-based não é IA.** Os detectores foram escritos conhecendo os cenários do laboratório, então o resultado é otimista e não generaliza para sistemas reais. Ele serve como *baseline* do pipeline (coleta, validação, planejamento e barreiras).
- **O modo OpenRouter não foi avaliado.** Não há `OPENROUTER_API_KEY`. Não existe nenhuma métrica de precisão de LLM neste repositório.
- **Os nomes das flags aparecem nas evidências** (por exemplo, em logs e no registro de cenários) e facilitam o planejamento.
- **`pg_stat_statements` é cumulativo** e pode carregar consultas lentas de casos anteriores, apesar do resfriamento.
- **Estado inicial do laboratório:** o controle negativo só é válido com o laboratório sem incidentes recentes, ou seja, com todos os cenários desligados há mais de cerca de 4 min. Ver a nota sobre a execução de 2026-12-07 nos resultados.

## Resultados

Os arquivos `results-<modo>-<timestamp>.{json,md}` são gerados pelo harness e versionados **sem edição**. A interpretação de cada execução fica em [`RESULTS.md`](RESULTS.md).
