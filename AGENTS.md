# AGENTS.md — houndsman

> Documentação, comentários e revisões em **português**.
> Mensagens de commit em **inglês**.
> Código-fonte (variáveis, funções, classes) em **inglês**.
> Seja sucinto nos outputs explicativos e comentários.

## Projeto

`houndsman` é um **CLI independente** que revisa Pull Requests: classifica o diff por domínio,
despacha watchdogs especializados (um subagente por brief) e consolida um relatório.

> **Terminologia:** **houndsman** = orquestrador/treinador (CLI + motor); **watchdog** = cada
> agente especialista por domínio que audita o diff; **review/revisão** =
> o processo; **Jev** = pré-análise opcional.

O motor é **genérico e agnóstico ao projeto** — nenhuma regra, path ou nome de consumidor vive
aqui. O consumidor fornece a configuração em `houndsman.config.ts` + `.houndsman/` (camada de
projeto **autocontida**), carregada em runtime.

- **Runtime:** Bun (obrigatório). O `bin` usa shebang `#!/usr/bin/env bun`.
- **Deps de produção:** `axios` (cliente da pré-análise Jev) e `preact` (UI do `server`).
- **Persistência:** SQLite global via `bun:sqlite` (sem lib extra) em `<HOUNDSMAN_HOME>`;
  backend de arquivos disponível por config. Nada de execução vive no projeto.
- **Publicação:** npm público, escopo da org (`@payconductor/houndsman`).

## Comandos

| Comando | Função |
| --- | --- |
| `bun run test` | Suíte da lib (project-agnóstica; usa `src/tests/fixtures/fake-project.ts`) |
| `bun run ci` | `biome ci .` + `tsc -b` |
| `bun run ci:fix` | Corrige lint/format/imports — **rode antes de `ci`** |
| `bun run typecheck` | `tsc -b` |
| `bun run lint` / `bun run format` | Biome |
| `bun run build` | `bun build` → `dist/` (bundle único) |
| `bun run grammars:sync` | (dev) atualiza `assets/grammars/`; o `houndsman update` copia para a camada |
| `bun run houndsman -- <args>` | Executa o CLI localmente |
| `bun run houndsman -- artifacts [sub]` | Lê os artefatos da run (`list`/`cat <nome>`/`path <nome>`, `--json`) |
| `bun run houndsman -- resume` | Imprime o `review-resume.md` (atalho de `artifacts cat`) |
| `bun run houndsman -- status --json` | Status da run em JSON (`status`, `reviewedSha`, achados) |
| `bun run houndsman -- findings <sub>` | Triagem/correção dos findings (`list`/`set`/`done`/`sync`/`batch`/`verify`/...) |
| `bun run houndsman -- compare --list` | Lista runs/variantes da branch (A/B) |
| `bun run houndsman -- compare --a <x> --b <y>` | Compara duas variantes da mesma branch |
| `bun run houndsman -- compare --stability` | Estabilidade das repetições da branch (X/N, churn, flip, famílias) |
| `bun run houndsman -- golden <arquivo>` | Avalia runs contra um golden set (recall/precisão) |
| `bun run houndsman -- hunt [--pr <n>]` | Harness local: prepare → watchdogs via maki → finalize (opcional) |
| `bun run houndsman -- hunt install` | Baixa o maki fixado para `<HOUNDSMAN_HOME>/tools/maki` |
| `bun run houndsman -- status ping` | Renova o heartbeat da execução (timeout só vale com heartbeat) |
| `bun run houndsman -- --pr <n>` | Revisa a PR em um worktree dedicado (revisões paralelas) |
| `bun run houndsman -- worktree list` | Lista/cria/remove worktrees (`list`/`add`/`remove`/`prune`/`path`) |
| `bun run houndsman -- server` | Sobe a UI local de triagem (Bun.serve + Preact) |
| `bun publish --dry-run` | Confere o que vai no tarball |

> Fluxo obrigatório: **`bun run ci:fix` → `bun run ci` → `bun run test`**.
> `ci` isolado costuma falhar por formatação — sempre aplique o `ci:fix` primeiro.

## Arquitetura

```
src/
├── index.ts          # API pública (façade estável: tipos + classes + adaptadores)
├── cli/              # ÚNICO executável (bin `houndsman`)
│   ├── index.ts             # bootstrap fino (registry de comandos + engine lazy)
│   ├── arg-parser.ts        # reexport de core/arg-parser
│   ├── help.ts              # texto de ajuda
│   └── commands/            # Command + CommandRegistry + 1 classe por comando
├── core/             # bibliotecas genéricas
│   ├── ai/                  # camada genérica de IA (modelo, uso, schemas, features)
│   ├── engine/              # HoundsmanEngine (composition root), ReviewSession,
│   │                        # Prepare/FinalizePipeline, ReviewContext, RunArtifacts,
│   │                        # ReviewScopeResolver, review-workspace, carry-over,
│   │                        # general-chunks (partição do general em grupos)
│   ├── ast/                 # AST determinístico: parser wasm, símbolos, delta e impacto
│   ├── domain/              # Watchdog, Classification, Diff, budget (regras puras)
│   ├── services/            # GitRepository, GhClient, FileClassifier, Verifier,
│   │                        # FixBatchBuilder, ProjectFiles, Clock,
│   │                        # WorktreeManager, PrResolver
│   ├── renderers/           # BriefRenderer, ResumeRenderer, ManifestWriter
│   ├── compare.ts           # comparação A/B entre duas runs (funções puras), presenters
│   ├── stability.ts         # estabilidade de N repetições (X/N, churn, flip, famílias)
│   ├── golden.ts            # avaliação recall/precisão contra defeitos congelados (puro)
│   ├── run-metadata.ts      # hashes de comparabilidade (config/brief/intent/checklist)
│   ├── config.ts            # contrato HoundsmanConfig + defineHoundsmanConfig
│   ├── business-summary.ts  # intenção da PR (fluxos/invariantes/contratos)
│   ├── requirements.ts      # documento de requisitos da PR (localizar, conferir, relacionar)
│   ├── builtins.ts          # watchdogs embutidos (general) + merge do consumidor
│   ├── config-loader.ts     # descobre/carrega houndsman.config.* em runtime
│   ├── project-config.ts    # defaults resolvidos + WatchdogRegistry
│   ├── defaults.ts          # constantes default do motor
│   ├── assets.ts            # assets embarcados (src/skill/) — usados para gerar a camada
│   ├── paths.ts             # layout fixo da camada (.houndsman/) + relFromRoot
│   ├── types.ts             # Severity, Rule, WatchdogDefinition, defineWatchdog
│   ├── watchdog-registry.ts # WatchdogRegistry (classes) + adaptadores
│   ├── orchestrator.ts      # fachada: tipos + defaults + prepare/finalize
│   ├── arg-parser.ts        # ArgParser compartilhado (core + cli)
│   ├── concurrency.ts       # mapPool (paralelismo limitado; prepare + hunt)
│   ├── prepare-report.ts    # durações por etapa do prepare (`prepare-report.json`)
│   ├── finding-anchor.ts    # âncora/fingerprint de conteúdo + reancoragem
│   ├── finding-identity.ts  # chave de dedupe: (arquivo, regra) normalizada + âncora
│   ├── findings-state.ts    # Finding/FindingsState + funções puras de triagem
│   ├── storage/             # StorageProvider (SQLite default + file) + staging por review
│   ├── hunt/                # harness local opcional (maki): install, runner e relatório
│   ├── report-builder.ts    # valid./dedupe dos findings (funções puras)
│   ├── technical-summary.ts # pontos técnicos estruturais do resumo final
│   ├── brief.ts             # defaultRenderBrief + PROCEDURE (funções puras)
│   ├── verify.ts            # verificação de findings (tier local + Jev)
│   ├── fix-batch.ts         # agrupamento/paginação do lote (puro)
│   ├── file-classifier.ts   # classificação via `classify` + churn (puro)
│   ├── changed-scope.ts     # escopo do diff (símbolos alterados + fallback hunks)
│   ├── diff-source.ts       # diff único (patch + --numstat) p/ PRs grandes
│   ├── git-revision.ts      # refs/ancestralidade + arquivo por commit + diff
│   ├── git-runner.ts        # único wrapper de `Bun.spawnSync(["git", ...])`
│   ├── doc-discoverer.ts    # descoberta de docs (DocDiscoverer)
│   ├── registry-check.ts    # validações anti-drift (config-driven)
│   ├── pr-context.ts        # contexto da PR via `gh`
│   ├── commands/            # context · review · artifacts · status · watchdog · findings · compare · golden · setup · update · test · scaffold
│   └── jev/                 # subsistema Jev (pré-análise opcional)
├── server/           # servidor local (Bun.serve) + UI Preact
│   ├── index.ts             # HoundsmanServer (rotas + shell)
│   ├── styles.css           # CSS da UI (servido em /assets/styles.css)
│   ├── run-repository.ts    # leitura/escrita das runs + findings + submit + comentários
│   ├── pr-inbox.ts          # PRs abertas via gh + checkout com árvore limpa
│   ├── pr-comments.ts       # threads/comentários da PR (cache de 60s)
│   ├── editor.ts            # detecção do editor (links vscode:// / jetbrains://)
│   ├── artifacts.ts         # descoberta de runs + leitura segura (anti-traversal)
│   ├── client-build.ts      # bundle do cliente via Bun.build (em memória)
│   └── client/              # app Preact — index.tsx (entry) + App/Sidebar/...
├── skill/*.md        # assets markdown (copiados pelo `setup` no consumidor)
└── tests/            # suíte project-agnóstica
```

**Camadas:** `cli/` = bootstrap + `Command` objects (log/exit); `core/` = engine/domínio/
serviços/renderers (sem `process.argv`/`exit`, sem log; devolve dados); `server/` = servidor
local; `skill/` = markdown embarcado; `tests/` = suíte.

> **Dependência:** `cli → core`. `core/` não importa `cli/` nem `server/`.

> **OO:** o motor tem um composition root (`HoundsmanEngine`) que injeta `ProjectConfig`,
> `GitRepository`, `FileClassifier`, `Verifier`, `FixBatchBuilder`. Domínio (`Watchdog`,
> `Classification`, `Diff`, `Finding`/`FindingsState`) expõe comportamento; algoritmos puros
> (âncora, churn, dedupe, parsers) continuam funções reutilizadas pelas classes.

## Regras críticas

- **`core/` é agnóstico ao projeto.** Nenhum id, path, nome de projeto ou regra de negócio de
  consumidor. Tudo chega por `HoundsmanConfig`.
- **AST é fail-open.** `core/ast/` nunca bloqueia a revisão: grammar ausente, ABI incompatível,
  arquivo grande/binário ou erro de git viram ausência de fatos. O regex continua sendo o
  fallback e `unclassified` continua existindo. As grammars wasm vivem em `assets/grammars/` e
  são resolvidas por `import.meta.dir` (`core/assets.ts`), nunca pelo cwd. O `setup`/`update`
  copiam os wasm para `.houndsman/core/grammars/`; o consumidor **não** roda sync manual.
- **Escopo do diff é obrigatório.** O `prepare` calcula `changedScope` por arquivo — o menor
  símbolo folha do AST que contém cada âncora do patch (`git diff -U2`) + âncoras soltas; sem
  AST, caem para os hunks — e o injeta no brief e na pré-análise. Finding com `line` fora das
  faixas é código pré-existente, não escopo da revisão. Nunca volte a mandar o watchdog "ler o
  arquivo inteiro". O brief recebe o patch `-U2` (contexto local em cada hunk) com o teto
  **rateado entre todos os arquivos** (metade igual, o resto por churn) e declara um
  **orçamento de exploração** (6 leituras/6 buscas por domínio; 10 leituras/12 buscas no
  `general`) — sem prova dentro dele, não há achado.
- **O `general` cobre em dois tiers.** Acima de 40 arquivos/2.000 linhas, o recorte por fluxo
  separa o que tem patch (até 15 arquivos e 900 linhas alteradas) do **índice "passar os
  olhos"** (churn + símbolos, até 200 arquivos) — arquivo só vai para `skipped` quando nem o
  índice cabe. Ambos os tiers entram na cobertura esperada: o watchdog declara cada arquivo em
  `reviewedFiles` ou `skipped`, e o gate do finalize barra a run que silencia.
- **PR muito grande fatia o `general` em grupos.** Acima de ~1.200 linhas (ou 215 arquivos) o
  prepare particiona por **conectividade** (arquivo citado pelo mesmo fluxo → arestas de
  import entre arquivos alterados → proximidade de caminho, `general-chunks.ts`), grava
  `briefs/general.N.md` + `chunks.json` e um brief de reconciliação. Cada grupo tem relatório
  próprio (`findings/general.N.json`); o finalize funde tudo num `general` só (cobertura =
  união). A reconciliação lê apenas os digests dos grupos. Partição determinística (sem
  embeddings) para `compare`/`golden` continuarem válidos; teto de 6 grupos, excedente vira
  índice.
- **Prioridade por caminho é config-driven.** Cada regra de `priorities` soma `bonus` (linhas de
  churn equivalentes) e/ou satura o churn com `maxRiskFromChurn` — risco =
  `min(churn, teto) + bonus`, aplicado em `sortByRisk`/`selectByBudget` e no recorte do `general`.
  Sem config, churn puro. Nunca hardcode paths de consumidor no `core/`.
- **Propagação mecânica é detectada deterministicamente.** `core/propagation.ts` agrupa
  micro-alterações idênticas (≤3 linhas) em 1 representante + outliers e lista importadores de
  contratos alterados que ficaram fora do diff. Sem leitura extra de git e sem IA.- **Revisão de lógica é obrigatória.** O `prepare` injeta o watchdog reservado `general` em
  **todo** ciclo, com todos os arquivos alterados; não há flag de desligar (`--no-ai` não o
  remove). Ele audita fluxo/capacidade/credencial/estado e emite `Lógica:`/`Domínio:`.
- **Intenção antes dos briefs e congelada por commit.** O `prepare` sempre grava
  `business-summary.json` + `business-brief.md`. Com IA, a versão é `source: "ai"`; sem chave, o
  subagente (skill) ou o pré-passe maki (`houndsman hunt`) grava `source: "reviewer"`; o
  determinístico é o fallback. O intent é reutilizado entre variantes/runs do mesmo
  `(repo, branch, headSha)` (mesma config) salvo `--refresh-intent`; `businessScore` deduplica
  itens equivalentes e penaliza fluxo fora do escopo, e o `general` não sobrescreve o intent no
  meio da run. `headSha` é preservado na leitura/parse.
- **Documento de requisitos orienta, limite declarado não absolve.** O `prepare` procura o
  documento (`.md` alterado na PR → citado na descrição → parecido com o contexto), e a IA extrai
  regras, limites e fora de escopo com citação conferida (`core/requirements.ts`). Regra vira
  invariante; `limit` **nunca** sustenta uma retirada na verificação (`settleVerdict`), só marca
  o achado (`declaredLimit`).
- **Decisão só suprime com proveniência.** Cada item de `decisions` carrega `provenance`:
  `declared` (autor/descrição), `verified` (exige `evidence`) ou `inferred` (dedução do
  código). `inferred` — e `verified` sem prova, rebaixado no parse — é renderizado como
  hipótese a confirmar e **não** suprime achado. Decisão **sem `files`** é contexto do autor
  (não cobre achado pontual), e generalização ("todas", "sempre", "nunca") sem lista vira
  hipótese.
- **`skipped` exige motivo e tem teto (aviso).** Arquivo em `skipped` sem motivo não
  conta como cobertura (`skippedWithoutReason` no relatório). Acima de 20% do escopo
  (`MAX_SKIPPED_RATIO`, piso 3) o harness faz **uma passada de reconsideração** com a lista
  (revisar ou justificar) e, se ainda ficar acima, o resumo marca `⚠️`, o `hunt-report` expõe
  `skippedOverCap` e o manifesto grava `overSkipped` — **aviso**, não bloqueio: o gate que
  trava continua sendo `undeclared` (arquivo nem declarado).
- **Emergente que descreve uma regra herda o `ruleId`.** `core/rule-attribution.ts` casa o
  texto do achado com **uma única** regra do próprio watchdog (≥6 tokens significativos, ≥60%
  de sobreposição) e passa `basis: "rule"` — a severidade volta a vir do catálogo e o dedupe
  usa a mesma identidade. Empate entre duas regras não atribui.
- **Composition root:** `HoundsmanEngine` injeta a config e os colaboradores (`GitRepository`,
  `FileClassifier`, `Verifier`, `FixBatchBuilder`). Pipelines não instanciam dependências
  diretamente; a CLI só conhece `Command`/`CommandRegistry`.
- **Nunca** importe caminhos de projeto (`scripts/`, `docs/.ai`, `packages/...`) nem cite
  projetos consumidores. O pacote deve poder ser copiado para um repositório zerado.
- **Assets** (`src/skill/*.md` e a mídia em `assets/`) são resolvidos por `core/assets.ts`
  (`import.meta.dir`) — nunca por caminho relativo ao cwd. O `server` serve a logo em
  `/assets/logo.png`.
- A config do consumidor é carregada em **runtime** (`core/config-loader.ts`); nunca importada
  estaticamente.
- O `setup` gera uma camada **autocontida** (não importa o pacote `@payconductor/houndsman` —
  só tipos espelhados em `.houndsman/core/types.ts`). Mantenha assim: é o que permite
  instalação **global** sem dependência local no projeto.
- **Jev é opcional e falha-aberto.** Sem `HOUNDSMAN_TYPE_SAFE_API_KEY` (ou com `--no-jev`), a revisão roda
  idêntica, sem chamadas de rede. Nunca torne o Jev obrigatório.
- **O harness local (`hunt`) é opcional e não substitui a skill.** A skill `/houndsman hunt`
  continua canônica para agentes externos; `houndsman hunt` é o caminho CLI via maki. Ambos
  usam o mesmo `prepare`/`finalize` e o mesmo schema de findings. Nada em `setup`/`update`
  pode passar a exigir o maki.
- **`hunt` revisa por checklist de intenção e regras.** O `general` separa os papéis:
  **fluxo** (só achados, sem `checks`/`rules`/`businessSummary`), **bookkeeping** (vereditos
  com `at` comprovado, só quando há itens/regras esperados ou problema de cobertura) e
  **adversarial** (sessão nova, com os achados já cobertos). Cada fluxo/invariante do brief
  precisa de um item em `checks` e cada regra numerada de um item em `rules`; nos domínios, o
  runner retoma a **mesma sessão** (`--resume`) para cobrir pendências e **une** os findings
  das passadas (nunca perde achado da primeira). A segunda passada só dispara quando a lacuna
  é **material** (`isMaterialGap`: cobertura sempre conta; itens de intenção e regras são
  avaliados separadamente e exigem ≥2 faltantes na categoria ou ≥10% dela). O `at` de um
  veredito só conta como prova se o arquivo existe na
  raiz e a linha cabe nele; `n/a` é veredito, não cobertura. O pré-passe de intenção reutiliza
  o modelo do commit (salvo `--refresh-intent`) e o `general` não sobrescreve o intent no meio
  da run. Cada passada recebe `--max-turns` derivado do brief/arquivos (`budgetExceeded` no
  `hunt-report.json`), e as chamadas estruturadas de `AiClient` usam `temperature: 0` por
  default (respeitando o provider). O `result` do maki concatena todos os turnos: o parser
  extrai o **último** JSON válido. O `hunt-report.json` registra por passada extra custo,
  turnos e achados adicionados (`checklist.findingsAdded`/`costUsd`/`numTurns`,
  `secondOpinion.findings`/`costUsd`/`numTurns`).
- **Golden set é o instrumento de comparação.** `houndsman golden <arquivo>` avalia runs
  contra defeitos congelados (`id`/`file`/`line`/`tolerance`/`match`/`severity`) e devolve
  recall/precisão. Múltiplas runs/repetições geram resumo de repetibilidade (média ± desvio,
  detecção por defeito, núcleo estável, churn e duplicidade). Contagem de findings não mede
  profundidade: sem golden, ajuste de prompt é opinião. O arquivo é dados do consumidor; o
  motor só conhece o formato.
- **Metadados de execução tornam o A/B comparável.** O `manifest.json` grava `metadata`
  (`coreVersion`, `configHash`, `briefsHash`, `aiPlanHash`, `businessHash`, `expectedHash`,
  `aiParamsHash`, `model`). `briefsHash` ignora a seção de plano de IA e o caminho absoluto do
  staging (muda por variante); `aiPlanHash` é o hash dos planos efetivos. O `compare` lista
  explicitamente os campos divergentes (`campo: A ↔ B`) e marca as runs como não comparáveis
  quando commit/config/brief/plano de IA/modelo/intent/checklist/parâmetros divergem — sem
  isso o delta mistura motor e variante. `compare --stability [--variant]` resume N repetições
  finalizadas da branch (presença X/N, núcleo estável, churn, flip de severidade e famílias
  cross-file); runs com revisão em andamento (`reviewing`) são ignoradas.
- **Planos de brief por IA são cacheáveis e determinísticos.** O plano de cada watchdog é
  reutilizado por `(repo, headSha, configHash, aiParamsHash, coreVersion, hash de instruções +
  prompt + modelo efetivo do watchdog)` salvo `--refresh-ai-plans`; `ai-briefs.json` e
  `enrichAll` ordenam chaves para o artefato não divergir por ordem de conclusão concorrente.
  O cache é fail-open: entrada diferente regenera só aquele watchdog.
- **IA do fluxo normal é opcional e falha-aberto.** Sem `HOUNDSMAN_DEEP_SEEK_API_KEY`
  (ou com `--no-ai`), briefs/contexto/classificação/verify seguem sem rede.
- **Saída estruturada é recuperável, o schema é tolerante.** JSON truncado/prosa em volta não
  pode custar a feature: `core/json-recovery.ts` extrai/fecha o objeto e
  `core/ai/recover-object.ts` revalida no schema. Nos schemas de `core/ai/schemas.ts`, texto
  acima do teto é **truncado** e excedente de lista é **descartado** — `.max()` que rejeita o
  plano inteiro por um item é regressão (um prepare real perdeu 8 de 12 chamadas assim).
  Recuperação vira sucesso com `recovered` no `ai-usage.json`.
- **`fallback: true` é último recurso.** Um watchdog fallback só assume arquivos que
  nenhum outro casou; `classify` é ignorado e múltiplos fallbacks geram warning.
- **Findings emergentes:** o `general` sempre pode emitir. Nos demais watchdogs continuam
  opt-in (`allowEmergentFindings: true`). Fora de regra, `blocking` só é aceito com
  `scenario` + `evidence` **e** corroboração por uma segunda passada independente; sem isso
  o motor rebaixa para `attention`.
- **Severidade é derivada, não escolhida.** Finding de regra usa a severidade declarada em
  `Rule.severity` (o motor sobrescreve o valor emitido e avisa a divergência); emergente usa
  `impactClass` (`flow-break`/`contract-drift`/`degradation`/`cosmetic`) mapeado em
  `core/severity.ts`. Nunca volte a aceitar severidade livre para finding de regra.
- **Premissa exige prova.** `core/adjudication.ts` descarta “o valor nunca é
  gravado/recebido” sem evidência do **caminho de escrita** (`insert`/`update`; o default do
  schema não prova) e “array/lista vazia deriva X” sem o trecho da ordem das regras. Achado de
  comportamento pré-existente só vale se o diff alterar a regra. **Fatos do projeto**
  (`config.facts`/`WatchdogMeta.facts`) também barram ausência estrutural: claim de artefato
  gerado externamente (CI/pipeline) sem citar a convenção/fato é descartada como
  `ausencia-contraria-fato`; os fatos entram no brief, nos prompts de business e de
  pré-análise, e na adjudicação por watchdog.
- **Env é fonte única e prefixado.** Chaves de integração usam `HOUNDSMAN_`
  (`HOUNDSMAN_DEEP_SEEK_API_KEY`, `HOUNDSMAN_OPENAI_API_KEY`,
  `HOUNDSMAN_ANTHROPIC_API_KEY`, `HOUNDSMAN_TYPE_SAFE_API_KEY`, `HOUNDSMAN_HOME`).
  Só variáveis nativas do SO/CI (`LOCALAPPDATA`, `XDG_DATA_HOME`, `NO_COLOR`, `TERM`, `CI`)
  mantêm o nome global. Mesmo ambiente em `src/core/env.ts`.
- **Anti-achado e lacuna não são achado.** Veredito positivo (“está correto”, “nada a
  corrigir”) só cai quando o texto **não** traz marcador de defeito — “está correto no `where`,
  mas o `groupBy` perde a ordem” continua sendo achado. “Não foi verificado”/“nenhuma outra
  camada” cai como `inconclusivo`: lacuna pertence ao `checks`/`skipped`, não à triagem.
- **Dedupe por causa.** Terceira camada do dedupe (`sameRootCause`): mesmo arquivo, ±3 linhas
  e remédio praticamente igual (`action`, ≥60% de sobreposição) ⇒ um achado, mesmo com regras
  diferentes. Símbolo citado ou mensagem parecida **não** bastam: atomicidade × efeitos do dono
  citam o mesmo `OrderStatusUpdater` na mesma linha e são dois defeitos.
- **Achado ancorado não desaparece.** `core/engine/anchored-carryover.ts`: no `--finalize`, o
  achado anterior cujo trecho ancorado continua no arquivo (mesmo commit) volta para a triagem —
  ausência no relatório novo não é prova de correção. A âncora inclui as linhas de contexto, então
  um guard adicionado logo acima invalida o casamento. `--full` numa variante já finalizada é
  **recusado** (use `--variant` novo, `--finalize` ou `--full --force`).
- **Evidência não confirmada não descarta.** O trecho citado é conferido de forma **tolerante**
  (literal → linha citada → maioria dos identificadores) e, quando não aparece no arquivo, o
  achado continua com `evidenceUnverified` + aviso no `resume`/manifesto. Exigir literalidade
  reprovava achado correto: numa run real, 6 dos 11 descartes por `evidencia-ausente` eram
  defeitos verdadeiros. Os descartes que sobram são fatos duros (linha inexistente, veredito
  positivo, premissa sem prova, fora do escopo).
- **`ruleId` só existe se estiver no catálogo.** `anchorReports` remove `ruleId` desconhecido
  (o modelo inventa ids em snake_case tipo `logica-…`) e achado emergente nunca carrega
  `ruleId`. Cada remoção vai para `ingestion.coerced` e para a mensagem do finalize.
- **Cobertura é por conjunto, não por contagem.** `reviewedFiles` conta só o que está no
  escopo do brief (`skim` incluso); arquivo lido por conta própria é `phantom` e aparece como
  `(+N fora do brief)` no resumo, nunca como cobertura. `skipped` acima de 20% do escopo é
  aviso (`skippedIsFragile`, por **razão**, com piso de 3).
- **O funil é auditável.** `manifest.ingestion` fecha `bruto = persistido + dropped`, cada
  descarte com motivo, e o `review-resume.md` repete o funil quando algo caiu. Perda
  invisível de 31% dos achados era o pior defeito do harness.
- Comandos que produzem efeito (log/exit) ficam em `cli/`; `core/` devolve dados.
- **Saída visual centralizada.** `core/logging` expõe a classe `Logger` e a instância
  `logger` (chalk/ora), usada por `cli/` e `server/`. Módulos de negócio do
  `core/` continuam sem log.
- **A linha de um finding nunca é a identidade.** A identidade é o `fingerprint`
  (arquivo + regra normalizada + âncora de conteúdo) em `core/finding-anchor.ts`; a linha é
  cache, recalculada por `syncState`. Não volte a chavear por `(file, line)`.
- **`Rule.id` é a identidade estável da regra.** Quando declarado, o watchdog devolve
  `ruleId` no finding e o motor resolve a regra por ele antes do texto (severidade, texto
  canônico). Ausente continua válido (casamento por texto), mas o `doctor` avisa; formato
  inválido ou duplicata no mesmo watchdog é erro de configuração.
- **Dedupe tem uma só chave.** `core/finding-identity.ts` é a única implementação de
  `occurrenceKey` (arquivo + `ruleId`, ou texto de regra normalizado **sem a linha**, quando
  não há id) e `ruleIdentityKey`; `dedupeFindings`, `mergeFindings` (hunt) e `mergeCarryover`
  delegam a ela. Não recrie a chave local — foi assim que três cópias divergentes deixaram
  passar a mesma regra violada em N trechos do mesmo arquivo.
- **Paráfrase entre watchdogs não é mesclada automaticamente.** O mesmo trecho pode abrigar
  assuntos distintos (um achado de testabilidade e um bug na mesma linha colapsam sob
  qualquer limiar de similaridade textual). `nearbyDuplicateGroups` só **avisa** no
  `--finalize`; `compare`/`compare --stability` agrupam visualmente a mesma regra/causa em
  arquivos diferentes (“família”) com a lista de locais, **sem** fundir findings no storage
  nem na triagem.
- **Âncora não é equivalência.** No `compare` A/B, o mesmo trecho ancorado só casa como
  “provável” com vocabulário compatível na descrição (ou mesma regra). Casamento é sinal
  para conferir no código, nunca veredito.
- **Revisão nunca lê `process.cwd()` implicitamente.** A raiz operacional vem do
  `HoundsmanEngine` (`root` = worktree ou clone principal) e é propagada por
  `ReviewContext`/`ReviewSession`. Módulos de negócio usam `ctx.root` e `ctx.git`.
- **Worktrees são detached e vivem dentro do workspace por default:**
  `<repo>/.houndsman/worktrees/<repoSlug>/<branchSlug>` (config
  `worktrees.location: "home"` move para `<HOUNDSMAN_HOME>/worktrees`). O diretório se
  auto-ignora no git. Ficar dentro do workspace evita prompts de permissão de agentes
  de codificação (leitura/execução fora da pasta aberta). O staging da review
  (`briefs/`, `findings/`, contexto) acompanha: fica em
  `<worktree>/.houndsman/work/<reviewIdé `(repoKey, branch, variant)` — `variant`
  ausente é a run principal; rótulos A/B (`--variant <label>`) criam runs separadas
  para a mesma branch sem apagar a anterior.<n>` resolve via
  `gh`, busca `refs/pull/<n>/head` e cria/reusa o worktree; `--worktree <path>` usa um
  já existente. A identidade da review continua `(repoKey, branch)`; `worktreePath` e
  `prNumber` são metadados persistentes. Remoção é manual (`worktree remove|prune`).
  Os segmentos `<repoSlug>/<branchSlug>` são `<trecho legível truncado>-<hash8>`:
  o hash garante unicidade e o truncamento evita `Filename too long` (MAX_PATH 260)
  no checkout de PRs com paths profundos. Não volte a usar o nome bruto.
  Ao criar/reusar um worktree, a camada gerada (`.houndsman/core`) é espelhada
  do clone principal: o checkout só traz arquivos versionados e, sem ela, a
  config não carrega (`watchdogs` importam `../core/types`). O CLI também
  auto-repara a camada ao rodar **dentro** de um worktree.
- A persistência é **centralizada** em `core/storage/`. Nenhum módulo grava runs/findings/
  artefatos em disco por conta própria: use o `StorageProvider` (SQLite default; `file` é o
  fallback). O diretório global é `<HOUNDSMAN_HOME>` (OS data dir ou env override).
- O staging dos subagentes (`briefs/`, `findings/`, contexto) vive em
  `<HOUNDSMAN_HOME>/work/<reviewId>/` e é limpo após o `--finalize`. O `server` só vincula em
  `127.0.0.1` (sem auth) e roda `PRAGMA optimize` + `VACUUM` no start (fail-open).
- O **commit revisado** é a base do incremental e do verify: `reviewedSha` (review) e
  `foundAtSha` (por finding). O prepare incremental revisa só `reviewedSha..HEAD` e carrega o
  resto; o `findings verify` compara contra esse commit fixado — nunca contra um `HEAD`
  arbitrário.
- Assinatura de findings: PK UUID no banco, `short_id` (10 hex) como identidade de exibição.
  Comandos que aceitam id resolvem prefixo único; a linha nunca é identidade.

## Convenções

- `type` para definições simples; `interface` só para OOP. Use `T[]`, nunca `Array<T>`.
- Arquivos/pastas em `kebab-case`; indentação por **tab** (Biome, `lineWidth: 90`).
- Commits: Conventional Commits em **inglês** (`feat: add setup command`).
- Doc-comments curtos, em português, explicando intenção/contrato — não o óbvio.

## Publicação

- Pacote **público** com escopo da org (`@payconductor/houndsman`) — `publishConfig.access: "public"`.
- Publica **TypeScript** (`files: ["src", "assets"]`); quem instala precisa do Bun.
- **Publish manual** (com 2FA), a partir da `main` — sem release automático no CI. Validação de
  PR por `.github/workflows/ci.yml`.
- Ao mudar a **API pública/tipos**, lembre: consumidores usam um snapshot em
  `.houndsman/core/types.ts`, sincronizado com `houndsman update`.

## Contexto adicional

- Vocabulário do projeto — o que é brief, findings, manifest, budget, churn, candidato, Jev
  e outros termos com sentido de domínio: `docs/GLOSSARY.md`.
