/**
 * Estabilidade de um conjunto de repetições (funções puras).
 *
 * A/B de duas runs responde "o que mudou", mas não diz o que se repete. Aqui
 * N runs da mesma branch/variante viram clusters por identidade estável
 * (arquivo + regra): presente em X/N, núcleo estável, churn, flip de severidade
 * e famílias cross-file com locais.
 */

import type { ReviewSnapshot } from "./compare";
import { normalizeFindingPath, occurrenceKey, ruleIdentityKey } from "./finding-identity";
import { type RunDivergence, runDivergences } from "./run-metadata";
import { SEVERITY_ORDER, type Severity } from "./types";

/** Ocorrência de um cluster em uma run. */
export type StabilityOccurrence = {
	slug: string;
	label: string;
	variant?: string;
	line?: number;
	severity: Severity;
	message: string;
};

/** Achado clusterizado entre as repetições. */
export type StabilityCluster = {
	key: string;
	rule: string;
	ruleId?: string;
	file: string;
	severity: Severity;
	message: string;
	occurrences: StabilityOccurrence[];
	presentIn: number;
	total: number;
	stable: boolean;
	churn: boolean;
	severityFlip: boolean;
};

/** Família (mesma regra/causa) com achados em vários arquivos. */
export type StabilityFamily = {
	key: string;
	rule: string;
	ruleId?: string;
	severity: Severity;
	files: string[];
	locations: string[];
	clusters: StabilityCluster[];
	presentInMin: number;
	presentInMax: number;
	severityFlip: boolean;
};

/** Resumo comparável de N runs da mesma branch/variante. */
export type StabilityReport = {
	branch: string;
	totalRuns: number;
	runs: {
		slug: string;
		label: string;
		variant?: string;
		headSha?: string;
		model?: string;
		findings: number;
	}[];
	clusters: StabilityCluster[];
	stableCore: StabilityCluster[];
	churn: StabilityCluster[];
	severityFlips: StabilityCluster[];
	families: StabilityFamily[];
	comparability: { comparable: boolean; divergences: RunDivergence[] };
};

function ruleKeyOf(finding: { rule: string; ruleId?: string }): string {
	const ruleId = finding.ruleId?.trim().toLowerCase();
	if (ruleId) return `#${ruleId}`;
	return ruleIdentityKey(finding.rule) || finding.rule.trim().toLowerCase();
}

/**
 * Agrupa os findings das N runs em clusters de presença.
 *
 * A identidade é arquivo + regra estável (`ruleId` ou texto normalizado): a
 * linha nunca identifica o achado; ela aparece só como localização da ocorrência.
 */
export function buildStability(
	branch: string,
	runs: readonly ReviewSnapshot[],
): StabilityReport {
	const total = runs.length;
	const clusters = new Map<string, StabilityCluster>();
	for (const run of runs) {
		for (const finding of run.findings) {
			const key = occurrenceKey(finding);
			let cluster = clusters.get(key);
			if (!cluster) {
				cluster = {
					key,
					rule: finding.rule,
					ruleId: finding.ruleId,
					file: normalizeFindingPath(finding.file),
					severity: finding.severity,
					message: finding.message,
					occurrences: [],
					presentIn: 0,
					total,
					stable: false,
					churn: false,
					severityFlip: false,
				};
				clusters.set(key, cluster);
			}
			cluster.occurrences.push({
				slug: run.slug,
				label: run.label,
				variant: run.variant,
				line: finding.line,
				severity: finding.severity,
				message: finding.message,
			});
			if (
				SEVERITY_ORDER.indexOf(finding.severity) <
				SEVERITY_ORDER.indexOf(cluster.severity)
			) {
				cluster.severity = finding.severity;
			}
		}
	}

	const result: StabilityCluster[] = [...clusters.values()].map((cluster) => {
		const presentRuns = new Set(cluster.occurrences.map((item) => item.slug));
		const presentIn = presentRuns.size;
		const severities = new Set(cluster.occurrences.map((item) => item.severity));
		return {
			...cluster,
			presentIn,
			total,
			stable: total > 0 && presentIn === total,
			churn: presentIn > 0 && presentIn < total,
			severityFlip: severities.size > 1,
		};
	});
	result.sort(
		(left, right) =>
			SEVERITY_ORDER.indexOf(left.severity) -
				SEVERITY_ORDER.indexOf(right.severity) ||
			left.file.localeCompare(right.file) ||
			left.rule.localeCompare(right.rule),
	);

	const familyMap = new Map<string, StabilityFamily>();
	for (const cluster of result) {
		const key = ruleKeyOf(cluster);
		let family = familyMap.get(key);
		if (!family) {
			family = {
				key,
				rule: cluster.rule,
				ruleId: cluster.ruleId,
				severity: cluster.severity,
				files: [],
				locations: [],
				clusters: [],
				presentInMin: cluster.presentIn,
				presentInMax: cluster.presentIn,
				severityFlip: false,
			};
			familyMap.set(key, family);
		}
		family.clusters.push(cluster);
		if (!family.files.includes(cluster.file)) family.files.push(cluster.file);
		for (const occurrence of cluster.occurrences) {
			const line = occurrence.line !== undefined ? `:${occurrence.line}` : "";
			const location = `${cluster.file}${line}`;
			if (!family.locations.includes(location)) family.locations.push(location);
		}
		family.presentInMin = Math.min(family.presentInMin, cluster.presentIn);
		family.presentInMax = Math.max(family.presentInMax, cluster.presentIn);
		family.severityFlip = family.severityFlip || cluster.severityFlip;
		if (
			SEVERITY_ORDER.indexOf(cluster.severity) <
			SEVERITY_ORDER.indexOf(family.severity)
		) {
			family.severity = cluster.severity;
		}
	}
	const families = [...familyMap.values()].sort(
		(left, right) =>
			right.files.length - left.files.length ||
			SEVERITY_ORDER.indexOf(left.severity) -
				SEVERITY_ORDER.indexOf(right.severity) ||
			left.key.localeCompare(right.key),
	);

	const divergences: RunDivergence[] = [];
	const seen = new Set<string>();
	for (let left = 0; left < runs.length; left++) {
		for (let right = left + 1; right < runs.length; right++) {
			const a = runs[left];
			const b = runs[right];
			if (!a || !b) continue;
			for (const divergence of runDivergences(a, b)) {
				const pair = [divergence.a ?? "", divergence.b ?? ""].sort().join("|");
				const signature = `${divergence.field}|${pair}`;
				if (seen.has(signature)) continue;
				seen.add(signature);
				divergences.push(divergence);
			}
		}
	}

	return {
		branch,
		totalRuns: total,
		runs: runs.map((run) => ({
			slug: run.slug,
			label: run.label,
			variant: run.variant,
			headSha: run.headSha,
			model: run.model,
			findings: run.findings.length,
		})),
		clusters: result,
		stableCore: result.filter((cluster) => cluster.stable),
		churn: result.filter((cluster) => cluster.churn),
		severityFlips: result.filter((cluster) => cluster.severityFlip),
		families,
		comparability: {
			comparable: divergences.length === 0,
			divergences,
		},
	};
}

function short(value: string | undefined): string {
	if (!value) return "—";
	return value.length > 16 ? `${value.slice(0, 16)}…` : value;
}

function severityFlipSuffix(cluster: StabilityCluster): string {
	if (!cluster.severityFlip) return "";
	const severities = [
		...new Set(cluster.occurrences.map((item) => item.severity)),
	].join(" ↔ ");
	return ` — ⚠️ severidade: ${severities}`;
}

/** Renderiza o relatório de estabilidade em Markdown. */
export function renderStabilityReport(report: StabilityReport): string {
	const lines: string[] = [
		`# Estabilidade — \`${report.branch}\` (${report.totalRuns} run(s))`,
		"",
		`**Runs:** ${report.runs
			.map((run) => {
				const variant = run.variant ? ` (${run.variant})` : "";
				return `\`${run.slug}\`${variant}`;
			})
			.join(" · ")}`,
		"",
		"> Presença em X/N é medida por identidade estável (arquivo + regra).",
		"> Núcleo estável = presente em todas as runs; churn = presente em parte —",
		"> confirme no código antes de tratar churn como defeito ou ruído.",
		"",
	];
	if (!report.comparability.comparable) {
		lines.push(
			"⚠️ **Runs não comparáveis** — campos divergentes entre as repetições:",
			...report.comparability.divergences.map(
				(item) =>
					`- \`${item.key}\` (${item.label}): \`${short(item.a)}\` ↔ \`${short(item.b)}\``,
			),
			"",
		);
	}
	lines.push(
		"## Resumo",
		"",
		`- **Clusters:** ${report.clusters.length}`,
		`- **Núcleo estável (${report.totalRuns}/${report.totalRuns}):** ${report.stableCore.length}`,
		`- **Churn (presente em parte):** ${report.churn.length}`,
		`- **Flip de severidade:** ${report.severityFlips.length}`,
		`- **Famílias cross-file:** ${
			report.families.filter((family) => family.files.length > 1).length
		}`,
		"",
	);

	const clusterLines = (
		items: readonly StabilityCluster[],
		withRuns: boolean,
	): string[] => {
		if (items.length === 0) return ["_Nenhum._", ""];
		return [
			...items.map((cluster) => {
				const line =
					cluster.occurrences.find((item) => item.line !== undefined)?.line ??
					undefined;
				const location = line !== undefined ? `:${line}` : "";
				const presence = withRuns
					? ` — ${cluster.presentIn}/${cluster.total} (\`${[
							...new Set(cluster.occurrences.map((item) => item.slug)),
						].join("`, `")}\`)`
					: ` — ${cluster.presentIn}/${cluster.total}`;
				return `- **${cluster.severity}** · \`${cluster.file}${location}\` — ${cluster.rule}${presence}${severityFlipSuffix(cluster)}`;
			}),
			"",
		];
	};

	lines.push(
		`## Núcleo estável (${report.stableCore.length})`,
		"",
		...clusterLines(report.stableCore, false),
		`## Churn (${report.churn.length})`,
		"",
		...clusterLines(report.churn, true),
	);
	if (report.severityFlips.length > 0) {
		lines.push(
			`## Flip de severidade (${report.severityFlips.length})`,
			"",
			...report.severityFlips.map((cluster) => {
				const severities = cluster.occurrences
					.map((item) => `${item.slug}:${item.severity}`)
					.join(", ");
				return `- \`${cluster.file}\` — ${cluster.rule}: ${severities}`;
			}),
			"",
		);
	}
	lines.push("## Famílias de achados", "");
	const multiFile = report.families.filter((family) => family.files.length > 1);
	const familyList = multiFile.length > 0 ? multiFile : report.families;
	if (familyList.length === 0) {
		lines.push("_Nenhuma._", "");
	} else {
		for (const family of familyList) {
			lines.push(
				`- **${family.severity}** · \`${family.rule}\` — ${family.clusters.length} achado(s) em ${family.files.length} arquivo(s) (presença ${family.presentInMin}–${family.presentInMax}/${report.totalRuns})${family.severityFlip ? " — ⚠️ flip de severidade" : ""}`,
			);
			lines.push(
				`  - Locais: ${family.locations.map((location) => `\`${location}\``).join(", ")}`,
			);
		}
		lines.push("");
	}
	return `${lines.join("\n").trimEnd()}\n`;
}

/** JSON estável do relatório de estabilidade. */
export function stabilityToJson(report: StabilityReport): string {
	return `${JSON.stringify(report, null, 2)}\n`;
}
