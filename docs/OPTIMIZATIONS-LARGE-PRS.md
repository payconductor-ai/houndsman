# Otimizações pendentes para PRs grandes

> Só o que **ainda não foi feito**, em ordem de impacto esperado. São propostas: valide cada uma
> contra uma PR real grande antes de adotar. Ao concluir um item, remova-o daqui e documente o
> comportamento em [AVANCADO.md](AVANCADO.md).

## Restrições

- O teto de custo por revisão (`hunt.maxCostUsd`, padrão US$ 0,60 com a preparação) continua
  valendo. Uma proposta que abre mais sessões precisa caber nele.
- O core é agnóstico: nada de caminho, regra ou nome de um projeto específico.

## Onde está o problema

O `general` já é dividido em grupos com patch próprio. Os **outros watchdogs** não: um domínio
de milhares de linhas cai num brief só, com 24 mil caracteres de patch (4 mil por arquivo) e no
máximo 14 leituras. O resultado é revisão rasa ou muitos arquivos em `skipped`.

---

## P0.1 — Dividir em grupos qualquer watchdog

**Hoje.** `planGeneralChunks` e `writeChunkBriefs` só atendem o `general`.

**Proposta.**
- Extrair um plano de grupos genérico por watchdog, com a mesma divisão por afinidade.
- Ids `<watchdog>.1..N`, com os relatórios somados no watchdog pai.
- Revisão entre grupos só quando houver ligação entre eles, como já ocorre no `general`.
- O `hunt` e a skill despacham `<watchdog>.N` em paralelo.

**Onde mexer.** `engine/general-chunks.ts`, `engine/prepare-pipeline.ts`,
`engine/finalize-pipeline.ts`, `engine/run-artifacts.ts`, `renderers/manifest-writer.ts`,
`hunt/hunt-runner.ts`, `brief.ts` e `src/skill/*`.

**Riscos.** Mais sessões dentro do mesmo teto; N relatórios por watchdog na cobertura.

**Aceite.** Domínio com 24 arquivos e 3 mil linhas gera grupos de até 700 linhas, a cobertura soma
os grupos e o custo fica no teto.

## P0.2 — Cortar o patch por símbolo

**Hoje.** `truncatePatch` corta o patch na última linha que cabe, mesmo no meio de uma função. O
`general` tem 24 mil caracteres por arquivo; os demais watchdogs, 4 mil.

**Proposta.**
- Cortar em limite de símbolo ou hunk, com o `AstDelta` já calculado.
- No trecho cortado, listar as assinaturas e as faixas de linha que ficaram de fora.
- Dar mais leituras ao brief que tiver arquivo cortado.
- Expor os tetos em `budgets` (`maxPatchCharsPerBrief`, `maxPatchCharsPerFile`).

**Onde mexer.** `engine/prepare-pipeline.ts` (`buildBriefSnippets`, `truncatePatch`), `brief.ts`,
`defaults.ts`, `config.ts`, `project-config.ts`.

**Riscos.** A lista de assinaturas pode crescer demais; limitar por arquivo.

**Aceite.** Arquivo de mais de 500 linhas é cortado em limite de símbolo, com a lista do que faltou.

## P1.1 — Dividir arquivo maior que um grupo

**Hoje.** Um arquivo acima de `GENERAL_CHUNK_MAX_LINES` (700 linhas) ocupa um grupo sozinho e
passa do teto do grupo.

**Proposta.** Dividir o arquivo por símbolo ou hunk entre grupos. O número de grupos continua
limitado: em PR muito grande, a escolha é concentrar no código mais crítico.

**Onde mexer.** `engine/general-chunks.ts`, `engine/chunk-affinity.ts`.

**Riscos.** Duas partes do mesmo arquivo em sessões diferentes escondem defeito entre elas; a
revisão entre grupos precisa cobrir esse caso.

**Aceite.** Arquivo de 1.200 linhas é dividido por símbolo, sem perder cobertura.

## P1.2 — Só as regras que se aplicam ao brief

**Hoje.** `defaultRenderBrief` inclui todas as regras do watchdog em todo brief.

**Proposta.**
- Campo opcional `appliesTo` na regra (caminho, import ou tipo de símbolo).
- Regra fora do escopo não entra no brief nem no checklist e fica registrada no manifesto.
- Regra sem `appliesTo` continua sempre incluída.

**Onde mexer.** `types.ts`, `config.ts`, `brief.ts`, `hunt/review-checks.ts`,
`renderers/manifest-writer.ts`.

**Riscos.** Um `appliesTo` errado esconde a regra; por isso é opcional.

**Aceite.** O brief traz só as regras aplicáveis, e o manifesto lista as omitidas.

## P1.3 — Brief com começo estável para o cache do provider

**Hoje.** O brief começa pelo que muda (branch, worktree, saída, grupo) e só depois traz regras,
guia de severidade e procedimento. Os grupos não compartilham um prefixo.

**Proposta.** Pôr primeiro a parte fixa do watchdog e depois contexto, escopo e trechos.

**Onde mexer.** `brief.ts` (`defaultRenderBrief`) e os snapshots.

**Riscos.** Baixo; conferir se o modelo segue o procedimento na nova ordem.

**Aceite.** `general.1..N` começam com o mesmo texto e o uso de cache sobe no `hunt-report.json`.

## P1.4 — Cache, amostra e limites da preparação

**Hoje.**
- `findCachedAiPlans` exige o mesmo `headSha`: qualquer push refaz todos os planos, mesmo os de
  entrada idêntica.
- A pré-análise por IA vê só os 5 primeiros arquivos de cada watchdog.
- O Jev lê os primeiros 4 mil caracteres do diff de cada arquivo, sem avisar do corte e sem cache.
- `ai.maxTokensPerReview` não tem valor padrão; só o número de chamadas é limitado.

**Proposta.**
- Reaproveitar planos pelo hash da entrada, sem exigir o mesmo commit.
- Escolher os arquivos da pré-análise por risco.
- No Jev, dividir o diff grande ou registrar o corte, com cache por hash do arquivo.
- Definir um teto padrão de tokens e reservar parte dele para a intenção da PR.

**Onde mexer.** `engine/prepare-pipeline.ts`, `ai/usage-budget.ts`, `jev/jev-detector.ts`,
`project-config.ts`.

**Riscos.** Reaproveitar plano com hash incompleto; manter versão, config e parâmetros na chave.

**Aceite.** Um push que não toca um domínio reaproveita o plano dele, e todo corte do Jev é
registrado.

## P2.1 — Modelo por watchdog e por passada no `hunt`

**Hoje.** `hunt.model` vale para tudo; `ai.watchdogs[id].model` só vale na preparação.

**Proposta.** Permitir modelo por watchdog e por passada (base, checklist, segunda opinião,
verificação). O padrão continua sendo um modelo só.

**Onde mexer.** `config.ts`, `project-config.ts`, `hunt/hunt-runner.ts`, `hunt/maki-model.ts`.

**Riscos.** Mais configuração, e runs com modelos diferentes ficam menos comparáveis.

**Aceite.** O modelo configurado é usado em cada passada e aparece no `hunt-report.json`.

## P2.2 — Enum e union novos conferidos sem IA

**Hoje.** `propagation.ts` aponta importadores de contrato alterado que ficaram fora do diff, mas
não confere se cada consumidor trata o **valor novo** de um enum ou union.

**Proposta.** Comparar o valor novo com `switch`, mapas e traduções e entregar as faltas como
indício ao brief da revisão entre grupos.

**Onde mexer.** `propagation.ts`, `engine/prepare-pipeline.ts`, `brief.ts`.

**Riscos.** Enum que não precisa ser espelhado gera ruído; o projeto precisa poder excluí-lo.

**Aceite.** Valor novo sem tratamento em um consumidor aparece como indício, sem chamada de IA.

## P2.3 — Peso por tipo de arquivo nos demais watchdogs

**Hoje.** O `general` já deixa testes, docs e traduções no índice em PR muito grande. Nos outros
watchdogs o risco é o número de linhas alteradas, salvo `priorities` do projeto: um teste grande
disputa patch com código de produção.

**Proposta.** Aplicar a mesma separação ao patch dos demais watchdogs, mantendo todos os arquivos
na cobertura. `priorities` do projeto continua vencendo.

**Onde mexer.** `domain/budget.ts`, `engine/prepare-pipeline.ts` (`buildBriefSnippets`).

**Riscos.** Esconder um teste que fixa um contrato novo; ele precisa seguir no índice.

**Aceite.** Entre um teste grande e um serviço médio, o serviço recebe mais patch.

---

## Ordem sugerida

1. P0.1 e P0.2: atacam a revisão rasa dos domínios grandes.
2. P1.3 e P1.4: reduzem custo e abrem espaço no teto para o P0.1.
3. P1.1 e P1.2.
4. P2.1 a P2.3, conforme o que as medições mostrarem.

## Como medir

- Montar um golden set com os defeitos confirmados de uma PR grande e comparar antes e depois
  com `--variant`, sempre no **mesmo commit**.
- Acompanhar defeitos reais achados, falsos positivos, arquivos em `skipped`, trechos cortados,
  número de grupos e custo (`hunt-report.json` e a tela de métricas).
- Meta: nenhum brief de domínio com mais de 700 linhas de patch sem divisão e queda de 20% em
  `skipped` nos domínios grandes, sem passar do teto de custo.
