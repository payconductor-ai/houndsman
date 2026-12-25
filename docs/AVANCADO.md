# houndsman — guia avançado

> Tópicos além do [README](../README.md): como o motor funciona por dentro, onde o Jev entra,
> referência de comandos e boas práticas para escrever regras.

---

## Como a mágica funciona

O `/houndsman` é um **maestro, não um revisor**. O CLI não lê o diff procurando bugs — isso é
trabalho dos subagentes (watchdogs). O que ele entrega é o *encanamento*: transforma um diff
bruto em **contextos determinísticos** (um brief por domínio) e, no fim, transforma JSONs
soltos em um **relatório único**. O LLM caro só é gasto onde importa: julgar o código.

```mermaid
flowchart TD
    A["Agente principal executa o skill /houndsman"]
    A --> B["Houndsman CLI"]
    B --> C["Analisa o diff e os arquivos alterados"]
    C --> D["Classifica os arquivos pelos classify dos watchdogs"]
    D --> JV["Jev — Passo 1.5 (opcional)"]
    JV --> E["Monta briefs determinísticos por watchdog"]
    E --> F["Disponibiliza regras e contextos via CLI"]

    F --> G{"Agente principal despacha subagentes"}
    G --> H["Watchdog Front-end"]
    G --> I["Watchdog Back-end"]
    G --> Q["Watchdog Qualidade de Código"]

    H --> K["Findings Front-end"]
    I --> L["Findings Back-end"]
    Q --> M["Findings Qualidade"]

    K --> N["CLI consolida os findings"]
    L --> N
    M --> N

    N --> O["CLI grava triagem + resumo final"]
    O --> P["Agente lê o review-resume.md e responde"]

    classDef agent fill:#e8def8,stroke:#7952a8,color:#24133d
    classDef cli fill:#dbeafe,stroke:#3973ac,color:#102a43
    classDef result fill:#d1fae5,stroke:#27845b,color:#123b2a
    classDef jev fill:#fef3c7,stroke:#b45309,color:#432004

    class A,G,O agent
    class B,C,D,E,F,N cli
    class JV jev
    class K,L,M,P result
```

**Na ordem em que acontece:**

1. **Skill → CLI.** O agente principal invoca `/houndsman`; o skill chama o binário `houndsman`
   (nada de script manual).
2. **Diff → classificação.** O CLI coleta o diff **uma única vez** (`git diff -U2` +
   `--numstat`) — o custo não cresce com o nº de arquivos —, aplica as exclusions e classifica cada arquivo
   pelo `classify` que cada watchdog declara. Além de `filename`/`content`, regras podem usar
   fatos do **AST** (`symbol`, `import`, `export`, `decorator`) quando a grammar está disponível.
   Cada arquivo ganha também o **churn** (linhas adicionadas/removidas). Arquivo sem dono fica
   `unclassified`.
3. **Briefs determinísticos.** Para cada watchdog ativado, o CLI renderiza um brief com **só**
   os arquivos do domínio dele + **só** as regras daquele domínio. Nunca o diff completo. Os
   arquivos entram **priorizados por churn** e limitados pelo **orçamento** (ver abaixo). O
   brief também traz o **escopo do diff** — as faixas revisáveis de cada arquivo (ver abaixo).
4. **Despacho em ondas.** O agente principal cria **um subagente por brief**, despachados em
   ondas (ex.: até 8 por bloco de chamadas) para não estourar rate limit. Cada watchdog recebe
   apenas o seu contexto — nunca o dos outros.
5. **Findings em JSON.** Cada watchdog grava `findings/<id>.json` com schema fixo
   (`OUTPUT-FORMAT.md`) — markdown livre não consolida.
6. **Consolidação.** `houndsman --finalize` valida os JSONs, deduplica em três camadas —
   `(arquivo, regra)`, trecho ancorado e **mesma causa** (mesmo trecho ±3 linhas com o mesmo
   remédio, mesmo quando as regras diferem: um `update` inline viola duas regras e é um
   defeito) — agrupa por severidade **e por arquivo** e persiste a triagem no storage. Veredito
   positivo (“está correto”, “nada a corrigir”) e lacuna de cobertura (“não foi verificado”)
   não entram como achado. O funil é auditável:
   `manifest.ingestion` fecha `bruto = persistido + dropped`, cada descarte com motivo
   (`fora-do-escopo`, `dedupe`, `premissa-sem-prova`…), e o resumo repete o funil quando algo
   caiu. Evidência não localizada no arquivo **não** descarta: o achado sai com
   `evidenceUnverified` e aviso — citação de modelo não é literal, e exigir literalidade matava
   achado correto. Achado cujo trecho ancorado continua no arquivo **volta** para a triagem
   (carry-over por âncora), então ausência no relatório novo não é lida como correção.
7. **Resumo final.** O CLI grava **um único** artefato humano, `review-resume.md`: modelo de
   intenção, pontos técnicos, tabela de cobertura por domínio (achados · revisados/esperados ·
   skipped · fora do recorte · faltam), funil dos achados, candidatos não confirmados e
   conclusão. Achados individuais ficam na triagem (`findings`) e na UI — não são duplicados em
   markdown.
8. **Triagem (opcional).** `houndsman server` abre a UI local para marcar cada finding como
   `pending`/`execute`/`ignore` e acompanhar a execução; o agente usa
   `houndsman findings list/set/done/sync` para o auto-fix (as linhas mudam — o motor reancora
   por conteúdo). A sidebar tem uma rail vertical de seções — **Execuções** e **PRs** —
   com painel expansível: a segunda lista as PRs abertas via `gh`, faz checkout quando a
   árvore está limpa e abre a run correspondente. A aba **Comentários** carrega, sob
   demanda, as threads da PR da branch (cache de 60s).

### Orçamento por brief (PRs grandes)

Num PR de milhares de linhas, um único domínio pode concentrar centenas de arquivos — e um brief
com todos eles estouraria o contexto do subagente. O motor corta isso com um **orçamento**: no
máximo `budgets.maxFilesPerBrief` arquivos por brief (default **40**), **os de maior churn**.

- O excedente vira a seção **Fora do orçamento (NÃO revisar)** no brief: o watchdog **não** os
  lê, mas deve registrá-los em `skipped` **com motivo**.
- `skipped` sem motivo **não conta** como cobertura e há **teto de 20% do escopo** (mínimo
  de 3 arquivos) **por watchdog e por grupo**: acima disso o resumo marca `⚠️` e o manifesto
  registra `overSkipped` — aviso de cobertura desigual, sem bloquear a revisão. A tabela de
  **Cobertura** mostra o que ficou de fora (`faltam N`) — **nada some em silêncio**.
- Opcional no `houndsman.config.ts`:

```ts
budgets: { maxFilesPerBrief: 60 },
concurrency: { jev: 8 },
```

> Em PRs pequenos o orçamento não muda nada (o default de 40 raramente é atingido).

### Custo e latência da revisão

O tempo de uma revisão é dominado por **turns dos subagentes** (ler arquivo/código) e por
**chamadas de IA do prepare**. O motor corta os dois:

- **Trechos alterados no brief.** Todos os watchdogs recebem `## Trechos alterados (diff)`
  (patch `-U2`, com contexto local em cada hunk). O teto é **rateado entre todos os arquivos**
  do brief (metade em partes iguais, o resto por churn): 24k/brief e 4k/arquivo no domínio,
  32k/5k no `general`. Trecho cortado vem marcado (`… [trecho truncado]`), nunca como se
  fosse o diff inteiro.
- **Orçamento de exploração.** O brief declara o teto de leitura/busca do subagente
  (6/6 por domínio, 10 leituras/12 buscas no `general`). Sem prova dentro do brief + orçamento, não há
  achado — é o que impedia o `general` de gastar 10+ minutos rastreando a PR inteira.
- **Recorte por fluxo do `general` (dois tiers).** Acima de **40 arquivos** ou **2.000
  linhas alteradas**, o `general` deixa de amostrar 40 arquivos (~800 chars cada) e passa a
  revisar os arquivos citados pelos **fluxos do modelo de intenção** + os de maior churn,
  limitados a 15 arquivos e 900 linhas alteradas com diff de até 2k cada. O restante entra no
  índice **“Arquivos para passar os olhos”** (até 200 arquivos, com churn e símbolos) e só vai
  para `skipped` (`budget`) quando nem o índice cabe — o watchdog declara cada arquivo do
  índice como olhado ou pulado.
- **`general` fatiado em grupos.** Acima de ~1.200 linhas alteradas (ou 215 arquivos) o
  prepare particiona o `general` por **afinidade** (`core/engine/chunk-affinity.ts`): o grupo
  nasce do arquivo mais importante e puxa quem mais se liga a ele, por fluxo em comum e por
  import (módulo que todos importam pesa menos). O que não cabe é separado na ligação mais
  fraca, o código entra antes dos testes e grupos pequenos se juntam. Os imports dependem de
  `ast.aliases` quando o projeto usa atalhos. Cada grupo (teto de 6) tem seu brief/relatório (`general.1`, `general.2`…, até 20
  arquivos/700 linhas de patch), com as funções alteradas inteiras e quem as chama. Uma
  **reconciliação** final recebe os fluxos que atravessam grupos, com o código dos dois lados.
  Ela tem limite próprio (12 leituras, 10 buscas) e não roda quando os imports
  conhecidos não ligam um grupo a outro (sem nenhum import resolvido, ela roda por garantia). A partição é determinística (comparações A/B e `golden`
  seguem válidas) e o excedente vira índice do grupo mais próximo.
- **Prioridade por caminho (config-driven).** Cada regra tem `bonus` (promove; em linhas de churn
  equivalentes) e/ou `maxRiskFromChurn` (teto do churn considerado). O risco é
  `min(churn, teto) + bonus`:

  ```ts
  priorities: [
  	{ pattern: /^server\/src\/(db|repositories)\//, bonus: 300 },
  	{ pattern: /^server\/src\/(services|use-cases)\//, bonus: 200 },
  	{ pattern: /^(client|admin)\//, maxRiskFromChurn: 120 },
  ]
  ```

  Um arquivo de 20 linhas em `db` vale 320 e ganha de 2.000 linhas de UI reformatada (120);
  abaixo do teto o caminho mantém o peso natural do churn (15 linhas = 15). Ordena o orçamento,
  o rateio do diff e o recorte do `general`; sem regra, churn puro.
- **Propagação mecânica.** Micro-alterações idênticas (≤3 linhas) em ≥5 arquivos viram **um**
  bloco no brief: padrão dominante + outliers, em vez de N diffs de uma linha. E contratos
  alterados cujos importadores **não** estão no diff aparecem em *Possível propagação
  incompleta* (o caso "atualizaram 100 e esqueceram 3").
- **Modelo de intenção recortado.** O `general` vê o modelo completo; cada domínio recebe só
  os fluxos que tocam seus arquivos (e não recebe o caminho do JSON canônico), evitando que
  persiga fluxos de outros watchdogs.
- **Fatos do projeto também barram ausência estrutural.** `config.facts` e
  `WatchdogMeta.facts` são injetados no brief, nos prompts de intenção/pré-análise e na
  adjudicação por watchdog. Se um fato declara que um artefato é gerado externamente
  (CI/pipeline, fora do repositório), um achado de “falta arquivo/migration” só passa se citar
  a convenção/fato; caso contrário é descartado como `ausencia-contraria-fato`.
- **Fases do prepare em paralelo.** Contexto ∥ pré-análise, depois intenção, depois hipóteses
  do `general` ∥ resumo técnico ∥ planos de brief. `ai.concurrency` default **4**.
- **Harness em uma onda.** `hunt.concurrency` default **8** — domínios + `general` rodam
  juntos; `--hunt-concurrency` ajusta se o provider limitar a taxa.
- **Verificação independente.** Entre a busca e o `finalize`, sessões novas tentam derrubar cada
  achado com citação conferida no código (`hunt.verify`, ligado por padrão; `--no-verify`
  desliga). Sem prova válida o achado fica. `confirmado` exige o chamador e os valores que causam
  o problema e a resposta a "isso já acontecia antes da PR?" (`origin`); o que já existia sem
  piorar vira `pre-existente` e vai para "A conferir". A primeira análise é uma chamada só, sem ferramentas, com um
  dossiê montado sem IA (função citada, versão da base, chamadores e declarações). A sessão
  com ferramentas abre para contestar retiradas, o que ficou `incerto` e os bloqueantes. O que
  ela não prova vai para a lista "A conferir", fora da contagem. Os retirados aparecem no
  resumo com motivo e prova, e o custo por etapa entra no `verification.json` (`totals.passes`). Descartes anteriores do repositório servem de pista
  (`hunt.memory`).
- **Contratos alterados.** Tabela que ganha unicidade ou coluna obrigatória e enum que muda de
  membros levam ao brief do `general` quem grava ou depende deles no repositório inteiro,
  inclusive seeds e scripts que a PR não tocou (sem IA, `core/contract-context.ts`).
- **Achado sem consequência.** Quem declara não ter impacto ou não pedir ação sai como
  `sem-impacto-declarado`, com registro no manifesto.
- **Checklist de intenção e regras no harness.** O padrão é `hunt.checklist: "coverage"`: só cobra
  arquivos não declarados. O modo completo (`--checklist` ou `hunt.checklist: true`) funciona
  assim: cada fluxo/invariante do brief vira item de
  `checks` e cada **regra numerada** vira item de `rules` (`{ id, verdict }`); a segunda
  passada só dispara quando a lacuna é **material** (`isMaterialGap`: cobertura sempre conta;
  itens de intenção e regras são avaliados separadamente e exigem ≥2 faltantes na categoria ou
  ≥10% dela). Quando dispara, o watchdog **retoma a sessão** (`--resume`) e pede só os
  pendentes, com os findings unidos (dedupe por arquivo+linha+regra, maior severidade vence).
  O pré-passe de intenção reutiliza o modelo congelado do commit
  (`(repo, branch, headSha)` + mesma config) entre variantes/runs;
  `--refresh-intent` reconstrói e o `general` não sobrescreve o intent no meio da run (os
  briefs/checklist já derivaram do vigente). Cada passada recebe `--max-turns` derivado do
  tamanho do brief/arquivos e o `hunt-report.json` registra `budgetExceeded`; as chamadas
  estruturadas de `AiClient` usam `temperature: 0` por default. `--no-checklist`/
  `hunt.checklist: false` desliga.
- **ROI das passadas extras.** O `hunt-report.json` registra por passada custo marginal,
  turnos e achados adicionados (`checklist.{costUsd,numTurns,findingsAdded}`,
  `secondOpinion.{costUsd,numTurns,findings}`). O bookkeeping do `general` só roda quando há
  itens/regras esperados ou problema de cobertura; a passada adversarial continua separada.
- **Teto de custo por revisão.** Proporcional à PR: US$ 0,25 + US$ 0,20 a cada mil linhas
  alteradas, até o máximo de `hunt.maxCostUsd` (padrão **US$ 0,60**; `0` desliga).
  `--max-cost <usd>` vale exatamente como informado. A conta inclui a **preparação** (tokens do
  `ai-usage.json` × preço do modelo; modelo desconhecido precisa de `ai.prices`). O teto é
  dividido antes de gastar: 28% ficam guardados para a verificação, uma parte para a revisão
  entre grupos e o resto é repartido entre os briefs. Cada sessão tem uma verba e é interrompida
  ao chegar perto dela; a sobra paga a retomada, a cobrança de cobertura e a segunda opinião,
  nessa prioridade. Achado que perdeu a segunda sessão de verificação fica na triagem. O resumo
  avisa o que não rodou e o `hunt-report.json` registra em `costCap` o gasto por etapa.
- **Raciocínio ligado em configuração própria.** O maki vem com o raciocínio desligado e não tem
  opção de linha de comando para ele. O houndsman grava `<HOUNDSMAN_HOME>/maki-config/maki/init.lua`
  (nível `medium`) e aponta suas sessões para lá; a configuração pessoal do maki não muda.
- **Claude CLI como harness opcional.** `--harness claude` ou `hunt.harness: "claude"` roda as
  sessões no Claude Code CLI do PATH (`HOUNDSMAN_CLAUDE_PATH` ou `hunt.claudePath` indicam
  outro). O modelo e a chave são os do houndsman: atende os providers `deepseek` (endpoint
  compatível) e `anthropic`. As sessões usam `<HOUNDSMAN_HOME>/claude-config`, só ferramentas de
  leitura e raciocínio `medium`; login, hooks, plugins e instruções pessoais ficam de fora. O
  custo sai do preço do modelo, porque o CLI calcula pelo preço da Anthropic.
- **Limite de turnos e de verba aplicado pelo houndsman.** O maki aceita `--max-turns`, mas não o
  respeita. O harness acompanha turnos e custo, interrompe a sessão no limite e pede a conclusão
  com o que já foi lido (`core/hunt/turn-guard.ts`). Se faltou arquivo, ele **continua a mesma
  sessão** só com os que faltam (até 3 vezes, enquanto houver saldo e avanço); o resultado fica em
  `continuation`. O que sobrar aparece no resumo.
- **PR muito grande (mais de 3.000 linhas).** O teto não cresce mais, então o plano encolhe: até 5
  grupos com patch, começando pelos fluxos e pelo código crítico (`priorities` do projeto e
  caminhos de dinheiro, acesso, fila e persistência). Testes, docs, traduções e gerados ficam no
  índice do grupo que cobrem, cada domínio lê até 20 arquivos e a segunda opinião roda só nos 2
  primeiros grupos.
- **Custo x linhas alteradas.** `houndsman stats` e o dashboard mostram o custo por mil linhas de
  cada PR e a variação contra as PRs anteriores **do mesmo tamanho** (PR pequena sempre custa mais
  por linha, porque toda revisão tem custo fixo). Reexecuções e variantes não contam de novo.
- **Segunda opinião do `general`.** Uma passada adversarial (credencial/estado compartilhado,
  capacidade anunciada, identificador persistido, idempotência/transição, contrato entre
  lados) em sessão nova com os achados já cobertos. Por padrão (`"large"`) só roda quando o
  `general` é fatiado; `--second-opinion`/`hunt.secondOpinion: true` roda sempre e
  `--no-second-opinion`/`false` desliga.
- **Saída do maki e retries.** O `result` do maki concatena o texto de **todos** os turnos;
  o parser extrai o **último** JSON válido (fence ou objeto balanceado). Se a saída ainda
  não for parseável, o retry retoma a sessão (`--resume`) com o schema e não repete a
  exploração. O system prompt do harness inverte a preferência nativa do maki por
  “minimizar tool calls”: profundidade com prova dentro do orçamento de exploração do brief;
  cada passada recebe `--max-turns` derivado do brief/arquivos.
- **Saída estruturada recuperável.** O AI SDK descarta a resposta inteira quando o JSON vem
  truncado (teto de tokens) ou cercado de prosa. O provider recupera: extrai o JSON do texto,
  fecha strings/estruturas abertas e, se o corte caiu no meio de uma chave/literal, recua até
  o último membro completo (`core/json-recovery.ts` + `core/ai/recover-object.ts`). Os schemas
  também são tolerantes — texto acima do teto é **truncado** e excedente de lista é
  **descartado** em vez de invalidar o plano. A chamada recuperada entra como sucesso no
  `ai-usage.json` (`recovered`) e o CLI mostra “N resposta(s) recuperada(s)”.
- **Despacho da skill.** Despache todos os briefs da onda no **mesmo bloco** de tool calls;
  serializar N subagentes custa N × o tempo de um.

Para diagnosticar, o prepare grava `prepare-report.json` (duração por etapa + uso de IA,
**tentativas e falhas** por feature) e o CLI imprime cada etapa. No `houndsman hunt`,
`hunt-report.json` traz `durationMs`, `numTurns` e tokens por watchdog.

### Teste A/B (variantes da mesma PR)

A identidade de uma run é `(repoKey, branch, variant)`. Rótulos de variante permitem rodar a
mesma PR duas vezes **sem apagar** a anterior:

```bash
# A: baseline
houndsman --pr 456 --variant baseline
houndsman --pr 456 --variant baseline --finalize

# B: candidato (prompt/modelo/configuração nova)
houndsman --pr 456 --variant otimizado
houndsman --pr 456 --variant otimizado --finalize

houndsman compare --branch <head> --a baseline --b otimizado
houndsman compare --stability --branch <head>    # N repetições: X/N, churn, flip, famílias
```

- `--variant <label>` acompanha `houndsman` (default), `hunt`, `context`, `status`,
  `findings` e `verify` — use o mesmo rótulo em todas as etapas.
- A UI lista cada variante como uma run (`--variant` aparece como badge na sidebar).
- `compare` aceita `--branch` + `--a/--b` ou dois slugs (`houndsman compare <a> <b>`), e
  `--list` mostra as runs da branch com contagem por severidade. O relatório
  `compare-<a>--<b>.md|.json` fica nos artefatos da run B.
- `compare --stability [--variant]` agrupa as repetições finalizadas da branch e grava
  `stability-<slug>.md|json` na run mais recente: presença X/N, núcleo estável, churn, flip de
  severidade e famílias cross-file; runs com revisão em andamento (`reviewing`) são ignoradas.
  O agrupamento de família (mesma regra/causa em arquivos diferentes) é **visual** (lista de
  locais), sem fundir findings no storage/triagem.
- O relatório compara **achados presentes**, severidade, cobertura, duração e tokens — não
  elege vencedor; confirme cada achado novo no código. O `manifest.json` grava `metadata`
  (`coreVersion`, `configHash`, `briefsHash`, `aiPlanHash`, `businessHash`, `expectedHash`,
  `aiParamsHash`, `model`): `briefsHash` ignora a seção de plano de IA e o caminho absoluto
  do staging; `aiPlanHash` separa o plano efetivo. O `compare` lista os campos divergentes
  (`campo: A ↔ B`) e avisa quando commit/config/brief/plano de IA/modelo/intent/checklist
  divergem (runs não comparáveis). Os planos de brief por IA são cacheados por entrada
  (`--refresh-ai-plans` regenera) e `ai-briefs.json`/`enrichAll` têm ordem determinística.
  `golden` com múltiplas runs resume média ± desvio, núcleo estável, churn e duplicidade.
- Tokens/custo aparecem quando medidos: `hunt-report.json` (harness maki) ou `ai-usage.json`
  (IA do prepare). No modo skill, o consumo dos subagentes não passa pelo CLI: o resumo, o
  `stats` e o painel mostram o custo da preparação e avisam que o agente não foi medido.
- **Certificado recusado na IA.** Antivírus ou proxy que inspeciona HTTPS faz a conexão falhar de
  forma intermitente. O CLI repete até 2 vezes e lista os briefs que ficaram sem plano. A
  correção é definir `NODE_USE_SYSTEM_CA=1` no ambiente, antes de abrir o terminal.
- Repetir a mesma variante reusa a run, mas **`--full` numa run já finalizada é recusado**:
  re-executar substituiria os achados (e os artefatos) sem histórico. Use um rótulo novo
  (o caminho recomendado para medir estabilidade), `--finalize` para reconsolidar os relatórios
  atuais, ou `--full --force` quando a substituição for intencional. No `--finalize`, achado cujo
  trecho ancorado continua no arquivo é preservado (carry-over por âncora), então uma passada
  nova não "resolve" o que ninguém corrigiu.

### Onde o Jev entra

O **Jev** é o **Passo 1.5** — roda **dentro do CLI, na mesma etapa do Passo 1 (preparar)**,
**depois** da classificação e **antes** de os subagentes serem despachados. Em outras palavras:
ele *aquece* os briefs antes do despacho.

```mermaid
flowchart LR
    D["Classificação"] --> JV["Jev (Passo 1.5)"]
    JV --> E["Briefs por watchdog"]
```

- **O que faz:** se `HOUNDSMAN_TYPE_SAFE_API_KEY` existir, o Jev avalia cada arquivo contra as regras
  *atômicas* dos watchdogs que o cobrem. Respostas acima do limiar de confiança viram
  **candidatos** (`candidates.json`).
- **O que muda:** os candidatos entram no brief como *warm start* — **não são achados**. O
  subagente **confirma ou refuta**; os não confirmados caem em `🔎 Candidatos não verificados`
  no relatório final.
- **Opcional:** sem chave, erro ou timeout → `available:false` e a revisão roda idêntica. É
  **pré-análise, nunca gate**. Para desligar: `houndsman --no-jev`.
- **O que não faz:** o Jev **não decide severidade**. Cada pergunta é `noul`/`choice`/`score`
  e a severidade do candidato já vem da regra. A severidade dos achados é ancorada de forma
  determinística (`Rule.severity` para finding de regra, `impactClass` para emergente).

Resumindo o papel de cada um: **o Jev sugere, os watchdogs decidem, o CLI consolida.**

### Escopo do diff (símbolos alterados)

Revisar o arquivo inteiro faz o watchdog reportar problemas **pré-existentes**, fora do que a
PR mudou. O motor calcula um escopo determinístico no `prepare` e o injeta no brief e na
pré-análise:

- **Âncoras:** `git diff -U2` (sem truncar) — linhas adicionadas + posição no lado novo das
  linhas removidas (mudança puramente de remoção também conta). O contexto do hunk é ignorado
  pelas âncoras e usado nos trechos do brief.
- **Símbolos:** para cada âncora, o **menor símbolo folha** do AST que a contém
  (função/método/tipo/enum/propriedade/interface). Containers (classe/interface/enum) não
  expandem sozinhos; âncoras fora de símbolo (imports, topo do módulo) viram faixas avulsas.
- **Fallback:** sem grammar ou com `--no-ast`, valem as faixas dos hunks.
- **Persistência:** o escopo fica em `classification.json` (`changedScope`) e é a fonte única
  do brief, da tool `review_scope` e dos prompts.

> Um finding só é válido com `line` dentro das faixas. Código fora delas é contexto para
> entender o impacto. Se a mudança quebra algo não alterado, o finding ancora na linha
> alterada que causou o problema.

### AST determinístico (TS/JS)

O AST roda **antes** dos briefs e **sem LLM**: `web-tree-sitter` (wasm embarcado) parseia os
arquivos alterados e produz fatos estruturais, delta e impacto. É a camada que dá “inteligência”
barata à classificação e ao contexto.

- **Fatos por arquivo:** símbolos (função/classe/método/interface/tipo/enum/variável), imports,
  exports, decorators e assinaturas.
- **Delta:** compara a versão base com a atual e o patch do arquivo — símbolos adicionados,
  removidos e alterados, mudanças de assinatura, imports e exports.
- **Impacto reverso:** usa `git grep` pelo nome do módulo e confirma o import resolvido
  (relativo ou alias) — devolve quem importa os arquivos alterados e quais exports públicos
  mudaram.
- **Brief:** a seção `Estrutura (AST)` entra no brief como **mapa de leitura**, nunca como
  achado. O watchdog confirma no código.
- **Artefatos:** `ast-summary.json` e `ast-impact.json` ficam no storage para auditoria.
- **Fail-open:** grammar ausente, ABI incompatível, arquivo grande/binário ou erro de git
  desligam o AST naquela run. O regex continua sendo o fallback e `unclassified` continua
  existindo. Desligar: `--no-ast` ou `ast: { enabled: false }`.

Config opcional no `houndsman.config.ts`:

```ts
ast: {
	aliases: { "@/*": "src/*" },
	maxFileBytes: 512_000,
	maxImpactFiles: 200,
},
```

### Review incremental e `verify`

- **Incremental:** cada `--finalize` grava o commit revisado (`reviewedSha` da review).
  O prepare seguinte revisa **só o delta** (arquivos alterados desde então) e **carrega** os
  findings dos arquivos inalterados (carry-over). Sem mudanças → no-op; rebase/force-push → review
  completo. Forçar completo: `houndsman --full`.
- **`findings verify`:** confere se as violações foram resolvidas **sem re-revisar a PR** — tier
  local (reancoragem por conteúdo, grátis) + Jev só nos casos ambíguos (diff focado
  `foundAtSha..HEAD`, uma pergunta por finding). `--apply` marca os `resolved` como `done`;
  o `verify.md` fica no storage e pode ser lido na UI.

### Revisando várias PRs em paralelo (worktrees)

O clone principal pode continuar no seu branch de trabalho enquanto as PRs são revisadas
em worktrees isoladas:

- `houndsman --pr <n>` consulta a PR via `gh`, busca `refs/pull/<n>/head` (funciona em
  forks), cria o worktree **detached** no commit do head e roda o prepare ali.
- `--worktree <path>` usa um worktree já existente (ex.: criado à mão); informe
  `--branch` se ele estiver em detached HEAD.
- A review continua identificada por `(repositório, branch)`; `worktreePath` e
  `prNumber` ficam gravados no storage e são usados por `findings`, `verify` e pela UI
  para ler os arquivos certos.
- `houndsman worktree list|add|remove|prune|path` administra os diretórios em
  `<repo>/.houndsman/worktrees/<repo>/<branch>` (default).
- Duas revisões em branches diferentes usam workspaces distintos e podem rodar ao mesmo
  tempo; o SQLite já opera em WAL e o staging é por `reviewId`.

#### Por que dentro do workspace (e como mudar)

O default `worktrees.location: "workspace"` mantém worktree **e staging**
(`briefs/`, `findings/`, contexto) dentro da pasta aberta no editor. Isso evita que
agentes de codificação peçam permissão a cada leitura/execução fora do workspace. O
diretório é auto-ignorado pelo git.

```ts
// houndsman.config.ts
export default defineHoundsmanConfig({
  // ...
  worktrees: { location: "workspace" }, // default
  // worktrees: { location: "home" },   // <HOUNDSMAN_HOME>/worktrees
  // worktrees: { location: "../wt" },   // caminho relativo à raiz do repo
});
```

Se o agente continuar pedindo permissão, confirme que ele está aberto na raiz do
repositório (não em uma subpasta) e que o caminho do worktree está sob ela.

---

## Intenção e revisão de fluxo (`general`)

Revisar só por regra acha padronização — não acha gap de fluxo. Por isso o motor trata a
**intenção** como insumo obrigatório:

1. O `prepare` grava `business-summary.json` com o que a PR **deve** entregar (`intent`,
   `flows`, `invariants`, `contracts`, `states`) e um `business-brief.md` para o passo.
2. Quem produz o modelo, em ordem de precedência:
   - **IA no prepare** (`HOUNDSMAN_DEEP_SEEK_API_KEY`) → `source: "ai"`;
   - **subagente** na skill, quando não há chave → `source: "reviewer"`;
   - **pré-passe maki** no `houndsman hunt` (IA embutida) → `source: "reviewer"`;
   - **determinístico** (AST + churn + contexto) como fallback.
3. As perguntas de fluxo ficam nos domínios, pelas **lentes**. O watchdog reservado
   **`general`** vira **revisor de fronteiras** e só roda quando algo sobra entre eles.

### Lentes

Lente é um pré-prompt curto com uma pergunta de fluxo ("o caminho novo faz tudo o que os
parecidos fazem?"), os passos para investigar, a prova exigida e o que não é achado. As do motor
estão em `core/lenses/lens.ts` e valem para qualquer projeto.

- **Escolha.** O diff e a AST ligam a lente (gravação de `status`, `catch`, enum alterado, `.sql`…).
  Com `HOUNDSMAN_TYPE_SAFE_API_KEY`, o Jev sugere até duas por arquivo. Ele só acrescenta: não
  desliga lente ligada pelo diff e só ocupa vaga livre. `--no-jev` desativa. Sem sinal nenhum, a
  maior função alterada recebe "caminhos irmãos" e "falha no meio do caminho".
- **Dono.** Cada lente tem um dono por arquivo: o pedido pelo projeto, depois o domínio afim e, em
  empate, o mais específico. São até quatro lentes por watchdog. Domínio de testes,
  desempenho ou estilo só recebe lente a pedido do projeto.
- **Contexto.** O dono recebe o patch dos arquivos da lente, as funções alteradas inteiras com
  quem as chama e, para contrato e valor novo, os usos no repositório.
- **Fronteiras.** O `general` recebe arquivos sem dono, ligações entre domínios que nenhum revisor
  vê juntos e lentes sem vaga. Se nada disso existe, ele não roda.
- **Pontos calculados.** Em TypeScript e JavaScript, a AST lista, sem IA, o que só um de dois ramos
  parecidos faz e as chamadas que uma função deixou de fazer. Cada ponto (`P1`, `P2`…) entra na
  lente correspondente como pergunta, não como achado. Ficam em `points`, no `lenses.json`.
- **Resposta.** O revisor responde a cada lente e a cada ponto; `defeito` aponta o achado exato que o
  registra. O que faltar é cobrado uma vez na mesma sessão; o que sobrar vira aviso e fica em
  `unresolvedLenses`.
- **Auditoria.** `lenses.json` guarda lente, dono, arquivos e o que a ligou (`sinal` ou `jev`).

Configuração opcional:

```ts
defineHoundsmanConfig({
	// Mesmo `id` de uma lente do motor a substitui; id novo acrescenta.
	lenses: [minhaLente],
	watchdogs: {
		// Prefere estas lentes; `lenses: false` não recebe nenhuma.
		database: { ...databaseWatchdog, lenses: ["contrato", "concorrencia"] },
	},
});
```

As `rules` e o `reviewFocus` de um watchdog `general` do projeto vão para todo domínio com lentes.
Fora de regra, `blocking` exige `scenario` + `evidence` (sem os dois, vira `attention`).

### Documento de requisitos (PRD, spec, RFC)

O diff mostra o que o código faz; o documento de requisitos diz o que ele **deveria** fazer.
O `prepare` procura esse documento sozinho, do sinal mais forte ao mais fraco:

1. `.md` **alterado na PR**;
2. `.md` **citado na descrição** da PR (link, caminho ou nome único no repositório);
3. `.md` do repositório cujo nome se parece com o **contexto da PR** (título, branch, commits,
   descrição e resumo).

README, changelog, instruções de agentes e pastas ocultas não entram por nome. Com IA, uma chamada
escolhe entre os candidatos (nenhum serve é uma resposta válida) e outra extrai os itens, cada
um com `arquivo:linha` e citação literal. A citação é conferida no arquivo do commit revisado: item
inventado é descartado. O resultado fica em `requirements.json`.

| Item | Como a revisão usa |
|---|---|
| **Regra** | Vira invariante. Descumprir é achado; cumprir responde ao achado que reclama dela. |
| **Limite declarado** | Nunca retira um achado sozinho. O achado fica na triagem com a marca "limite declarado". |
| **Fora do escopo** | A falta do que ficou de fora não é achado. |

- O `general` recebe todos os itens (sem ele, o maior domínio); o modelo de intenção leva as regras aos demais watchdogs; o
  verificador recebe só os itens do mesmo assunto de cada achado.
- Divergência entre código e documento é reportada com os dois lados, porque o documento pode
  estar desatualizado.
- Sem IA no prepare, os candidatos vão para o `business-brief.md` e quem faz o passo de intenção
  os avalia. Sem documento, a revisão segue como antes.
- São lidos até 3 documentos e 60 mil caracteres; o corte aparece no log do `prepare`.
- A leitura é reaproveitada no mesmo commit com os mesmos candidatos (`--refresh-intent` refaz).
- Config opcional: `requirementPaths: ["docs/specs"]` facilita o passo 3;
  `ai: { features: { requirements: false } }` desliga.

O papel do `general` é do motor. Se o projeto declarar um watchdog com esse id, as regras e os
lembretes são somados, mas o nome, a descrição e o escopo não mudam; o `doctor` avisa.

---

## Comandos do dia a dia

| Comando | Função |
|---|---|
| `houndsman setup` | Cria a configuração inicial do projeto |
| `houndsman update` | Sincroniza os arquivos auto-gerados (`.houndsman/core`) |
| `houndsman doctor` | Valida a configuração, o ambiente e a credencial Jev |
| `houndsman context` | Passo 0 — contexto da PR via `gh` |
| `houndsman --base main` | Passo 1 — prepara os briefs |
| `houndsman --pr <n>` | Prepara a PR em um worktree dedicado |
| `houndsman --worktree <path>` | Prepara em um worktree já existente |
| `houndsman --finalize` | Passo 3 — gera o relatório (`--print` imprime o resumo) |
| `houndsman artifacts [sub]` | Lê os artefatos da run (`list`/`cat <nome>`/`path <nome>`, `--json`) |
| `houndsman resume` | Imprime o `review-resume.md` (atalho de `artifacts cat`) |
| `houndsman hunt [--pr <n>]` | Harness local opcional (maki ou, com `--harness claude`, Claude CLI): prepare → watchdogs → finalize |
| `houndsman hunt install` | Baixa o maki fixado para `<HOUNDSMAN_HOME>/tools/maki` |
| `houndsman worktree <ação>` | `list`/`add`/`remove`/`prune`/`path` dos worktrees |
| `houndsman watchdog <id>` | Contexto de um watchdog (`--rules`, `--json`) |
| `houndsman findings <sub>` | Triagem/correção dos findings (`list` · `set` · `batch` · `verify` · `submit`; detalhes em `houndsman help findings`) |
| `houndsman status [ping]` | Status da run (`--json`: status, `reviewedSha`, achados por severidade) |
| `houndsman server` | UI local de triagem + leitura de artefatos (`--port`, `--host`, `--open`, `--editor`) |
| `houndsman help <comando>` | Ajuda de um comando (`<comando> --help` também funciona) |

Flags do prepare/finalize: `--base <branch>` (default `main`) · `--head <ref>` (default `HEAD`) ·
`--branch <nome>` · `--variant <label>` · `--pr <n>` · `--worktree <path>` · `--config <path>` ·
`--clean` · `--full` · `--no-jev` · `--no-ast` · `--no-ai` · `--no-ai-briefs` ·
`--refresh-intent` · `--refresh-ai-plans` · `--fail-on-blocking` · `--print`.
`compare`: `--a` · `--b` · `--list` · `--stability` · `--variant` · `--branch` · `--json`.

Globais: `--json` · `--version` · `--help`.
`hunt`: `--allow-partial` · `--no-context` · `--harness <maki|claude>` · `--hunt-model` · `--hunt-concurrency` ·
`--hunt-timeout` · `--no-verify` · `--no-memory` · `--checklist` · `--no-checklist` · `--second-opinion` · `--no-second-opinion` · `--max-cost <usd>` · `--refresh-intent` ·
`--refresh-ai-plans`.
`server`: `--editor <auto|vscode|jetbrains|none>`.

> Flag desconhecida no prepare/finalize: exit 1, sem rodar a revisão — um typo não consome IA
> nem reescreve os artefatos da run.

---

## Métricas (`stats` e aba Métricas)

`houndsman stats` e a aba **Métricas** do `houndsman server` leem um registro permanente, com uma
foto por execução finalizada. Excluir uma run não apaga o histórico.

- **Cada PR conta uma vez:** vale a última execução da revisão principal. Revisar de novo ou
  repetir o `finalize` do mesmo commit não soma.
- **Variantes ficam fora dos totais** e aparecem numa comparação própria. PR que só tem variantes
  usa a mais recente e recebe um aviso.
- **Aceitação** = aceitos ÷ (aceitos + ignorados). Pendentes ficam fora da conta e amostras
  pequenas são sinalizadas.
- **Dado ausente não vira zero:** custo e duração mostram em quantas PRs são conhecidos.
- Revisões antigas entram sozinhas na primeira leitura. `--link-prs` consulta o `gh` para
  descobrir o número das PRs que ficaram sem.

Ao ignorar um achado, informe o motivo na UI ou com
`findings set <id> --decision ignore --reason <motivo>`: `refutado`, `sem-impacto`, `planejado`,
`pre-existente`, `intencional`, `duplicado` ou `outro`. Ele alimenta as métricas e a memória de
descartes.

## Escrevendo boas regras

O texto da regra é renderizado **literalmente** no brief do subagente — ambiguidade vira
ruído na revisão. Toda regra começa com um **prefixo de polaridade**:

- `Promover:` → algo que **DEVE** acontecer (o padrão precisa existir no código).
- `Evitar:` → algo que **NÃO DEVE** acontecer. `Não` e `Nunca` no início são equivalentes.

Boas práticas:

1. **Só regra que o projeto aplica hoje** — prove com evidência (`arquivo:linha` para
   afirmativas; `0 ocorrências via grep` do anti-padrão para negativas). Regra afirmativa sem
   aplicação real gera falso positivo.
2. **Geral e reutilizável** — descreva um padrão do domínio, não uma regra de negócio
   amarrada a uma única classe/use-case (isso é papel de teste automatizado).
3. **Condição inequívoca e critério concreto** — duas IAs chegam à mesma conclusão; use
   limite/lista explícita ou símbolo real do código.
4. **Sem jargão vago nem qualificador vazio** — nada de "o antigo", "isso", "apenas por
   compatibilidade".
5. **Declare o `classify`** do watchdog — regex de path (`filename`) ou de conteúdo
   (`content`) para o motor achar os arquivos do domínio.
6. **Prefira editar via `/houndsman train`** — aplica a rubrica completa e roda as
   verificações (`doctor`, `test`).

> `houndsman doctor` emite aviso (não bloqueante) para regra sem `id` e para regra sem prefixo
> de polaridade. `id` inválido ou duplicado no mesmo watchdog é **erro** de configuração.

Exemplo:

```ts
{ id: "avoid-webhook-sem-assinatura", severity: "blocking",  text: "Evitar: handler de webhook processa o payload antes de validar a assinatura do provider." }
{ id: "must-rotas-validam-entrada",   severity: "attention", text: "Promover: rotas validam a entrada com o schema do domínio." }
```

---

## Estrutura gerada por `setup`

```
houndsman.config.ts
.houndsman/
├── .gitignore            # AUTO
├── core/                 # AUTO — sincronizado por `update`
│   ├── types.ts
│   └── skill/*.md
├── watchdogs/            # você — 1 módulo .ts por watchdog
│   └── index.ts
├── exclusions.ts         # você
└── doc-mappings.ts       # você
```

Cada review, seus findings e artefatos ficam no **storage global** — SQLite em
`<HOUNDSMAN_HOME>/houndsman.db` (default), com `storage.provider: "file"` como fallback.
O staging dos subagentes (`briefs/`, `findings/`, contexto) fica em
`<HOUNDSMAN_HOME>/work/<reviewId>/` e é limpo após o `--finalize`. Nada é gravado em
`.houndsman/.runs`.
