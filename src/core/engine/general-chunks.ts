/**
 * Plano de grupos (chunks) do revisor `general` para PRs muito grandes.
 *
 * O recorte por fluxo resolve o custo, mas concentra tudo num brief só: acima
 * de alguns milhares de linhas o modelo perde profundidade e o índice "passar os
 * olhos" não cabe. Aqui os arquivos são particionados por **conectividade**
 * (fluxo do modelo de intenção → arestas de import entre arquivos alterados →
 * proximidade de caminho), cada grupo vira um brief e um relatório, e a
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
} from "../defaults";
import { churnOf, sortByRisk } from "../domain/budget";
import type { ChurnMap } from "../types";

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
};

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
 * A ordem de preferência é: arquivos do mesmo fluxo, depois conexões por import
 * entre arquivos alterados; o que sobra vira singleton e se agrupa na ordem de
 * caminho. Grupos acima do teto (`GENERAL_MAX_CHUNKS`) viram índice do grupo com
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

	// Union-find: cada fluxo do modelo de intenção vira uma semente de cluster.
	const parent = new Map<string, string>(owned.map((file) => [file, file]));
	const find = (file: string): string => {
		let current = file;
		const path: string[] = [];
		while (parent.get(current) !== current) {
			path.push(current);
			const next = parent.get(current);
			if (!next) break;
			current = next;
		}
		for (const visited of path) parent.set(visited, current);
		return current;
	};
	/** Mantém a **primeira** raiz: a semente do fluxo nunca perde o posto. */
	const union = (root: string, other: string): void => {
		const target = find(root);
		const source = find(other);
		if (target === source) return;
		parent.set(source, target);
	};

	const seedFiles: string[] = [];
	for (const flow of args.business?.flows ?? []) {
		const files = (flow.files ?? [])
			.map(normalizePath)
			.filter((file) => parent.has(file));
		if (files.length === 0) continue;
		for (const file of files) union(files[0], file);
		seedFiles.push(files[0]);
	}

	// Rank dos fluxos **depois** das uniões: fluxos que compartilham arquivo viram
	// um cluster só e a ordem não pode depender da raiz antiga.
	const seedRanks = new Map<string, number>();
	for (const seed of seedFiles) {
		const root = find(seed);
		if (!seedRanks.has(root)) seedRanks.set(root, seedRanks.size);
	}

	const edges = changedImportEdges(args.files, args.importers);
	const inFlowCluster = (file: string): boolean => seedRanks.has(find(file));
	const weight = (file: string): number =>
		churnOf(original.get(file) ?? file, args.churn);

	// Arquivos fora de fluxo: entram no cluster vizinho com mais arestas; o que
	// não tem vizinho alterado fica sozinho e depois é agrupado por caminho.
	const orphans = owned
		.filter((file) => !inFlowCluster(file))
		.sort((a, b) => weight(b) - weight(a) || a.localeCompare(b));
	for (const file of orphans) {
		const votes = new Map<string, number>();
		for (const neighbor of edges.get(file) ?? []) {
			if (!inFlowCluster(neighbor)) continue;
			const root = find(neighbor);
			votes.set(root, (votes.get(root) ?? 0) + 1);
		}
		let best: { root: string; count: number } | null = null;
		for (const [root, count] of votes) {
			if (!best || count > best.count) best = { root, count };
			else if (count === best.count) {
				const rankOf = (value: string) => seedRanks.get(value) ?? Infinity;
				if (rankOf(root) < rankOf(best.root)) best = { root, count };
			}
		}
		if (best) union(best.root, file);
	}

	// Agrupa por raiz e ordena por rank de fluxo, depois pelo primeiro caminho.
	const groups = new Map<string, string[]>();
	for (const file of owned) {
		const root = find(file);
		const list = groups.get(root);
		if (list) list.push(file);
		else groups.set(root, [file]);
	}
	const byRisk = new Map(
		sortByRisk(
			owned.map((file) => original.get(file) ?? file),
			args.churn,
			args.priorities,
		).map((file, index) => [normalizePath(file), index]),
	);
	const clusterKeys = [...groups.keys()].sort((a, b) => {
		const rankA = seedRanks.get(a) ?? Infinity;
		const rankB = seedRanks.get(b) ?? Infinity;
		if (rankA !== rankB) return rankA - rankB;
		const firstA = groups.get(a)?.[0] ?? "";
		const firstB = groups.get(b)?.[0] ?? "";
		return firstA.localeCompare(firstB);
	});

	// Empacota respeitando orçamento de linhas e de arquivos por grupo.
	type Draft = { files: string[]; lines: number };
	const drafts: Draft[] = [];
	let current: Draft = { files: [], lines: 0 };
	const close = (): void => {
		if (current.files.length > 0) drafts.push(current);
		current = { files: [], lines: 0 };
	};
	for (const key of clusterKeys) {
		const members = [...(groups.get(key) ?? [])].sort(
			(a, b) =>
				(byRisk.get(a) ?? Number.MAX_SAFE_INTEGER) -
					(byRisk.get(b) ?? Number.MAX_SAFE_INTEGER) || a.localeCompare(b),
		);
		for (const file of members) {
			const cost = weight(file);
			const full =
				current.files.length >= GENERAL_CHUNK_MAX_FILES ||
				(current.files.length > 0 &&
					current.lines + cost > GENERAL_CHUNK_MAX_LINES);
			if (full) close();
			current.files.push(file);
			current.lines += cost;
		}
	}
	close();

	const maxChunks = Math.max(1, args.maxChunks ?? GENERAL_MAX_CHUNKS);
	const kept = drafts.slice(0, maxChunks);
	const spills = drafts.slice(maxChunks).flatMap((draft) => draft.files);

	const chunks: GeneralChunk[] = kept.map((draft, index) => ({
		id: `general.${index + 1}`,
		index: index + 1,
		files: draft.files.map((file) => original.get(file) ?? file),
		skim: [],
		overflow: [],
		boundary: [],
		changedLines: draft.lines,
	}));

	// Excedente: índice do grupo com menos arquivos (round-robin), até o teto.
	for (const [position, file] of spills.entries()) {
		let target = chunks[position % chunks.length];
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
		chunked: chunks.length > 1,
		chunks,
		totalFiles: owned.length,
		changedLines,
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
