/**
 * Descobre documentação relevante para um conjunto de arquivos alterados
 * (biblioteca). Entrypoint: `cli/review.ts`.
 *
 * Os mapeamentos (`docMappings`) e os docs sempre incluídos vivem no projeto
 * (`project/doc-mappings.ts`) e chegam via `HoundsmanConfig`.
 */

import type { HoundsmanConfig } from "./config";
import { ProjectConfig } from "./project-config";

/** Teto de docs do domínio a ler antes do código: mais que isso, ninguém lê. */
const MAX_PRIMARY_DOCS = 3;

/** Docs de um brief, separados pelo que o revisor deve abrir primeiro. */
export type BriefDocs = {
	/** Ler antes do código. */
	primary: string[];
	/** Só se precisar. */
	onDemand: string[];
};

/** Descobre documentação relevante para um conjunto de arquivos alterados. */
export class DocDiscoverer {
	private readonly alwaysInclude: readonly string[];
	private readonly mappings: readonly (readonly [RegExp, readonly string[]])[];

	constructor(config: HoundsmanConfig) {
		const project = new ProjectConfig(config);
		this.alwaysInclude = project.alwaysIncludeDocs;
		this.mappings = project.docMappings;
	}

	discover(filePaths: readonly string[]): string[] {
		const docs = new Set<string>(this.alwaysInclude);

		for (const filePath of filePaths) {
			const normalized = filePath.trim().toLowerCase();
			if (!normalized) continue;

			for (const [pattern, docPaths] of this.mappings) {
				if (!pattern.test(normalized)) continue;
				for (const docPath of docPaths) docs.add(docPath);
			}
		}

		return [...docs].sort();
	}

	/**
	 * Docs de **um** brief: só os dos arquivos dele e os `contextFiles` do watchdog.
	 * A lista da PR inteira, igual para todos, deixava o revisor sem saber qual abrir.
	 *
	 * Primeiro vêm os declarados pelo watchdog, depois os que cobrem mais arquivos. Um doc
	 * sempre incluído só entra em `primary` se o watchdog também o declarar.
	 */
	discoverForBrief(
		filePaths: readonly string[],
		contextFiles: readonly string[],
	): BriefDocs {
		const declared = new Set(contextFiles);
		const matches = new Map<string, number>();
		for (const filePath of new Set(filePaths)) {
			const always = new Set(this.alwaysInclude);
			for (const doc of this.discover([filePath])) {
				if (!always.has(doc)) matches.set(doc, (matches.get(doc) ?? 0) + 1);
			}
		}
		const ranked = [...matches]
			.sort(
				([a, countA], [b, countB]) =>
					Number(declared.has(b)) - Number(declared.has(a)) ||
					countB - countA ||
					a.localeCompare(b),
			)
			.map(([doc]) => doc);
		const primary = [
			...this.alwaysInclude.filter((doc) => declared.has(doc)),
			...ranked.slice(0, MAX_PRIMARY_DOCS),
		];
		const taken = new Set(primary);
		const onDemand = [
			...new Set([...ranked, ...contextFiles, ...this.alwaysInclude]),
		].filter((doc) => !taken.has(doc));
		return { primary, onDemand };
	}
}

/** Descobre docs relevantes com base nos paths + docs sempre incluídos. */
export function discoverDocs(filePaths: string[], config: HoundsmanConfig): string[] {
	return new DocDiscoverer(config).discover(filePaths);
}
