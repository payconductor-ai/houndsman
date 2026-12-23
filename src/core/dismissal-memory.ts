/**
 * Memória de descartes do repositório (funções puras).
 *
 * O mesmo falso positivo voltava em PRs empilhadas porque cada revisão começava
 * do zero. Aqui os achados já ignorados, com o motivo escrito na triagem, são
 * recuperados por semelhança e entregues ao verificador. É uma pista a conferir,
 * nunca uma supressão automática: o código pode ter mudado.
 */

import { normalizeFindingPath, overlapRatio, textTokens } from "./finding-identity";
import type { Finding } from "./report-builder";
import type { StorageProvider } from "./storage/types";
import type { DiscardReason } from "./verdicts";

/** Um achado ignorado anteriormente, com o motivo da triagem. */
export type Dismissal = {
	branch: string;
	at: string;
	file: string;
	ruleId?: string;
	message: string;
	comment: string;
	reason?: DiscardReason;
};

/** Semelhança mínima de texto para considerar o mesmo assunto. */
const MIN_OVERLAP = 0.35;

/** Descartes comentados do repositório, do mais recente ao mais antigo. */
export function collectDismissals(
	storage: StorageProvider,
	repoKey: string,
): Dismissal[] {
	const found: Dismissal[] = [];
	for (const review of storage.listReviews(repoKey)) {
		const state = storage.readFindings(review.id);
		for (const finding of Object.values(state?.findings ?? {})) {
			const comment = finding.comment?.trim();
			if (finding.decision !== "ignore" || !comment) continue;
			found.push({
				branch: review.branch,
				at: finding.updatedAt,
				file: normalizeFindingPath(finding.file),
				ruleId: finding.ruleId,
				message: finding.message,
				comment,
				reason: finding.reason,
			});
		}
	}
	return found.sort((a, b) => b.at.localeCompare(a.at));
}

/**
 * Descartes parecidos com um achado.
 *
 * Mesmo arquivo ou mesma regra aproximam, mas só a semelhança do texto decide:
 * dois defeitos distintos no mesmo arquivo não podem se contaminar.
 */
export function similarDismissals(
	finding: Finding,
	memory: readonly Dismissal[],
	limit = 3,
): Dismissal[] {
	const tokens = textTokens(finding.message);
	const file = normalizeFindingPath(finding.file);
	return memory
		.map((dismissal) => {
			const overlap = overlapRatio(tokens, textTokens(dismissal.message));
			const sameFile = dismissal.file === file ? 0.15 : 0;
			const sameRule =
				finding.ruleId && dismissal.ruleId === finding.ruleId ? 0.1 : 0;
			return { dismissal, overlap, score: overlap + sameFile + sameRule };
		})
		.filter((item) => item.score >= MIN_OVERLAP && item.overlap >= MIN_OVERLAP / 2)
		.sort((a, b) => b.score - a.score)
		.slice(0, limit)
		.map((item) => item.dismissal);
}
