/**
 * Defaults do motor (biblioteca) — valores canônicos compartilhados.
 *
 * Vivem fora de `config.ts` para que `ProjectConfig` possa usá-los sem criar
 * ciclo de importação com os adaptadores públicos.
 */

/** Documentos sempre incluídos nos briefs (default). */
export const DEFAULT_ALWAYS_INCLUDE_DOCS: readonly string[] = ["AGENTS.md"];

/**
 * Teto default de arquivos por brief. Um PR grande (milhares de linhas) pode
 * concentrar centenas de arquivos em um único domínio; o teto mantém o contexto
 * do subagente limitado — o excedente vira "fora do orçamento" (cobertura
 * honesta), nunca some silenciosamente.
 */
export const DEFAULT_MAX_FILES_PER_BRIEF = 40;

/** Concorrência default das chamadas simultâneas ao Jev. */
export const DEFAULT_JEV_CONCURRENCY = 5;

/**
 * Localização default dos worktrees: dentro do workspace aberto no editor.
 * Mantém leitura/execução dentro da pasta do projeto — agentes com permissão
 * escopada ao workspace não pedem autorização a cada acesso.
 */
export const DEFAULT_WORKTREES_LOCATION = "workspace";

/** Teto default de bytes por arquivo no AST (evita bundles/minificados). */
export const DEFAULT_AST_MAX_FILE_BYTES = 512_000;

/** Teto default de arquivos candidatos na análise de impacto. */
export const DEFAULT_AST_MAX_IMPACT_FILES = 200;

/** Provider default da camada de IA (DeepSeek). */
export const DEFAULT_AI_PROVIDER = "deepseek" as const;

/** Modelo default da camada de IA. */
export const DEFAULT_AI_MODEL = "deepseek-flash";

/**
 * Concorrência default das chamadas de IA do prepare.
 *
 * Vale principalmente para os planos de brief (1 chamada por watchdog): com 4,
 * 8 watchdogs fecham em 2 rodadas em vez de 4.
 */
export const DEFAULT_AI_CONCURRENCY = 4;

/** Timeout default de uma chamada de modelo (ms). */
export const DEFAULT_AI_TIMEOUT_MS = 120_000;

/** Teto default de chamadas de IA por review. */
export const DEFAULT_AI_MAX_CALLS_PER_REVIEW = 40;

/**
 * Processos maki simultâneos no harness local (`houndsman hunt`).
 *
 * 8 = uma onda para os watchdogs usuais (domínios + `general`), em vez de 2.
 */
export const DEFAULT_HUNT_CONCURRENCY = 8;

/** Timeout default de um watchdog no harness local (15 min). */
export const DEFAULT_HUNT_TIMEOUT_MS = 900_000;

/**
 * Trechos alterados injetados no brief (watchdog de domínio).
 *
 * Substituem a leitura do arquivo inteiro: o subagente começa pelo diff e só
 * abre o arquivo para contexto adjacente. O orçamento é distribuído entre os
 * arquivos (metade em partes iguais, o resto por churn) — antes, os primeiros
 * arquivos consumiam o teto e o subagente lia os demais à mão.
 */
export const DEFAULT_BRIEF_SNIPPET_CHARS = 24_000;
export const DEFAULT_BRIEF_SNIPPET_CHARS_PER_FILE = 4_000;

/** Domínio com lentes: os arquivos delas precisam do patch inteiro, como no revisor de fluxo. */
export const LENS_BRIEF_SNIPPET_CHARS = 48_000;

/** Mesmos limites para o revisor de fluxo (`general`), que vê todos os arquivos. */
export const GENERAL_BRIEF_SNIPPET_CHARS = 80_000;
export const GENERAL_BRIEF_SNIPPET_CHARS_PER_FILE = 24_000;

/** Fração do teto dividida igualmente entre os arquivos (o resto vai por churn). */
export const BRIEF_SNIPPET_FLOOR_RATIO = 0.5;

/** Piso de chars por arquivo no rateio igual (evita trechos inúteis). */
export const BRIEF_SNIPPET_MIN_PER_FILE = 120;

/**
 * A partir daqui o `general` revisa por **fluxo** em vez de amostrar arquivos.
 *
 * Em PRs grandes, 40 arquivos com ~800 chars cada viram amostragem: melhor ver
 * os arquivos que participam dos fluxos do modelo de intenção (com diff de
 * verdade) e passar os olhos no resto (índice compacto, cobertura declarada).
 */
export const GENERAL_FLOW_MIN_FILES = 40;
export const GENERAL_FLOW_MIN_LINES = 2_000;

/** Cotas de `skipped` toleradas pelo finalize (fração do escopo e piso). */
export const MAX_SKIPPED_RATIO = 0.2;
export const MIN_SKIPPED_ALLOWANCE = 3;

/**
 * Teto de `skipped` para um escopo declarado: 20% dos arquivos esperados, com
 * piso de 3. É sinal de qualidade (⚠️ no resumo), não bloqueio.
 */
export function allowedSkipped(expected: number): number {
	return Math.max(MIN_SKIPPED_ALLOWANCE, Math.ceil(expected * MAX_SKIPPED_RATIO));
}

/**
 * Cobertura frágil: `skipped` **acima da razão** de 20% do escopo (com piso).
 *
 * Comparar com o teto inteiro escondia o caso real: 6 de 27 (22%) não avisava,
 * porque `ceil(0,2 × 27) = 6` e a checagem era `>` contra 6.
 */
export function skippedIsFragile(skipped: number, expected: number): boolean {
	return skipped > Math.max(MIN_SKIPPED_ALLOWANCE, expected * MAX_SKIPPED_RATIO);
}

/** Arquivos do recorte de fluxo do `general` (tier "revisar", com patch). */
export const GENERAL_FLOW_MAX_FILES = 15;

/** Teto de linhas alteradas no tier "revisar" — o resto vira índice. */
export const GENERAL_REVIEW_MAX_LINES = 900;

/**
 * Teto de arquivos no tier "passar os olhos" (índice sem patch).
 *
 * O índice existe para a cobertura ser honesta: arquivo que caberia em
 * `skipped` silencioso passa a ser declarado como olhado ou pulado.
 */
export const GENERAL_SKIM_MAX_FILES = 200;

/**
 * Diff por arquivo no recorte de fluxo. Com 2.000 caracteres o arquivo central da
 * mudança chegava cortado no meio da função; o teto real é o total do brief.
 */
export const GENERAL_FLOW_SNIPPET_CHARS_PER_FILE = 24_000;

/**
 * A partir daqui o `general` é **fatiado** em grupos de arquivos (chunks), cada
 * um com seu brief e seu relatório; a revisão entre grupos segue os fluxos no código.
 */
export const GENERAL_CHUNK_MIN_LINES = 1_200;

/** Teto de linhas alteradas por grupo (orçamento de patch do brief). */
export const GENERAL_CHUNK_MAX_LINES = 700;

/** Teto de arquivos com patch por grupo. */
export const GENERAL_CHUNK_MAX_FILES = 20;

/** Teto de grupos; o excedente entra como índice (`skim`) do grupo mais próximo. */
export const GENERAL_MAX_CHUNKS = 6;

/**
 * A partir daqui a PR é **muito grande**: o teto de custo não cresce mais, então o
 * plano encolhe para o que é crítico (menos grupos com patch, domínios mais curtos,
 * segunda opinião só nos primeiros grupos). O resto continua no índice.
 */
export const HUGE_PR_LINES = 3_000;
export const HUGE_PR_MAX_CHUNKS = 5;
export const HUGE_PR_MAX_FILES_PER_BRIEF = 20;
export const HUGE_PR_SECOND_OPINIONS = 2;

/** Retentativas default quando a saída do watchdog é inválida. */
export const DEFAULT_HUNT_RETRIES = 1;

/**
 * Versão do maki fixada pelo houndsman. O binário é baixado por
 * `houndsman hunt install`; `HOUNDSMAN_MAKI_VERSION` sobrescreve.
 */
export const DEFAULT_MAKI_VERSION = "0.6.5";
