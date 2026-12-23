/**
 * Plano de grupos (chunks) do revisor `general` para PRs muito grandes.
 *
 * O recorte por fluxo resolve o custo, mas concentra tudo num brief só: acima
 * de alguns milhares de linhas o modelo perde profundidade e o índice "passar os
 * olhos" não cabe. Aqui os arquivos são particionados por **conectividade**
 * (fluxo do modelo de intenção e imports entre arquivos alterados), cada grupo vira um brief e um relatório, e a
 * reconciliação final lê só os digests.
 *
 * Tudo é determinístico (ordem estável, sem embeddings) para que `compare`,
 * `golden` e as runs A/B continuem comparáveis.
 */

import type { BusinessSummary } from "../business-summary";
import type { HoundsmanPriority } from "../config";
import {
	GENERAL_CHUNK_MAX_FILES,
	GENERAL_CHUNK_MAX_LINES,
	GENERAL_CHUNK_MIN_LINES,
	GENERAL_FLOW_MAX_FILES,
	GENERAL_MAX_CHUNKS,
	GENERAL_SKIM_MAX_FILES,
	HUGE_PR_LINES,
	HUGE_PR_MAX_CHUNKS,
} from "../defaults";
import { churnOf, riskOf } from "../domain/budget";
import type { ChurnMap } from "../types";
import { groupByAffinity, TEST_FILE } from "./chunk-affinity";

/** Um grupo de revisão do `general`. */
export type GeneralChunk = {
	/** Id do brief/relatório (`general.1`, `general.2`…). */
	id: string;
	/** Posição 1-based (usada nos textos do brief). */
	index: number;
	/** Arquivos com patch completo no brief. */
	files: string[];
	/** Índice do grupo (sem patch) — precisa ser declarado na cobertura. */
	skim: string[];
	/** Excedente do grupo: nem patch nem índice. */
	overflow: string[];
	/** Arquivos de outros grupos citados por imports (contexto read-only). */
	boundary: string[];
	/** Linhas alteradas dos arquivos com patch. */
	changedLines: number;
};

/** Plano de grupos do `general` (`chunked: false` mantém o brief único). */
export type GeneralPlan = {
	chunked: boolean;
	chunks: GeneralChunk[];
	totalFiles: number;
	changedLines: number;
	/** `false` quando nada liga um grupo a outro: a revisão entre grupos não roda. */
	crossing?: boolean;
	/** PR muito grande: o patch ficou só com o código mais crítico. */
	lean?: boolean;
};

/** Caminhos em que um defeito custa dinheiro, dado ou acesso. */
const CRITICAL_PATH =
	/payment|charge|withdraw|transfer|refund|balance|ledger|invoice|auth(?!or)|permission|session|token|webhook|queue|worker|job|migration|transaction|repositor/i;

/** Bônus de um caminho crítico, em linhas de churn (as `priorities` do projeto somam). */
const CRITICAL_BONUS = 200;

/** Mudança que raramente esconde defeito: em PR muito grande não ocupa patch. */
const LOW_VALUE =
	/\.(?:mdx?|snap|lock|svg|css|scss)$|(?:^|\/)(?:locales?|i18n|translations?|__snapshots__|generated|docs)\/|(?:^|\/)[^/]*lock\.(?:json|ya?ml)$/i;

function isLowValue(file: string): boolean {
	return TEST_FILE.test(file) || LOW_VALUE.test(file);
}

/** PR acima do tamanho em que o teto de custo para de crescer junto. */
export function isHugeChange(churn: ChurnMap | undefined): boolean {
	const files = Object.keys(churn ?? {});
	return files.reduce((sum, file) => sum + churnOf(file, churn), 0) > HUGE_PR_LINES;
}

/** Arestas direcionadas de import (arquivo → importados), já resolvidas. */
export type ImportEdges = ReadonlyMap<string, ReadonlySet<string>>;

/** Normaliza o caminho para comparar entre brief, manifesto e relatório. */
function normalizePath(value: string): string {
	return value.replace(/\\/g, "/").replace(/^\.\//, "");
}

/**
 * `true` quando um brief único não dá conta: muitas linhas para ler com patch ou
 * arquivos demais para caber no índice.
 */
export function shouldChunkGeneral(
	files: readonly string[],
	churn: ChurnMap | undefined,
): boolean {
	const lines = files.reduce((sum, file) => sum + churnOf(file, churn), 0);
	return (
		lines > Math.max(GENERAL_CHUNK_MIN_LINES, GENERAL_CHUNK_MAX_LINES) ||
		files.length > GENERAL_SKIM_MAX_FILES + GENERAL_FLOW_MAX_FILES
	);
}

/** Constrói as arestas de import entre os arquivos alterados. */
export function changedImportEdges(
	files: readonly string[],
	importers: Readonly<Record<string, readonly string[]>> | undefined,
): ImportEdges {
	const own = new Set(files.map(normalizePath));
	const edges = new Map<string, Set<string>>();
	for (const [imported, dependents] of Object.entries(importers ?? {})) {
		const target = normalizePath(imported);
		if (!own.has(target)) continue;
		for (const dependent of dependents) {
			const from = normalizePath(dependent);
			if (!own.has(from) || from === target) continue;
			if (!edges.has(from)) edges.set(from, new Set());
			edges.get(from)?.add(target);
			if (!edges.has(target)) edges.set(target, new Set());
			edges.get(target)?.add(from);
		}
	}
	return edges;
}

/**
 * Particiona os arquivos do `general` em grupos determinísticos.
 *
 * Arquivos do mesmo fluxo e ligados por import ficam juntos; quando não cabem, a
 * separação cai na ligação mais fraca (`groupByAffinity`). Grupos acima do teto (`GENERAL_MAX_CHUNKS`) viram índice do grupo com
 * menos arquivos, para a cobertura não sumir.
 */
export function planGeneralChunks(args: {
	files: readonly string[];
	churn?: ChurnMap;
	business?: BusinessSummary | null;
	priorities?: readonly HoundsmanPriority[];
	importers?: Readonly<Record<string, readonly string[]>>;
	maxChunks?: number;
}): GeneralPlan {
	const original = new Map<string, string>();
	for (const file of args.files) original.set(normalizePath(file), file);
	const owned = [...original.keys()];
	const changedLines = owned.reduce(
		(sum, file) => sum + churnOf(original.get(file) ?? file, args.churn),
		0,
	);
	const empty: GeneralPlan = {
		chunked: false,
		chunks: [],
		totalFiles: owned.length,
		changedLines,
	};
	if (owned.length === 0) return empty;
	if (!shouldChunkGeneral(args.files, args.churn)) return empty;

	const edges = changedImportEdges(args.files, args.importers);
	const flows = (args.business?.flows ?? []).map((flow) =>
		(flow.files ?? []).map(normalizePath).filter((file) => original.has(file)),
	);
	// Arquivos de fluxo primeiro, na ordem dos fluxos; o resto por risco.
	const flowRank = new Map<string, number>();
	for (const [rank, files] of flows.entries()) {
		for (const file of files) if (!flowRank.has(file)) flowRank.set(file, rank);
	}
	// Decide sobre os arquivos deste revisor: um domínio exclusivo não encolhe o plano.
	const wanted = changedLines > HUGE_PR_LINES;
	const code = wanted ? owned.filter((file) => !isLowValue(file)) : owned;
	const lean = wanted && code.length > 0;
	const patchable = lean ? code : owned;
	const risk = new Map(
		owned.map((file) => [
			file,
			riskOf(original.get(file) ?? file, args.churn, args.priorities) +
				(lean && CRITICAL_PATH.test(file) ? CRITICAL_BONUS : 0),
		]),
	);
	const byRisk = [...patchable].sort(
		(a, b) => (risk.get(b) ?? 0) - (risk.get(a) ?? 0) || a.localeCompare(b),
	);
	const rankOf = (file: string): number => flowRank.get(file) ?? flows.length;

	const maxChunks = Math.max(
		1,
		args.maxChunks ?? (lean ? HUGE_PR_MAX_CHUNKS : GENERAL_MAX_CHUNKS),
	);
	const drafts = groupByAffinity({
		files: byRisk.sort((left, right) => rankOf(left) - rankOf(right)),
		flows,
		importers: new Map(
			Object.entries(args.importers ?? {}).map(([file, importers]) => [
				normalizePath(file),
				importers.map(normalizePath),
			]),
		),
		linesOf: (file) => churnOf(original.get(file) ?? file, args.churn),
		maxFiles: GENERAL_CHUNK_MAX_FILES,
		maxLines: GENERAL_CHUNK_MAX_LINES,
		maxGroups: maxChunks,
	});

	const kept = drafts.slice(0, maxChunks);
	const spills = [
		...drafts.slice(maxChunks).flatMap((draft) => draft.files),
		...(lean ? owned.filter(isLowValue) : []),
	];

	const chunks: GeneralChunk[] = kept.map((draft, index) => ({
		id: `general.${index + 1}`,
		index: index + 1,
		files: draft.files.map((file) => original.get(file) ?? file),
		skim: [],
		overflow: [],
		boundary: [],
		changedLines: draft.lines,
	}));

	// Excedente: índice do grupo a que mais se liga (o teste vai com o código que ele
	// cobre); sem ligação, round-robin. Sempre até o teto.
	const home = new Map(
		chunks.flatMap((chunk) =>
			chunk.files.map((file) => [normalizePath(file), chunk] as const),
		),
	);
	const nearest = (file: string): GeneralChunk | undefined => {
		const votes = new Map<GeneralChunk, number>();
		for (const neighbor of edges.get(file) ?? []) {
			const chunk = home.get(neighbor);
			if (chunk) votes.set(chunk, (votes.get(chunk) ?? 0) + 1);
		}
		return [...votes].sort((a, b) => b[1] - a[1] || a[0].index - b[0].index)[0]?.[0];
	};
	for (const [position, file] of spills.entries()) {
		let target = nearest(file) ?? chunks[position % chunks.length];
		if (!target) break;
		if (target.skim.length >= GENERAL_SKIM_MAX_FILES) {
			target = [...chunks].sort(
				(a, b) => a.skim.length - b.skim.length || a.index - b.index,
			)[0] as GeneralChunk;
		}
		if (target.skim.length >= GENERAL_SKIM_MAX_FILES) target.overflow.push(file);
		else target.skim.push(file);
	}

	// Contexto de fronteira: vizinhos de import que vivem em outro grupo.
	const chunkOf = new Map<string, number>();
	for (const chunk of chunks) {
		for (const file of chunk.files) chunkOf.set(normalizePath(file), chunk.index);
		for (const file of chunk.skim) chunkOf.set(normalizePath(file), chunk.index);
	}
	for (const chunk of chunks) {
		const boundary = new Set<string>();
		for (const file of chunk.files) {
			for (const neighbor of edges.get(normalizePath(file)) ?? []) {
				const owner = chunkOf.get(neighbor);
				if (owner === undefined || owner === chunk.index) continue;
				boundary.add(original.get(neighbor) ?? neighbor);
			}
		}
		chunk.boundary = [...boundary].sort().slice(0, 8);
	}

	return {
		chunked: chunks.length > 1 || lean,
		chunks,
		totalFiles: owned.length,
		changedLines,
		...(lean ? { lean } : {}),
	};
}

/** Briefs/relatórios de um plano (para o runner e a cobertura). */
export function chunkIds(plan: GeneralPlan): string[] {
	return plan.chunks.map((chunk) => chunk.id);
}

/** Arquivos cobertos por um plano (patch + índice), sem repetição. */
export function chunkCoveredFiles(plan: GeneralPlan): string[] {
	const seen = new Set<string>();
	const files: string[] = [];
	for (const chunk of plan.chunks) {
		for (const file of [...chunk.files, ...chunk.skim]) {
			if (seen.has(file)) continue;
			seen.add(file);
			files.push(file);
		}
	}
	return files;
}
