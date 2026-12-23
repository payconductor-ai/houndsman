/**
 * Divisão de arquivos em grupos pela força das ligações entre eles.
 *
 * O grupo nasce do arquivo mais importante ainda livre e puxa, um a um, quem mais
 * se liga ao que já está nele. Assim, o que não cabe junto é separado na ligação
 * mais fraca. Teste só ocupa o espaço que o código deixou: um teste enorme não pode
 * tirar código de verdade do patch. Determinístico: todo empate é resolvido pela ordem de entrada.
 */

/** Fluxo em comum vale mais que qualquer import isolado. */
const FLOW_WEIGHT = 2;

export const TEST_FILE =
	/(?:^|\/)(?:__tests__|tests?|e2e)\/|\.(?:test|spec)\.[cm]?[jt]sx?$/;

export type FileGroup = { files: string[]; lines: number };

export type AffinityInput = {
	/** Arquivos do mais para o menos importante. */
	files: readonly string[];
	/** Arquivos de cada fluxo do modelo de intenção. */
	flows: readonly (readonly string[])[];
	/** `arquivo → quem o importa` (inclui importadores fora da PR). */
	importers: ReadonlyMap<string, readonly string[]>;
	linesOf: (file: string) => number;
	maxFiles: number;
	maxLines: number;
	/** Acima disso o excedente perde o patch: o código é distribuído antes dos testes. */
	maxGroups: number;
};

type Fits = (group: FileGroup, files: number, lines: number) => boolean;

type Links = ReadonlyMap<string, ReadonlyMap<string, number>>;

/** Peso de cada par ligado por import. */
function importLinks(input: AffinityInput): Links {
	const own = new Set(input.files);
	const links = new Map<string, Map<string, number>>();
	const add = (from: string, to: string, weight: number): void => {
		const row = links.get(from) ?? new Map<string, number>();
		row.set(to, (row.get(to) ?? 0) + weight);
		links.set(from, row);
	};
	for (const [target, importers] of input.importers) {
		if (!own.has(target)) continue;
		// Módulo que todos importam (enums, índices) diz pouco sobre afinidade.
		const weight = 1 / Math.sqrt(importers.length);
		for (const importer of importers) {
			if (!own.has(importer) || importer === target) continue;
			add(importer, target, weight);
			add(target, importer, weight);
		}
	}
	return links;
}

/** Fluxos (por posição) de cada arquivo. */
function flowIndex(flows: AffinityInput["flows"]): Map<string, number[]> {
	const index = new Map<string, number[]>();
	for (const [position, files] of flows.entries()) {
		for (const file of new Set(files)) {
			index.set(file, [...(index.get(file) ?? []), position]);
		}
	}
	return index;
}

/** Separa os arquivos em grupos que respeitam o teto de arquivos e de linhas. */
export function groupByAffinity(input: AffinityInput): FileGroup[] {
	const links = importLinks(input);
	const flowsOf = flowIndex(input.flows);
	const fits: Fits = (group, files, lines) =>
		group.files.length + files <= input.maxFiles &&
		group.lines + lines <= input.maxLines;
	const build = (files: readonly string[]): FileGroup[] =>
		mergeSmall(grow(files, input, links, flowsOf, fits), links, flowsOf, fits);

	const code = input.files.filter((file) => !TEST_FILE.test(file));
	const tests = input.files.filter((file) => TEST_FILE.test(file));
	const groups = build([...code, ...tests]);
	if (groups.length <= input.maxGroups || code.length === 0) return groups;

	const single = (file: string): FileGroup => ({
		files: [file],
		lines: input.linesOf(file),
	});
	return mergeSmall([...build(code), ...tests.map(single)], links, flowsOf, fits);
}

/** Cresce um grupo por vez a partir do primeiro arquivo livre de `ordered`. */
function grow(
	ordered: readonly string[],
	input: AffinityInput,
	links: Links,
	flowsOf: ReadonlyMap<string, readonly number[]>,
	fits: Fits,
): FileGroup[] {
	const isTest = new Map(ordered.map((file) => [file, TEST_FILE.test(file)]));
	const free = new Set(ordered);
	const groups: FileGroup[] = [];
	for (const seed of ordered) {
		if (!free.has(seed)) continue;
		const group: FileGroup = { files: [], lines: 0 };
		const seenFlows = new Set<number>();
		const pull = new Map<string, number>();
		const attract = (file: string, weight: number): void => {
			if (free.has(file)) pull.set(file, (pull.get(file) ?? 0) + weight);
		};
		const join = (file: string): void => {
			free.delete(file);
			pull.delete(file);
			group.files.push(file);
			group.lines += input.linesOf(file);
			for (const [other, weight] of links.get(file) ?? []) attract(other, weight);
			for (const flow of flowsOf.get(file) ?? []) {
				if (seenFlows.has(flow)) continue;
				seenFlows.add(flow);
				for (const other of new Set(input.flows[flow]))
					attract(other, FLOW_WEIGHT);
			}
		};
		// A semente entra mesmo acima do teto: um arquivo enorme fica sozinho.
		join(seed);
		for (;;) {
			let best: string | null = null;
			for (const file of ordered) {
				if (best !== null && isTest.get(file) && !isTest.get(best)) break;
				const weight = pull.get(file);
				if (weight === undefined || !fits(group, 1, input.linesOf(file)))
					continue;
				if (best === null || weight > (pull.get(best) ?? 0)) best = file;
			}
			if (best === null) break;
			join(best);
		}
		groups.push(group);
	}
	return groups;
}

/** Junta grupos que cabem num só, os mais ligados antes: cada grupo é uma sessão paga. */
function mergeSmall(
	groups: FileGroup[],
	links: Links,
	flowsOf: ReadonlyMap<string, readonly number[]>,
	fits: Fits,
): FileGroup[] {
	const merged = groups.map((group) => ({ ...group, files: [...group.files] }));
	const flowSet = (group: FileGroup): Set<number> =>
		new Set(group.files.flatMap((file) => flowsOf.get(file) ?? []));
	const affinity = (a: FileGroup, b: FileGroup): number => {
		const inB = new Set(b.files);
		let total = 0;
		for (const file of a.files) {
			for (const [other, weight] of links.get(file) ?? []) {
				if (inB.has(other)) total += weight;
			}
		}
		const flows = flowSet(b);
		for (const flow of flowSet(a)) if (flows.has(flow)) total += FLOW_WEIGHT;
		return total;
	};
	// Cada grupo, do menos importante para o mais, procura o anterior mais ligado.
	for (let index = merged.length - 1; index > 0; index--) {
		const group = merged[index] as FileGroup;
		let best: FileGroup | null = null;
		let bestWeight = -1;
		for (const candidate of merged.slice(0, index)) {
			if (!fits(candidate, group.files.length, group.lines)) continue;
			const weight = affinity(candidate, group);
			if (weight > bestWeight) {
				best = candidate;
				bestWeight = weight;
			}
		}
		if (!best) continue;
		best.files.push(...group.files);
		best.lines += group.lines;
		merged.splice(index, 1);
	}
	return merged;
}
