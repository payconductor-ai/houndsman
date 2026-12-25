# houndsman — {{projectName}} · `hunt` (revisão de PR)

> **Documento canônico da capability `hunt`.** O entry point do skill é o `SKILL.md`
> (`.agents/skills/houndsman/SKILL.md` e `.claude/skills/houndsman/SKILL.md`).

Revisão de PR: classificação de arquivos → revisão paralela por domínio → consolidação.
Invocação: `/houndsman` (default), `/houndsman hunt` ou `/houndsman hunt pr 456`.
O motor é o CLI **`houndsman`**; as regras do projeto ficam em `houndsman.config.ts` +
`.houndsman/`.

## Dois modos de execução

| Modo | Quem usa | Requisitos | Quem despacha os briefs |
|---|---|---|---|
| **Skill `/houndsman hunt`** (padrão) | agente externo (Copilot/Claude/etc.) | nenhum | o próprio agente, via subagentes |
| **CLI `houndsman hunt`** | operador/CI, sem agente | `houndsman hunt install` uma vez | o houndsman, via maki headless |

Os dois modos produzem os mesmos artefatos, usam o mesmo staging e o mesmo ciclo
`prepare → findings → finalize`. Nada muda no fluxo abaixo para quem usa a skill.

> **Se você é o agente executando esta skill, NÃO rode `houndsman hunt`.** Ele instala/usa o
> maki e despacha outro harness. Siga os passos 0–3 normalmente; o comando CLI é para quem
> quer rodar tudo no terminal.

### Harness local (CLI) — profundidade por checklist

> Por padrão a passada extra cobra só **arquivos não declarados** (`hunt.checklist: "coverage"`).
> O veredito por fluxo, invariante e regra descrito abaixo só roda com `--checklist` ou
> `hunt.checklist: true`.

`houndsman hunt` usa o mesmo `prepare`/`finalize`, mas cada watchdog roda headless. Para não
trocar profundidade por velocidade:

- o **`general` separa os papéis** (sessões distintas): (1) **fluxo** — caça achados sem
  devolver `checks`/`rules`; (2) **bookkeeping** — tarefa estreita, só vereditos com `at`
  comprovado, quando há itens/regras esperados ou problema de cobertura; (3) **adversarial** —
  sessão nova, com os achados já cobertos como contexto, atacando as cinco classes
  (credencial/estado, capacidade, identificador, idempotência, contrato). Antes, um único JSON
  de 60 KB misturava tudo e o revisor entregava poucos achados com checklist “ok” sem lastro;
- nos demais watchdogs, o prompt exige **uma verificação por fluxo/invariante** (`checks`:
  `ok`/`gap`/`n/a` + `arquivo:linha`) e **uma por regra numerada** (`rules`);
- **`n/a` não é cobertura**: só conta como verificado o `ok`/`gap` cujo `at` resolve para um
  arquivo existente e uma linha dentro dele (e, quando o arquivo não está na raiz, não conta);
- a segunda passada só dispara quando a lacuna é **material** (cobertura sempre conta; itens de
  intenção e regras são avaliados separadamente e exigem ≥2 faltantes na categoria ou ≥10%
  dela); quando dispara, o harness **retoma a sessão** (`--resume`) e pede só os vereditos
  pendentes; os achados das passadas são **unidos** (dedupe por arquivo+linha+regra, maior
  severidade vence);
- o modelo de intenção é congelado por `(repo, branch, headSha)` e reutilizado entre
  variantes/runs (salvo `--refresh-intent`); o `general` não sobrescreve o intent no meio da
  run — os briefs/checklist já derivaram do vigente;
- cada passada tem um limite de turnos e uma verba. O harness interrompe a sessão no limite, pede a
  conclusão com o que já foi lido e **continua a mesma sessão** com os arquivos que faltaram;
  `hunt-report.json` registra `budgetExceeded` e `continuation`;
- a revisão tem **teto de custo** proporcional às linhas alteradas, com a preparação incluída e
  máximo de US$ 0,60 (`hunt.maxCostUsd`; `--max-cost <usd>`; `0` desliga). A verificação tem verba
  reservada, e o resumo avisa o que não rodou;
- em PR com mais de 3.000 linhas o patch fica no código mais crítico; testes, docs e traduções vão
  para o índice;
- a segunda opinião roda por padrão só quando o `general` é fatiado (`--second-opinion` força);
- o orçamento de exploração cresce com o tamanho do domínio (piso 6/10, teto 14/24 leituras);
- a saída do maki concatena **todas** as mensagens do agente; o parser procura o último JSON
  válido (bloco cercado ou objeto balanceado), não o primeiro `{`;
- retry de saída inválida **retoma a mesma sessão** enviando só o schema — não refaz a
  exploração inteira; e o system prompt do harness prioriza profundidade sobre economia de
  tool calls;
- `hunt-report.json` traz `rules`/`checks { expected, verified, missing, notApplicable, gaps }`,
  `coverage` (`reviewed`/`skipped`/`undeclared`), o custo/turnos/achados adicionados de cada
  passada extra (`checklist.{costUsd,numTurns,findingsAdded}`,
  `secondOpinion.{costUsd,numTurns,findings}`) e a decisão sobre o modelo de intenção por
  watchdog. Desligue com `--no-checklist`/`--no-second-opinion` (ou
  `hunt.checklist`/`hunt.secondOpinion: false`).

### Verificação independente dos achados

Depois da busca e antes do `finalize`, o `hunt` abre sessões novas que tentam **derrubar** cada
achado lendo o código. Cada veredito precisa citar `arquivo:linha` e o trecho literal; o
harness confere a citação e, sem prova válida, o achado **fica** como `incerto`.

- **fica na triagem:** `confirmado`;
- **vai para a lista "A conferir":** o que o verificador analisou e não provou (`incerto` ou
  sessões em desacordo). Não conta no resultado, mas pode ter defeito real: olhe antes de
  fechar a revisão. Achado que ficou sem análise, por falha ou teto, segue na triagem;
- `confirmado` exige o **gatilho**: a linha de quem chama o código e os valores que causam o
  problema. Em concorrência, exige também o acesso feito sem trava. Sem isso vira `incerto`;
- `confirmado` também diz se o problema **nasceu na PR** (`origin`): o que já acontecia antes, sem
  piorar, vira `pre-existente` e vai para "A conferir";
- **saem da triagem:** `refutado`, `sem-impacto`, `planejado`, `intencional` e os
  duplicados da mesma causa. Os três primeiros só valem com prova no código; texto da PR não
  basta;
- nada some em silêncio: o resumo lista tudo em “Retirados pelo verificador”, com motivo e prova;
- **só sai o que duas análises retiraram:** a primeira é uma chamada com o código já reunido; a
  segunda, uma sessão com ferramentas, contesta toda retirada e revê os `incerto` e os
  bloqueantes. Se elas discordam, o cartão mostra os dois argumentos;
- descartes anteriores parecidos entram como pista, nunca como prova (`--no-memory` desliga);
- se a sessão falhar, os achados daquele grupo continuam na triagem.

`houndsman hunt verify` roda só esta etapa sobre os relatórios já gravados, antes do
`--finalize`. Desligue com `--no-verify` ou `hunt.verify: false`.

### Golden set — medir em vez de contar

Contagem de findings não mede profundidade: variantes diferentes amostram pontos diferentes do
mesmo diff. O golden set **não gera** achados nem julga intenção — é uma lista de defeitos que
você já confirmou no código (âncora), usada para dar nota a uma execução:

- **recall** = quantos defeitos congelados a run encontrou;
- **precisão** = quanto do que a run reportou cai num defeito congelado (o resto pode ser achado
  legítimo ainda não triado — o relatório avisa);
- **faltaram / fora do golden** = onde melhorar o brief/harness e o que ainda falta triar;
- múltiplas runs/repetições geram resumo de repetibilidade: média ± desvio de recall/precisão,
  detecção por defeito, núcleo estável (presente em todas), churn e duplicidade.

```bash
houndsman golden .houndsman/golden/<pr>.json              # todas as variantes da branch
houndsman golden .houndsman/golden/<pr>.json --variant x  # uma variante
houndsman golden export --branch <b>                      # gera o arquivo a partir da triagem
```

- formato: `{ "version": 1, "commit": "abc1234", "expected": [{ "id", "file", "line",
  "tolerance", "match", "severity", "note" }] }`;
- `noise` lista falsos positivos conhecidos (mesma âncora): o relatório conta quantos voltaram.
  `cause` junta expectativas do mesmo defeito, para a nota ser por causa raiz;
- cada expectativa é uma **âncora** (arquivo + faixa de linha + trecho), nunca um fingerprint;
  um finding comprova no máximo um defeito;
- o `commit` é a referência do congelamento. Run que revisou **outro commit** é avaliada
  normalmente, mas o relatório abre com **aviso** de commit divergente (não é erro): as linhas
  podem ter se deslocado e a “falta” pode ser drift, não perda de profundidade — revalide o
  golden antes de concluir;
- `.houndsman/golden/` é massa local de avaliação (fica no `.gitignore` da camada), não
  configuração do projeto;
- saída gravada como `golden-<slug>.md|json` na run avaliada. Use para comparar
  prompts/harness na **mesma** PR.

## Alvo da revisão

Traduza o pedido do usuário para flags **antes** de começar:

| Pedido | Alvo | Flag |
|---|---|---|
| “revise a PR 456”, “#456”, URL `.../pull/456` | PR | `--pr 456` |
| “revise a branch feature/x” | branch | `--branch feature/x` |
| “revise esta PR / o que mudou” | branch atual | *(sem flag)* |

> **Se o alvo é uma PR, use worktree.** Rode `houndsman --pr 456` (não `houndsman`), nunca faça
> checkout no clone principal e use o caminho impresso na saída como raiz dos subagentes.
> Isso permite revisar outras PRs em paralelo, cada uma na sua árvore.

**Quando usar:** revisar PR antes de merge · code review de feature branch · validar
mudanças antes de push.

## Quem executa o quê

- **Você** só invoca o skill: `/houndsman [hunt]`. Não precisa rodar nenhum script à mão.
- **O skill** orquestra: executa o CLI `houndsman` e despacha os subagentes.
- **O CLI** tem passos distintos, um comando cada:

| Passo | Comando | Quem roda | Resultado |
|---|---|---|---|
| 0. Contexto | `houndsman --pr` (via `gh`) | prepare | `context.json` + `context-brief.md` → `context-summary.json` (IA; sem IA, subagente) |
| 1. Preparar | `houndsman` | skill | `classification.json` + `candidates.json` + `business-summary.json` + `briefs/` + `manifest.json` |
| 1.5. Intenção | *(subagente)* | skill, só sem IA | `business-summary.json` enriquecido (`source: "reviewer"`) |
| 2. Revisar | *(subagentes)* | skill (via `runSubagent`) | `findings/<watchdog>.json` (um por watchdog; `general` pode ser `general.N` + reconciliação) |
| 3. Finalizar | `houndsman --finalize` | skill | `review-resume.md` + triagem/status no storage |

> Por que comandos separados? Entre o passo 1 e o 3 acontece trabalho de LLM (os subagentes).
> Depois do passo 3, a correção dos achados é a capability **`fix`** — ver `fix.md`.

**Arquitetura:**

- N watchdogs especializados por domínio de negócio.
- **Cada watchdog declara o que revisa** (`classify` em `.houndsman/watchdogs/<id>.ts`:
  `{ type?: "filename" | "content", value }` — `value` é sempre regex; `filename`
  (padrão) casa o caminho, `content` casa o conteúdo do arquivo). Não há arquivo de
  classificação à parte nem fallback: arquivo fora dos padrões fica `unclassified`.
- **Fonte única de verdade do projeto:** `houndsman.config.ts` (`HoundsmanConfig`) +
  `.houndsman/` (`watchdogs/<id>.ts`: regras + escopo + foco + `classify`;
  `exclusions.ts`: filtros; `doc-mappings.ts`: docs).
- **O motor genérico** vive no pacote `@payconductor/houndsman` (`core/` + `cli/`). O markdown
  do skill vive em `src/skill/`.
- **As regras refletem os padrões APLICADOS hoje** — não validar práticas que o projeto
  não adota. Regra sem aplicação real no código gera falso positivo.
- Cada watchdog recebe apenas seus arquivos relevantes (brief pronto) — nunca o diff completo.
- O brief traz o **escopo do diff** (símbolos alterados e faixas revisáveis); achado fora
  dessas faixas é código pré-existente, não escopo desta revisão.
- Saída estruturada (JSON) por watchdog → consolidada e deduplicada automaticamente.

---

## Passo 0 — Contexto da PR

O contexto vem da **descrição da PR** via GitHub CLI (`gh`), quando disponível e logado.

**Com IA ligada** (`HOUNDSMAN_DEEP_SEEK_API_KEY`), o próprio `houndsman` (com ou sem `--pr`) coleta o
contexto e o resume (`AiContextSummarizer`) — **não despache subagente** para este passo.

Sem IA, um subagente executa o CLI e resume:

```
Você é o subagente de contexto do houndsman. Execute `houndsman context --pr 456`
(ou `houndsman context --worktree <path>` se o prepare já criou o worktree);
leia o `context-brief.md` indicado na saída; siga as instruções e grave
`context-summary.json`. Retorne `objective`/`motivation`/`changeSummary` ou "indisponível".
```

- O CLI detecta `gh` (**ausente/sem login/sem PR** → grava `available:false` e sai com código 0).
- O subagente resume em `context-summary.json`: `objective` (1 frase, ≤ 200 chars),
  `motivation` (1 frase, ≤ 240 chars) e `changeSummary` (≤ 4 bullets, ≤ 160 chars cada),
  em pt-BR e baseado **somente** no `context.json`. **Curto de propósito.**
- Sem contexto → a revisão segue normalmente e a seção é omitida (registrado no `manifest.json`).

---

## Passo 1 — Preparar (skill executa)

```bash
houndsman --pr 456          # alvo = PR (cria/reusa o worktree)
houndsman --base main       # alvo = branch atual (clone principal)
```

Quando o alvo é uma PR, o prepare consulta a PR via `gh`, busca `refs/pull/<n>/head`, cria o
worktree **detached** em `<repo>/.houndsman/worktrees/<repo>/<branch>` e imprime o caminho.
Cada brief passa a trazer `**Worktree:** <path>` — essa é a raiz que os subagentes devem ler.
Guarde também a linha `PR #456 — <head> → <base>`: `<head>` é a branch a usar em
`status ping`, `findings` e `verify`.

Grava os artefatos no **storage global** (SQLite em `<HOUNDSMAN_HOME>/houndsman.db`) e o
staging dos subagentes em `<HOUNDSMAN_HOME>/work/<reviewId>/`:

| Artefato | Conteúdo |
|---|---|
| `classification.json` | Watchdogs ativados por arquivo + status (A/M/D/R) + churn (storage) |
| `ast-summary.json` | Fatos estruturais + delta por arquivo (AST TS/JS) (storage) |
| `ast-impact.json` | Importadores reversos e exports públicos alterados (storage) |
| `candidates.json` | Indícios da pré-análise Jev (regra + arquivo + confiança) (storage) |
| `business-summary.json` | Modelo de intenção (fluxos, invariantes, contratos, estados) (staging + storage) |
| `business-brief.md` | Brief do passo de intenção (staging + storage) |
| `requirements.json` | Documento de requisitos da PR: candidatos, regras, limites e fora de escopo (storage) |
| `briefs/<watchdog>.md` | Instruções prontas para cada subagente (staging + storage, para auditoria) |
| `manifest.json` | Resumo: watchdogs, arquivos, deletados, status, contexto, Jev, orçamento (storage) |

> O prepare imprime o caminho absoluto do diretório de briefs e cada brief traz o
> `outputPath` do JSON que o subagente deve gravar. Briefs e contexto também ficam
> persistidos no storage para auditoria; o staging é limpo após o `--finalize` — depois
> disso, leia qualquer artefato com `houndsman artifacts`.
>
> **AST (TS/JS, ligado por padrão):** cada brief ganha a seção `Estrutura (AST)` com
> símbolos adicionados/removidos/alterados, assinaturas e imports; o impacto reverso
> (quem importa os arquivos alterados) aparece como mapa de leitura. É fail-open:
> sem grammar/ABI, a revisão segue só com regex. Desative com `--no-ast`.
>
> **Trechos do diff:** cada brief recebe o patch `-U2` (com contexto local em cada hunk)
> do seu domínio, com o teto distribuído entre **todos** os arquivos (rateio igual +
> excedente por churn) — não há
> arquivo "sem diff" só porque outro era maior. Trecho cortado vem com o marcador
> `… [trecho truncado — abra o arquivo para o restante]`.

**Excluídos automaticamente:** lock files, `dist/`, `build/`, `.env*`, imagens, source
maps (padrões do projeto em `.houndsman/exclusions.ts`).
**Deletados:** não entram como conteúdo; vão para o brief de watchdogs com
`breakingChange` como candidatos a **breaking change**.

### Orçamento por brief (PRs grandes)

O motor coleta o diff **uma única vez** (`git diff -U2` + `git diff --numstat`) e classifica
com **churn** (linhas adicionadas/removidas) por arquivo — o custo não cresce com o nº de
arquivos da PR. Cada brief recebe no máximo `budgets.maxFilesPerBrief` arquivos (default 40),
**priorizados pelo maior churn**:

- No **`general`**, acima de **40 arquivos** ou **2.000 linhas alteradas** o prepare aplica o
  **recorte por fluxo em dois tiers**: até 15 arquivos (os citados pelos fluxos do modelo de
  intenção + os de maior churn) e **900 linhas alteradas** com diff completo; o restante entra
  na seção **Arquivos para passar os olhos** (índice com churn e símbolos alterados, até 200
  arquivos). Cada arquivo do índice precisa ser declarado em `reviewedFiles` (olhada) ou
  `skipped` (motivo) — a tabela de cobertura mostra `Revisados`, `Skipped`, `Fora do recorte` e
  `Faltam`.
- Só o que não cabe nem no índice vai para **Fora do recorte (NÃO revisar)** e deve ser
  registrado em `skipped` — a tabela de **Cobertura** mostra o que ficou de fora (nunca some
  silenciosamente). `skipped` **sem motivo não conta** e há **teto de 20% do escopo** por
  watchdog/grupo: acima disso o harness faz **uma passada de reconsideração** com a lista dos
  arquivos pulados (revise ou justifique) e, se ainda ficar acima, o resumo marca `⚠️`
  (aviso, não bloqueio).
- Acima de **~1.200 linhas alteradas** (ou **215 arquivos**) o `general` é **fatiado em
  grupos** (`general.1`, `general.2`, …; teto de 6): cada grupo tem até 20 arquivos/700 linhas
  de patch, o resto do grupo vira índice, e uma **reconciliação** (`briefs/general.md`) lê os
  relatórios dos grupos para achar o que só aparece entre eles (o harness a dispensa quando os
  imports e fluxos conhecidos não ligam um grupo a outro). Tudo continua no mesmo
  `general` na triagem e na cobertura.
- Isso mantém o contexto do subagente limitado mesmo num PR de 10k linhas com centenas de
  arquivos num único domínio.
- Ajuste em `houndsman.config.ts`: `budgets: { maxFilesPerBrief: 60 }` e
  `concurrency: { jev: 8 }`. Valores não-positivos caem no default (o `doctor` avisa).
- **Prioridade por caminho (opcional):** `priorities: [{ pattern, bonus?, maxRiskFromChurn? }]`.
  O risco é `min(churn, maxRiskFromChurn) + bonus`: `bonus` promove caminho crítico (`db` +300,
  `services` +200) e o teto satura o superchurn de caminho de baixa criticidade (`client` com
  2.000 linhas reformatadas não passa de 120). A primeira regra que casar vence.

### Pré-análise Jev (Passo 1.5, opcional)

Se `HOUNDSMAN_TYPE_SAFE_API_KEY` estiver definida, cada arquivo é avaliado pelo modelo **Jev** contra
as regras atômicas dos watchdogs. Respostas acima do limiar viram **candidatos** em
`candidates.json` e entram no brief como *warm start* — o subagente **confirma ou refuta**.

- **Não é achado**: candidatos não bloqueiam.
- **Opcional**: sem chave / erro / timeout → `available:false`; a revisão segue idêntica.
- Desativar: `houndsman --no-jev`.

### Review incremental (da 2ª revisão em diante)

Cada `--finalize` grava o **commit revisado** (`reviewedSha` da review no storage). No prepare
seguinte, se o `HEAD` descende desse commit (sem rebase), o motor revisa **só o delta** — os
arquivos alterados desde a última revisão — e **carrega** os findings dos arquivos inalterados
(carry-over), sem re-revisá-los. O `manifest.json` traz o bloco `incremental` (`from`,
`changedFiles`, `carried`) e o `review-resume.md` abre com um aviso.

- Sem mudanças desde a última revisão → **no-op**: o prepare não gera briefs nem reescreve
  artefatos (classification, manifest, review-resume.md), e o `--finalize` também vira no-op — pare o
  fluxo aí (nenhum subagente é despachado).
- Rebase/force-push (histórico reescrito) → cai automaticamente no **review completo**.
- Forçar completo: `houndsman --full` (ou `--clean`, que também descarta a triagem anterior).

> Custo: o LLM só é gasto nos arquivos que mudaram desde a última revisão — não na PR inteira.
> Re-rodar `/houndsman` no mesmo commit **não** re-revisa a PR; use `--full` para isso.

---

## Passo 1.5 — Intenção da PR (subagente, condicional)

O motor **sempre** grava `business-summary.json` (determinístico) e `business-brief.md`.
Quando a IA está configurada (`HOUNDSMAN_DEEP_SEEK_API_KEY`), o prepare já gravou o modelo
com `source: "ai"` e este passo é **pulado**.

> **Quando pular (operacional):** se o prepare imprimir "Intenção da PR reconstruída pela IA"
> ou `business-summary.json` tiver `source: "ai"`, não despache este subagente. Se a mensagem
> for "Intenção da PR determinística", despache.

Sem IA, despache **um** subagente antes dos watchdogs:

```
Leia e execute o brief de intenção: <staging>/business-brief.md
Você é o passo de intenção do houndsman no {{projectName}}.
Use como raiz de leitura o **Worktree:** indicado. Grave o JSON em
`<staging>/business-summary.json` com `source: "reviewer"`.
Não produza achados.
```

- O modelo descreve **o que a PR deve entregar** (fluxos, invariantes, contratos,
estados) — não a estrutura do código.
- Ele é lido por todos os briefs; o revisor `general` o reconstrói no primeiro passo da
revisão e pode refiná-lo.
- Falha do subagente mantém a versão determinística (fail-open).

> **Obrigatório:** a revisão de lógica (lentes dos domínios e `general`, quando houver) nunca é opcional. Se o Passo 1.5 não
> rodar, o `general` ainda reconstrói o modelo no próprio brief — a revisão degrada, mas
> não perde o eixo de lógica/domínio.

---

## Passo 2 — Revisar (skill despacha os subagentes)

Um subagente por brief. Despache **todos os briefs da onda no MESMO bloco de tool calls**
(paralelo real) — não espere um terminar para despachar o próximo. Só divida em ondas
menores se a plataforma recusar a concorrência.

> **Custo:** cada subagente é um agente completo. Despacho serial transforma 8 briefs em
> 8 × o tempo de um watchdog; o paralelo custa o do mais lento.

> **`general` é o revisor de fronteiras.** As perguntas de fluxo já estão nos briefs de domínio
> (*Lentes desta revisão*). O prepare só grava `briefs/general.md` quando há arquivo sem dono,
> ligação entre domínios ou lente sem vaga: se o brief existir, despache-o; se não, siga sem ele.

> **`general` fatiado (PR muito grande).** Acima de ~1.200 linhas alteradas (ou 215 arquivos)
> o prepare grava **`briefs/general.1.md`, `general.2.md`, …** — um grupo por subagente, com
> patch próprio e o índice "passar os olhos" do grupo — e **`briefs/general.md`**, que é a
> **reconciliação**. Despache os grupos na primeira onda (em paralelo, como os demais) e a
> reconciliação numa **segunda onda**, depois que os relatórios `findings/general.<n>.json`
> existirem: ela lê só esses relatórios e reporta o que atravessa grupos (enum novo sem
> consumidor, contrato criado num grupo e não honrado no outro). Cada grupo declara os seus
> próprios `reviewedFiles`/`skipped`; a reconciliação devolve `"reviewedFiles": []`.


> **Heartbeat:** antes de despachar cada onda, rode `houndsman status ping`. A UI usa esse
> sinal (e não `updatedAt`) para saber que a execução está viva; sem ping por 10 min ela
> mostra "Timeout na revisão".

### Teste A/B (variantes)

Para comparar duas formas de rodar a mesma PR (prompt, modelo, configuração, versão do
houndsman), dê um **rótulo** a cada tentativa — cada variante é uma run própria
(`(repo, branch, variante)`) e nada é apagado:

```bash
houndsman --pr 456 --variant baseline            # prepare da variante A
# despache os briefs e grave findings/baseline
houndsman --pr 456 --variant baseline --finalize

houndsman --pr 456 --variant otimizado           # prepare da variante B
# ...
houndsman --pr 456 --variant otimizado --finalize

houndsman compare --branch <head> --a baseline --b otimizado
houndsman compare --list --branch <head>         # ver as runs e contagens
houndsman compare --stability --branch <head>    # N repetições: X/N, churn, flip, famílias
```

- `--variant <label>` vale para o comando default, `hunt`, `context`, `status`,
  `findings` e `verify`; use o mesmo rótulo em todas as etapas.
- Repetir a **mesma** variante: `--full` re-revisa o commit; para um teste realmente
  limpo, use um rótulo novo.
- `compare` lista os campos divergentes (`campo: A ↔ B`, a partir de `manifest.json#metadata`)
  e avisa quando commit/config/brief/plano de IA/modelo/intent/checklist divergem (runs não
  comparáveis); `briefsHash` ignora o plano de IA e o caminho do staging, e `aiPlanHash`
  separa o plano. Os planos de brief por IA são cacheados por entrada (`--refresh-ai-plans`
  regenera).
- `compare --stability [--variant]` resume N repetições finalizadas da branch (presença X/N,
  núcleo estável, churn, flip de severidade e famílias cross-file; runs com revisão em
  andamento são ignoradas); o agrupamento visual de família (mesma regra/causa em arquivos
  diferentes, com locais) não funde findings na triagem.
- `compare` grava `compare-<a>--<b>.md|.json` na run B (aparece nos artefatos da UI) e
  mostra achados novos/sumidos, mudança de severidade, cobertura, tempo e tokens.
- Sem rótulo, a run principal continua sendo a da branch (o `compare` assume A = principal
  quando só `--b` é informado).

```
Leia e execute o brief: <caminho absoluto impresso pelo prepare>/briefs/<watchdog-id>.md
Você é o watchdog <watchdog-id> do {{projectName}}.
Use como raiz de leitura o **Worktree:** indicado no brief (nunca o clone principal).
O brief já traz os trechos alterados (`## Trechos alterados (diff)`): comece por eles.
Respeite o **Orçamento de exploração** do brief (6 leituras/6 buscas; `general`: 10 leituras/12 buscas):
se a prova não estiver no brief nem nesse orçamento, **não é achado**.
Em `reviewedFiles`, liste apenas arquivos do seu domínio (subconjunto do brief), incluindo os
do índice **Arquivos para passar os olhos** que você olhou; o resto vai em `skipped` com motivo.
```

Cada subagente grava o `outputPath` indicado no brief (schema `.houndsman/core/skill/OUTPUT-FORMAT.md`).
Sem achados → `"findings": []` (arquivo obrigatório). Arquivos na seção **Fora do recorte**
não são lidos: registre-os em `skipped` com o motivo (`budget` ou `fora do fluxo`).

> **`general` fatiado:** o brief do grupo (`general.1`, `general.2`, …) é um subagente
> completo, com `watchdogId` igual ao id do grupo e saída em `findings/<grupo>.json`. A
> reconciliação (`briefs/general.md`) só roda **depois** que todos os grupos gravaram: ela lê
> esses relatórios e devolve o `general` canônico com o que atravessa grupos.

**NUNCA enviar:** `git diff` completo · histórico de commits · arquivos de outros domínios ·
o `business-summary.json` inteiro (o brief já traz o recorte do domínio) · `AGENTS.md` completo
(já está no contexto global).

---

## Passo 3 — Finalizar (skill executa)

```bash
houndsman --pr 456 --finalize     # alvo = PR (reusa o worktree gravado)
houndsman --finalize              # alvo = branch atual
```

Falha com mensagem clara se faltar algum `findings/<watchdog>.json` no staging. Quando todos existem:
1. Valida o schema de cada JSON
2. Deduplica achados por `(arquivo, regra)` e por âncora de conteúdo, mesclando watchdogs
   sobrepostos (a linha é cache, não identidade)
3. Persiste a **triagem** no storage — um `id` curto e um `fingerprint` de conteúdo por
   finding, preservados entre execuções
4. Marca como **`done`** os findings que sumiram do relatório (corrigidos manualmente entre
   revisões) e **resolve as conversas correspondentes no GitHub** — só as ainda abertas, e
   falha-aberto (sem `gh`/PR o resumo segue igual)
5. Grava o **resumo final** (`review-resume.md`): negócio, pontos técnicos, **tabela de
   cobertura por domínio** (achados · revisados/esperados · faltam), candidatos não
   confirmados e **conclusão**. É o único relatório em markdown — os achados ficam na triagem
   (`findings`, UI), sem serem duplicados em arquivo

> **Resultado da revisão:** leia o `review-resume.md` com `houndsman resume` (o
> `--finalize --print` também imprime no stdout). Ele é o contexto final para responder ao
> usuário; os achados individuais vêm de `findings list --json`.

Após finalizar, corrija os achados com a capability **`fix`** (`fix.md`): a UI ou os
comandos `findings` levam do achado à correção.

---

## Estrutura do Resumo Final

```markdown
# Resumo da revisão — [branch]

**Data:** YYYY-MM-DD · **Status:** ✅ Aprovado / ⚠️ Aprovado com Ressalvas / ❌ Mudanças Necessárias

## Resumo de negócio
...

## Pontos técnicos
- **Contratos** — ...

## Cobertura por domínio
| Domínio | Achados | Revisados | Faltam |
|---|---|---|---|

## Candidatos não verificados (N)   ← se houver
- `arquivo` · severity · regra

## Conclusão
**Resumo:** N bloqueantes · N atenção · N sugestões · N nits.
```

> Tabelas e conclusão têm orçamento reservado: crescer o texto de negócio nunca as corta.
> Achados individuais (com `id` de triagem) vivem na UI (`Findings`) e em `findings list --json`.

---

## Fluxo Completo

```
houndsman --pr (gh)            ──►  context.json ──► prepare resume (IA) ──► context-summary.json
        ↓
git diff --name-status (base...head)
        ↓
[1] houndsman                  ──►  storage (classification/candidates/business/manifest) + briefs/ no staging
        ↓
[1.5] subagente de intenção    ──►  business-summary.json (só quando não veio da IA)
        ↓
[2] N+1 subagentes em paralelo ──►  findings/<watchdog>.json (+ findings/general.json)
        ↓
[3] houndsman --finalize       ──►  review-resume.md + triagem no storage (review_done)
        ↓
[4] server (UI)                ──►  validar a revisão + marcar decision: execute
        ↓
[5] fix                        ──►  correções + triagem/status no storage (fix_done)
```

---

## Invocação

```
/houndsman
/houndsman hunt
/houndsman hunt feature/add-webhook-retry
```

Se a branch não for informada, detecta com `git branch --show-current`. Base do diff: `main`.

**Comandos do CLI usados no `hunt`:**

| Comando | Função |
|---|---|
| `houndsman context` | Passo 0 — contexto da PR via `gh` |
| `houndsman` | Passo 1 — preparar (briefs + manifesto; incremental quando possível) |
| `houndsman status ping` | Passo 2 — heartbeat antes de cada onda; `--json` devolve status, `reviewedSha` e achados |
| `houndsman --finalize` | Passo 3 — gerar o relatório (`--print` imprime o resumo) |
| `houndsman resume` | Lê o `review-resume.md` (atalho de `artifacts cat`) |
| `houndsman artifacts [sub]` | Lê qualquer artefato (`list`/`cat`/`path`, `--json`) |
| `houndsman watchdog <id>` | Contexto de um watchdog (`--json`, `--rules`) |

Flags do review: `--base` · `--head` · `--branch` · `--clean` · `--full` (força
completo) · `--no-jev` · `--no-ast` · `--no-ai-briefs` · `--fail-on-blocking`
(com `--finalize`) · `--print` · `--json` · `--version` · `--help`.

> Persistência: SQLite global em `<HOUNDSMAN_HOME>/houndsman.db`. O staging dos subagentes
> (`briefs/`, `findings/`, contexto) vive em `<HOUNDSMAN_HOME>/work/<reviewId>/` e é limpo
> depois do `--finalize`.

---

## Harness local (opcional, fora da skill)

Para rodar a revisão inteira pelo terminal, sem agente externo, o mesmo `hunt` existe como
comando. A instalação é única e fica fora do projeto:

```bash
houndsman hunt install            # baixa o maki fixado em <HOUNDSMAN_HOME>/tools/maki
houndsman hunt doctor             # diagnóstico (não falha se o maki não existir)
houndsman hunt --pr 456           # prepare → um processo maki por brief → finalize
houndsman hunt --pr 456 --allow-partial  # finaliza mesmo se algum watchdog falhar
```

- Reaproveita a credencial já configurada (`HOUNDSMAN_DEEP_SEEK_API_KEY` → `DEEPSEEK_API_KEY`)
  e o modelo de `ai.model` (default `deepseek/deepseek-flash`).
- O watchdog **não recebe escrita**: o maki devolve o JSON na resposta final e o houndsman
  valida e grava `findings/<watchdog>.json`. `bash`, rede e edição ficam negados.
- Sem maki instalado, nada muda para a skill: `setup`, `doctor` e `/houndsman hunt` seguem
  funcionando.
- O relatório do harness fica em `hunt-report.json` (sessões, custo e tokens por watchdog).

---

## Anti-padrões

- ❌ Enviar git diff completo para qualquer watchdog
- ❌ Ativar watchdogs sem arquivos no seu domínio
- ❌ Revisar arquivos marcados como **Fora do orçamento** (registre-os em `skipped`)
- ❌ Carregar documentação que o watchdog não precisa
- ❌ Revisar arquivos gerados (lock files, builds, migrations)
- ❌ Escrever markdown livre em vez do JSON de `OUTPUT-FORMAT.md`
- ❌ Revisar arquivos `deleted` (não têm conteúdo) em vez de tratá-los como breaking change
- ❌ Comentários genéricos ("código bom", "pode melhorar")
- ❌ Sugestões de estilo triviais
- ❌ Reescrever código completo — apenas apontar direção
- ❌ Inventar objetivo/motivação da PR — o resumo vem **só** do `gh`; sem `gh`, omitir a seção

---

## Manutenção das Regras

> Alterar qualquer regra (adicionar, ajustar severidade, remover, corrigir escopo) → capability
> **`train`** (`/houndsman train`, doc `train.md`).
> Regra de ouro: só é regra o que o projeto **aplica hoje** — prove com evidência no código
> (regra negativa com 0 ocorrências = seguida → **manter**).
> Após qualquer alteração, rodar `houndsman doctor`. (`houndsman test` e `ci:fix`/`ci` são
> comandos da **lib**, não do projeto consumidor.)

---

## Performance Esperada

| Tamanho do PR | Watchdogs | Tempo |
|---|---|---|
| Pequeno (500 linhas) | 2-4 | ~30-60s |
| Médio (5k linhas) | 4-7 | ~1-2 min |
| Grande (50k linhas) | 7-10 | ~3-5 min |
| Enorme (300k linhas) | 10-15 | ~5-8 min |

> O custo de coleta é **constante** (2 execuções de `git`), independente do nº de arquivos.
> Em PRs muito grandes, o limitante é o nº de subagentes (ondas) e o orçamento por brief —
> não o diff. Ajuste `budgets.maxFilesPerBrief` para revisar mais/menos arquivos por domínio.
