/**
 * Pontua lentes com o Jev nos arquivos em que nenhum sinal as ligou.
 *
 * Só acrescenta: sem chave ou com falha, valem as lentes ligadas pelo diff.
 */

import { mapPool } from "../concurrency";
import { TEST_FILE } from "../engine/chunk-affinity";
import type { JevClient } from "../jev";
import type { Lens, LensEvidence } from "./lens";
import type { LensScores } from "./lens-selector";

const MAX_FILES = 24;
const MAX_STATE_CHARS = 5_000;

export async function scoreLenses(input: {
	client: Pick<JevClient, "evaluate">;
	evidence: readonly LensEvidence[];
	lenses: readonly Lens[];
	concurrency: number;
}): Promise<LensScores> {
	const jobs = input.evidence
		.filter((item) => item.added.length > 0 && !TEST_FILE.test(item.file))
		.map((item) => ({
			item,
			lenses: input.lenses.filter((lens) => lens.signal(item) <= 0),
		}))
		.filter((job) => job.lenses.length > 0)
		.sort((a, b) => b.item.added.length - a.item.added.length)
		.slice(0, MAX_FILES);
	const scored = await mapPool(jobs, input.concurrency, async ({ item, lenses }) => {
		const scores = new Map<string, number>();
		try {
			const { answers } = await input.client.evaluate({
				state: [
					`Arquivo: ${item.file}`,
					"Linhas adicionadas:",
					...item.added.map((line) => `+${line}`),
				]
					.join("\n")
					.slice(0, MAX_STATE_CHARS),
				questions: Object.fromEntries(
					lenses.map((lens) => [
						lens.id,
						{
							type: "noul" as const,
							instructions: `Esta mudança exige que um revisor investigue a pergunta: "${lens.question}"`,
						},
					]),
				),
			});
			for (const [id, answer] of Object.entries(answers)) {
				if (answer.type === "noul") scores.set(id, answer.noul);
			}
		} catch {
			// Sem pontuação para o arquivo: ficam as lentes ligadas por sinal.
		}
		return [item.file, scores] as const;
	});
	return new Map(scored);
}
