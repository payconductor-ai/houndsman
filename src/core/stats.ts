/**
 * Métricas das revisões (funções puras) — base do dashboard e do `stats`.
 *
 * A unidade é a PR, não a execução: revisar de novo ou criar uma variante não
 * pode inflar os totais. Cada PR entra uma vez, pela última execução finalizada
 * da variante principal; variantes só aparecem na comparação entre variantes.
 */

import type { RunFindingRecord, RunRecord } from "./run-ledger";
import { SEVERITY_ORDER } from "./types";

/** Abaixo disto um percentual oscila demais para sustentar conclusão. */
export const SMALL_SAMPLE = 10;

/** Recorte pedido pelo usuário. */
export type StatsFilter = {
	repo?: string;
	/** Datas ISO (inclusivas); `to` só com o dia cobre o dia inteiro. */
	from?: string;
	to?: string;
	version?: string;
	model?: string;
	/** Chave da PR (`repo#123` ou `repo@branch`). */
	pr?: string;
};

/** Contagem de decisões de um conjunto de achados. */
export type Tally = {
	total: number;
	accepted: number;
	ignored: number;
	pending: number;
	/** Aceitos ÷ decididos; `null` sem decisão nenhuma. */
	rate: number | null;
	/** Decididos de menos para o percentual ser confiável. */
	smallSample: boolean;
};

/** Contagem de um valor de uma dimensão. */
export type TallyRow = Tally & { key: string; label: string };

/** A execução que representa a PR. */
export type PrSelection = {
	key: string;
	label: string;
	repoKey: string;
	branch: string;
	prNumber?: number;
	run: RunRecord;
	/** A PR só tem variantes: a mais recente responde por ela. */
	variantOnly: boolean;
	/** Execuções da PR no recorte (inclui variantes). */
	runs: number;
};

/** Dimensões disponíveis para cruzamento. */
export const DIMENSIONS = {
	severity: "Severidade",
	decision: "Decisão",
	reason: "Motivo do descarte",
	verdict: "Veredito do verificador",
	rule: "Regra",
	watchdog: "Watchdog",
	area: "Área do código",
	pr: "PR",
	repo: "Repositório",
	version: "Versão do houndsman",
	model: "Modelo",
	by: "Quem decidiu",
} as const;

export type Dimension = keyof typeof DIMENSIONS;

export function isDimension(value: unknown): value is Dimension {
	return typeof value === "string" && Object.hasOwn(DIMENSIONS, value);
}

const DECISION_LABEL = {
	execute: "Aceito",
	ignore: "Ignorado",
	pending: "Pendente",
} as const;

const NO_DATA = "sem dado";

/** Nome curto do repositório (`org/projeto`). */
export function repoLabel(repoKey: string): string {
	return repoKey.split("/").slice(-2).join("/");
}

/** Número da PR por branch: uma execução que o conheça identifica as demais. */
function numbersByBranch(runs: readonly RunRecord[]): ReadonlyMap<string, number> {
	const numbers = new Map<string, number>();
	for (const run of runs) {
		if (run.prNumber !== undefined) {
			numbers.set(`${run.repoKey}@${run.branch}`, run.prNumber);
		}
	}
	return numbers;
}

/** Identidade da PR: repositório + número; sem número, a branch. */
function prKeyOf(run: RunRecord, numbers: ReadonlyMap<string, number>): string {
	const branchKey = `${run.repoKey}@${run.branch}`;
	const number = run.prNumber ?? numbers.get(branchKey);
	return number === undefined ? branchKey : `${run.repoKey}#${number}`;
}

function inPeriod(run: RunRecord, filter: StatsFilter): boolean {
	if (filter.from && run.finishedAt < filter.from) return false;
	if (filter.to) {
		// `2026-12-23` deve incluir o que terminou durante o dia 23.
		const end = filter.to.length === 10 ? `${filter.to}T23:59:59.999Z` : filter.to;
		if (run.finishedAt > end) return false;
	}
	return true;
}

type KeyedRun = { run: RunRecord; key: string; prNumber?: number };

/** Execuções do recorte, cada uma com a chave da sua PR. */
function keyedRuns(runs: readonly RunRecord[], filter: StatsFilter): KeyedRun[] {
	const numbers = numbersByBranch(runs);
	return runs
		.map((run) => ({
			run,
			key: prKeyOf(run, numbers),
			prNumber: run.prNumber ?? numbers.get(`${run.repoKey}@${run.branch}`),
		}))
		.filter(
			({ run, key }) =>
				(!filter.repo || run.repoKey === filter.repo) &&
				(!filter.version || (run.coreVersion ?? NO_DATA) === filter.version) &&
				(!filter.model || (run.model ?? NO_DATA) === filter.model) &&
				(!filter.pr || key === filter.pr) &&
				inPeriod(run, filter),
		);
}

function latest(runs: readonly KeyedRun[]): KeyedRun {
	return runs.reduce((best, item) =>
		item.run.finishedAt > best.run.finishedAt ? item : best,
	);
}

function groupBy<T>(items: readonly T[], keyOf: (item: T) => string): Map<string, T[]> {
	const groups = new Map<string, T[]>();
	for (const item of items) {
		const key = keyOf(item);
		const list = groups.get(key);
		if (list) list.push(item);
		else groups.set(key, [item]);
	}
	return groups;
}

function selectFrom(runs: readonly KeyedRun[]): PrSelection[] {
	return [...groupBy(runs, (item) => item.key).entries()]
		.map(([key, items]): PrSelection => {
			const main = items.filter((item) => !item.run.variant);
			const { run, prNumber } = latest(main.length > 0 ? main : items);
			return {
				key,
				label: prNumber === undefined ? run.branch : `#${prNumber} ${run.branch}`,
				repoKey: run.repoKey,
				branch: run.branch,
				prNumber,
				run,
				variantOnly: main.length === 0,
				runs: items.length,
			};
		})
		.sort((a, b) => b.run.finishedAt.localeCompare(a.run.finishedAt));
}

/** Uma execução por PR, da mais recente para a mais antiga. */
export function selectPrs(
	runs: readonly RunRecord[],
	filter: StatsFilter = {},
): PrSelection[] {
	return selectFrom(keyedRuns(runs, filter));
}

/**
 * O achado entra nas contas quando está no último relatório ou já foi decidido.
 * Pendente que sumiu do código não chegou a ser julgado.
 */
function counts(finding: RunFindingRecord): boolean {
	return (
		finding.stage === "triage" &&
		(finding.present || (finding.decision ?? "pending") !== "pending")
	);
}

/** Soma as decisões de um conjunto de achados. */
export function tallyOf(findings: readonly RunFindingRecord[]): Tally {
	const accepted = findings.filter((item) => item.decision === "execute").length;
	const ignored = findings.filter((item) => item.decision === "ignore").length;
	const decided = accepted + ignored;
	return {
		total: findings.length,
		accepted,
		ignored,
		pending: findings.length - decided,
		rate: decided === 0 ? null : accepted / decided,
		smallSample: decided < SMALL_SAMPLE,
	};
}

/** Achado com a PR a que pertence. */
export type StatsFinding = RunFindingRecord & { pr: PrSelection };

/** Valor de um achado em uma dimensão. */
export function dimensionValue(
	finding: StatsFinding,
	dimension: Dimension,
): { key: string; label: string } {
	const plain = (value: string | undefined): { key: string; label: string } => ({
		key: value ?? NO_DATA,
		label: value ?? NO_DATA,
	});
	switch (dimension) {
		case "severity":
			return plain(finding.severity);
		case "decision": {
			const decision = finding.decision ?? "pending";
			return { key: decision, label: DECISION_LABEL[decision] };
		}
		case "reason":
			return finding.decision === "ignore"
				? {
						key: finding.reason ?? NO_DATA,
						label: finding.reason ?? "sem motivo",
					}
				: { key: "não descartado", label: "não descartado" };
		case "verdict":
			return finding.verdict
				? plain(finding.verdict)
				: { key: "não verificado", label: "não verificado" };
		case "rule":
			// Emergente tem texto livre: agrupar por texto daria uma linha por achado.
			return finding.ruleId
				? plain(finding.ruleId)
				: {
						key: "emergente",
						label: "emergente (sem regra)",
					};
		case "watchdog":
			// Um só por achado: contar todos somaria o mesmo achado duas vezes.
			return plain(finding.watchdogs[0]);
		case "area":
			return plain(
				finding.file.split("/").slice(0, -1).slice(0, 3).join("/") || ".",
			);
		case "pr":
			return { key: finding.pr.key, label: finding.pr.label };
		case "repo":
			return { key: finding.pr.repoKey, label: repoLabel(finding.pr.repoKey) };
		case "version":
			return plain(finding.pr.run.coreVersion);
		case "model":
			return plain(finding.pr.run.model);
		case "by":
			return (finding.decision ?? "pending") === "pending"
				? { key: "pendente", label: "pendente" }
				: plain(finding.by);
	}
}

/** Ordena severidades pela gravidade; as demais dimensões, pelo volume. */
function sortRows(rows: TallyRow[], dimension: Dimension): TallyRow[] {
	const order = (key: string): number => {
		const index = (SEVERITY_ORDER as readonly string[]).indexOf(key);
		return index < 0 ? SEVERITY_ORDER.length : index;
	};
	return rows.sort((a, b) =>
		dimension === "severity"
			? order(a.key) - order(b.key)
			: b.total - a.total || a.label.localeCompare(b.label),
	);
}

/** Contagem por valor de uma dimensão. */
export function tallyBy(
	findings: readonly StatsFinding[],
	dimension: Dimension,
): TallyRow[] {
	const labels = new Map<string, string>();
	const groups = groupBy(findings, (finding) => {
		const value = dimensionValue(finding, dimension);
		labels.set(value.key, value.label);
		return value.key;
	});
	return sortRows(
		[...groups.entries()].map(([key, items]) => ({
			key,
			label: labels.get(key) ?? key,
			...tallyOf(items),
		})),
		dimension,
	);
}

/** Achados que contam, uma vez por PR. */
export function findingsOf(
	prs: readonly PrSelection[],
	findings: readonly RunFindingRecord[],
): { triage: StatsFinding[]; removed: StatsFinding[] } {
	const byRun = new Map(prs.map((pr) => [pr.run.id, pr]));
	const own = findings.flatMap((finding): StatsFinding[] => {
		const pr = byRun.get(finding.runId);
		return pr ? [{ ...finding, pr }] : [];
	});
	return {
		triage: own.filter(counts),
		removed: own.filter((finding) => finding.stage === "removed"),
	};
}

/** Soma parcial: o valor e quantas PRs tinham o dado. */
export type PartialSum = { value: number | null; known: number; of: number };

function partialSum(
	prs: readonly PrSelection[],
	pick: (run: RunRecord) => number | undefined,
): PartialSum {
	const values = prs
		.map((pr) => pick(pr.run))
		.filter((value): value is number => value !== undefined);
	return {
		value: values.length === 0 ? null : values.reduce((sum, item) => sum + item, 0),
		known: values.length,
		of: prs.length,
	};
}

/** Uma PR na visão geral e na evolução. */
export type PrRow = Tally & {
	key: string;
	label: string;
	repo: string;
	slug: string;
	runs: number;
	variant?: string;
	variantOnly: boolean;
	reconstructed: boolean;
	finishedAt: string;
	version?: string;
	model?: string;
	configHash?: string;
	/** Custo total; inclui a preparação quando ela foi medida. */
	costUsd?: number;
	/** Parte de `costUsd` gasta na preparação (ausente = não medida). */
	preparationCostUsd?: number;
	durationMs?: number;
	changedLines?: number;
	/** US$ por mil linhas alteradas. */
	costPerKLine?: number;
	/** Achados retirados antes da triagem. */
	removed: number;
};

/** Visão geral do recorte. */
export type StatsOverview = {
	prs: number;
	runs: number;
	reconstructed: number;
	variantOnly: number;
	findings: Tally;
	bySeverity: TallyRow[];
	byReason: TallyRow[];
	/** Retirados pelo houndsman antes da triagem, por motivo. */
	removed: { reason: string; count: number }[];
	cost: PartialSum;
	durationMs: PartialSum;
	changedLines: PartialSum;
	rows: PrRow[];
};

/** Preparação + busca + verificação; sem o custo da busca não há total. */
export function totalCostOf(run: RunRecord): number | undefined {
	return run.costUsd === undefined
		? undefined
		: run.costUsd + (run.preparationCostUsd ?? 0);
}

function costPerKLine(run: RunRecord): number | undefined {
	const cost = totalCostOf(run);
	return cost === undefined || !run.changedLines
		? undefined
		: (cost / run.changedLines) * 1_000;
}

/**
 * Faixas de tamanho. Toda revisão tem um custo fixo, então PR pequena é sempre mais
 * cara por linha: só dá para comparar custo entre PRs de tamanho parecido.
 */
const SIZE_BANDS = [
	{ label: "até 300 linhas", max: 300 },
	{ label: "301 a 1.000", max: 1_000 },
	{ label: "1.001 a 3.000", max: 3_000 },
	{ label: "acima de 3.000", max: Number.POSITIVE_INFINITY },
] as const;

function bandOf(lines: number): string {
	return (SIZE_BANDS.find((band) => lines <= band.max) ?? SIZE_BANDS[3]).label;
}

/** PRs recentes que respondem "está mais caro ou mais barato?". */
const RECENT_PRS = 5;

/** Com menos PRs anteriores na faixa, uma só fora da curva decide a comparação. */
const MIN_BASELINE_PRS = 3;

/** Variação menor que isto é ruído entre execuções. */
const STABLE_VARIATION = 0.1;

/** Uma PR com custo e tamanho conhecidos. */
export type CostPoint = {
	key: string;
	label: string;
	repo: string;
	finishedAt: string;
	version?: string;
	costUsd: number;
	changedLines: number;
	costPerKLine: number;
	band: string;
	/** Diferença contra as PRs anteriores da mesma faixa (`null` = primeira dela). */
	variation: number | null;
};

/** Custo x linhas alteradas ao longo do tempo. */
export type CostTrend = {
	/** Da mais antiga para a mais recente. */
	points: CostPoint[];
	/** US$ por mil linhas de todo o recorte. */
	perKLine: number | null;
	/** Custo das PRs recentes contra o esperado pelas anteriores do mesmo tamanho. */
	variation: number | null;
	direction: "up" | "down" | "stable" | null;
	/** PRs recentes que tinham com o que comparar. */
	compared: number;
	smallSample: boolean;
	bands: { band: string; prs: number; perKLine: number; last: number }[];
};

function buildCostTrend(rows: readonly PrRow[]): CostTrend {
	const seen = new Map<string, { cost: number; lines: number; prs: number }>();
	const compared: { actual: number; expected: number; baseline: number }[] = [];
	const points = rows.flatMap((row): CostPoint[] => {
		const { costUsd, changedLines, costPerKLine } = row;
		if (costUsd === undefined || !changedLines || costPerKLine === undefined) {
			return [];
		}
		const band = bandOf(changedLines);
		const before = seen.get(band) ?? { cost: 0, lines: 0, prs: 0 };
		const expected =
			before.cost > 0 ? (before.cost / before.lines) * changedLines : null;
		if (expected !== null) {
			compared.push({ actual: costUsd, expected, baseline: before.prs });
		}
		seen.set(band, {
			cost: before.cost + costUsd,
			lines: before.lines + changedLines,
			prs: before.prs + 1,
		});
		return [
			{
				key: row.key,
				label: row.label,
				repo: row.repo,
				finishedAt: row.finishedAt,
				version: row.version,
				costUsd,
				changedLines,
				costPerKLine,
				band,
				variation: expected === null ? null : costUsd / expected - 1,
			},
		];
	});
	const recent = compared.slice(-RECENT_PRS);
	const total = (pick: (item: (typeof recent)[number]) => number): number =>
		recent.reduce((sum, item) => sum + pick(item), 0);
	const variation =
		recent.length === 0
			? null
			: total((item) => item.actual) / total((item) => item.expected) - 1;
	const lines = points.reduce((sum, point) => sum + point.changedLines, 0);
	return {
		points,
		perKLine:
			lines === 0
				? null
				: (points.reduce((sum, point) => sum + point.costUsd, 0) / lines) * 1_000,
		variation,
		direction:
			variation === null
				? null
				: Math.abs(variation) < STABLE_VARIATION
					? "stable"
					: variation > 0
						? "up"
						: "down",
		compared: recent.length,
		smallSample:
			recent.length < RECENT_PRS ||
			recent.some((item) => item.baseline < MIN_BASELINE_PRS),
		bands: SIZE_BANDS.flatMap(({ label }) => {
			const sum = seen.get(label);
			const last = points.filter((point) => point.band === label).at(-1);
			return sum && last
				? [
						{
							band: label,
							prs: sum.prs,
							perKLine: (sum.cost / sum.lines) * 1_000,
							last: last.costPerKLine,
						},
					]
				: [];
		}),
	};
}

function rowOf(
	pr: PrSelection,
	triage: readonly StatsFinding[],
	removed: readonly StatsFinding[],
): PrRow {
	const { run } = pr;
	return {
		key: pr.key,
		label: pr.label,
		repo: repoLabel(pr.repoKey),
		slug: run.slug,
		runs: pr.runs,
		variant: run.variant,
		variantOnly: pr.variantOnly,
		reconstructed: run.reconstructed === true,
		finishedAt: run.finishedAt,
		version: run.coreVersion,
		model: run.model,
		configHash: run.configHash,
		costUsd: totalCostOf(run),
		preparationCostUsd: run.preparationCostUsd,
		durationMs: run.durationMs,
		changedLines: run.changedLines,
		costPerKLine: costPerKLine(run),
		removed: removed.filter((item) => item.runId === run.id).length,
		...tallyOf(triage.filter((item) => item.runId === run.id)),
	};
}

/** Totais, percentuais e a linha de cada PR. */
export function buildOverview(
	runs: readonly RunRecord[],
	findings: readonly RunFindingRecord[],
	filter: StatsFilter = {},
): StatsOverview {
	const prs = selectPrs(runs, filter);
	const { triage, removed } = findingsOf(prs, findings);
	const reasons = groupBy(removed, (item) => item.removedReason ?? "?");
	return {
		prs: prs.length,
		runs: prs.reduce((sum, pr) => sum + pr.runs, 0),
		reconstructed: prs.filter((pr) => pr.run.reconstructed).length,
		variantOnly: prs.filter((pr) => pr.variantOnly).length,
		findings: tallyOf(triage),
		bySeverity: tallyBy(triage, "severity"),
		byReason: tallyBy(
			triage.filter((item) => item.decision === "ignore"),
			"reason",
		),
		removed: [...reasons.entries()]
			.map(([reason, items]) => ({ reason, count: items.length }))
			.sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason)),
		cost: partialSum(prs, totalCostOf),
		durationMs: partialSum(prs, (run) => run.durationMs),
		changedLines: partialSum(prs, (run) => run.changedLines),
		rows: prs.map((pr) => rowOf(pr, triage, removed)),
	};
}

/** Uma versão do houndsman: cada PR conta uma vez dentro dela. */
export type VersionPoint = Tally & {
	version: string;
	firstAt: string;
	prs: number;
	perPr: number;
	/** US$ por mil linhas das PRs com custo e tamanho conhecidos. */
	costPerKLine: number | null;
};

/** Um ponto da linha do tempo (uma PR). */
export type TimelinePoint = PrRow & {
	/** O que mudou em relação ao ponto anterior do mesmo repositório. */
	changed: ("version" | "model" | "config")[];
};

export type StatsEvolution = {
	timeline: TimelinePoint[];
	versions: VersionPoint[];
	cost: CostTrend;
};

/** Evolução por PR (cronológica) e por versão do houndsman. */
export function buildEvolution(
	runs: readonly RunRecord[],
	findings: readonly RunFindingRecord[],
	filter: StatsFilter = {},
): StatsEvolution {
	const keyed = keyedRuns(runs, filter);
	const prs = selectFrom(keyed);
	const own = findingsOf(prs, findings);
	const previous = new Map<string, PrRow>();
	const timeline = prs
		.map((pr) => rowOf(pr, own.triage, own.removed))
		.sort((a, b) => a.finishedAt.localeCompare(b.finishedAt))
		.map((row): TimelinePoint => {
			const before = previous.get(row.repo);
			previous.set(row.repo, row);
			const differs = (a?: string, b?: string): boolean =>
				a !== undefined && b !== undefined && a !== b;
			return {
				...row,
				changed: before
					? [
							...(differs(before.version, row.version)
								? (["version"] as const)
								: []),
							...(differs(before.model, row.model)
								? (["model"] as const)
								: []),
							...(differs(before.configHash, row.configHash)
								? (["config"] as const)
								: []),
						]
					: [],
			};
		});

	// Decisão herdada de uma execução anterior não é mérito da versão nova: só
	// conta o que a execução reportou ou trouxe pela primeira vez.
	const firstRun = firstRunOf(runs, findings);
	const versions = [
		...groupBy(keyed, (item) => item.run.coreVersion ?? NO_DATA).entries(),
	]
		.map(([version, items]): VersionPoint => {
			const selected = selectFrom(items);
			const reported = findingsOf(selected, findings).triage.filter(
				(item) =>
					item.present ||
					firstRun.get(`${item.pr.run.reviewId}|${item.key}`) === item.runId,
			);
			return {
				version,
				firstAt: items.reduce(
					(first, item) =>
						item.run.finishedAt < first ? item.run.finishedAt : first,
					items[0]?.run.finishedAt ?? "",
				),
				prs: selected.length,
				perPr: selected.length === 0 ? 0 : reported.length / selected.length,
				costPerKLine: buildCostTrend(selected.map((pr) => rowOf(pr, [], [])))
					.perKLine,
				...tallyOf(reported),
			};
		})
		.sort((a, b) => a.firstAt.localeCompare(b.firstAt));
	return { timeline, versions, cost: buildCostTrend(timeline) };
}

/** Primeira execução de cada achado, por review. */
function firstRunOf(
	runs: readonly RunRecord[],
	findings: readonly RunFindingRecord[],
): ReadonlyMap<string, string> {
	const byId = new Map(runs.map((run) => [run.id, run]));
	const first = new Map<string, RunRecord>();
	for (const finding of findings) {
		const run = byId.get(finding.runId);
		if (!run) continue;
		const key = `${run.reviewId}|${finding.key}`;
		const known = first.get(key);
		if (!known || run.finishedAt < known.finishedAt) first.set(key, run);
	}
	return new Map([...first.entries()].map(([key, run]) => [key, run.id]));
}

/** Cruzamento de duas dimensões. */
export type CrossTab = {
	rows: TallyRow[];
	columns: TallyRow[];
	/** `linha → coluna → contagem` (célula ausente = zero achados). */
	cells: Record<string, Record<string, Tally>>;
	total: Tally;
};

export function buildCrossTab(
	runs: readonly RunRecord[],
	findings: readonly RunFindingRecord[],
	dimensions: { row: Dimension; column: Dimension },
	filter: StatsFilter = {},
): CrossTab {
	const { triage } = findingsOf(selectPrs(runs, filter), findings);
	const cells: CrossTab["cells"] = {};
	for (const [row, items] of groupBy(
		triage,
		(item) => dimensionValue(item, dimensions.row).key,
	)) {
		cells[row] = Object.fromEntries(
			[
				...groupBy(
					items,
					(item) => dimensionValue(item, dimensions.column).key,
				).entries(),
			].map(([column, group]) => [column, tallyOf(group)]),
		);
	}
	return {
		rows: tallyBy(triage, dimensions.row),
		columns: tallyBy(triage, dimensions.column),
		cells,
		total: tallyOf(triage),
	};
}

/** Achados por trás de um número do dashboard. */
export type DrillFinding = {
	key: string;
	pr: string;
	slug: string;
	repoKey: string;
	severity?: string;
	rule: string;
	file: string;
	line?: number;
	message?: string;
	decision: string;
	reason?: string;
	comment?: string;
	verdict?: string;
	by?: string;
};

/** Lista os achados que casam com os valores pedidos em cada dimensão. */
export function drillDown(
	runs: readonly RunRecord[],
	findings: readonly RunFindingRecord[],
	where: Partial<Record<Dimension, string>>,
	filter: StatsFilter = {},
): DrillFinding[] {
	const wanted = Object.entries(where) as [Dimension, string][];
	return findingsOf(selectPrs(runs, filter), findings)
		.triage.filter((item) =>
			wanted.every(
				([dimension, key]) => dimensionValue(item, dimension).key === key,
			),
		)
		.map((item) => ({
			key: item.key,
			pr: item.pr.label,
			slug: item.pr.run.slug,
			repoKey: item.pr.repoKey,
			severity: item.severity,
			rule: item.rule,
			file: item.file,
			line: item.line,
			message: item.message,
			decision: item.decision ?? "pending",
			reason: item.reason,
			comment: item.comment,
			verdict: item.verdict,
			by: item.by,
		}));
}

/** Variantes de uma PR, lado a lado (nunca somadas). */
export type VariantGroup = {
	key: string;
	label: string;
	repo: string;
	variants: (Tally & {
		variant: string;
		slug: string;
		finishedAt: string;
		version?: string;
		model?: string;
		costUsd?: number;
		preparationCostUsd?: number;
		sameCommit: boolean;
	})[];
};

/** PRs com mais de uma variante no recorte. */
export function buildVariants(
	runs: readonly RunRecord[],
	findings: readonly RunFindingRecord[],
	filter: StatsFilter = {},
): VariantGroup[] {
	const byRun = groupBy(findings, (item) => item.runId);
	const keyed = keyedRuns(runs, filter);
	const labels = new Map(selectFrom(keyed).map((pr) => [pr.key, pr.label]));
	return [...groupBy(keyed, (item) => item.key).entries()].flatMap(([key, items]) => {
		const variants = groupBy(items, (item) => item.run.variant ?? "");
		if (variants.size < 2) return [];
		const chosen = [...variants.values()]
			.map((group) => latest(group).run)
			.sort(
				(a, b) =>
					Number(Boolean(a.variant)) - Number(Boolean(b.variant)) ||
					a.finishedAt.localeCompare(b.finishedAt),
			);
		return [
			{
				key,
				label: labels.get(key) ?? key,
				repo: repoLabel(chosen[0]?.repoKey ?? ""),
				variants: chosen.map((run) => ({
					variant: run.variant ?? "principal",
					slug: run.slug,
					finishedAt: run.finishedAt,
					version: run.coreVersion,
					model: run.model,
					costUsd: totalCostOf(run),
					preparationCostUsd: run.preparationCostUsd,
					sameCommit: run.headSha === chosen[0]?.headSha,
					...tallyOf((byRun.get(run.id) ?? []).filter(counts)),
				})),
			},
		];
	});
}

/** Valores disponíveis para os filtros (sempre sobre todas as execuções). */
export type StatsFacets = {
	repos: { key: string; label: string }[];
	versions: string[];
	models: string[];
	prs: { key: string; label: string; repoKey: string }[];
};

export function buildFacets(runs: readonly RunRecord[]): StatsFacets {
	const unique = (values: string[]): string[] => [...new Set(values)].sort();
	return {
		repos: unique(runs.map((run) => run.repoKey)).map((key) => ({
			key,
			label: repoLabel(key),
		})),
		versions: unique(runs.map((run) => run.coreVersion ?? NO_DATA)),
		models: unique(runs.map((run) => run.model ?? NO_DATA)),
		prs: selectPrs(runs).map(({ key, label, repoKey }) => ({ key, label, repoKey })),
	};
}
