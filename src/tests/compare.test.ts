/**
 * Comparação A/B e identidade das variantes.
 *
 * Cobre o slug da run (URL/backend de arquivos), o diff de findings entre dois
 * snapshots e o parse de `--variant` no comando default.
 */

import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCompare, runStability } from "../core/commands/compare";
import { parseReviewArgs } from "../core/commands/review";
import {
	buildComparison,
	type ComparisonFinding,
	countBySeverity,
	groupFindingFamilies,
	type ReviewSnapshot,
	renderComparison,
} from "../core/compare";
import type { FindingsStateFile } from "../core/findings-state";
import { reviewSlug, sanitizeVariant } from "../core/report-builder";
import {
	buildStability,
	renderStabilityReport,
	stabilityToJson,
} from "../core/stability";
import { buildRepoIdentity } from "../core/storage/repo-identity";
import { SQLiteStorageProvider } from "../core/storage/sqlite/sqlite-storage";

function finding(
	fingerprint: string,
	partial: Partial<ComparisonFinding> = {},
): ComparisonFinding {
	return {
		fingerprint,
		rule: "regra",
		severity: "attention",
		file: "src/a.ts",
		line: 10,
		message: "mensagem",
		watchdogs: ["alpha"],
		...partial,
	};
}

function snapshot(
	label: string,
	findings: ComparisonFinding[],
	variant?: string,
): ReviewSnapshot {
	return {
		label,
		slug: reviewSlug("feature/x", variant),
		branch: "feature/x",
		variant,
		headSha: "deadbeef",
		findings,
		bySeverity: countBySeverity(findings),
		coverage: { watchdogs: 2, files: 3, overflow: 0 },
		durationMs: 60_000,
	};
}

describe("reviewSlug / sanitizeVariant", () => {
	test("run principal usa o slug da branch", () => {
		expect(reviewSlug("feature/add-webhook")).toBe("feature-add-webhook");
		expect(reviewSlug("feature/x", "   ")).toBe("feature-x");
	});

	test("variante ganha sufixo legível + hash estável", () => {
		const baseline = reviewSlug("feature/x", "Baseline A");
		const optimized = reviewSlug("feature/x", "Baseline B");
		expect(baseline).toStartWith("feature-x--baseline-a-");
		expect(baseline).toBe(reviewSlug("feature/x", "Baseline A"));
		expect(baseline).not.toBe(optimized);
		expect(sanitizeVariant("  A/B  ")).toBe("a-b");
	});
});

describe("buildComparison", () => {
	const a = snapshot("A", [
		finding("f1", { severity: "attention", file: "src/a.ts" }),
		finding("f2", { severity: "suggestion", file: "src/b.ts", line: 2 }),
	]);
	const b = snapshot(
		"B",
		[
			finding("f1", { severity: "blocking", file: "src/a.ts" }),
			finding("f3", { severity: "blocking", file: "src/c.ts", line: 5 }),
		],
		"otimizado",
	);

	test("separa novos, sumidos e mudança de severidade", () => {
		const comparison = buildComparison(a, b);
		expect(comparison.onlyB.map((item) => item.fingerprint)).toEqual(["f3"]);
		expect(comparison.onlyA.map((item) => item.fingerprint)).toEqual(["f2"]);
		expect(comparison.common).toHaveLength(1);
		expect(comparison.severityChanged).toHaveLength(1);
		expect(comparison.severityChanged[0].a.severity).toBe("attention");
		expect(comparison.severityChanged[0].b.severity).toBe("blocking");
	});

	test("mesmo defeito em outra linha casa pela regra (reancorado)", () => {
		const left = snapshot("A", [
			finding("fa", { rule: "Evitar console.log.", file: "src/a.ts", line: 10 }),
		]);
		const right = snapshot("B", [
			finding("fb", { rule: "Evitar   console.log", file: "src/a.ts", line: 128 }),
		]);
		const comparison = buildComparison(left, right);
		expect(comparison.onlyA).toHaveLength(0);
		expect(comparison.onlyB).toHaveLength(0);
		expect(comparison.common).toHaveLength(1);
		expect(comparison.common[0]?.reason).toBe("rule");
	});

	test("ruleId casa o mesmo defeito mesmo com texto parafraseado", () => {
		const left = snapshot("A", [
			finding("fa", {
				ruleId: "evitar-console-log",
				rule: "Evitar console.log.",
				file: "src/a.ts",
			}),
		]);
		const right = snapshot("B", [
			finding("fb", {
				ruleId: "evitar-console-log",
				rule: "Remover log de depuração",
				file: "src/a.ts",
				line: 90,
			}),
		]);
		const comparison = buildComparison(left, right);
		expect(comparison.common[0]?.reason).toBe("rule");
		expect(comparison.onlyA).toHaveLength(0);
	});

	test("mesmo trecho ancorado com outra regra vira provável", () => {
		const snippet = "await chargeService.accumulate(charge, status);";
		const message = "o acumulador perde a cobrança quando o provider falha";
		const left = snapshot("A", [
			finding("fa", {
				rule: "Promover: toda falha conta na acumulação",
				file: "src/a.ts",
				line: 40,
				message,
				anchorSnippet: snippet,
			}),
		]);
		const right = snapshot("B", [
			finding("fb", {
				rule: "Evitar: status descartado no acumulador",
				file: "src/a.ts",
				line: 41,
				message,
				anchorSnippet: `  ${snippet}  `,
			}),
		]);
		const comparison = buildComparison(left, right);
		expect(comparison.probable).toHaveLength(1);
		expect(comparison.probable[0]?.reason).toBe("anchor");
		expect(comparison.onlyA).toHaveLength(0);
		expect(comparison.onlyB).toHaveLength(0);
	});

	test("trecho ancorado igual com assuntos distintos não casa", () => {
		const snippet = "await chargeService.accumulate(charge, status);";
		const left = snapshot("A", [
			finding("fa", {
				rule: "Testabilidade: faltou caso para o acumulador",
				file: "src/a.ts",
				line: 40,
				message: "nenhum teste cobre a acumulação parcial do provider novo",
				anchorSnippet: snippet,
			}),
		]);
		const right = snapshot("B", [
			finding("fb", {
				rule: "Lógica: falha do provider é descartada",
				file: "src/a.ts",
				line: 41,
				message:
					"o status failed nunca entra no acumulador e a cobrança se perde",
				anchorSnippet: snippet,
			}),
		]);
		const comparison = buildComparison(left, right);
		// Âncora sozinha não é equivalência: são assuntos diferentes no mesmo trecho.
		expect(comparison.probable).toHaveLength(0);
		expect(comparison.onlyA).toHaveLength(1);
		expect(comparison.onlyB).toHaveLength(1);
	});

	test("descrições sobrepostas no mesmo arquivo viram provável", () => {
		const message =
			"o acumulador ignora o status failed do provider antigo e perde a cobrança no fechamento";
		const left = snapshot("A", [
			finding("fa", {
				rule: "Lógica: falha não acumulada",
				file: "src/a.ts",
				message,
			}),
		]);
		const right = snapshot("B", [
			finding("fb", {
				rule: "Domínio: status failed descartado",
				file: "src/a.ts",
				line: 300,
				message,
			}),
		]);
		const comparison = buildComparison(left, right);
		expect(comparison.probable[0]?.reason).toBe("text");
	});

	test("arquivos diferentes nunca casam, mesmo com a mesma regra", () => {
		const left = snapshot("A", [finding("fa", { file: "src/a.ts" })]);
		const right = snapshot("B", [finding("fb", { file: "src/b.ts" })]);
		const comparison = buildComparison(left, right);
		expect(comparison.common).toHaveLength(0);
		expect(comparison.probable).toHaveLength(0);
		expect(comparison.onlyA).toHaveLength(1);
		expect(comparison.onlyB).toHaveLength(1);
	});

	test("conta por severidade", () => {
		expect(a.bySeverity).toEqual({
			blocking: 0,
			attention: 1,
			suggestion: 1,
			nit: 0,
		});
		expect(b.bySeverity).toEqual({
			blocking: 2,
			attention: 0,
			suggestion: 0,
			nit: 0,
		});
	});

	test("renderiza a tabela e as listas", () => {
		const markdown = renderComparison(buildComparison(a, b));
		expect(markdown).toContain("# Comparação A/B — `feature/x`");
		expect(markdown).toContain("| Findings (presentes) | 2 | 2 | 0 |");
		expect(markdown).toContain("## Só em B (novos) (1)");
		expect(markdown).toContain("## Só em A (não apareceram em B) (1)");
		expect(markdown).toContain("## Severidade mudou (1)");
		expect(markdown).toContain("## Só em B");
	});

	test("expõe checklist, cobertura e custo das passadas extras do harness", () => {
		const withHarness: ReviewSnapshot = {
			...snapshot("B", []),
			harness: {
				checksExpected: 8,
				checksVerified: 6,
				checksGaps: 2,
				reviewedFiles: 11,
				skippedFiles: 3,
				undeclaredFiles: 4,
				businessScore: 20,
				extraCostUsd: 0.035,
				secondOpinionFindings: 2,
			},
		};
		const markdown = renderComparison(buildComparison(a, withHarness));
		expect(markdown).toContain("| Checklist verificado | — | 6/8 | — |");
		expect(markdown).toContain("| Arquivos sem declaração | — | 4 | — |");
		expect(markdown).toContain("| Modelo de intenção (score) | — | 20 | — |");
		expect(markdown).toContain("| Passadas extras (custo) | — | $0.0350 | — |");
		expect(markdown).toContain("| Segunda opinião (findings) | — | 2 | — |");
	});

	test("custo por arquivo revisado evita ler queda de custo como ganho", () => {
		const left: ReviewSnapshot = {
			...snapshot("A", []),
			costUsd: 0.5,
			coverage: { watchdogs: 2, files: 20, overflow: 0 },
		};
		const right: ReviewSnapshot = {
			...snapshot("B", []),
			costUsd: 0.25,
			coverage: { watchdogs: 2, files: 5, overflow: 0 },
		};
		const markdown = renderComparison(buildComparison(left, right));
		expect(markdown).toContain("| Custo / arquivo revisado | $0.03 | $0.05 | — |");
	});

	test("mostra rendimento por arquivo revisado", () => {
		const left: ReviewSnapshot = {
			...snapshot("A", [finding("f1"), finding("f2")]),
			coverage: { watchdogs: 1, files: 10, overflow: 0 },
		};
		const right: ReviewSnapshot = {
			...snapshot("B", [finding("f3")]),
			coverage: { watchdogs: 1, files: 20, overflow: 0 },
		};
		const markdown = renderComparison(buildComparison(left, right));
		expect(markdown).toContain("| Achados / 10 revisados | 2.00 | 0.50 | — |");
	});

	test("avisa quando A e B revisaram commits diferentes", () => {
		const left: ReviewSnapshot = {
			...snapshot("cli6", []),
			headSha: "d13d43338b1756ffb345cd39f2fb293e068f19d2",
		};
		const right: ReviewSnapshot = {
			...snapshot("cli9", []),
			headSha: "d8794f9f9a942c70d8188eaa8701ebfec9291e99",
		};
		const markdown = renderComparison(buildComparison(left, right));
		expect(markdown).toContain("A `d13d433` · B `d8794f9`");
		expect(markdown).toContain("commits diferentes");
	});

	test("mesmo commit em A e B não gera aviso", () => {
		const sha = "d8794f9f9a942c70d8188eaa8701ebfec9291e99";
		const left: ReviewSnapshot = { ...snapshot("A", []), headSha: sha };
		const right: ReviewSnapshot = { ...snapshot("B", []), headSha: sha };
		const markdown = renderComparison(buildComparison(left, right));
		expect(markdown).toContain("**Commits:** `d8794f9`");
		expect(markdown).not.toContain("commits diferentes");
	});

	test("destaca runs não comparáveis quando metadados divergem", () => {
		const metadata = {
			version: 1 as const,
			coreVersion: "0.25.0",
			configHash: "cfg-a",
			briefsHash: "briefs-a",
			businessHash: "intent-a",
			expectedHash: "expected-a",
			aiParamsHash: "params-a",
			model: "deepseek/flash",
		};
		const left: ReviewSnapshot = { ...snapshot("A", []), metadata };
		const right: ReviewSnapshot = {
			...snapshot("B", []),
			metadata: {
				...metadata,
				coreVersion: "0.26.0",
				configHash: "cfg-b",
				briefsHash: "briefs-b",
				businessHash: "intent-b",
				expectedHash: "expected-b",
				aiParamsHash: "params-b",
			},
		};
		const comparison = buildComparison(left, right);
		expect(comparison.incomparabilities.map((item) => item.field)).toEqual(
			expect.arrayContaining([
				"core",
				"config",
				"briefs",
				"intent",
				"checklist",
				"params",
			]),
		);
		const markdown = renderComparison(comparison);
		expect(markdown).toContain("Runs não comparáveis");
		expect(markdown).toContain("config/regras");
	});

	test("mudança de severidade em par provável aparece na lista", () => {
		const message =
			"o acumulador ignora o status failed do provider antigo e perde a cobrança no fechamento";
		const left = snapshot("A", [
			finding("fa", {
				rule: "Lógica: falha não acumulada",
				file: "src/a.ts",
				severity: "attention",
				message,
			}),
		]);
		const right = snapshot("B", [
			finding("fb", {
				rule: "Domínio: status failed descartado",
				file: "src/a.ts",
				line: 300,
				severity: "blocking",
				message,
			}),
		]);
		const comparison = buildComparison(left, right);
		expect(comparison.probable[0]?.reason).toBe("text");
		expect(comparison.severityChanged).toHaveLength(1);
		expect(renderComparison(comparison)).toContain("## Severidade mudou (1)");
	});

	test("listas do markdown não são truncadas", () => {
		const findings = Array.from({ length: 25 }, (_, index) =>
			finding(`f${index}`, {
				file: `src/f${index}.ts`,
				line: index + 1,
				message: `achado ${index}`,
			}),
		);
		const markdown = renderComparison(
			buildComparison(snapshot("A", []), snapshot("B", findings)),
		);
		expect(markdown).toContain("achado 24");
		expect(markdown).not.toContain("achado(s)");
	});

	test("agrupa família da mesma regra em arquivos diferentes com locais", () => {
		const findings = [
			finding("f1", {
				file: "src/a.ts",
				line: 10,
				rule: "Promover: incrementar versão",
				message: "versão não incrementada em a",
			}),
			finding("f2", {
				file: "src/b.ts",
				line: 20,
				rule: "Promover: incrementar versão",
				message: "versão não incrementada em b",
			}),
		];
		const families = groupFindingFamilies(findings);
		expect(families).toHaveLength(1);
		expect(families[0]?.files).toEqual(["src/a.ts", "src/b.ts"]);
		expect(families[0]?.locations).toEqual(["src/a.ts:10", "src/b.ts:20"]);

		const markdown = renderComparison(
			buildComparison(snapshot("A", []), snapshot("B", findings)),
		);
		expect(markdown).toContain("2 ocorrência(s) em 2 arquivo(s)");
		expect(markdown).toContain("`src/b.ts:20` — versão não incrementada em b");
	});
});

describe("estabilidade (N repetições)", () => {
	const runs: ReviewSnapshot[] = [
		{
			...snapshot(
				"v1",
				[
					finding("f1", {
						file: "src/a.ts",
						line: 10,
						rule: "Evitar any",
						severity: "attention",
					}),
					finding("f2", {
						file: "src/b.ts",
						line: 20,
						rule: "Evitar any",
						severity: "attention",
					}),
				],
				"v1",
			),
			metadata: {
				version: 1,
				coreVersion: "0.25.0",
				configHash: "cfg-1",
				briefsHash: "briefs-1",
			},
		},
		{
			...snapshot(
				"v2",
				[
					finding("f1", {
						file: "src/a.ts",
						line: 11,
						rule: "Evitar any",
						severity: "blocking",
					}),
					finding("f3", {
						file: "src/c.ts",
						line: 30,
						rule: "Outra regra",
						severity: "suggestion",
					}),
				],
				"v2",
			),
			metadata: {
				version: 1,
				coreVersion: "0.25.0",
				configHash: "cfg-1",
				briefsHash: "briefs-1",
			},
		},
		{
			...snapshot(
				"v3",
				[
					finding("f1", {
						file: "src/a.ts",
						line: 12,
						rule: "Evitar any",
						severity: "attention",
					}),
				],
				"v3",
			),
			metadata: {
				version: 1,
				coreVersion: "0.25.0",
				configHash: "cfg-2",
				briefsHash: "briefs-1",
			},
		},
	];

	test("compara metadados entre todos os pares, mesmo sem metadados no primeiro", () => {
		const legacy = snapshot("legacy", [
			finding("f1", { file: "src/a.ts", rule: "Regra" }),
		]);
		const withMetadata = (label: string, configHash: string): ReviewSnapshot => ({
			...snapshot(label, [finding("f1", { file: "src/a.ts", rule: "Regra" })]),
			metadata: {
				version: 1,
				coreVersion: "0.25.0",
				configHash,
				briefsHash: "briefs-1",
			},
		});
		const report = buildStability("feature/x", [
			legacy,
			withMetadata("v1", "cfg-1"),
			withMetadata("v2", "cfg-2"),
			withMetadata("v3", "cfg-1"),
		]);
		expect(report.comparability.comparable).toBe(false);
		expect(
			report.comparability.divergences.filter((item) => item.key === "configHash"),
		).toHaveLength(1);
	});

	test("calcula presença X/N, núcleo estável, churn, flip e famílias", () => {
		const report = buildStability("feature/x", runs);
		expect(report.totalRuns).toBe(3);
		expect(report.stableCore.map((cluster) => cluster.file)).toEqual(["src/a.ts"]);
		expect(report.stableCore[0]?.presentIn).toBe(3);
		expect(report.churn.map((cluster) => cluster.file).sort()).toEqual([
			"src/b.ts",
			"src/c.ts",
		]);
		expect(report.severityFlips).toHaveLength(1);
		expect(report.severityFlips[0]?.file).toBe("src/a.ts");
		expect(report.comparability.comparable).toBe(false);
		expect(
			report.comparability.divergences.some((item) => item.key === "configHash"),
		).toBe(true);

		const family = report.families.find((item) => item.key.includes("evitar any"));
		expect(family?.files).toEqual(["src/a.ts", "src/b.ts"]);
		expect(family?.locations).toEqual([
			"src/a.ts:10",
			"src/a.ts:11",
			"src/a.ts:12",
			"src/b.ts:20",
		]);

		const markdown = renderStabilityReport(report);
		expect(markdown).toContain("# Estabilidade — `feature/x` (3 run(s))");
		expect(markdown).toContain("## Núcleo estável (1)");
		expect(markdown).toContain("## Churn (2)");
		expect(markdown).toContain("## Flip de severidade (1)");
		expect(markdown).toContain("## Famílias de achados");
		expect(markdown).toContain("Runs não comparáveis");
		expect(markdown).toContain("`configHash`");
		expect(markdown).toContain("1/3");

		const json = JSON.parse(stabilityToJson(report)) as {
			stableCore: unknown[];
		};
		expect(json.stableCore).toHaveLength(1);
	});
});

describe("--variant", () => {
	test("é lido pelo parse do comando default", () => {
		const options = parseReviewArgs([
			"--branch",
			"feature/x",
			"--variant",
			" baseline ",
		]);
		expect(options.variant).toBe("baseline");
	});

	describe("runCompare", () => {
		test("lê as duas runs e grava o relatório na run B", () => {
			const dir = mkdtempSync(join(tmpdir(), "houndsman-compare-"));
			const storage = new SQLiteStorageProvider(join(dir, "houndsman.db"));
			try {
				const repo = buildRepoIdentity(null, dir);
				const main = storage.getOrCreateReview({
					repo,
					branch: "feature/x",
					slug: "feature-x",
				});
				const variant = storage.getOrCreateReview({
					repo,
					branch: "feature/x",
					variant: "otimizado",
					slug: "feature-x--otimizado-1a2b3c",
				});
				const state = (
					findings: FindingsStateFile["findings"],
				): FindingsStateFile => ({
					version: 2,
					branch: "feature/x",
					slug: "feature-x",
					updatedAt: "2026-01-01T00:00:00.000Z",
					order: Object.keys(findings),
					findings,
				});
				const baseFinding = {
					id: "ab12cd34ef",
					fingerprint: "fp-1",
					watchdogIds: ["alpha"],
					rule: "regra",
					severity: "attention" as const,
					file: "src/a.ts",
					line: 10,
					message: "mensagem",
					action: "ação",
					anchor: null,
					count: 1,
					present: true,
					decision: "pending" as const,
					execState: "pending" as const,
					createdAt: "2026-01-01T00:00:00.000Z",
					updatedAt: "2026-01-01T00:00:00.000Z",
					history: [],
				};
				storage.writeFindings(main.id, state({ ab12cd34ef: baseFinding }));
				storage.writeFindings(
					variant.id,
					state({
						ab12cd34ef: baseFinding,
						ff00aa11bb: {
							...baseFinding,
							id: "ff00aa11bb",
							fingerprint: "fp-2",
							rule: "outra",
						},
					}),
				);
				storage.writeArtifact(main.id, {
					name: "manifest.json",
					kind: "manifest",
					content: JSON.stringify({
						watchdogs: [{ files: ["src/a.ts"], overflow: 0 }],
					}),
				});
				storage.writeArtifact(variant.id, {
					name: "prepare-report.json",
					kind: "prepare",
					content: JSON.stringify({ durationMs: 1_000, stages: [] }),
				});

				const result = runCompare(storage, repo, {
					branch: "feature/x",
					variantB: "otimizado",
				});
				expect(result.b.id).toBe(variant.id);
				expect(result.markdown).toContain("Só em B (novos) (1)");
				expect(
					storage.readArtifact(variant.id, result.artifacts.markdown)?.kind,
				).toBe("compare");
				expect(
					storage.readArtifact(variant.id, result.artifacts.json)?.content,
				).toContain("onlyB");

				const active = storage.getOrCreateReview({
					repo,
					branch: "feature/x",
					variant: "andamento",
					slug: "feature-x--andamento-9f9f9f",
				});
				storage.updateReview(active.id, {
					status: "reviewing",
					updatedAt: "2026-01-02T00:00:00.000Z",
				});
				const fixing = storage.getOrCreateReview({
					repo,
					branch: "feature/x",
					variant: "corrigindo",
					slug: "feature-x--corrigindo-8e8e8e",
				});
				storage.updateReview(fixing.id, {
					status: "fixing",
					updatedAt: "2026-01-02T00:00:00.000Z",
				});

				const stability = runStability(storage, repo, {
					branch: "feature/x",
				});
				expect(stability.runs.map((run) => run.slug)).not.toContain(
					"feature-x--andamento-9f9f9f",
				);
				expect(stability.runs.map((run) => run.slug)).toContain(
					"feature-x--corrigindo-8e8e8e",
				);
				expect(stability.markdown).not.toContain("andamento");
				expect(stability.markdown).toContain("# Estabilidade");
				const written = stability.runs
					.map((run) => storage.readArtifact(run.id, stability.artifacts.json))
					.find(Boolean);
				expect(written?.kind).toBe("compare");
			} finally {
				storage.close();
				rmSync(dir, { recursive: true, force: true });
			}
		});
	});

	test("vazio é rejeitado", () => {
		expect(() => parseReviewArgs(["--variant", "  "])).toThrow(
			"--variant não pode ser vazio",
		);
	});
});
