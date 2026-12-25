/**
 * Comando `stats` (biblioteca) — carga inicial do registro e leitura das métricas.
 */

import { preparationCostUsd } from "../ai/pricing";
import {
	buildRunRecord,
	droppedOfManifest,
	type RunRecord,
	runFindingsOf,
} from "../run-ledger";
import { defaultGhRunner, type GhRunner } from "../services/gh-client";
import {
	buildCrossTab,
	buildEvolution,
	buildFacets,
	buildOverview,
	buildVariants,
	type CostTrend,
	type CrossTab,
	type Dimension,
	type DrillFinding,
	drillDown,
	type StatsEvolution,
	type StatsFacets,
	type StatsFilter,
	type StatsOverview,
	type Tally,
	type VariantGroup,
} from "../stats";
import type { RepoIdentity, StorageProvider } from "../storage/types";

/**
 * Registra as revisões finalizadas antes de o registro existir.
 *
 * Só acrescenta e pode rodar sempre: review que já tem execução é ignorada. O
 * que não dá para reconstruir fica sem dado.
 */
export function backfillRuns(storage: StorageProvider): number {
	const runs = storage.listRuns();
	const known = new Set(runs.map((run) => run.reviewId));
	fillPreparationCost(storage, runs);
	let added = 0;
	for (const review of storage.listReviews()) {
		if (known.has(review.id)) continue;
		// Em andamento ou falha: a revisão ainda não produziu um resultado.
		if (!review.reviewedSha && !review.reviewedAt) continue;
		const state = storage.readFindings(review.id);
		if (!state) continue;
		const read = (name: string): unknown => {
			try {
				return JSON.parse(
					storage.readArtifact(review.id, name)?.content ?? "null",
				);
			} catch {
				return null;
			}
		};
		const manifest = read("manifest.json");
		const run = buildRunRecord({
			review,
			finishedAt: review.reviewedAt ?? review.updatedAt,
			sources: {
				manifest,
				huntReport: read("hunt-report.json"),
				classification: read("classification.json"),
				aiUsage: read("ai-usage.json") ?? undefined,
			},
			reconstructed: true,
		});
		storage.recordRun(run, runFindingsOf(run.id, state, droppedOfManifest(manifest)));
		added++;
	}
	return added;
}

/**
 * Completa o custo da preparação nas execuções registradas antes de ele ser medido.
 *
 * O `ai-usage.json` pertence ao último ciclo da review: só serve para a execução
 * mais recente, e só se todas as chamadas são anteriores ao fim dela.
 */
function fillPreparationCost(storage: StorageProvider, runs: readonly RunRecord[]): void {
	const latest = new Map<string, RunRecord>();
	for (const run of runs) {
		const other = latest.get(run.reviewId);
		if (!other || run.finishedAt > other.finishedAt) latest.set(run.reviewId, run);
	}
	for (const run of latest.values()) {
		if (run.preparationCostUsd !== undefined) continue;
		try {
			const usage = JSON.parse(
				storage.readArtifact(run.reviewId, "ai-usage.json")?.content ?? "null",
			) as { entries?: { at?: string }[] } | null;
			if (!usage?.entries?.length) continue;
			if (usage.entries.some((entry) => (entry.at ?? "") > run.finishedAt))
				continue;
			const usd = preparationCostUsd(usage);
			if (usd === undefined) continue;
			storage.recordRun(
				{ ...run, preparationCostUsd: usd },
				storage.listRunFindings().filter((finding) => finding.runId === run.id),
			);
		} catch {
			// Artefato ausente ou ilegível: segue sem o dado.
		}
	}
}

/** Descobre no GitHub o número das PRs do repositório atual que estão sem ele. */
export function linkPullRequests(
	storage: StorageProvider,
	repo: RepoIdentity,
	gh: GhRunner = defaultGhRunner,
): number {
	const branches = new Set(
		storage
			.listRuns(repo.key)
			.filter((run) => run.prNumber === undefined)
			.map((run) => run.branch),
	);
	let linked = 0;
	for (const branch of branches) {
		const result = gh([
			"pr",
			"list",
			"--head",
			branch,
			"--state",
			"all",
			"--json",
			"number",
			"--limit",
			"2",
		]);
		if (!result.ok) continue;
		try {
			const found = JSON.parse(result.stdout) as { number: number }[];
			// Branch reutilizada em mais de uma PR: escolher uma seria chute.
			if (found.length !== 1 || !found[0]) continue;
			linked += storage.linkRunsToPr(repo.key, branch, found[0].number);
		} catch {
			// Resposta inesperada do gh: a PR segue identificada pela branch.
		}
	}
	return linked;
}

/** Pacote servido pela API do dashboard. */
export type StatsPayload = {
	filter: StatsFilter;
	facets: StatsFacets;
	overview: StatsOverview;
	evolution: StatsEvolution;
	variants: VariantGroup[];
};

export function readStats(
	storage: StorageProvider,
	filter: StatsFilter = {},
): StatsPayload {
	const runs = storage.listRuns();
	const findings = storage.listRunFindings();
	return {
		filter,
		facets: buildFacets(runs),
		overview: buildOverview(runs, findings, filter),
		evolution: buildEvolution(runs, findings, filter),
		variants: buildVariants(runs, findings, filter),
	};
}

export function readCrossTab(
	storage: StorageProvider,
	dimensions: { row: Dimension; column: Dimension },
	filter: StatsFilter = {},
): CrossTab {
	return buildCrossTab(
		storage.listRuns(),
		storage.listRunFindings(),
		dimensions,
		filter,
	);
}

/** Achados por trás de um número. */
export function readFindingsBehind(
	storage: StorageProvider,
	where: Partial<Record<Dimension, string>>,
	filter: StatsFilter = {},
): DrillFinding[] {
	return drillDown(storage.listRuns(), storage.listRunFindings(), where, filter);
}

/** Percentual com a contagem ao lado e o aviso de amostra pequena. */
export function formatRate(tally: Tally): string {
	if (tally.rate === null) return "sem decisão";
	const decided = tally.accepted + tally.ignored;
	return (
		`${Math.round(tally.rate * 100)}% (${tally.accepted}/${decided})` +
		(tally.smallSample ? " ⚠ amostra pequena" : "")
	);
}

/** Revisão feita por agente: o houndsman só mede a preparação. */
function costCell(row: { costUsd?: number; preparationCostUsd?: number }): string {
	return row.costUsd === undefined && row.preparationCostUsd !== undefined
		? `${usd(row.preparationCostUsd, 3)} (só preparação)`
		: usd(row.costUsd, 2);
}

function usd(value: number | undefined, digits: number): string {
	return value === undefined ? "sem dado" : `$${value.toFixed(digits)}`;
}

/** `+12%` ficou mais caro que as PRs anteriores do mesmo tamanho. */
export function formatVariation(variation: number | null | undefined): string {
	if (variation === null || variation === undefined) return "—";
	const percent = Math.round(variation * 100);
	return `${percent > 0 ? "+" : ""}${percent}%`;
}

/** Custo por mil linhas e se está subindo ou descendo. */
function formatCostRate(cost: CostTrend): string {
	if (cost.perKLine === null) return "Custo por mil linhas: sem dado";
	const base = `Custo por mil linhas alteradas: $${cost.perKLine.toFixed(3)}`;
	if (cost.variation === null) {
		return `${base} (ainda sem PRs anteriores do mesmo tamanho para comparar)`;
	}
	const direction =
		cost.direction === "stable"
			? "estável"
			: cost.direction === "up"
				? "mais caro"
				: "mais barato";
	return (
		`${base} · ${direction} (${formatVariation(cost.variation)} contra PRs anteriores do mesmo tamanho, ` +
		`${cost.compared} PR(s) comparada(s)${cost.smallSample ? " ⚠ amostra pequena" : ""})`
	);
}

/** Resumo em Markdown para o terminal. */
export function renderStats(stats: StatsPayload): string {
	const { overview } = stats;
	if (overview.prs === 0) return "Nenhuma revisão finalizada no recorte.";
	const { findings } = overview;
	const variations = new Map(
		stats.evolution.cost.points.map((point) => [point.key, point.variation]),
	);
	const lines = [
		`# Métricas — ${overview.prs} PR(s), ${overview.runs} execução(ões)`,
		"",
		`Achados: ${findings.total} · aceitos ${findings.accepted} · ignorados ${findings.ignored} · pendentes ${findings.pending}`,
		`Aceitação: ${formatRate(findings)}`,
		overview.cost.value === null
			? "Custo: sem dado"
			: `Custo: $${overview.cost.value.toFixed(2)} (${overview.cost.known} de ${overview.cost.of} PRs com dado)`,
		formatCostRate(stats.evolution.cost),
		"",
		"| PR | Achados | Aceitos | Ignorados | Pendentes | Aceitação | Retirados antes | Linhas | Custo | US$/mil linhas | Variação | Versão |",
		"| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
		...overview.rows.map(
			(row) =>
				`| ${row.repo} ${row.label}${row.variantOnly ? ` (só variante ${row.variant})` : ""} | ` +
				`${row.total} | ${row.accepted} | ${row.ignored} | ${row.pending} | ${formatRate(row)} | ` +
				`${row.removed} | ${row.changedLines ?? "sem dado"} | ${costCell(row)} | ` +
				`${usd(row.costPerKLine, 3)} | ${formatVariation(variations.get(row.key))} | ${row.version ?? "sem dado"} |`,
		),
	];
	if (overview.reconstructed > 0) {
		lines.push(
			"",
			`> ${overview.reconstructed} PR(s) reconstruída(s) do banco: campos ausentes aparecem como "sem dado".`,
		);
	}
	return lines.join("\n");
}
