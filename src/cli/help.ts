/**
 * Textos de ajuda do CLI (mantidos fora do bootstrap para reduzir acoplamento).
 *
 * `helpFor(name)` devolve a ajuda de um comando (usada por `help <comando>` e
 * por `<comando> --help`); o `HELP` global é o índice de tudo.
 */

/** Texto de ajuda do CLI (índice global). */
export const HELP = `Uso: houndsman [comando] [flags]

Comandos:
  (nenhum), prepare   Prepara a revisão (classification + briefs + manifesto)
  --finalize          Consolida os findings e grava o resumo final (--print exibe)
  artifacts [sub]     Lê os artefatos da run (list · cat <nome> · path <nome>)
  resume              Imprime o review-resume.md (atalho de artifacts cat)
  context             Coleta o contexto da PR via gh (Passo 0)
  compare [a] [b]     Compara duas runs da branch (A/B)
  golden <arquivo>    Avalia as runs contra um golden set (recall/precisão)
  stats               Métricas de todas as revisões (cada PR conta uma vez)
  findings <sub>      Triagem, correção e verify dos findings (list · set · batch…)
  hunt [flags]        Harness local (maki): prepare → watchdogs via maki → finalize
                      (a skill /houndsman hunt continua existindo p/ agentes externos)
  hunt install        Baixa o maki fixado para <HOUNDSMAN_HOME>/tools/maki
  hunt doctor         Diagnóstico do harness local (opcional, não falha sem maki)
  hunt uninstall      Remove o binário gerenciado
  status [ping]       Mostra o status da run (--json); ping renova o heartbeat
  worktree <ação>     Lista/cria/remove worktrees de revisão
  server              Sobe a UI local de triagem
  setup               Cria a configuração inicial do projeto
  update              Sincroniza os arquivos auto-gerados (.houndsman/core)
  doctor              Valida a configuração, o ambiente e as credenciais
  test                Roda a suíte de testes da lib
  watchdog <id>       Contexto de um watchdog (--rules, --json)
  help [comando]      Ajuda do CLI ou de um comando

Flags globais:
  -h, --help          Ajuda global ou do comando (\`houndsman help findings\`)
  -v, --version       Versão instalada
  --config <path>     Caminho do houndsman.config.* (default: detecta no cwd)
  --json              Saída JSON (contrato de máquina; sem progresso no stdout)

Flags do prepare/finalize:
  --base <branch>     Base do diff (default: main)
  --head <ref>        Head do diff (default: HEAD)
  --branch <nome>     Branch alvo (default: detecta do git)
  --variant <label>   Rótulo da variante A/B (runs separadas para a mesma branch)
  --pr <n>            Revisa a PR em um worktree dedicado (cria/reusa automaticamente)
  --worktree <path>   Revisa em um worktree já existente
  --clean             Descarta findings brutos do staging anterior
  --full              Força review completo (ignora o modo incremental)
  --force             Permite re-executar uma variante já finalizada
  --no-context        Não coleta o contexto da PR via gh
  --no-jev            Desativa a pré-análise Jev
  --no-ast            Desativa a análise estática (tree-sitter)
  --no-ai             Desativa as features de IA do fluxo normal
  --no-ai-briefs      Desativa só o enriquecimento de briefs por IA
  --refresh-intent    Reconstrói o modelo de intenção (ignora o cache do commit)
  --refresh-ai-plans  Regenera os planos de brief via IA (ignora o cache)
  --fail-on-blocking  Exit 1 se houver bloqueantes (com --finalize)

Flags de cada comando: \`houndsman help <comando>\` (ex.: \`houndsman help findings\`).

Persistência:
  Runs, findings e artefatos ficam no storage global (SQLite em
  <HOUNDSMAN_HOME>/houndsman.db). Use storage.provider: "file" na config para
  voltar ao backend de arquivos. Nada é gravado em .houndsman/.runs.
  Leia o conteúdo com \`houndsman artifacts\` / \`houndsman resume\` — não abra o
  banco à mão.

Ambiente (o Bun carrega .env automaticamente):
  HOUNDSMAN_TYPE_SAFE_API_KEY   Pré-análise Jev (opcional)
  HOUNDSMAN_DEEP_SEEK_API_KEY   IA (provider deepseek, opcional; reusada pelo hunt)
  HOUNDSMAN_OPENAI_API_KEY     IA (provider openai, opcional)
  HOUNDSMAN_ANTHROPIC_API_KEY  IA (provider anthropic, opcional)
  HOUNDSMAN_MAKI_PATH          Binário do maki (harness local \`hunt\`)
  HOUNDSMAN_MAKI_VERSION       Versão do maki a instalar (default: fixada no pacote)`;

/** Ajuda do prepare/finalize (comando default e `prepare`). */
export const PREPARE_HELP = `Uso: houndsman [prepare] [flags]

Passo 1 — prepara a revisão: classifica o diff, grava os briefs, o manifesto e
o modelo de intenção da PR. Com --finalize, consolida os findings no resumo.

Flags:
  --config <path>      Caminho do houndsman.config.* (default: detecta no cwd)
  --base <branch>      Base do diff (default: main)
  --head <ref>         Head do diff (default: HEAD)
  --branch <nome>      Branch alvo (default: detecta do git)
  --variant <label>    Rótulo da variante A/B (runs separadas para a mesma branch)
  --pr <n>             Revisa a PR em um worktree dedicado (cria/reusa)
  --worktree <path>    Revisa em um worktree já existente
  --finalize           Consolida os findings e grava o resumo final
  --print              Com --finalize, imprime o review-resume.md no stdout
  --fail-on-blocking   Exit 1 se houver bloqueantes (com --finalize)
  --clean              Descarta findings brutos do staging anterior
  --full               Força review completo (ignora o modo incremental)
  --force              Permite re-executar uma variante já finalizada
  --no-context         Não coleta o contexto da PR via gh
  --no-jev             Desativa a pré-análise Jev
  --no-ast             Desativa a análise estática (tree-sitter)
  --no-ai              Desativa as features de IA do fluxo normal
  --no-ai-briefs       Desativa só o enriquecimento de briefs por IA
  --refresh-intent     Reconstrói o modelo de intenção (ignora o cache do commit)
  --refresh-ai-plans   Regenera os planos de brief via IA (ignora o cache)

Exemplos:
  houndsman --pr 456
  houndsman --pr 456 --finalize
  houndsman --finalize --print

Depois do --finalize, leia o resumo com \`houndsman resume\` e os achados com
\`houndsman findings list --json\`.`;

/** Ajuda do `findings`. */
export const FINDINGS_HELP = `Uso: houndsman findings <sub> [flags]

Triagem, correção e verify dos findings da run. O comando default é \`list\`.

Subcomandos:
  list                Lista os findings (filtros abaixo)
  show <id>           Detalhe de um finding
  set <id>            Atualiza um finding (--decision/--exec/--comment)
  done <id...>        Marca como concluído (execState: done)
  reset <id...>       Zera decision/execState (pending)
  sync                Reancora as linhas pelo fingerprint de conteúdo
  summary             Totais por severidade/decisão/execução
  batch               Grupo atual da fila de correção (--severity, --group)
  verify              Verifica os findings contra o código atual
  submit              Publica os findings na PR (--dry-run)
  path                Diretório de staging (não existe após o --finalize)
  location            Referência do storage (--json: { backend, location })

Flags:
  --branch <nome>     Branch alvo (default: a atual do git)
  --variant <label>   Variante A/B da run
  --decision <d>      pending | execute | ignore
  --exec <e>          pending | in_progress | done | stale
  --comment <text>    Comentário/instrução adicional
  --reason <motivo>   Motivo do descarte (com --decision ignore): refutado |
                      sem-impacto | planejado | pre-existente | intencional | duplicado | outro
  --by <quem>         Quem decidiu (default: agente ou cli)
  --watchdog <id>     Filtra por watchdog (list)
  --severity <s>      Filtra por severidade (list, batch)
  --file <text>       Filtra por trecho do caminho (list)
  --all               Inclui findings ausentes do último relatório
  --with-history      Inclui o histórico de triagem no JSON de list/batch
  --json              Saída JSON (contrato de máquina)
  --limit <n>         Limita o nº de itens (list)
  --group <key>       Grupo alvo no batch (default: o primeiro)
  --offset <n>        Paginação dentro do grupo (batch)
  --include-done      Inclui já concluídos no batch
  --apply             (verify) Marca os resolvidos como done
  --fail-on-persisting (verify) Exit 1 se algum blocking persistir
  --include-sent      (submit) Reenvia findings já enviados à PR
  --dry-run           (submit) Só a prévia do envio, sem postar

Como ler o resultado:
  houndsman findings list --json
  houndsman findings show <id> --json    # detalhe completo (inclui history)
  houndsman findings batch --json
  houndsman findings summary --json`;

/** Ajuda do `status`. */
export const STATUS_HELP = `Uso: houndsman status [show|ping] [flags]

Mostra o estado da run: status, árvore revisada, commit revisado, heartbeat,
achados por severidade e o tamanho da fila de correção.
\`ping\` renova o heartbeat de uma execução em andamento.

Estados: reviewing → review_done → fixing → fix_done.

Flags:
  --branch <nome>     Branch alvo (default: a atual do git)
  --variant <label>   Variante A/B da run
  --json              Saída JSON:
                      { id, branch, variant, status, headSha, reviewedSha,
                        startedAt, heartbeatAt, updatedAt,
                        worktreePath,          // null = clone atual
                        findings: { blocking, attention, suggestion, nit },
                        queue: { execute, pending, inProgress } }

Exemplos:
  houndsman status
  houndsman status --json
  houndsman status ping --json`;

/** Ajuda do `artifacts`. */
export const ARTIFACTS_HELP = `Uso: houndsman artifacts [list|cat|path] [<nome>] [flags]

Lê os artefatos persistidos da run (classification, manifest, review-resume,
verify, ai-usage…) sem abrir o \`server\` nem consultar o banco.

Subcomandos:
  list                Tabela: nome, tipo, bytes e data de atualização
  cat <nome>          Imprime o conteúdo no stdout
  path <nome>         Grava em arquivo temporário e imprime o caminho

Flags:
  --branch <nome>     Branch alvo (default: a atual do git)
  --variant <label>   Variante A/B da run
  --json              Saída JSON de \`list\`: [{ name, kind, bytes, updatedAt }]

Sem subcomando, lista os artefatos; \`artifacts <nome>\` equivale a \`cat <nome>\`.
O nome aceita abreviação de extensão: \`review-resume\` = \`review-resume.md\`.
Um nome inexistente devolve erro listando os artefatos disponíveis.

Exemplos:
  houndsman artifacts
  houndsman artifacts cat review-resume
  houndsman artifacts path manifest.json`;

/** Ajuda do `resume` (açúcar do `artifacts cat review-resume.md`). */
export const RESUME_HELP = `Uso: houndsman resume [flags]

Imprime o resumo final da run (\`review-resume.md\`) no stdout. Equivale a
\`houndsman artifacts cat review-resume.md\`.

Flags:
  --branch <nome>     Branch alvo (default: a atual do git)
  --variant <label>   Variante A/B da run

Exemplo:
  houndsman resume --variant otimizado`;

/** Ajuda do `context`. */
export const CONTEXT_HELP = `Uso: houndsman context [flags]

Passo 0 — coleta o contexto da PR via gh (título, corpo, diffstat, arquivos).

Flags:
  --pr <n>            PR alvo (resolve o worktree)
  --worktree <path>   Worktree já existente
  --branch <nome>     Branch alvo
  --variant <label>   Variante A/B da run`;

/** Ajuda do `compare`. */
export const COMPARE_HELP = `Uso: houndsman compare [<slugA> <slugB>] [flags]

Compara duas runs da mesma branch e grava o relatório na run B.

Flags:
  --branch <nome>   Branch alvo (default: a atual do git)
  --a <variante>    Rótulo A (default: run principal)
  --b <variante>    Rótulo B (obrigatório sem slugs)
  --list            Lista as runs/variantes com contagem por severidade
  --stability       Compara o conjunto de repetições da branch (X/N, churn,
                    núcleo estável, flip de severidade, famílias cross-file)
  --variant <label> Restringe o --stability a uma variante
  --json            Saída JSON (sem markdown)

Exemplos:
  houndsman compare --branch feature/x --a baseline --b otimizado
  houndsman compare feature-x--baseline-1a2b3c feature-x--otimizado-9f8e7d
  houndsman compare --list --branch feature/x
  houndsman compare --stability --branch feature/x`;

/** Ajuda do `golden`. */
export const GOLDEN_HELP = `Uso: houndsman golden <arquivo.json> [flags]
     houndsman golden export [--out <arquivo.json>] [--branch|--variant|--slug]

Avalia uma run (ou todas as variantes da branch) contra um golden set —
defeitos já confirmados no código — e reporta recall/precisão.

Flags:
  --branch <nome>    Branch alvo (default: a atual do git)
  --variant <rótulo> Avalia só uma variante
  --slug <slug>      Avalia uma run específica
  --json             Saída JSON (sem markdown)

O relatório é gravado como \`golden-<slug>.md|json\` na run avaliada.

Formato do arquivo:
  { "version": 1, "title": "...", "commit": "abc1234",
    "expected": [{ "id": "seller-api-key", "file": "src/a.ts",
                   "line": 116, "tolerance": 30, "match": "sellerApiKey",
                   "severity": "blocking", "note": "...",
                   "cause": "chave-do-seller" }],
    "noise": [{ "id": "falso-lock", "file": "src/b.ts", "line": 40 }] }

\`cause\` junta expectativas da mesma causa raiz; \`noise\` lista falsos positivos
conhecidos. \`golden export\` gera o arquivo a partir da triagem (aceitos viram
\`expected\`; ignorados, \`noise\`).

Exemplos:
  houndsman golden .houndsman/golden/checkout.json
  houndsman golden .houndsman/golden/checkout.json --variant otimizado-5`;

/** Ajuda do `stats`. */
export const STATS_HELP = `Uso: houndsman stats [flags]

Métricas de todas as revisões. Cada PR conta uma vez, pela última execução
finalizada da variante principal; variantes não são somadas.

Flags:
  --repo <chave>     Só um repositório
  --from <data>      A partir de (AAAA-MM-DD)
  --to <data>        Até (AAAA-MM-DD, inclusive)
  --version-of <v>   Só execuções de uma versão do houndsman
  --model <m>        Só execuções de um modelo
  --link-prs         Consulta o GitHub (gh) para achar o número das PRs sem número
  --json             Saída JSON

O dashboard com gráficos e cruzamentos fica em \`houndsman server\`.`;

/** Ajuda do `hunt` (harness local). */
export const HUNT_HELP = `Uso: houndsman hunt [--pr <n> | --branch <b> | --worktree <path>] [flags]

Harness local (maki) da capability de revisão. A skill \`/houndsman hunt\` continua
existindo: use-a quando a revisão for orquestrada por um agente externo
(Copilot/Claude). O comando abaixo faz prepare → watchdogs via maki → finalize.

Subcomandos:
  install             Baixa o maki fixado para <HOUNDSMAN_HOME>/tools/maki
  verify              Só a verificação dos achados já gravados no staging (use antes
                      do --finalize quando a skill orquestrou os watchdogs)
  doctor              Diagnóstico do harness (binário, modelo, credencial)
  uninstall           Remove o binário gerenciado

Flags:
  --pr <n>            Revisa a PR em worktree dedicado
  --branch <b>        Branch alvo
  --variant <label>   Rótulo da variante A/B (runs separadas para a mesma branch)
  --worktree <path>   Worktree já existente
  --allow-partial     Finaliza mesmo se algum watchdog falhar (findings vazios)
  --no-context        Não coleta o contexto da PR via gh
  --harness <h>       Harness das sessões: maki (padrão) ou claude (Claude Code CLI
                      instalado, com o modelo e a chave do houndsman)
  --hunt-model <m>    Modelo do harness (provider/model-id)
  --hunt-concurrency  Sessões simultâneas
  --hunt-timeout      Timeout por watchdog (ms)
  --no-retry          Não repete saída inválida
  --no-verify         Não verifica os achados antes da triagem
  --no-memory         Verifica sem consultar os descartes anteriores do repositório
  --checklist         Exige também um veredito por fluxo, invariante e regra
  --no-checklist      Sem a passada extra (nem a de arquivos não declarados)
  --second-opinion    Passada adversarial também em PR pequena (padrão: só na grande)
  --no-second-opinion Sem a passada adversarial do revisor de fluxo
  --max-cost <usd>    Teto de custo da revisão, com a preparação (padrão: proporcional às
                      linhas alteradas, até 0.60; 0 desliga)
  --refresh-intent    Reconstrói o modelo de intenção (ignora o cache do commit)
  --refresh-ai-plans  Regenera os planos de brief via IA (ignora o cache)
  --full              Força review completo (ignora o modo incremental)
  --force             Permite re-executar uma variante já finalizada
  --fail-on-blocking  Exit 1 se houver bloqueantes

Depois do hunt: \`houndsman resume\` (resumo final) e \`houndsman findings list --json\`
(achados).

Instalação:
  houndsman hunt install [--version vX.Y.Z] [--force] [--from <arquivo>]

Ambiente:
  HOUNDSMAN_MAKI_PATH     Binário do maki (vence a instalação gerenciada)
  HOUNDSMAN_MAKI_VERSION  Versão a instalar (default: a fixada no pacote)
  HOUNDSMAN_CLAUDE_PATH   Executável do Claude CLI (default: o do PATH)
  HOUNDSMAN_DEEP_SEEK_API_KEY  Credencial reaproveitada pelo harness (provider deepseek)`;

/** Ajuda do `watchdog`. */
export const WATCHDOG_HELP = `Uso: houndsman watchdog <id> [flags]

Contexto de um watchdog: escopo, regras e arquivos de contexto.

Flags:
  --rules   Inclui as regras numeradas
  --json    Saída JSON`;

/** Ajuda do `worktree`. */
export const WORKTREE_HELP = `Uso: houndsman worktree <ação> [flags]

Ações:
  list                        Lista os worktrees gerenciados (default)
  add --pr <n>                Cria/reusa o worktree de uma PR
  add --branch <b> [--ref r]  Cria/reusa o worktree de uma branch
  remove <branch|path>        Remove um worktree (--force)
  prune                       Remove os worktrees órfãos
  path <branch>               Imprime o caminho do worktree

Os worktrees ficam em <repo>/.houndsman/worktrees/<repo>/<branch> (detached).
Use worktrees.location: "home" na config para voltar ao HOUNDSMAN_HOME.`;

/** Ajuda do `server`. */
export const SERVER_HELP = `Uso: houndsman server [flags]

Sobe a UI local de triagem (Bun.serve em 127.0.0.1).

Flags:
  --port <n>       Porta (default: 7331)
  --host <host>    Host de bind (default: 127.0.0.1)
  --editor <e>     Editor preferido para os links (vscode/jetbrains)
  --open           Abre o navegador`;

/** Ajuda do `setup`. */
export const SETUP_HELP = `Uso: houndsman setup [flags]

Cria a configuração inicial do projeto (houndsman.config.ts + .houndsman/).

Flags:
  --name <projeto>            Nome do projeto (default: nome da pasta)
  --harness <agents|claude>   Ponteiros de harness (default: both; "none" pula)
  --force                     Sobrescreve os arquivos do usuário`;

/** Ajuda do `update`. */
export const UPDATE_HELP = `Uso: houndsman update [flags]

Sincroniza os arquivos auto-gerados (.houndsman/core) com a versão instalada.`;

/** Ajuda do `test`. */
export const TEST_HELP = `Uso: houndsman test

Roda a suíte de testes da lib (project-agnóstica).`;

/** Ajuda do `doctor`. */
export const DOCTOR_HELP = `Uso: houndsman doctor [flags]

Valida a configuração, o ambiente e as credenciais (IA e Jev).
Alias: \`houndsman check\`.

Flags:
  --no-ping   Pula a validação de rede das credenciais`;

/** Help por nome de comando (aliases incluídos). */
export const COMMAND_HELP: Record<string, string> = {
	prepare: PREPARE_HELP,
	review: PREPARE_HELP,
	findings: FINDINGS_HELP,
	status: STATUS_HELP,
	artifacts: ARTIFACTS_HELP,
	resume: RESUME_HELP,
	context: CONTEXT_HELP,
	compare: COMPARE_HELP,
	golden: GOLDEN_HELP,
	stats: STATS_HELP,
	hunt: HUNT_HELP,
	watchdog: WATCHDOG_HELP,
	worktree: WORKTREE_HELP,
	server: SERVER_HELP,
	setup: SETUP_HELP,
	update: UPDATE_HELP,
	test: TEST_HELP,
	doctor: DOCTOR_HELP,
	check: DOCTOR_HELP,
};

/** Ajuda de um comando; `undefined` quando o nome não existe. */
export function helpFor(name?: string): string | undefined {
	if (!name) return undefined;
	return COMMAND_HELP[name];
}
