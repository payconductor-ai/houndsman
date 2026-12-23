/** Métricas: cada PR conta uma vez e o histórico sobrevive à exclusão da run. */

import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { backfillRuns, linkPullRequests, readStats } from "../core/commands/stats";
import { applyFindingUpdate, type FindingState } from "../core/findings-state";
import {
	buildRunRecord,
	type RunFindingRecord,
	type RunRecord,
	runFindingsOf,
	runIdOf,
} from "../core/run-ledger";
import {
	buildCrossTab,
	buildEvolution,
	buildOverview,
	buildVariants,
	drillDown,
} from "../core/stats";
import { FileStorageProvider } from "../core/storage/file/file-storage";
import { buildRepoIdentity } from "../core/storage/repo-identity";
import { SQLiteStorageProvider } from "../core/storage/sqlite/sqlite-storage";
import type { StorageProvider } from "../core/storage/types";

function run(id: string, over: Partial<RunRecord> = {}): RunRecord {
	return {
		id,
		reviewId: `review-${over.branch ?? "a"}-${over.variant ?? ""}`,
		repoKey: "r/x",
		branch: "a",
		slug: id,
		finishedAt: `2026-01-0${id.slice(-1)}T10:00:00.000Z`,
		coreVersion: "1.0.0",
		...over,
	};
}

function item(
	runId: string,
	key: string,
	decision: "execute" | "ignore" | "pending" = "pending",
	over: Partial<RunFindingRecord> = {},
): RunFindingRecord {
	return {
		runId,
		key,
		stage: "triage",
		rule: "regra",
		severity: "attention",
		watchdogs: ["alpha", "beta"],
		file: "src/a.ts",
		present: true,
		decision,
		...over,
	};
}

describe("métricas — contagem por PR", () => {
	test("revisar de novo não soma: vale a última execução", () => {
		const runs = [run("r1"), run("r2")];
		const findings = [
			item("r1", "f1", "execute"),
			item("r1", "f2"),
			item("r2", "f1", "execute"),
		];
		const { findings: tally, prs, runs: total } = buildOverview(runs, findings);
		expect([prs, total, tally.total, tally.accepted]).toEqual([1, 2, 1, 1]);
	});

	test("variante fica fora dos totais e aparece na comparação", () => {
		const runs = [run("r1"), run("r2", { variant: "v" })];
		const findings = [item("r1", "f1", "execute"), item("r2", "f9", "ignore")];
		expect(buildOverview(runs, findings).findings.total).toBe(1);
		expect(
			buildVariants(runs, findings)[0]?.variants.map((entry) => entry.variant),
		).toEqual(["principal", "v"]);
	});

	test("PR só com variantes usa a mais recente e avisa", () => {
		const runs = [run("r1", { variant: "v1" }), run("r2", { variant: "v2" })];
		const overview = buildOverview(runs, [item("r1", "f1"), item("r2", "f2")]);
		expect(overview.variantOnly).toBe(1);
		expect(overview.findings.total).toBe(1);
		expect(overview.rows[0]?.variant).toBe("v2");
	});

	test("número descoberto depois une as execuções da mesma branch", () => {
		const runs = [run("r1"), run("r2", { prNumber: 7 }), run("r3", { branch: "b" })];
		const overview = buildOverview(runs, []);
		expect(overview.rows.map((row) => row.key)).toEqual(["r/x@b", "r/x#7"]);
	});

	test("pendente que sumiu não conta; decidido que sumiu conta", () => {
		const findings = [
			item("r1", "f1", "pending", { present: false }),
			item("r1", "f2", "execute", { present: false }),
		];
		expect(buildOverview([run("r1")], findings).findings).toMatchObject({
			total: 1,
			accepted: 1,
		});
	});

	test("aceitação ignora pendentes, é nula sem decisão e avisa amostra pequena", () => {
		const findings = [
			item("r1", "f1", "execute"),
			item("r1", "f2", "ignore"),
			item("r1", "f3"),
		];
		const tally = buildOverview([run("r1")], findings).findings;
		expect([tally.rate, tally.pending, tally.smallSample]).toEqual([0.5, 1, true]);
		expect(buildOverview([run("r1")], []).findings.rate).toBeNull();
	});

	test("dado ausente não vira zero", () => {
		const overview = buildOverview(
			[run("r1"), run("r2", { branch: "b", costUsd: 2 })],
			[],
		);
		expect(overview.cost).toEqual({ value: 2, known: 1, of: 2 });
		expect(buildOverview([run("r1")], []).cost.value).toBeNull();
	});

	test("filtro de período inclui o último dia inteiro", () => {
		expect(buildOverview([run("r1")], [], { to: "2026-01-01" }).prs).toBe(1);
		expect(buildOverview([run("r1")], [], { from: "2026-01-02" }).prs).toBe(0);
	});

	test("cruzamento fecha com o total mesmo com dois watchdogs no achado", () => {
		const findings = [
			item("r1", "f1", "execute"),
			item("r1", "f2", "ignore", { severity: "nit" }),
		];
		const runs = [run("r1")];
		const table = buildCrossTab(runs, findings, {
			row: "watchdog",
			column: "severity",
		});
		const cells = Object.values(table.cells).flatMap((row) => Object.values(row));
		expect(cells.reduce((sum, cell) => sum + cell.total, 0)).toBe(table.total.total);
		expect(
			drillDown(runs, findings, { severity: "nit", watchdog: "alpha" }).map(
				(found) => found.key,
			),
		).toEqual(["f2"]);
	});

	test("versão nova não herda decisão antiga e marca a mudança", () => {
		const runs = [
			run("r1"),
			run("r2", { coreVersion: "2.0.0" }),
			run("r3", { coreVersion: "2.0.0", branch: "b" }),
			run("r4", { coreVersion: "3.0.0", branch: "c" }),
		];
		const findings = [
			item("r1", "f1", "execute"),
			item("r2", "f1", "execute", { present: false }),
			item("r2", "f2", "ignore"),
		];
		const { timeline, versions } = buildEvolution(runs, findings);
		expect(versions.map((point) => [point.version, point.prs, point.total])).toEqual([
			["1.0.0", 1, 1],
			["2.0.0", 2, 1],
			["3.0.0", 1, 0],
		]);
		expect(timeline.map((point) => point.changed)).toEqual([[], [], ["version"]]);
	});
});

describe("métricas — custo x linhas alteradas", () => {
	const pr = (id: string, costUsd: number | undefined, changedLines: number) =>
		run(id, { branch: id, costUsd, changedLines });

	test("compara só com PRs anteriores do mesmo tamanho", () => {
		const { cost } = buildEvolution(
			[pr("r1", 0.2, 1_000), pr("r2", 0.6, 6_000), pr("r3", 0.1, 1_000)],
			[],
		);
		expect(cost.points.map((point) => point.variation)).toEqual([null, null, -0.5]);
		expect(cost.direction).toBe("down");
		expect(cost.perKLine).toBeCloseTo(0.9 / 8);
		expect([cost.compared, cost.smallSample]).toEqual([1, true]);
		expect(cost.bands.map((band) => band.prs)).toEqual([2, 1]);
	});

	test("soma a preparação e deixa de fora quem não tem custo ou tamanho", () => {
		const runs = [
			{ ...pr("r1", 0.2, 1_000), preparationCostUsd: 0.05 },
			pr("r2", undefined, 1_000),
			pr("r3", 0.3, 0),
		];
		const { cost } = buildEvolution(runs, []);
		expect(cost.points.map((point) => point.costPerKLine)).toEqual([0.25]);
		expect([cost.variation, cost.direction]).toEqual([null, null]);
		expect(buildOverview(runs, []).cost).toMatchObject({ known: 2, of: 3 });
	});

	test("reexecução e variante não contam de novo", () => {
		const runs = [
			run("r1", { costUsd: 0.5, changedLines: 1_000 }),
			run("r2", { costUsd: 0.2, changedLines: 1_000 }),
			run("r3", { costUsd: 0.9, changedLines: 1_000, variant: "v" }),
		];
		expect(
			buildEvolution(runs, []).cost.points.map((point) => point.costUsd),
		).toEqual([0.2]);
	});
});

function state(decision: "pending" | "execute" | "ignore" = "pending"): FindingState {
	return {
		id: "f1",
		fingerprint: "fp-f1",
		watchdogIds: ["alpha"],
		rule: "regra",
		severity: "attention",
		file: "src/a.ts",
		line: 1,
		anchor: null,
		message: "m",
		action: "a",
		count: 1,
		present: true,
		decision,
		execState: "pending",
		createdAt: "2026-01-01T00:00:00.000Z",
		updatedAt: "2026-01-01T00:00:00.000Z",
		history: [],
	};
}

const repo = buildRepoIdentity("git@github.com:o/x.git", "C:/repo");

for (const kind of ["sqlite", "file"] as const) {
	describe(`registro permanente — ${kind}`, () => {
		function open(use: (storage: StorageProvider) => void): void {
			const dir = mkdtempSync(join(tmpdir(), "houndsman-ledger-"));
			const storage =
				kind === "sqlite"
					? new SQLiteStorageProvider(join(dir, "db.sqlite"))
					: new FileStorageProvider(join(dir, "files"));
			try {
				use(storage);
			} finally {
				storage.close();
				rmSync(dir, { recursive: true, force: true });
			}
		}

		function seed(storage: StorageProvider): string {
			const review = storage.getOrCreateReview({
				repo,
				branch: "feat/a",
				slug: "feat-a",
			});
			storage.updateReview(review.id, {
				status: "review_done",
				headSha: "abc",
				reviewedSha: "abc",
				reviewedAt: "2026-01-01T00:00:00.000Z",
			});
			storage.writeFindings(review.id, {
				version: 2,
				branch: "feat/a",
				slug: "feat-a",
				updatedAt: "2026-01-01T00:00:00.000Z",
				reviewed: { headSha: "abc", at: "2026-01-01T00:00:00.000Z" },
				findings: { f1: state() },
				order: ["f1"],
			});
			return review.id;
		}

		test("carga inicial e finalize repetido são idempotentes", () => {
			open((storage) => {
				const id = seed(storage);
				expect([backfillRuns(storage), backfillRuns(storage)]).toEqual([1, 0]);
				const [old] = storage.listRuns();
				if (!old) throw new Error("run");
				storage.recordRun({ ...old, costUsd: 0.1 }, storage.listRunFindings());
				storage.writeArtifact(id, {
					name: "ai-usage.json",
					kind: "ai-usage",
					content: JSON.stringify({
						entries: [
							{
								model: "deepseek-flash",
								at: "2025-12-31T00:00:00.000Z",
								usage: { inputTokens: 100_000, outputTokens: 0 },
							},
						],
					}),
				});
				backfillRuns(storage);
				expect(storage.listRuns()[0]?.preparationCostUsd).toBeCloseTo(0.015);
				const review = storage.getReview(id);
				if (!review) throw new Error("review");
				const again = buildRunRecord({
					review,
					finishedAt: "2026-01-02T00:00:00.000Z",
					sources: {},
				});
				expect(again.id).toBe(runIdOf(review, "abc"));
				storage.recordRun(
					again,
					runFindingsOf(again.id, storage.readFindings(id)),
				);
				expect(storage.listRuns()).toHaveLength(1);
				expect(readStats(storage).overview.findings.total).toBe(1);
			});
		});

		test("a decisão tomada depois chega ao registro, que sobrevive à exclusão", () => {
			open((storage) => {
				const id = seed(storage);
				backfillRuns(storage);
				const triage = storage.readFindings(id);
				if (!triage) throw new Error("estado");
				applyFindingUpdate(triage.findings.f1 as FindingState, {
					decision: "ignore",
					reason: "planejado",
					comment: "etapa 3",
					by: "ui",
				});
				storage.writeFindings(id, triage);
				expect(storage.readFindings(id)?.findings.f1?.reason).toBe("planejado");
				storage.deleteReview(id);
				expect(storage.listReviews(repo.key)).toHaveLength(0);
				expect(storage.listRunFindings()[0]).toMatchObject({
					decision: "ignore",
					reason: "planejado",
					by: "ui",
				});
				expect(readStats(storage).overview.findings.ignored).toBe(1);
			});
		});

		test("associa a PR pela branch só quando há uma única", () => {
			open((storage) => {
				seed(storage);
				backfillRuns(storage);
				const gh = (stdout: string) => () => ({
					ok: true,
					code: 0,
					stdout,
					stderr: "",
				});
				expect(
					linkPullRequests(storage, repo, gh('[{"number":1},{"number":2}]')),
				).toBe(0);
				expect(linkPullRequests(storage, repo, gh('[{"number":9}]'))).toBe(1);
				expect(storage.listRuns()[0]?.prNumber).toBe(9);
			});
		});
	});
}

test("reabrir ou aceitar um achado apaga o motivo do descarte", () => {
	const finding = state();
	applyFindingUpdate(finding, { decision: "ignore", reason: "refutado" });
	expect(finding.reason).toBe("refutado");
	applyFindingUpdate(finding, { decision: "execute" });
	expect(finding.reason).toBeUndefined();
});
