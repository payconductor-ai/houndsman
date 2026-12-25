/**
 * Lista de findings agrupada por severidade (blocking > attention > suggestion > nit).
 * Os achados que o verificador não provou ficam em uma lista à parte.
 */

import { useMemo } from "preact/hooks";
import { FindingCard } from "./FindingCard";
import { Alert, ChevronRight } from "./icons";
import { SEVERITY_LABELS, SEVERITY_ORDER } from "./utils/constants";
import type { EditorContext, Finding, Severity } from "./utils/types";

/** O verificador analisou e não provou (sessões em desacordo ou caso em aberto). */
function isInconclusive({ verification }: Finding): boolean {
	return (
		verification?.disputed === true ||
		(verification?.verdict === "incerto" && !verification.unanswered)
	);
}

export function FindingsList({
	slug,
	findings,
	editor,
	onUpdated,
}: {
	slug: string;
	findings: Finding[];
	editor: EditorContext;
	onUpdated: (finding: Finding) => void;
}) {
	const { grouped, disputed } = useMemo(() => {
		const bySeverity = new Map<Severity, Finding[]>();
		for (const severity of SEVERITY_ORDER) bySeverity.set(severity, []);
		const apart: Finding[] = [];
		for (const finding of findings) {
			// Marcado para correção, volta para a lista principal.
			if (isInconclusive(finding) && finding.decision !== "execute") {
				apart.push(finding);
			} else bySeverity.get(finding.severity)?.push(finding);
		}
		return { grouped: bySeverity, disputed: apart };
	}, [findings]);

	if (findings.length === 0) {
		return <p class="empty">Nenhum finding para os filtros.</p>;
	}

	const card = (finding: Finding) => (
		<FindingCard
			key={finding.id}
			slug={slug}
			finding={finding}
			editor={editor}
			onUpdated={onUpdated}
		/>
	);

	return (
		<>
			{SEVERITY_ORDER.map((severity) => {
				const items = grouped.get(severity) ?? [];
				if (items.length === 0) return null;
				return (
					<section class={`sev-group sev-${severity}`} key={severity}>
						<h2 class="sev-head">
							<Alert size={14} />
							{SEVERITY_LABELS[severity]}
							<span class="n">{items.length}</span>
						</h2>
						{items.map(card)}
					</section>
				);
			})}
			{disputed.length > 0 && (
				<details class="sev-group disputed" open>
					<summary class="sev-head">
						<ChevronRight size={14} class="disputed-chev" />A conferir
						<span class="n">{disputed.length}</span>
						<span class="disputed-hint">
							O verificador não conseguiu provar nem derrubar. Não contam no
							resultado, mas podem ser reais.
						</span>
					</summary>
					{disputed.map(card)}
				</details>
			)}
		</>
	);
}
