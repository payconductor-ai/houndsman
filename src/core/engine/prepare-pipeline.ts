/**
 * Pipeline do prepare (Passo 1): escopo → classificação → contexto/intenção →
 * briefs → manifesto.
 *
 * O contexto da run entra no construtor; não há estado ambiente. Duas pipelines
 * concorrentes no mesmo processo continuam isoladas.
 */

import { existsSync } from "node:fs";
import { join } from "node:path";
import type { AiClient } from "../ai/ai-client";
import { certificateHint } from "../ai/errors";
import { AiBriefEnricher } from "../ai/features/brief-enricher";
import { AiBusinessAnalyzer } from "../ai/features/business-analyzer";
import { AiBusinessSummarizer } from "../ai/features/business-summarizer";
import { AiClassifier } from "../ai/features/classifier";
import { AiContextSummarizer } from "../ai/features/context-summarizer";
import { AiPreAnalyzer } from "../ai/features/pre-analyzer";
import { AiRequirementsReader } from "../ai/features/requirements-reader";
import { AiTechnicalSummarizer } from "../ai/features/technical-summarizer";
import type { BriefPromptInput } from "../ai/prompts/brief";
import { briefInstructions, briefPrompt } from "../ai/prompts/brief";
import { type BriefPlan, BriefPlanSchema } from "../ai/schemas";
import { assetPath, OUTPUT_FORMAT_FILE } from "../assets";
import type { AstService } from "../ast/service";
import type { AstAnalysis, AstFileBrief, AstImpact } from "../ast/types";
import { renderReconcileBrief } from "../brief";
import { GENERAL_WATCHDOG_ID } from "../builtins";
import {
	type BusinessInput,
	type BusinessSummary,
	buildBusinessBrief,
	buildBusinessSummary,
	isDegenerateBusinessSummary,
	parseBusinessSummary,
	summarizeBusiness,
} from "../business-summary";
import { summarizeScope } from "../changed-scope";
import { mapPool } from "../concurrency";
import {
	type HoundsmanConfig,
	type HoundsmanPriority,
	resolveJevConcurrency,
	resolveMaxFilesPerBrief,
} from "../config";
import { buildContractContext, type ContractChange } from "../contract-context";
import {
	BRIEF_SNIPPET_FLOOR_RATIO,
	BRIEF_SNIPPET_MIN_PER_FILE,
	DEFAULT_BRIEF_SNIPPET_CHARS,
	DEFAULT_BRIEF_SNIPPET_CHARS_PER_FILE,
	GENERAL_BRIEF_SNIPPET_CHARS,
	GENERAL_BRIEF_SNIPPET_CHARS_PER_FILE,
	GENERAL_FLOW_MAX_FILES,
	GENERAL_FLOW_MIN_FILES,
	GENERAL_FLOW_MIN_LINES,
	GENERAL_FLOW_SNIPPET_CHARS_PER_FILE,
	GENERAL_REVIEW_MAX_LINES,
	GENERAL_SKIM_MAX_FILES,
	HUGE_PR_MAX_FILES_PER_BRIEF,
	LENS_BRIEF_SNIPPET_CHARS,
} from "../defaults";
import type { DiffSource } from "../diff-source";
import { DocDiscoverer, discoverDocs } from "../doc-discoverer";
import { selectByBudget, sortByRisk } from "../domain/budget";
import { Watchdog } from "../domain/watchdog";
import { ENV_NAMES } from "../env";
import type { BudgetSelection, ClassificationResult } from "../file-classifier";
import { hashKey } from "../finding-anchor";
import { buildFlowContext } from "../flow-context";
import { businessScore } from "../hunt/review-checks";
import {
	type JevCandidate,
	type JevCandidatesFile,
	JevCandidatesStore,
	JevClient,
	JevDetector,
	serializeCandidates,
} from "../jev";
import { scoreLenses } from "../lenses/lens-jev";
import {
	buildLensEvidence,
	lensPlanMessage,
	mergeLenses,
	type ProjectFlow,
	planLenses,
	type ReviewLenses,
	serializeLensPlan,
} from "../lenses/lens-plan";
import { buildReviewPoints, type ReviewPoint } from "../lenses/review-points";
import {
	BUSINESS_BRIEF_FILE,
	BUSINESS_SUMMARY_FILE,
	displayPath,
	OUTPUT_FORMAT_PATH,
	REQUIREMENTS_FILE,
	TECHNICAL_SUMMARY_FILE,
} from "../paths";
import { requirementContextOf } from "../pr-context";
import { type PrepareStageTiming, renderPrepareReport } from "../prepare-report";
import { ProjectConfig } from "../project-config";
import { detectPropagation, detectPropagationGaps } from "../propagation";
import { BriefRenderer } from "../renderers/brief-renderer";
import {
	type ManifestAi,
	type ManifestAst,
	type ManifestBusiness,
	ManifestWriter,
} from "../renderers/manifest-writer";
import type { ContextSummary } from "../report-builder";
import {
	findRequirementCandidates,
	parseRequirementsFile,
	type RequirementContext,
	type RequirementKind,
	type RequirementsFile,
	requirementsKey,
} from "../requirements";
import {
	aiParamsHashOf,
	CORE_VERSION,
	configHashOf,
	stableStringify,
} from "../run-metadata";
import { writeRunStatus } from "../run-status";
import { systemClock } from "../services/clock";
import { FileClassifier } from "../services/file-classifier";
import { SOURCE_PATHSPECS } from "../services/git-repository";
import { buildTechnicalSummary, type TechnicalSummary } from "../technical-summary";
import type {
	ChurnMap,
	WatchdogChunkInfo,
	WatchdogDefinition,
	WatchdogMeta,
	WatchdogSkimFile,
} from "../types";
import { findWatchdog } from "../watchdog-registry";
import { type GeneralPlan, isHugeChange, planGeneralChunks } from "./general-chunks";
import type { ReviewContext } from "./review-context";
import type { ReviewOptions } from "./review-options";
import {
	ReviewScopeResolver,
	type RunClassification,
	type ScopeProgress,
} from "./review-scope";
import { RunArtifacts } from "./run-artifacts";
import { shortSha } from "./run-format";

/** Resultado do prepare — mensagens para o CLI imprimir. */
export type PrepareResult = {
	messages: string[];
	/** Watchdogs ativos neste ciclo (vazio em no-op/sem arquivos). */
	activeIds: string[];
	/** Diretório dos briefs do ciclo (ausente quando não há briefs). */
	briefsDir?: string;
	/** Review do ciclo (ausente quando nada foi preparado). */
	reviewId?: string;
};

/** Etapas do prepare reportadas ao CLI (o core não escreve saída). */
export type PrepareStage =
	| "diff"
	| "ast"
	| "classify"
	| "impact"
	| "jev"
	| "context"
	| "requirements"
	| "business"
	| "technical"
	| "ai-plans"
	| "briefs"
	| "manifest";

/** Evento de progresso de uma etapa do prepare. */
export type PrepareProgressEvent =
	| { type: "start"; stage: PrepareStage }
	| { type: "done"; stage: PrepareStage; durationMs: number };

/** Callback de progresso do prepare (falhas do callback são ignoradas). */
export type PrepareProgress = (event: PrepareProgressEvent) => void;

/** Dependências opcionais do prepare (injetadas pelo engine/testes). */
export type PrepareDeps = {
	ast?: AstService;
	ai?: AiClient;
	onProgress?: PrepareProgress;
};

/** Marcador de corte no trecho (o subagente sabe que falta código). */
const SNIPPET_TRUNCATED_MARKER = "… [trecho truncado — abra o arquivo para o restante]";

/**
 * Corta o patch preservando linhas inteiras e sinalizando o corte.
 *
 * Cortar no meio de um hunk entregava diff inválido como se estivesse completo
 * — o subagente concluía sobre código que não viu.
 */
export function truncatePatch(text: string, limit: number): string {
	if (text.length <= limit) return text;
	const room = Math.max(0, limit - SNIPPET_TRUNCATED_MARKER.length - 1);
	const head = text.slice(0, room);
	const cut = head.lastIndexOf("\n");
	return `${(cut > 0 ? head.slice(0, cut) : head).trimEnd()}\n${SNIPPET_TRUNCATED_MARKER}`;
}

/**
 * Trechos do diff para o brief, distribuídos entre os arquivos.
 *
 * Metade do teto vai em partes iguais (todo arquivo revisável tem contexto); o
 * resto completa os maiores primeiro, na ordem recebida (já ordenada por
 * churn). Sem o rateio, os primeiros arquivos consumiam o teto e o subagente
 * abria os demais à mão — justamente o que o brief evita.
 */
export function buildBriefSnippets(
	files: readonly string[],
	patch: ReadonlyMap<string, string> | undefined,
	options: {
		total?: number;
		perFile?: number;
		floorRatio?: number;
		minPerFile?: number;
	} = {},
): { file: string; snippet: string }[] {
	if (!patch) return [];
	const total = options.total ?? DEFAULT_BRIEF_SNIPPET_CHARS;
	const perFile = options.perFile ?? DEFAULT_BRIEF_SNIPPET_CHARS_PER_FILE;
	const floorRatio = options.floorRatio ?? BRIEF_SNIPPET_FLOOR_RATIO;
	const minPerFile = options.minPerFile ?? BRIEF_SNIPPET_MIN_PER_FILE;

	const entries = files.flatMap((file) => {
		const text = patch.get(file);
		return text ? [{ file, text, take: 0 }] : [];
	});
	if (entries.length === 0) return [];

	const floorBudget = Math.min(total, Math.floor(total * floorRatio));
	const share = Math.max(
		minPerFile,
		Math.min(perFile, Math.floor(floorBudget / entries.length)),
	);
	let used = 0;
	for (const entry of entries) {
		entry.take = Math.min(share, entry.text.length);
		used += entry.take;
	}

	let remaining = Math.max(0, total - used);
	for (const entry of entries) {
		if (remaining <= 0) break;
		const room = Math.min(
			perFile - entry.take,
			entry.text.length - entry.take,
			remaining,
		);
		if (room <= 0) continue;
		entry.take += room;
		remaining -= room;
	}

	return entries.map((entry) => ({
		file: entry.file,
		snippet: truncatePatch(entry.text, entry.take),
	}));
}

/** Seleção de arquivos de um brief (orçamento padrão ou recorte por fluxo). */
export type BriefSelection = BudgetSelection & {
	sliced: boolean;
	/** Arquivos sem patch (índice compacto) — precisam ser declarados. */
	skim: string[];
	/** Grupos do `general` (só quando a PR foi fatiada em chunks). */
	chunks?: BriefChunkSummary[];
};

/** Resumo de um grupo do `general` gravado no manifesto. */
export type BriefChunkSummary = {
	id: string;
	files: string[];
	skim: string[];
	overflow: number;
};

/**
 * Seleção única por brief — a mesma usada no brief, no orçamento, no manifesto e
 * no plano de IA. Sem isso, o `general` era fatiado para 15 no brief enquanto o
 * resto do pipeline continuava contando 40.
 */
export function selectBriefFiles(
	id: string,
	classification: Pick<ClassificationResult, "watchdogs" | "churn">,
	business: BusinessSummary | null | undefined,
	maxFiles: number,
	priorities?: readonly HoundsmanPriority[],
): BriefSelection {
	const isGeneral = id === GENERAL_WATCHDOG_ID;
	const sliced = isGeneral && shouldSliceGeneral(classification);
	if (!sliced) {
		const files = classification.watchdogs[id] ?? [];
		return {
			...selectByBudget(files, classification.churn, maxFiles, priorities),
			sliced: false,
			skim: [],
		};
	}
	return {
		...generalFlowFiles(classification, business, GENERAL_FLOW_MAX_FILES, priorities),
		sliced: true,
	};
}

/** Ligações de import entre grupos (`consumidor → origem`), as mais centrais antes. */
export function groupBoundaries(
	plan: Pick<GeneralPlan, "chunks">,
	impact: AstImpact | undefined,
	limit = 60,
): string[] {
	const ownerOf = new Map(
		plan.chunks.flatMap((chunk) =>
			[...chunk.files, ...chunk.skim].map((file) => [file, chunk.id] as const),
		),
	);
	return Object.entries(impact?.importers ?? {})
		.map(([file, importers]) => ({
			file,
			links: importers.filter((importer) => {
				const owner = ownerOf.get(importer);
				return owner !== undefined && owner !== ownerOf.get(file);
			}),
		}))
		.filter((item) => ownerOf.has(item.file) && item.links.length > 0)
		.sort((a, b) => b.links.length - a.links.length || a.file.localeCompare(b.file))
		.flatMap(({ file, links }) =>
			links.map(
				(importer) =>
					`\`${importer}\` (${ownerOf.get(importer)}) → \`${file}\` (${ownerOf.get(file)})`,
			),
		)
		.slice(0, limit);
}

/**
 * Algo pode ligar um grupo a outro? Sem nenhum import conhecido (AST desligado ou
 * alias não configurado) a resposta é sim: falta de dado não prova independência.
 */
export function groupsMayCross(args: {
	plan: Pick<GeneralPlan, "chunks">;
	impact: AstImpact | undefined;
	/** Fluxos de cada grupo, concatenados: nome repetido é fluxo que atravessa. */
	flows: readonly string[];
	deleted: number;
}): boolean {
	return (
		args.plan.chunks.length > 1 &&
		(Object.keys(args.impact?.importers ?? {}).length === 0 ||
			groupBoundaries(args.plan, args.impact, 1).length > 0 ||
			new Set(args.flows).size < args.flows.length ||
			args.deleted > 0)
	);
}

/** Trechos do diff de um brief, com o mesmo teto usado na renderização. */
export function briefSnippets(
	id: string,
	selection: Pick<BriefSelection, "selected" | "skim" | "sliced">,
	patch: ReadonlyMap<string, string> | undefined,
	/** Arquivos das lentes do domínio: vêm primeiro e sem o corte curto por arquivo. */
	lensFiles: readonly string[] = [],
): { file: string; snippet: string }[] {
	const isGeneral =
		id === GENERAL_WATCHDOG_ID || id.startsWith(`${GENERAL_WATCHDOG_ID}.`);
	if (!isGeneral && lensFiles.length > 0) {
		const own = new Set(lensFiles);
		return buildBriefSnippets(
			[
				...selection.selected.filter((file) => own.has(file)),
				...selection.selected.filter((file) => !own.has(file)),
			],
			patch,
			{
				total: LENS_BRIEF_SNIPPET_CHARS,
				perFile: GENERAL_BRIEF_SNIPPET_CHARS_PER_FILE,
			},
		);
	}
	return buildBriefSnippets(
		selection.selected,
		patch,
		isGeneral
			? {
					total: GENERAL_BRIEF_SNIPPET_CHARS,
					perFile: selection.sliced
						? GENERAL_FLOW_SNIPPET_CHARS_PER_FILE
						: GENERAL_BRIEF_SNIPPET_CHARS_PER_FILE,
				}
			: undefined,
	);
}

/**
 * Seleção agregada de um plano fatiado: união dos grupos (patch + índice +
 * excedente). É o que o manifesto/cobertura enxergam — não a lista do domínio.
 */
export function unionGeneralSelection(plan: GeneralPlan): BriefSelection {
	return {
		selected: plan.chunks.flatMap((chunk) => chunk.files),
		skim: plan.chunks.flatMap((chunk) => chunk.skim),
		overflow: plan.chunks.flatMap((chunk) => chunk.overflow),
		sliced: true,
		chunks: plan.chunks.map((chunk) => ({
			id: chunk.id,
			files: chunk.files,
			skim: chunk.skim,
			overflow: chunk.overflow.length,
		})),
	};
}

/**
 * Entradas do índice "passar os olhos": churn + símbolos alterados (AST).
 *
 * Sem patch e sem leitura obrigatória — só o suficiente para o watchdog saber
 * o que mudou e declarar se olhou ou pulou.
 */
export function skimFiles(
	selection: Pick<BriefSelection, "skim">,
	classification: Pick<ClassificationResult, "churn">,
	ast?: ReadonlyMap<string, AstAnalysis>,
): WatchdogSkimFile[] {
	return selection.skim.map((file) => {
		const churn = classification.churn[file];
		const delta = ast?.get(file)?.delta;
		const symbols = delta
			? [
					...delta.addedSymbols.map((symbol) => `+${symbol.name}`),
					...delta.modifiedSymbols.map((symbol) => `~${symbol.name}`),
					...delta.removedSymbols.map((symbol) => `−${symbol.name}`),
				].slice(0, 8)
			: undefined;
		return {
			file,
			additions: churn?.additions,
			deletions: churn?.deletions,
			symbols: symbols && symbols.length > 0 ? symbols : undefined,
		};
	});
}

/** Linhas alteradas nos arquivos informados. */
function changedLines(
	classification: Pick<ClassificationResult, "churn">,
	files: readonly string[],
): number {
	return files.reduce((sum, file) => {
		const churn = classification.churn[file];
		return sum + (churn?.additions ?? 0) + (churn?.deletions ?? 0);
	}, 0);
}

/**
 * `true` quando a PR é grande o bastante para o `general` revisar por fluxo.
 *
 * Amostrar 40 arquivos com ~800 chars cada não sustenta revisão de lógica:
 * o recorte por fluxo troca cobertura por profundidade nos arquivos que
 * participam dos fluxos do modelo de intenção.
 */
export function shouldSliceGeneral(
	classification: Pick<ClassificationResult, "watchdogs" | "churn">,
): boolean {
	const files = classification.watchdogs[GENERAL_WATCHDOG_ID] ?? [];
	return (
		files.length > GENERAL_FLOW_MIN_FILES ||
		changedLines(classification, files) >= GENERAL_FLOW_MIN_LINES
	);
}

/**
 * Arquivos do recorte de fluxo do `general`, em dois tiers.
 *
 * `selected` recebe patch completo (fluxos primeiro, depois risco) até o teto de
 * arquivos **e** de linhas alteradas; `skim` é o índice compacto do restante
 * (sem patch) e `overflow` só existe quando nem o índice cabe. Antes, tudo além
 * de 15 virava `skipped` e a cobertura da revisão de lógica despencava.
 */
export function generalFlowFiles(
	classification: Pick<ClassificationResult, "watchdogs" | "churn">,
	business: BusinessSummary | null | undefined,
	maxFiles: number,
	priorities?: readonly HoundsmanPriority[],
	maxLines: number = GENERAL_REVIEW_MAX_LINES,
): { selected: string[]; skim: string[]; overflow: string[] } {
	const all = classification.watchdogs[GENERAL_WATCHDOG_ID] ?? [];
	const normalize = (value: string): string =>
		value.replace(/\\/g, "/").replace(/^\.\//, "");
	const own = new Map(all.map((file) => [normalize(file), file]));
	// Um arquivo pertence ao primeiro fluxo que o cita. A ordem é round-robin
	// entre fluxos: um fluxo com 15 arquivos não consome todos os slots e deixa
	// outro domínio do PR sem nenhum representante.
	const queues: string[][] = [];
	const claimed = new Set<string>();
	for (const flow of business?.flows ?? []) {
		const queue: string[] = [];
		for (const file of flow.files ?? []) {
			const match = own.get(normalize(file));
			if (!match || claimed.has(match) || queue.includes(match)) continue;
			queue.push(match);
			claimed.add(match);
		}
		if (queue.length > 0) queues.push(queue);
	}
	const flowFiles: string[] = [];
	while (queues.some((queue) => queue.length > 0)) {
		for (const queue of queues) {
			const next = queue.shift();
			if (next) flowFiles.push(next);
		}
	}
	const byChurn = sortByRisk(all, classification.churn, priorities);
	const ordered: string[] = [];
	const seen = new Set<string>();
	for (const file of [...flowFiles, ...byChurn]) {
		if (seen.has(file)) continue;
		seen.add(file);
		ordered.push(file);
	}

	const selected: string[] = [];
	let lines = 0;
	let index = 0;
	for (; index < ordered.length && selected.length < maxFiles; index++) {
		const file = ordered[index];
		const cost = changedLinesOf(classification.churn, file);
		// O primeiro arquivo entra mesmo acima do teto: brief vazio não revisa.
		if (selected.length > 0 && lines + cost > maxLines) break;
		selected.push(file);
		lines += cost;
	}
	const skim = ordered.slice(index, index + GENERAL_SKIM_MAX_FILES);
	const rest = ordered.slice(index + skim.length);
	return { selected, skim, overflow: rest };
}

/** Linhas alteradas de um arquivo (0 quando não há churn medido). */
function changedLinesOf(
	churn: Pick<ClassificationResult, "churn">["churn"],
	file: string,
): number {
	const entry = churn[file];
	return (entry?.additions ?? 0) + (entry?.deletions ?? 0);
}

function jevSummary(jev: JevCandidatesFile): string[] {
	if (!jev.available) return [`Jev: pulado (${jev.reason}).`];
	const skipped = jev.skipped?.length ?? 0;
	return [
		`Jev: ${jev.candidates.length} candidato(s) em ${jev.analyzedFiles ?? 0} arquivo(s)` +
			(skipped > 0 ? `, ${skipped} com falha.` : "."),
	];
}

/** Lista curta das features que falharam (para a mensagem do CLI). */
function summarizeFailures(
	failures: readonly { feature: string; error: string; detail?: string }[],
): string {
	const byFeature = new Map<string, string>();
	for (const failure of failures) {
		if (!byFeature.has(failure.feature)) {
			const detail = failure.detail ? ` — ${failure.detail.slice(0, 120)}` : "";
			byFeature.set(failure.feature, `${failure.error.slice(0, 120)}${detail}`);
		}
	}
	return [...byFeature].map(([feature, error]) => `${feature} (${error})`).join("; ");
}

/** Briefs que saíram sem o plano de IA porque a chamada falhou, e como resolver. */
function missingPlansMessage(
	failures: readonly { feature: string; error: string }[],
	planned: ReadonlyMap<string, unknown>,
): string[] {
	const ids = [
		...new Set(
			failures
				.filter((failure) => failure.feature.startsWith("brief:"))
				.map((failure) => failure.feature.slice("brief:".length)),
		),
	].filter((id) => !planned.has(id));
	const hint = failures
		.map((failure) => certificateHint(failure.error))
		.find((value) => value !== undefined);
	return [
		...(ids.length > 0
			? [
					`⚠️ Sem plano de IA: ${ids.join(", ")}. A revisão desses briefs segue só com as regras.`,
				]
			: []),
		...(hint ? [`⚠️ Certificado recusado: ${hint}.`] : []),
	];
}

/** Trecho de funções inteiras no brief de domínio; o revisor de fronteiras usa o padrão. */
const LENS_FLOW_CHARS = 24_000;

/** Lentes que precisam da lista de usos dos contratos alterados. */
const CONTRACT_LENSES = new Set(["contrato", "valor-novo"]);

/** Regras e lembretes que o projeto escreveu para o revisor de fluxo. */
function projectFlowOf(config: HoundsmanConfig): ProjectFlow | undefined {
	const own = config.watchdogs[GENERAL_WATCHDOG_ID];
	return own ? { rules: own.rules, notes: own.reviewFocus ?? [] } : undefined;
}

/** Quem confere o documento de requisitos: o de fronteiras ou, sem ele, o maior domínio. */
function requirementsOwner(
	classification: Pick<ClassificationResult, "watchdogs">,
): string | undefined {
	if (classification.watchdogs[GENERAL_WATCHDOG_ID]) return GENERAL_WATCHDOG_ID;
	return Object.entries(classification.watchdogs).sort(
		([a, x], [b, y]) => (y?.length ?? 0) - (x?.length ?? 0) || a.localeCompare(b),
	)[0]?.[0];
}

function discoveryMessages(
	activeIds: string[],
	classification: ClassificationResult,
	briefsDir: string,
): string[] {
	const hasGeneral = activeIds.includes(GENERAL_WATCHDOG_ID);
	const domains = activeIds.filter((id) => id !== GENERAL_WATCHDOG_ID).length;
	const label = hasGeneral
		? `${domains} watchdog(s) de domínio + revisor de fronteiras`
		: `${domains} watchdog(s)`;
	const messages = [
		`Discovery: ${label}, ${Object.keys(classification.files).length} arquivo(s) revisável(is), ${classification.excluded.length} excluído(s), ${classification.deleted.length} deletado(s).`,
		`Briefs: ${displayPath(briefsDir)}/`,
	];
	for (const file of classification.deleted) {
		messages.push(`Deletado (breaking change): ${file}`);
	}
	return messages;
}

/** Resumo do escopo — lembra que só as faixas alteradas são revisáveis. */
function changedScopeMessage(classification: RunClassification): string[] {
	const scope = classification.changedScope;
	if (!scope) return [];
	const totals = summarizeScope(scope);
	return [
		`Escopo: ${totals.files} arquivo(s), ${totals.symbols} símbolo(s) em ${totals.ranges} faixa(s) alterada(s).`,
	];
}

/** Teto de arquivos por brief; em PR muito grande, só os de maior risco. */
function briefFileLimit(config: HoundsmanConfig, churn: ChurnMap | undefined): number {
	const limit = resolveMaxFilesPerBrief(config);
	return isHugeChange(churn) ? Math.min(limit, HUGE_PR_MAX_FILES_PER_BRIEF) : limit;
}

/** Resumo do orçamento — só quando algum arquivo ficou de fora (PR grande). */
function budgetMessage(
	classification: ClassificationResult,
	config: HoundsmanConfig,
	business?: BusinessSummary | null,
): string[] {
	const maxFiles = briefFileLimit(config, classification.churn);
	let overflow = 0;
	for (const id of Object.keys(classification.watchdogs)) {
		overflow += selectBriefFiles(
			id,
			classification,
			business,
			maxFiles,
			config.priorities ?? [],
		).overflow.length;
	}
	if (overflow === 0) return [];
	return [
		`Orçamento: ${maxFiles} arquivo(s)/brief (15 no recorte por fluxo do general) — ${overflow} fora do recorte (registrar em skipped).`,
	];
}

/** Encaminha o progresso do escopo como etapa do prepare. */
function scopeProgress(onProgress?: PrepareProgress): ScopeProgress | undefined {
	if (!onProgress) return undefined;
	return (event) => emitProgress(onProgress, event);
}

/**
 * Aviso de sobreposição de escopo: o mesmo arquivo casando em vários domínios é
 * revisado uma vez por domínio (recortes diferentes). Explica a cobertura >100%
 * que um watchdog pode declarar e o custo multiplicado em PRs grandes.
 */
export function overlapMessage(
	classification: Pick<ClassificationResult, "watchdogs">,
): string[] {
	const counts = new Map<string, number>();
	// O `general` recebe todos os arquivos por desenho: contá-lo faria a mensagem
	// disparar em toda PR (todo arquivo estaria em ≥2 watchdogs).
	for (const [id, files] of Object.entries(classification.watchdogs)) {
		if (id === GENERAL_WATCHDOG_ID) continue;
		for (const file of files) counts.set(file, (counts.get(file) ?? 0) + 1);
	}
	const shared = [...counts.values()].filter((count) => count > 1);
	if (shared.length === 0) return [];
	const max = Math.max(...shared);
	return [
		`Escopo: ${shared.length} arquivo(s) em mais de um domínio (máx. ${max}) — cada domínio revisa o arquivo com o seu recorte.`,
	];
}

/** Emite um evento de progresso sem deixar o callback derrubar a revisão. */
function emitProgress(
	onProgress: PrepareProgress | undefined,
	event: PrepareProgressEvent,
): void {
	try {
		onProgress?.(event);
	} catch {
		// Progresso nunca derruba a revisão.
	}
}

/** Executa uma etapa reportando início/fim (sync ou async). */
async function runStage<T>(
	onProgress: PrepareProgress | undefined,
	stage: PrepareStage,
	run: () => Promise<T> | T,
): Promise<T> {
	if (!onProgress) return run();
	const started = Date.now();
	emitProgress(onProgress, { type: "start", stage });
	try {
		return await run();
	} finally {
		emitProgress(onProgress, {
			type: "done",
			stage,
			durationMs: Date.now() - started,
		});
	}
}

/** Como `runStage`, mas só reporta quando a etapa realmente vai rodar. */
async function runOptionalStage<T>(
	onProgress: PrepareProgress | undefined,
	enabled: boolean,
	stage: PrepareStage,
	run: () => Promise<T> | T,
): Promise<T> {
	return enabled ? runStage(onProgress, stage, run) : run();
}

/** Conteúdo comparável dos requisitos de uma run (vazio sem itens). */
function requirementsText(file: RequirementsFile | null): string {
	return (file?.items ?? []).map((item) => `${item.kind}:${item.quote}`).join("\n");
}

/** O que foi encontrado, para o log do prepare. */
function requirementsMessage(file: RequirementsFile): string[] {
	if (file.documents.length === 0) {
		return file.candidates.length > 0
			? [
					`Documento de requisitos: nenhum lido entre ${file.candidates.length} candidato(s).`,
				]
			: [];
	}
	const count = (kind: RequirementKind): number =>
		file.items.filter((item) => item.kind === kind).length;
	return [
		`Documento de requisitos: ${file.documents.join(", ")} (${count("rule")} regra(s), ` +
			`${count("limit")} limite(s) declarado(s), ${count("out-of-scope")} fora do escopo).`,
		...(file.truncated
			? [`Documento lido só em parte, por tamanho: ${file.truncated.join(", ")}.`]
			: []),
	];
}

/** Passo 1 — descobre os arquivos e grava briefs + manifesto. */
export class PreparePipeline {
	private readonly artifacts: RunArtifacts;
	/** Documento de requisitos desta run (preenchido antes da intenção). */
	/** Lentes por watchdog e o trabalho do revisor de fronteiras. */
	private lenses?: ReviewLenses;
	/** Contratos alterados na PR inteira; cada brief recebe só os seus. */
	private contracts: ContractChange[] = [];
	private points: ReviewPoint[] = [];
	private requirements: RequirementsFile | null = null;

	constructor(
		private readonly ctx: ReviewContext,
		private readonly config: HoundsmanConfig,
		private readonly opts: ReviewOptions,
		private readonly deps: PrepareDeps = {},
	) {
		this.artifacts = new RunArtifacts(ctx.storage, ctx.review, ctx.work);
	}

	async run(): Promise<PrepareResult> {
		const { ctx, config, opts } = this;
		const { ast, ai, onProgress } = this.deps;
		const branch = ctx.review.branch;
		const messages: string[] = [];
		const startedAt = systemClock();
		const startedMs = Date.now();
		const timings: PrepareStageTiming[] = [];
		// Coleta durações para o `prepare-report.json` sem acoplar o `runStage` ao
		// artefato; etapas concorrentes chegam fora de ordem e são registradas como
		// vieram.
		const timedProgress: PrepareProgress = (event) => {
			if (event.type === "done") {
				timings.push({ stage: event.stage, durationMs: event.durationMs });
			}
			emitProgress(onProgress, event);
		};
		ctx.work.ensure();
		if (opts.clean) ctx.work.cleanFindings();
		ctx.storage.updateReview(ctx.review.id, { base: opts.base, head: opts.head });

		// Marca o commit revisado e decide entre completo, incremental ou no-op.
		const headSha = ctx.git.resolveSha(opts.head);
		const previous = ctx.storage.readFindings(ctx.review.id);
		// Re-executar uma variante já finalizada substitui o resultado anterior
		// (artefatos e triagem) sem histórico. Recusar é mais honesto que perder
		// 26 achados — inclusive bloqueantes — em silêncio.
		if (opts.full && !opts.force && previous) {
			const status = ctx.storage.getReview(ctx.review.id)?.status;
			const present = Object.values(previous.findings).filter(
				(finding) => finding.present,
			).length;
			if (status === "review_done" && present > 0) {
				const label =
					ctx.review.variant ?? shortSha(ctx.review.reviewedSha ?? "");
				throw new Error(
					`A variante '${label}' já foi finalizada com ${present} achado(s) presentes. ` +
						"Re-executar `--full` aqui substituiria esse resultado sem histórico. " +
						`Use um \`--variant\` novo (ex.: '${label}-2') para uma run nova, ` +
						"`--finalize` para reconsolidar os relatórios atuais, ou `--full --force` se a substituição for intencional.",
				);
			}
		}
		const scope = await new ReviewScopeResolver(
			opts,
			config,
			opts.noAst ? undefined : ast,
			ctx.git,
			scopeProgress(timedProgress),
			// Classificação por conteúdo lê a raiz da review (worktree), não o cwd.
			new FileClassifier(config, ctx.files),
		).resolve(previous, headSha);

		// Mesmo commit já revisado: preserva artefatos e triagem, sem re-revisar.
		if (scope.kind === "noop") {
			const status = ctx.storage.getReview(ctx.review.id)?.status ?? null;
			// Ciclo em andamento continua válido (os findings já despachados devem
			// ser finalizados); fora isso, o relatório anterior é a resposta final.
			const pendingCycle = status === "reviewing";
			if (!pendingCycle) {
				writeRunStatus(ctx.storage, ctx.review.id, { status: "review_done" });
			}
			messages.push(
				`Nenhuma alteração desde a última revisão (${shortSha(scope.reviewedFrom)}).`,
				pendingCycle
					? "Nada novo a preparar — o ciclo em andamento continua; rode `--finalize` quando os findings estiverem gravados."
					: "Nada a revisar — o resumo anterior foi mantido. Use `--full` para re-revisar.",
			);
			return { messages, activeIds: [] };
		}

		const { classification, diff, patch } = scope;

		// Run recém-criada e sem nenhum arquivo alterado: não persiste uma "run
		// vazia" na lista. Acontece quando o comando roda no clone principal sem
		// `--pr`/`--worktree` (ex.: `houndsman` na `main` logo após revisar uma PR).
		// Run com artefatos anteriores (contexto, revisão) continua existindo.
		if (Object.keys(classification.files).length === 0) {
			const fresh = ctx.storage.listArtifacts(ctx.review.id).length === 0;
			if (fresh) {
				ctx.work.clean();
				ctx.storage.deleteReview(ctx.review.id);
				messages.push(
					classification.excluded.length > 0
						? `Nenhum arquivo revisável entre ${opts.base}...${opts.head} (${classification.excluded.length} excluído(s)) — nenhuma run criada.`
						: `Nenhuma alteração entre ${opts.base}...${opts.head} — nenhuma run criada.`,
				);
				return { messages, activeIds: [] };
			}
		}

		// Marca o run como "revisando" (reinicia o ciclo) — a UI mostra o status.
		writeRunStatus(ctx.storage, ctx.review.id, {
			status: "reviewing",
			resetStartedAt: true,
		});

		await this.applyAiClassification(classification);

		const astAnalyses = scope.ast;
		const astImpact =
			astAnalyses && ast
				? await runStage(timedProgress, "impact", () => ast.impact(astAnalyses))
				: undefined;
		if (astAnalyses && ast?.enabled) {
			const summary = {
				enabled: true,
				files: Object.fromEntries(
					[...astAnalyses].map(([path, analysis]) => [
						path,
						{
							facts: analysis.facts,
							delta: analysis.delta,
							deleted: analysis.deleted,
						},
					]),
				),
			};
			ctx.storage.writeArtifact(ctx.review.id, {
				name: "ast-summary.json",
				kind: "ast",
				content: `${JSON.stringify(summary, null, 2)}\n`,
			});
			if (astImpact) {
				ctx.storage.writeArtifact(ctx.review.id, {
					name: "ast-impact.json",
					kind: "ast-impact",
					content: `${JSON.stringify(astImpact, null, 2)}\n`,
				});
			}
		}

		// Perguntas de fluxo por domínio. O `general` (id reservado) fica com o que
		// nenhum domínio cobre: arquivo sem dono, ligação entre domínios e lente sem vaga.
		if (astAnalyses && ast?.enabled) {
			this.points = buildReviewPoints(
				await ast.pointSources(astAnalyses, patch, scope.astBase),
			);
		}
		this.lenses = await this.resolveLenses(
			classification,
			patch,
			astAnalyses,
			astImpact,
		);
		if (this.lenses.boundaryFiles.length > 0) {
			const files = [...this.lenses.boundaryFiles];
			classification.watchdogs[GENERAL_WATCHDOG_ID] = files;
			classification.stats[GENERAL_WATCHDOG_ID] = files.length;
		}
		const lensMessage = lensPlanMessage(this.lenses);
		if (lensMessage) messages.push(lensMessage);
		ctx.storage.writeArtifact(ctx.review.id, {
			name: "classification.json",
			kind: "classification",
			content: `${JSON.stringify(classification, null, 2)}\n`,
		});

		const jevWillRun = Boolean(
			(ai && !opts.noAi && new AiPreAnalyzer(ai).enabled) ||
				(!opts.noJev && new JevClient().isConfigured()),
		);

		const activeIds = Object.keys(classification.watchdogs);
		if (Object.keys(classification.files).length === 0) {
			writeRunStatus(ctx.storage, ctx.review.id, { status: "review_done" });
			messages.push(
				classification.mode === "incremental"
					? `Nenhuma alteração desde a última revisão (${shortSha(classification.reviewedFrom ?? "")}).`
					: `Nenhuma alteração entre ${opts.base}...${opts.head}.`,
			);
			return { messages, activeIds: [] };
		}
		if (activeIds.length === 0) {
			writeRunStatus(ctx.storage, ctx.review.id, { status: "review_done" });
			messages.push(
				"Nenhum arquivo revisável (tudo excluído, deletado ou irrelevante).",
			);
			return { messages, activeIds: [] };
		}
		if (classification.mode === "incremental") {
			messages.push(
				`Modo incremental: ${Object.keys(classification.files).length} arquivo(s) alterado(s) desde ${shortSha(classification.reviewedFrom ?? "")}; ${classification.carryover?.length ?? 0} finding(s) carregado(s) do review anterior.`,
			);
		}

		this.artifacts.persistContext();
		const aiContext = ai && !opts.noAi ? new AiContextSummarizer(ai).enabled : false;
		// Contexto e pré-análise não dependem um do outro: rodam juntos. Antes, a
		// pré-análise por IA (uma chamada por watchdog) era serial e dominava o
		// prepare em PRs com muitos domínios.
		const [context, jev] = await Promise.all([
			runOptionalStage(timedProgress, aiContext, "context", () =>
				this.resolveContextSummary(),
			),
			runOptionalStage(timedProgress, jevWillRun, "jev", () =>
				this.resolveCandidates(classification, diff),
			),
		]);

		// Intenção da PR — sempre gerada (determinística) e enriquecida pela IA
		// quando disponível. O brief do passo fica no staging para o subagente ou
		// para o pré-passe do `houndsman hunt`.
		const businessDomains = activeIds
			.filter((id) => id !== GENERAL_WATCHDOG_ID)
			.map((id) => ({ id, name: findWatchdog(config, id)?.name ?? id }));
		// Sem IA só lista os candidatos: não é uma etapa que valha anunciar.
		const aiRequirements =
			ai && !opts.noAi ? new AiRequirementsReader(ai).enabled : false;
		this.requirements = await runOptionalStage(
			timedProgress,
			aiRequirements,
			"requirements",
			() => this.resolveRequirements(context, headSha),
		);
		const businessInput = {
			requirements: this.requirements.items,
			classification,
			context,
			ast: astAnalyses,
			impact: astImpact,
			changedScope: classification.changedScope,
			headSha: classification.headSha,
			snippets: diff.byFile,
			domains: businessDomains,
			facts: new ProjectConfig(config).facts,
		};
		const businessResult = await runStage(timedProgress, "business", () =>
			this.resolveBusinessSummary(businessInput),
		);
		const business = businessResult.summary;

		// Seleção única por brief: brief, orçamento, manifesto e plano de IA
		// precisam enxergar exatamente o mesmo recorte.
		const maxFilesPerBrief = briefFileLimit(config, classification.churn);
		const briefSelections = new Map<string, BriefSelection>(
			activeIds.map((id) => [
				id,
				selectBriefFiles(
					id,
					classification,
					business,
					maxFilesPerBrief,
					config.priorities,
				),
			]),
		);
		// PR muito grande: o `general` vira N grupos (briefs/relatórios próprios) e
		// a seleção do manifesto passa a ser a união — a cobertura continua honesta.
		const generalPlan = activeIds.includes(GENERAL_WATCHDOG_ID)
			? planGeneralChunks({
					files: classification.watchdogs[GENERAL_WATCHDOG_ID] ?? [],
					churn: classification.churn,
					business,
					priorities: config.priorities,
					importers: astImpact?.importers,
				})
			: null;
		if (generalPlan?.chunked) {
			briefSelections.set(GENERAL_WATCHDOG_ID, unionGeneralSelection(generalPlan));
			ctx.work.writeChunks(generalPlan);
		}

		const aiTechnical =
			ai && !opts.noAi ? new AiTechnicalSummarizer(ai).enabled : false;
		const aiBriefs =
			ai && !opts.noAi && !opts.noAiBriefs
				? new AiBriefEnricher(ai).enabled
				: false;
		// Independentes entre si: hipóteses do `general`, resumo técnico e planos
		// dos briefs. Rodam juntos depois que a intenção está pronta.
		const [, , aiPlanResult] = await Promise.all([
			this.appendBusinessCandidates(jev, business, businessInput),
			runOptionalStage(timedProgress, aiTechnical, "technical", () =>
				this.resolveTechnicalSummary({
					branch,
					classification,
					context,
					ast: astAnalyses,
					impact: astImpact,
					domains: activeIds.map((id) => findWatchdog(config, id)?.name ?? id),
				}),
			),
			runOptionalStage(timedProgress, aiBriefs, "ai-plans", () =>
				this.buildAiPlans(
					activeIds,
					classification,
					context,
					astAnalyses,
					astImpact,
					business,
					patch,
					briefSelections,
				),
			),
		]);
		const aiPlans = aiPlanResult.plans;
		const aiPlanHashes = aiPlanResult.inputHashes;

		const manifestAst: ManifestAst | undefined = astAnalyses
			? {
					enabled: ast?.enabled ?? false,
					languages: [
						...new Set(
							[...astAnalyses.values()].map(
								(analysis) => analysis.facts.language,
							),
						),
					].sort(),
					files: astAnalyses.size,
					impact: {
						affectedFiles: astImpact?.affectedFiles.length ?? 0,
						importers: Object.keys(astImpact?.importers ?? {}).length,
						exportedChanges: astImpact?.exportedChanges.length ?? 0,
					},
				}
			: undefined;

		if (aiPlans.size > 0) {
			const sortedPlans = Object.fromEntries(
				[...aiPlans.entries()].sort(([left], [right]) =>
					left.localeCompare(right),
				),
			);
			const sortedHashes = Object.fromEntries(
				Object.entries(aiPlanHashes).sort(([left], [right]) =>
					left.localeCompare(right),
				),
			);
			ctx.storage.writeArtifact(ctx.review.id, {
				name: "ai-briefs.json",
				kind: "ai-brief",
				content: `${JSON.stringify(
					{
						model: ai?.modelId,
						coreVersion: CORE_VERSION,
						plans: sortedPlans,
						inputHashes: sortedHashes,
					},
					null,
					2,
				)}\n`,
			});
		} else {
			// Artefato de ciclo anterior não pode contaminar o manifesto atual.
			ctx.storage.deleteArtifact(ctx.review.id, "ai-briefs.json");
		}
		// Novo ciclo invalida o relatório do harness anterior (reescrito depois pelo hunt/finalize).
		ctx.storage.deleteArtifact(ctx.review.id, "hunt-report.json");
		const aiUsage = ai?.recorder.total;
		const manifestAi: ManifestAi | undefined =
			ai && !opts.noAi && (aiPlans.size > 0 || (aiUsage?.calls ?? 0) > 0)
				? {
						enabled: true,
						provider: ai.projectConfig.aiProvider,
						model: ai.modelId,
						briefPlans: aiPlans.size,
						usage: aiUsage ?? {
							inputTokens: 0,
							outputTokens: 0,
							totalTokens: 0,
							calls: 0,
						},
					}
				: undefined;

		const briefs = await runStage(timedProgress, "briefs", () =>
			this.writeBriefs(
				activeIds,
				classification,
				branch,
				context,
				jev.candidates,
				astAnalyses,
				astImpact,
				aiPlans,
				business,
				patch,
				briefSelections,
				generalPlan,
			),
		);
		const manifestBusiness: ManifestBusiness = {
			source: business.source,
			model: business.source === "ai" ? ai?.modelId : undefined,
			...summarizeBusiness(business),
		};
		await runStage(timedProgress, "manifest", () =>
			this.writeManifest(
				classification,
				activeIds,
				activeIds,
				jev,
				manifestAst,
				manifestAi,
				manifestBusiness,
				briefSelections,
			),
		);
		messages.push(
			...discoveryMessages(activeIds, classification, ctx.work.briefsDir),
			...budgetMessage(classification, config, business),
			...changedScopeMessage(classification),
			...overlapMessage(classification),
			...jevSummary(jev),
		);
		if (astAnalyses) {
			messages.push(
				`AST: ${astAnalyses.size} arquivo(s) analisado(s), ` +
					`${astImpact?.affectedFiles.length ?? 0} impactado(s).`,
			);
		} else {
			messages.push("AST: desabilitado ou sem grammar compatível.");
		}

		if (context) {
			messages.push("Contexto da PR resumido e injetado nos briefs.");
		} else {
			messages.push(
				"Sem contexto da PR (rode `bun run houndsman context` antes, se houver PR).",
			);
		}
		messages.push(...requirementsMessage(this.requirements));
		const businessSummary = summarizeBusiness(business);
		messages.push(
			businessResult.reused
				? `Intenção da PR reutilizada do commit ${shortSha(classification.headSha ?? "")} (${businessSummary.flows} fluxo(s), ${businessSummary.invariants} invariante(s)).`
				: business.source === "ai"
					? `Intenção da PR reconstruída pela IA: ${businessSummary.flows} fluxo(s), ${businessSummary.invariants} invariante(s).`
					: `Intenção da PR determinística (${businessSummary.flows} fluxo(s)) — enriquecida no passo de intenção (${displayPath(ctx.work.businessPaths.brief)}).`,
		);
		if (aiPlans.size > 0) {
			messages.push(
				`IA: plano de revisão em ${aiPlans.size} brief(s) (sugestão, não substitui regras).`,
			);
		}
		if (briefs.generalSliced) {
			const { selected, skim, total, chunks } = briefs.generalSliced;
			messages.push(
				chunks
					? `General: ${chunks} grupo(s) — ${selected} arquivo(s) com patch + ${skim} no índice (de ${total}); a revisão entre grupos segue os fluxos no código.`
					: `General: recorte por fluxo — ${selected} arquivo(s) com patch + ${skim} no índice (de ${total}); os demais devem ser registrados em \`skipped\`.`,
			);
			if (generalPlan?.lean) {
				messages.push(
					`PR muito grande (${generalPlan.changedLines} linhas): patch e leitura concentrados no código mais crítico; testes, docs e traduções ficam no índice.`,
				);
			}
		}
		if (ai && ((aiUsage?.calls ?? 0) > 0 || ai.recorder.attempts > 0)) {
			const usage = ai.recorder.total;
			const failures = ai.recorder.failures.length;
			const recoveries = ai.recorder.recoveries;
			const notes = [
				failures > 0
					? `${failures} falha(s): ${summarizeFailures(ai.recorder.failures)}`
					: "",
				recoveries > 0
					? `${recoveries} resposta(s) recuperada(s) do texto (JSON truncado/prosa)`
					: "",
			].filter((note) => note !== "");
			messages.push(
				notes.length > 0
					? `IA: ${usage.calls}/${ai.recorder.attempts} chamada(s) ok, ${usage.totalTokens} token(s), ${notes.join(", ")}.`
					: `IA: ${usage.calls} chamada(s), ${usage.totalTokens} token(s).`,
			);
			messages.push(...missingPlansMessage(ai.recorder.failures, aiPlans));
			ai.recorder.write(ctx.storage, ctx.review.id);
		} else {
			ctx.storage.deleteArtifact(ctx.review.id, "ai-usage.json");
		}

		// Duração por etapa (inclui as que rodaram em paralelo) para comparar runs.
		ctx.storage.writeArtifact(ctx.review.id, {
			name: "prepare-report.json",
			kind: "prepare",
			content: renderPrepareReport({
				startedAt,
				durationMs: Date.now() - startedMs,
				stages: timings,
				ai: ai?.recorder.summary,
			}),
		});

		messages.push(
			`\nPróximo passo: despachar os sub-agentes (um por brief em ${displayPath(ctx.work.briefsDir)}/).`,
			"Quando os findings estiverem gravados: bun run houndsman --finalize",
		);

		return {
			messages,
			activeIds,
			briefsDir: ctx.work.briefsDir,
			reviewId: ctx.review.id,
		};
	}

	/**
	 * Schema do output: relativo à raiz da review quando a camada existe; no
	 * worktree sem camada, cai para o asset embarcado (caminho absoluto legível).
	 */
	private outputFormatPathFor(): string {
		if (existsSync(join(this.ctx.root, OUTPUT_FORMAT_PATH)))
			return OUTPUT_FORMAT_PATH;
		return this.ctx.review.worktreePath
			? assetPath(OUTPUT_FORMAT_FILE)
			: OUTPUT_FORMAT_PATH;
	}

	/** Grava o manifesto da run (delegado ao `ManifestWriter`). */
	private writeManifest(
		classification: RunClassification,
		activeIds: string[],
		pending: string[],
		jev: JevCandidatesFile,
		ast?: ManifestAst,
		ai?: ManifestAi,
		business?: ManifestBusiness,
		selections?: ReadonlyMap<string, BriefSelection>,
	): void {
		new ManifestWriter(
			this.ctx.storage,
			this.ctx.review,
			this.ctx.work,
			new ProjectConfig(this.config),
			this.opts,
		).write(
			classification,
			activeIds,
			pending,
			jev,
			ast,
			ai,
			business,
			undefined,
			selections,
		);
	}

	private writeBriefs(
		activeIds: string[],
		classification: RunClassification,
		branch: string,
		context: ContextSummary | null,
		candidates: JevCandidate[],
		astAnalyses?: ReadonlyMap<string, AstAnalysis>,
		astImpact?: AstImpact,
		aiPlans?: ReadonlyMap<string, BriefPlan>,
		business?: BusinessSummary,
		patch?: ReadonlyMap<string, string>,
		selections?: ReadonlyMap<string, BriefSelection>,
		generalPlan?: GeneralPlan | null,
	): {
		generalSliced?: {
			selected: number;
			skim: number;
			total: number;
			chunks?: number;
		};
	} {
		const { config } = this;
		const maxFilesPerBrief = briefFileLimit(config, classification.churn);
		const renderer = new BriefRenderer();
		const summary: {
			generalSliced?: {
				selected: number;
				skim: number;
				total: number;
				chunks?: number;
			};
		} = {};
		for (const id of activeIds) {
			const def = findWatchdog(config, id);
			if (!def) continue;
			const selection =
				selections?.get(id) ??
				selectBriefFiles(
					id,
					classification,
					business,
					maxFilesPerBrief,
					config.priorities,
				);
			const { selected, overflow, sliced } = selection;
			const skim = skimFiles(selection, classification, astAnalyses);
			if (id === GENERAL_WATCHDOG_ID && generalPlan?.chunked) {
				this.writeChunkBriefs({
					def,
					plan: generalPlan,
					classification,
					branch,
					context,
					candidates,
					astAnalyses,
					astImpact,
					business,
					patch,
					renderer,
				});
				summary.generalSliced = {
					selected: selected.length,
					skim: skim.length,
					total: (classification.watchdogs[id] ?? []).length,
					chunks: generalPlan.chunks.length,
				};
				continue;
			}
			if (sliced) {
				summary.generalSliced = {
					selected: selected.length,
					skim: skim.length,
					total: (classification.watchdogs[id] ?? []).length,
				};
			}
			this.writeOneBrief({
				id,
				def,
				files: selected,
				skim,
				overflow,
				selection,
				classification,
				branch,
				context,
				candidates,
				astAnalyses,
				astImpact,
				aiPlan: aiPlans?.get(id),
				business,
				patch,
				renderer,
			});
		}
		return summary;
	}

	/** Renderiza e grava um brief (staging + storage) para um watchdog/grupo. */
	private writeOneBrief(args: {
		id: string;
		def: WatchdogDefinition;
		files: string[];
		skim: WatchdogSkimFile[];
		overflow: string[];
		selection: Pick<BriefSelection, "selected" | "sliced" | "skim">;
		classification: RunClassification;
		branch: string;
		context: ContextSummary | null;
		candidates: readonly JevCandidate[];
		astAnalyses?: ReadonlyMap<string, AstAnalysis>;
		astImpact?: AstImpact;
		aiPlan?: BriefPlan;
		business?: BusinessSummary;
		patch?: ReadonlyMap<string, string>;
		renderer: BriefRenderer;
		chunk?: WatchdogChunkInfo;
		/** Deletados a listar (default: os da classificação). */
		deleted?: readonly string[];
	}): void {
		const { ctx } = this;
		const work = ctx.work;
		const isGeneral = args.def.id === GENERAL_WATCHDOG_ID;
		const assigned =
			(isGeneral ? this.lenses?.boundary : this.lenses?.byWatchdog.get(args.id)) ??
			[];
		const lensFiles = [...new Set(assigned.flatMap(({ files }) => files))];
		const isFlow = isGeneral || assigned.length > 0;
		const astFiles: AstFileBrief[] = args.files.flatMap((file) => {
			const analysis = args.astAnalyses?.get(file);
			if (!analysis?.delta) return [];
			return [
				{
					file,
					delta: analysis.delta,
					importers: args.astImpact?.importers[file],
				},
			];
		});
		// Micro-alterações iguais: 1 representante + outliers em vez de N diffs.
		const propagation = detectPropagation(
			[...args.files, ...args.overflow],
			args.patch,
			args.classification.churn,
		);
		// Contratos alterados com importadores fora do diff (possível lacuna).
		const propagationGaps = detectPropagationGaps(
			args.files,
			args.astAnalyses,
			args.astImpact,
			new Set(Object.keys(args.classification.files)),
		);
		const docs = new DocDiscoverer(this.config).discoverForBrief(
			[...args.files, ...args.overflow],
			args.def.contextFiles,
		);
		const brief = args.renderer.render(new Watchdog(args.def), {
			watchdogId: args.id,
			files: args.files,
			statuses: args.classification.files,
			churn: args.classification.churn,
			overflow: args.overflow,
			skim: args.skim,
			chunk: args.chunk,
			deleted: args.deleted ?? args.classification.deleted,
			branch: args.branch,
			outputPath: work.findingFile(args.id),
			outputFormatPath: this.outputFormatPathFor(),
			worktree: ctx.review.worktreePath,
			docs: docs.onDemand,
			primaryDocs: docs.primary,
			context: args.context,
			candidates: args.candidates.filter((item) => item.watchdogId === args.id),
			ast: astFiles,
			aiPlan: args.aiPlan,
			business: args.business,
			businessSummaryPath: args.business ? work.businessPaths.summary : undefined,
			propagation,
			propagationGaps,
			// Todos os watchdogs recebem o diff: sem ele o subagente relê o arquivo
			// inteiro só para enxergar as linhas alteradas. O `general` vê mais.
			snippets: briefSnippets(args.id, args.selection, args.patch, lensFiles),
			flow: isFlow
				? buildFlowContext({
						files: isGeneral ? args.files : lensFiles,
						analyses: args.astAnalyses,
						impact: args.astImpact,
						readFile: ctx.files.cachedReader(),
						maxChars: isGeneral ? undefined : LENS_FLOW_CHARS,
					})
				: undefined,
			contracts: this.contracts.filter(
				({ file }) =>
					(isGeneral && args.files.includes(file)) ||
					assigned.some(
						({ lens, files }) =>
							CONTRACT_LENSES.has(lens.id) && files.includes(file),
					),
			),
			lenses: assigned,
			points: this.points,
			projectFlow: isFlow ? projectFlowOf(this.config) : undefined,
			domainLinks: args.id === GENERAL_WATCHDOG_ID ? this.lenses?.links : undefined,
			changedScope: args.classification.changedScope,
			requirements:
				args.def.id === requirementsOwner(args.classification)
					? this.requirements?.items
					: undefined,
		});
		const content = `${brief}\n`;
		work.writeBrief(args.id, content);
		// Auditoria: o brief também fica no storage (o staging é limpo no finalize).
		ctx.storage.writeArtifact(ctx.review.id, {
			name: `briefs/${args.id}.md`,
			kind: "brief",
			content,
		});
	}

	/**
	 * Briefs do `general` fatiado: um por grupo + o de reconciliação.
	 *
	 * Cada grupo revisa só os seus arquivos (com patch próprio); a revisão
	 * entre grupos segue os fluxos no código e reporta só o que os atravessa.
	 */
	private writeChunkBriefs(args: {
		def: WatchdogDefinition;
		plan: GeneralPlan;
		classification: RunClassification;
		branch: string;
		context: ContextSummary | null;
		candidates: readonly JevCandidate[];
		astAnalyses?: ReadonlyMap<string, AstAnalysis>;
		astImpact?: AstImpact;
		business?: BusinessSummary;
		patch?: ReadonlyMap<string, string>;
		renderer: BriefRenderer;
	}): void {
		const { ctx } = this;
		const work = ctx.work;
		const total = args.plan.chunks.length;
		for (const chunk of args.plan.chunks) {
			const selection: Pick<BriefSelection, "selected" | "sliced" | "skim"> = {
				selected: chunk.files,
				skim: chunk.skim,
				sliced: true,
			};
			this.writeOneBrief({
				id: chunk.id,
				def: args.def,
				files: chunk.files,
				skim: skimFiles(selection, args.classification, args.astAnalyses),
				overflow: chunk.overflow,
				selection,
				classification: args.classification,
				branch: args.branch,
				context: args.context,
				candidates: args.candidates,
				astAnalyses: args.astAnalyses,
				astImpact: args.astImpact,
				business: args.business,
				patch: args.patch,
				renderer: args.renderer,
				// Deletados são cross-grupo: ficam na reconciliação, não repetidos em N briefs.
				deleted: [],
				chunk: {
					id: chunk.id,
					index: chunk.index,
					total,
					boundary: chunk.boundary,
				},
			});
		}
		// Revisão entre grupos: segue no código o que nenhum grupo vê sozinho.
		const flowsOf = (files: readonly string[]): string[] => {
			const own = new Set(files.map((file) => file.replace(/\\/g, "/")));
			return (args.business?.flows ?? [])
				.filter((flow) =>
					(flow.files ?? []).some((file) => own.has(file.replace(/\\/g, "/"))),
				)
				.map((flow) => flow.name)
				.slice(0, 6);
		};
		const content = `${renderReconcileBrief({
			branch: args.branch,
			outputPath: work.findingFile(GENERAL_WATCHDOG_ID),
			outputFormatPath: this.outputFormatPathFor(),
			worktree: ctx.review.worktreePath,
			business: args.business ?? null,
			requirements: this.requirements?.items,
			deleted: args.classification.deleted,
			context: args.context,
			boundaries: groupBoundaries(args.plan, args.astImpact),
			chunks: args.plan.chunks.map((chunk) => ({
				id: chunk.id,
				index: chunk.index,
				files: chunk.files,
				skim: chunk.skim.length,
				reportPath: work.findingFile(chunk.id),
				flows: flowsOf(chunk.files),
			})),
		}).join("\n")}\n`;
		work.writeChunks({
			...args.plan,
			crossing: groupsMayCross({
				plan: args.plan,
				impact: args.astImpact,
				flows: args.plan.chunks.flatMap((chunk) => flowsOf(chunk.files)),
				deleted: args.classification.deleted.length,
			}),
		});
		work.writeBrief(GENERAL_WATCHDOG_ID, content);
		ctx.storage.writeArtifact(ctx.review.id, {
			name: `briefs/${GENERAL_WATCHDOG_ID}.md`,
			kind: "brief",
			content,
		});
	}

	/** Lentes da PR: sinais do diff, mais o Jev onde nenhum sinal apareceu. */
	private async resolveLenses(
		classification: RunClassification,
		patch: ReadonlyMap<string, string>,
		analyses?: ReadonlyMap<string, AstAnalysis>,
		impact?: AstImpact,
	): Promise<ReviewLenses> {
		const { ctx, config, opts } = this;
		const files = Object.keys(classification.files).filter(
			(file) => classification.files[file]?.status !== "deleted",
		);
		const diffOf = (file: string): string => patch.get(file) ?? "";
		this.contracts = buildContractContext({
			files,
			changedFiles: new Set(Object.keys(classification.files)),
			analyses,
			diffOf,
			search: (names) => ctx.git.searchWords(opts.head, names, SOURCE_PATHSPECS),
		});
		const evidence = buildLensEvidence({
			files,
			diffOf,
			analyses,
			points: this.points,
			contractFiles: new Set(
				this.contracts.flatMap(({ file, uses }) =>
					uses.length > 0 ? [file] : [],
				),
			),
		});
		const watchdogs = Object.fromEntries(
			Object.entries(classification.watchdogs).flatMap(([id, owned]) => {
				const def = findWatchdog(config, id);
				if (!def || id === GENERAL_WATCHDOG_ID) return [];
				return [[id, { files: owned, about: def.name, lenses: def.lenses }]];
			}),
		);
		const lenses = mergeLenses(config.lenses);
		const client = new JevClient();
		const scores =
			!opts.noJev && client.isConfigured()
				? await scoreLenses({
						client,
						evidence,
						lenses,
						concurrency: resolveJevConcurrency(config),
					})
				: undefined;
		const plan = planLenses({
			evidence,
			watchdogs,
			lenses,
			scores,
			impact,
			hasDeleted: classification.deleted.length > 0,
		});
		ctx.storage.writeArtifact(ctx.review.id, {
			name: "lenses.json",
			kind: "classification",
			content: `${JSON.stringify({ ...serializeLensPlan(plan), points: this.points }, null, 2)}\n`,
		});
		return plan;
	}

	/**
	 * Resolve os candidatos Jev (Passo 1.5). Sempre grava `candidates.json`.
	 * Falha-aberto: sem chave / erro / `--no-jev` → artefato `available:false`.
	 */
	private async resolveCandidates(
		classification: ClassificationResult,
		diff: DiffSource,
	): Promise<JevCandidatesFile> {
		const { ctx, config, opts } = this;
		const ai = this.deps.ai;
		const save = (data: JevCandidatesFile): JevCandidatesFile => {
			ctx.storage.writeArtifact(ctx.review.id, {
				name: "candidates.json",
				kind: "candidates",
				content: serializeCandidates(data),
			});
			return data;
		};

		// Pré-análise por IA (opcional) tem precedência sobre o Jev.
		if (ai && !opts.noAi) {
			const analyzer = new AiPreAnalyzer(ai);
			if (analyzer.enabled) {
				// Uma chamada por watchdog, concorrência limitada (antes era serial e
				// dominava o prepare em PRs com muitos domínios).
				const entries = Object.entries(classification.watchdogs).filter(
					([id]) => id !== GENERAL_WATCHDOG_ID,
				);
				const perWatchdog = await mapPool(
					entries,
					ai.projectConfig.aiConcurrency,
					async ([id, files]) => {
						const def = findWatchdog(config, id);
						if (!def) return [];
						const inputs = files.slice(0, 5).flatMap((file) => {
							// Só o trecho alterado: candidato fora do diff vira ruído de código
							// pré-existente no brief do watchdog.
							const snippet = diff.byFile.get(file);
							return snippet ? [{ file, snippet }] : [];
						});
						return analyzer.analyze({
							watchdogId: id,
							name: def.name,
							rules: def.rules,
							files: inputs,
							facts: def.facts,
						});
					},
				);
				return save({
					available: true,
					model: ai.modelId,
					threshold: JevCandidatesStore.THRESHOLD,
					analyzedFiles: Object.values(classification.watchdogs).flat().length,
					candidates: perWatchdog.flat(),
				});
			}
		}

		if (opts.noJev) {
			return save(JevCandidatesStore.unavailable("desativado (--no-jev)"));
		}

		const client = new JevClient();
		if (!client.isConfigured()) {
			return save(
				JevCandidatesStore.unavailable(
					`${ENV_NAMES.typeSafeApiKey} não configurada`,
				),
			);
		}

		try {
			const detector = new JevDetector(
				client,
				config.watchdogs as Record<string, WatchdogMeta>,
				ctx.root,
			);
			const result = await detector.detect(classification, opts.base, opts.head, {
				diff,
				concurrency: resolveJevConcurrency(config),
			});
			return save({
				available: true,
				model: result.model,
				threshold: JevCandidatesStore.THRESHOLD,
				analyzedFiles: result.analyzedFiles,
				candidates: result.candidates,
				skipped: result.skipped.length > 0 ? result.skipped : undefined,
			});
		} catch (error) {
			return save(
				JevCandidatesStore.unavailable(
					error instanceof Error ? error.message : String(error),
				),
			);
		}
	}

	/**
	 * Classificação fallback por IA (opcional): atribui arquivos não classificados
	 * a watchdogs conhecidos. Fail-open — falha mantém `unclassified`.
	 */
	private async applyAiClassification(
		classification: RunClassification,
	): Promise<void> {
		const { config, opts } = this;
		const ai = this.deps.ai;
		if (!ai || opts.noAi || classification.unclassified.length === 0) return;
		const classifier = new AiClassifier(ai);
		if (!classifier.enabled) return;
		const watchdogs = config.watchdogIds.flatMap((id) => {
			const def = config.watchdogs[id];
			return def ? [{ id, name: def.name, scope: def.scope }] : [];
		});
		const assignments = await classifier.classify(
			classification.unclassified,
			watchdogs,
		);
		if (assignments.size === 0) return;
		for (const [file, id] of assignments) {
			const list = classification.watchdogs[id] ?? [];
			if (!list.includes(file)) list.push(file);
			classification.watchdogs[id] = list;
			classification.stats[id] = list.length;
		}
		classification.unclassified = classification.unclassified.filter(
			(file) => !assignments.has(file),
		);
	}

	/**
	 * Resumo do contexto da PR: usa o do subagente ou, na ausência, a IA
	 * (`AiContextSummarizer`). Grava o artefato e o staging.
	 */
	private async resolveContextSummary(): Promise<ContextSummary | null> {
		const { ctx, opts } = this;
		const ai = this.deps.ai;
		const existing = ctx.work.readContextSummary() ?? this.artifacts.contextSummary();
		if (existing) return existing;
		if (!ai || opts.noAi) return null;
		const raw = ctx.work.readContextRaw();
		if (!raw) return null;
		const summary = await new AiContextSummarizer(ai).summarize(raw);
		if (!summary) return null;
		ctx.work.writeContextSummary(summary);
		ctx.storage.writeArtifact(ctx.review.id, {
			name: "context-summary.json",
			kind: "context-summary",
			content: `${JSON.stringify(summary, null, 2)}\n`,
		});
		return summary;
	}

	/**
	 * Pontos técnicos estruturais: IA quando disponível e, sempre, um fallback
	 * determinístico a partir da classificação/AST. Persistido para auditoria —
	 * o `finalize` apenas o consome.
	 */
	private async resolveTechnicalSummary(input: {
		branch: string;
		classification: RunClassification;
		context: ContextSummary | null;
		ast?: ReadonlyMap<string, AstAnalysis>;
		impact?: AstImpact;
		domains: readonly string[];
	}): Promise<TechnicalSummary> {
		const { ctx, opts } = this;
		const ai = this.deps.ai;
		const fallback = buildTechnicalSummary({
			classification: input.classification,
			ast: input.ast,
			impact: input.impact,
			headSha: input.classification.headSha,
		});
		const summary =
			ai && !opts.noAi
				? ((await new AiTechnicalSummarizer(ai).summarize({
						branch: input.branch,
						context: input.context,
						classification: input.classification,
						ast: input.ast,
						impact: input.impact,
						headSha: input.classification.headSha,
						domains: input.domains,
					})) ?? fallback)
				: fallback;
		ctx.storage.writeArtifact(ctx.review.id, {
			name: TECHNICAL_SUMMARY_FILE,
			kind: "technical",
			content: `${JSON.stringify(summary, null, 2)}\n`,
		});
		return summary;
	}

	/**
	 * Documento de requisitos da PR: candidatos sempre; leitura só com IA.
	 *
	 * Lê os arquivos no commit revisado, não no disco. A leitura do mesmo commit com
	 * os mesmos candidatos é reaproveitada entre variantes.
	 */
	private async resolveRequirements(
		summary: ContextSummary | null,
		headSha: string,
	): Promise<RequirementsFile> {
		const { ctx, config, opts } = this;
		const ai = this.deps.ai;
		const enabled = new ProjectConfig(config).aiFeatures.requirements;
		const context: RequirementContext = {
			...requirementContextOf(
				ctx.work.readContextRaw() ??
					ctx.storage.readArtifact(ctx.review.id, "context.json")?.content ??
					null,
			),
			branch: ctx.review.branch,
			summary:
				[summary?.objective, summary?.motivation].filter(Boolean).join(" ") ||
				undefined,
		};
		const changedFiles = enabled ? ctx.git.changedFiles(opts.base, opts.head) : [];
		const candidates = enabled
			? findRequirementCandidates({
					changedFiles,
					repoFiles: ctx.git.listFilesAt(headSha),
					context,
					folders: config.requirementPaths,
				})
			: [];
		const sourceKey = requirementsKey(headSha, candidates);
		const file: RequirementsFile = {
			version: 1,
			// Vazio até a leitura dar certo: falha não vira "sem requisitos" no cache.
			sourceKey: "",
			candidates,
			documents: [],
			items: [],
		};
		if (candidates.length > 0 && ai && !opts.noAi) {
			const cached = opts.refreshIntent
				? null
				: this.findCachedRequirements(sourceKey);
			const reading =
				cached ??
				(await new AiRequirementsReader(ai).read({
					context,
					changedFiles,
					candidates,
					readFile: (path) => ctx.git.readFileAt(headSha, path),
				}));
			if (reading) {
				file.documents = reading.documents;
				file.items = reading.items;
				if (reading.truncated?.length) file.truncated = reading.truncated;
				file.sourceKey = sourceKey;
			}
		}
		ctx.storage.writeArtifact(ctx.review.id, {
			name: REQUIREMENTS_FILE,
			kind: "requirements",
			content: `${JSON.stringify(file, null, 2)}\n`,
		});
		return file;
	}

	/** Leitura já feita para o mesmo commit e os mesmos candidatos. */
	private findCachedRequirements(sourceKey: string): RequirementsFile | null {
		const { ctx } = this;
		for (const candidate of ctx.storage.listReviews(ctx.review.repoKey)) {
			if (candidate.branch !== ctx.review.branch) continue;
			const file = parseRequirementsFile(
				ctx.storage.readArtifact(candidate.id, REQUIREMENTS_FILE)?.content,
			);
			if (file?.sourceKey === sourceKey) return file;
		}
		return null;
	}

	/**
	 * Modelo de intenção (Passo 1.4): determinístico sempre, IA quando disponível.
	 * O brief do passo fica no staging para a skill (subagente) ou o `hunt` (maki).
	 *
	 * O modelo é congelado por `(repo, branch, headSha)`: variantes da mesma PR
	 * reutilizam o mesmo intent (salvo `--refresh-intent`), removendo uma fonte
	 * grande de variação do alvo de revisão.
	 */
	private async resolveBusinessSummary(
		input: BusinessInput,
	): Promise<{ summary: BusinessSummary; reused: boolean }> {
		const { ctx, config, opts } = this;
		const ai = this.deps.ai;
		const fallback = buildBusinessSummary(input);
		const cached = this.findCachedBusinessSummary(input);
		const summary =
			cached ??
			(ai && !opts.noAi
				? ((await new AiBusinessSummarizer(ai).summarize(input)) ?? fallback)
				: fallback);

		ctx.work.writeBusinessSummary(summary);
		ctx.storage.writeArtifact(ctx.review.id, {
			name: BUSINESS_SUMMARY_FILE,
			kind: "business",
			content: `${JSON.stringify(summary, null, 2)}\n`,
		});

		const files = Object.entries(input.classification.files)
			.map(([path, file]) => {
				const analysis = input.ast?.get(path);
				const symbols = analysis?.delta
					? [
							...analysis.delta.addedSymbols,
							...analysis.delta.modifiedSymbols,
						].map((symbol) => symbol.name)
					: [];
				return {
					path,
					status: file.status,
					ranges: input.changedScope?.[path]?.ranges,
					symbols: [...new Set(symbols)].slice(0, 8),
				};
			})
			.sort(
				(a, b) =>
					(input.classification.churn[b.path]?.additions ?? 0) +
					(input.classification.churn[b.path]?.deletions ?? 0) -
					((input.classification.churn[a.path]?.additions ?? 0) +
						(input.classification.churn[a.path]?.deletions ?? 0)),
			);

		const docs = discoverDocs(Object.keys(input.classification.files), config);
		const brief = buildBusinessBrief({
			projectName: config.projectName,
			branch: ctx.review.branch,
			headSha: input.headSha,
			outputPath: ctx.work.businessPaths.summary,
			business: summary,
			files,
			docs,
			// Fatos globais: o modelo de intenção não pode contradizer o projeto.
			facts: new ProjectConfig(config).facts,
			requirements: input.requirements,
			requirementCandidates:
				// Ninguém leu os candidatos no prepare: quem fizer a intenção lê.
				this.requirements?.sourceKey === ""
					? this.requirements.candidates
					: undefined,
			context: input.context,
		});
		ctx.work.writeBusinessBrief(brief.trimEnd());
		ctx.storage.writeArtifact(ctx.review.id, {
			name: BUSINESS_BRIEF_FILE,
			kind: "business-brief",
			content: `${brief.trimEnd()}\n`,
		});

		return { summary, reused: cached !== null };
	}

	/**
	 * Modelo de intenção já congelado para o mesmo commit (outra variante/run).
	 *
	 * Exige `headSha` explícito no artefato e a mesma configuração de regras:
	 * um intent de outro commit ou de outra config não vale como cache.
	 */
	private findCachedBusinessSummary(input: BusinessInput): BusinessSummary | null {
		const { ctx, opts } = this;
		if (opts.refreshIntent || opts.noAi || !input.headSha) return null;
		const configHash = configHashOf(this.config);
		const scope = Object.keys(input.classification.files);
		let best: BusinessSummary | null = null;
		let bestScore = Number.NEGATIVE_INFINITY;
		for (const candidate of ctx.storage.listReviews(ctx.review.repoKey)) {
			if (candidate.branch !== ctx.review.branch) continue;
			const artifact = ctx.storage.readArtifact(
				candidate.id,
				BUSINESS_SUMMARY_FILE,
			);
			if (!artifact) continue;
			try {
				const raw = JSON.parse(artifact.content) as Record<string, unknown>;
				if (raw.headSha !== input.headSha) continue;
				// O fallback determinístico é reconstruído a cada run e não conta
				// como intent congelado (senão vira `reviewer` no parse).
				if (raw.source === "deterministic") continue;
				const manifest = ctx.storage.readArtifact(candidate.id, "manifest.json");
				if (!manifest) continue;
				const parsedManifest = JSON.parse(manifest.content) as {
					metadata?: { configHash?: unknown };
				};
				if (parsedManifest.metadata?.configHash !== configHash) continue;
				// Intenção montada com outros requisitos não vale para esta run.
				const source = parseRequirementsFile(
					ctx.storage.readArtifact(candidate.id, REQUIREMENTS_FILE)?.content,
				);
				if (requirementsText(source) !== requirementsText(this.requirements)) {
					continue;
				}
				const summary = parseBusinessSummary(raw, "reviewer", input.headSha);
				if (
					!summary ||
					summary.source === "deterministic" ||
					isDegenerateBusinessSummary(summary)
				) {
					continue;
				}
				const score = businessScore(summary, scope);
				if (score > bestScore) {
					best = summary;
					bestScore = score;
				}
			} catch {
				// Artefato corrompido não invalida o cache de outros candidatos.
			}
		}
		return best;
	}

	/**
	 * Hipóteses de lógica/domínio (opt-in por IA) — candidatos que o revisor
	 * `general` confirma ou refuta. Nunca viram achado sozinhos.
	 */
	private async appendBusinessCandidates(
		jev: JevCandidatesFile,
		business: BusinessSummary,
		input: BusinessInput,
	): Promise<void> {
		const { ctx, opts } = this;
		const ai = this.deps.ai;
		if (!ai || opts.noAi) return;
		const analyzer = new AiBusinessAnalyzer(ai);
		if (!analyzer.enabled) return;
		// As hipóteses existem para cobrir o que o brief do `general` não alcança.
		// Em PR pequena o diff inteiro já está no brief; a chamada extra não agrega.
		if (!shouldSliceGeneral(input.classification)) return;
		const candidates = await analyzer.analyze({ business, payload: input });
		if (candidates.length === 0) return;
		jev.candidates.push(...candidates);
		jev.available = true;
		jev.model = jev.model ?? ai.modelId;
		jev.reason = undefined;
		jev.analyzedFiles = Math.max(
			jev.analyzedFiles ?? 0,
			Object.keys(input.classification.files).length,
		);
		ctx.storage.writeArtifact(ctx.review.id, {
			name: "candidates.json",
			kind: "candidates",
			content: serializeCandidates(jev),
		});
	}

	/**
	 * Planos de revisão por watchdog (uma chamada por brief, concorrência
	 * limitada). Sem IA/chave/feature, devolve mapa vazio e o brief fica igual.
	 */
	private async buildAiPlans(
		activeIds: string[],
		classification: RunClassification,
		context: ContextSummary | null,
		astAnalyses: ReadonlyMap<string, AstAnalysis> | undefined,
		astImpact: AstImpact | undefined,
		business?: BusinessSummary,
		patch?: ReadonlyMap<string, string>,
		selections?: ReadonlyMap<string, BriefSelection>,
	): Promise<{ plans: Map<string, BriefPlan>; inputHashes: Record<string, string> }> {
		const { config, opts } = this;
		const ai = this.deps.ai;
		const plans = new Map<string, BriefPlan>();
		if (!ai || opts.noAi || opts.noAiBriefs) return { plans, inputHashes: {} };
		const enricher = new AiBriefEnricher(ai);
		if (!enricher.enabled) return { plans, inputHashes: {} };

		const discoverer = new DocDiscoverer(config);
		const maxFilesPerBrief = briefFileLimit(config, classification.churn);
		const inputs = [];
		for (const id of activeIds) {
			const def = findWatchdog(config, id);
			if (!def) continue;
			// Plano de IA é por brief: o `general` fatiado gera N briefs e o custo
			// não se paga (cada grupo já recebe o modelo de intenção).
			if (selections?.get(id)?.chunks?.length) continue;
			const selection =
				selections?.get(id) ??
				selectBriefFiles(
					id,
					classification,
					business,
					maxFilesPerBrief,
					config.priorities,
				);
			const { selected, overflow } = selection;
			const docs = discoverer.discoverForBrief(
				[...selected, ...overflow],
				def.contextFiles,
			);
			const astFiles: AstFileBrief[] = selected.flatMap((file) => {
				const analysis = astAnalyses?.get(file);
				if (!analysis?.delta) return [];
				return [
					{
						file,
						delta: analysis.delta,
						importers: astImpact?.importers[file],
					},
				];
			});
			inputs.push({
				watchdogId: id,
				name: def.name,
				description: def.description,
				scope: def.scope,
				rules: def.rules,
				files: selected,
				churn: classification.churn,
				context,
				ast: astFiles,
				docs: [...docs.primary, ...docs.onDemand],
				business,
				snippets: briefSnippets(id, selection, patch),
			});
		}
		const instructions = briefInstructions();
		const project = new ProjectConfig(config);
		const inputHashes: Record<string, string> = Object.fromEntries(
			inputs
				.map(
					(input) =>
						[
							input.watchdogId,
							hashKey(
								stableStringify({
									instructions,
									prompt: briefPrompt(input),
									// O modelo pode ter override por watchdog; ele faz parte
									// do prompt efetivo e precisa invalidar só aquele plano.
									model: project.aiModelFor(input.watchdogId),
								}),
							),
						] as const,
				)
				.sort(([left], [right]) => left.localeCompare(right)),
		);
		const cached = this.findCachedAiPlans(
			inputs,
			inputHashes,
			classification.headSha,
		);
		for (const [id, plan] of cached) plans.set(id, plan);
		const missing = inputs.filter((input) => !plans.has(input.watchdogId));
		if (missing.length > 0) {
			const generated = await enricher.enrichAll(missing);
			for (const [id, plan] of generated) plans.set(id, plan);
		}
		const sorted = new Map(
			[...plans.entries()].sort(([left], [right]) => left.localeCompare(right)),
		);
		return { plans: sorted, inputHashes };
	}

	/**
	 * Planos de brief já gerados para o mesmo commit/config/modelo.
	 *
	 * Cada plano só é reutilizado quando o hash da entrada (brief/regras/modelo
	 * de intenção/trechos) bate — mudança de arquivo ou prompt regenera aquele
	 * watchdog, sem invalidar os demais. `--refresh-ai-plans` ignora o cache.
	 */
	private findCachedAiPlans(
		inputs: readonly BriefPromptInput[],
		inputHashes: Readonly<Record<string, string>>,
		headSha: string | undefined,
	): Map<string, BriefPlan> {
		const { ctx, opts } = this;
		const cached = new Map<string, BriefPlan>();
		if (opts.refreshAiPlans || !headSha) return cached;
		const configHash = configHashOf(this.config);
		const paramsHash = aiParamsHashOf(this.config);
		const pending = new Set(inputs.map((input) => input.watchdogId));
		for (const candidate of ctx.storage.listReviews(ctx.review.repoKey)) {
			if (pending.size === 0) break;
			const manifestArtifact = ctx.storage.readArtifact(
				candidate.id,
				"manifest.json",
			);
			if (!manifestArtifact) continue;
			try {
				const manifest = JSON.parse(manifestArtifact.content) as {
					headSha?: unknown;
					metadata?: {
						coreVersion?: unknown;
						configHash?: unknown;
						aiParamsHash?: unknown;
					};
				};
				if (manifest.headSha !== headSha) continue;
				const metadata = manifest.metadata;
				if (
					metadata?.coreVersion !== CORE_VERSION ||
					metadata?.configHash !== configHash ||
					metadata?.aiParamsHash !== paramsHash
				) {
					continue;
				}
				const artifact = ctx.storage.readArtifact(candidate.id, "ai-briefs.json");
				if (!artifact) continue;
				const parsed = JSON.parse(artifact.content) as {
					coreVersion?: unknown;
					plans?: Record<string, unknown>;
					inputHashes?: Record<string, unknown>;
				};
				if (
					typeof parsed.coreVersion === "string" &&
					parsed.coreVersion !== CORE_VERSION
				) {
					continue;
				}
				const hashes = parsed.inputHashes ?? {};
				const plans = parsed.plans ?? {};
				for (const id of [...pending]) {
					if (hashes[id] !== inputHashes[id]) continue;
					const raw = plans[id];
					if (!raw || typeof raw !== "object") continue;
					const result = BriefPlanSchema.safeParse(raw);
					if (!result.success) continue;
					cached.set(id, result.data);
					pending.delete(id);
				}
			} catch {
				// Artefato corrompido não invalida o cache de outros candidatos.
			}
		}
		return cached;
	}
}
