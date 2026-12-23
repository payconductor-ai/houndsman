/**
 * Localiza e lê o documento de requisitos da PR via IA.
 *
 * Duas chamadas curtas: escolher entre os candidatos e extrair os itens. Fail-open:
 * sem IA, sem documento ou com resposta inválida, a revisão segue sem requisitos.
 */

import {
	groundRequirements,
	outlineOf,
	type RawRequirement,
	type RequirementCandidate,
	type RequirementContext,
	type RequirementItem,
} from "../../requirements";
import type { AiClient } from "../ai-client";
import {
	extractInstructions,
	extractPrompt,
	locateInstructions,
	locatePrompt,
	type NumberedDocument,
} from "../prompts/requirements";
import {
	type RequirementDocuments,
	RequirementDocumentsSchema,
	type RequirementItems,
	RequirementItemsSchema,
} from "../schemas";

const MAX_DOCUMENTS = 3;

/** Teto de leitura somado: uns 15 mil tokens, frações de centavo por revisão. */
const MAX_TOTAL_CHARS = 60_000;

export type RequirementsReading = {
	documents: string[];
	items: RequirementItem[];
	truncated: string[];
};

/** Numera as linhas até o teto; `complete` diz se coube inteiro. */
function numbered(content: string, room: number): { text: string; complete: boolean } {
	const lines = content.split(/\r?\n/);
	const kept: string[] = [];
	let used = 0;
	for (const [index, line] of lines.entries()) {
		const text = `${index + 1}: ${line}`;
		if (used + text.length > room) return { text: kept.join("\n"), complete: false };
		used += text.length + 1;
		kept.push(text);
	}
	return { text: kept.join("\n"), complete: true };
}

/** Localiza e extrai os requisitos da PR. */
export class AiRequirementsReader {
	constructor(private readonly client: AiClient) {}

	/** `true` quando a feature está ligada e há IA disponível. */
	get enabled(): boolean {
		return this.client.available && this.client.features.requirements;
	}

	/** `null` quando a IA falhou (não guardar); lista vazia quando nada serve. */
	async read(input: {
		context: RequirementContext;
		changedFiles: readonly string[];
		candidates: readonly RequirementCandidate[];
		readFile: (file: string) => string | null;
	}): Promise<RequirementsReading | null> {
		if (!this.enabled) return null;
		const contents = new Map<string, string>();
		for (const { file } of input.candidates) {
			const content = input.readFile(file);
			if (content?.trim()) contents.set(file, content);
		}
		const empty: RequirementsReading = { documents: [], items: [], truncated: [] };
		const candidates = input.candidates
			.filter(({ file }) => contents.has(file))
			.map((candidate, index) => ({
				id: `d${index + 1}`,
				...candidate,
				...outlineOf(contents.get(candidate.file) ?? ""),
			}));
		if (candidates.length === 0) return empty;

		const located = await this.client.generateObject<RequirementDocuments>(
			"requirements:locate",
			{
				instructions: locateInstructions(),
				prompt: locatePrompt({
					context: input.context,
					changedFiles: input.changedFiles,
					candidates,
				}),
				outputSchema: RequirementDocumentsSchema,
				maxOutputTokens: 600,
			},
		);
		if (!located.ok) return null;

		const documents: NumberedDocument[] = [];
		const truncated: string[] = [];
		let room = MAX_TOTAL_CHARS;
		for (const id of new Set(located.output.documents)) {
			const candidate = candidates.find((item) => item.id === id);
			if (!candidate || documents.length >= MAX_DOCUMENTS) continue;
			const { text, complete } = numbered(contents.get(candidate.file) ?? "", room);
			if (!complete) truncated.push(candidate.file);
			if (!text) continue;
			room -= text.length;
			documents.push({ id, file: candidate.file, text });
		}
		if (documents.length === 0) return empty;

		const extracted = await this.client.generateObject<RequirementItems>(
			"requirements:extract",
			{
				instructions: extractInstructions(),
				prompt: extractPrompt({
					context: input.context,
					changedFiles: input.changedFiles,
					documents,
				}),
				outputSchema: RequirementItemsSchema,
				maxOutputTokens: 5_000,
			},
		);
		if (!extracted.ok) return null;
		const fileOf = new Map(documents.map(({ id, file }) => [id, file]));
		const raw = extracted.output.items.flatMap((item): RawRequirement[] => {
			const doc = fileOf.get(item.doc);
			return doc && item.kind ? [{ ...item, doc, kind: item.kind }] : [];
		});
		return {
			documents: documents.map(({ file }) => file),
			items: groundRequirements(raw, contents),
			truncated,
		};
	}
}
