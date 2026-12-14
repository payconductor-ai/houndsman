/**
 * Carry-over por âncora (engine) — achados do ciclo anterior que continuam no código.
 *
 * O review incremental preserva achados de **arquivos inalterados**
 * (`buildCarryover`). Aqui o critério é outro: o arquivo pode ter mudado, mas se
 * o trecho ancorado do achado anterior ainda existe, o defeito continua — e não
 * pode desaparecer só porque o watchdog não o re-reportou.
 *
 * Sem isso, a instabilidade dos watchdogs (28% de casamento entre duas runs da
 * mesma config) virava perda silenciosa: `--full` marcava os achados anteriores
 * como `present: false` e `execState: "done"` sem nenhuma correção ter sido
 * feita.
 */

import { locateAnchor } from "../finding-anchor";
import type { FindingsStateFile } from "../findings-state";
import type { MergedFinding } from "../report-builder";

export type AnchoredCarryoverOptions = {
	/** Arquivos deletados — o achado some junto com o arquivo. */
	deleted?: ReadonlySet<string>;
	/**
	 * Commit revisado agora. Só entram achados observados **neste** commit: numa
	 * revisão de commit novo o watchdog re-scanou os arquivos, e carregar achado
	 * antigo esconderia uma correção. É o que preserva o resultado quando a
	 * mesma variante é re-executada (`--full`) no mesmo sha.
	 */
	headSha?: string;
};

/**
 * Achados anteriores cujo trecho ancorado continua no arquivo atual.
 *
 * Só vale com âncora: sem ela não há como provar que o trecho permanece (e o
 * ciclo anterior pode ter apontado um trecho inventado). A linha é recalculada
 * para a posição atual; a âncora guarda as linhas de contexto, então um guard
 * adicionado logo acima invalida o casamento (o achado não é carregado em vão).
 */
export function carryOverAnchored(
	previous: FindingsStateFile | null,
	readFile: (file: string) => string | null,
	options: AnchoredCarryoverOptions = {},
): MergedFinding[] {
	if (!previous) return [];
	const deleted = options.deleted ?? new Set<string>();
	const carried: MergedFinding[] = [];

	for (const finding of Object.values(previous.findings)) {
		if (!finding.present) continue;
		// `ignore` é decisão explícita de não corrigir: não volta a poluir.
		if (finding.decision === "ignore") continue;
		if (deleted.has(finding.file)) continue;
		if (options.headSha && finding.foundAtSha !== options.headSha) continue;
		if (!finding.anchor) continue;

		let content: string | null = null;
		try {
			content = readFile(finding.file);
		} catch {
			content = null;
		}
		if (content === null) continue;

		const located = locateAnchor(content, finding.anchor);
		if (located.line === null) continue;

		carried.push({
			id: finding.id,
			ruleId: finding.ruleId,
			rule: finding.rule,
			severity: finding.severity,
			file: finding.file,
			line: located.line,
			message: finding.message,
			action: finding.action,
			evidence: finding.evidence,
			scenario: finding.scenario,
			impact: finding.impact,
			confidence: finding.confidence,
			basis: finding.basis,
			foundAtSha: finding.foundAtSha,
			watchdogs: [...finding.watchdogIds],
			occurrences: finding.count,
		});
	}
	return carried;
}
