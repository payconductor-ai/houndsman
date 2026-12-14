/**
 * Metadados comparáveis de execução: hashes estáveis, herança no finalize e
 * divergências que impedem ler um delta A/B como efeito da variante.
 */

import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineHoundsmanConfig } from "../core/config";
import {
	aiParamsHashOf,
	aiPlanHashOf,
	briefsHashOf,
	buildRunMetadata,
	configHashOf,
	expectedChecklistHash,
	runDivergences,
	stableStringify,
	stripAiPlanSection,
} from "../core/run-metadata";
import type { ReviewRecord } from "../core/storage/types";
import { ReviewWorkArea } from "../core/storage/work-area";
import { defineWatchdog } from "../core/types";

function configWith(severity: "attention" | "blocking" = "attention") {
	return defineHoundsmanConfig({
		projectName: "Meta Test",
		watchdogs: {
			alpha: defineWatchdog({
				id: "alpha",
				name: "Alpha",
				description: "alpha",
				scope: "src/**",
				classify: [{ value: "^src/" }],
				rules: [{ id: "evitar-any", severity, text: "Evitar any." }],
				contextFiles: [],
			}),
		},
		exclusions: [],
		docMappings: [],
	});
}

const business = {
	source: "ai" as const,
	headSha: "abc1234",
	flows: [{ name: "Criação", files: ["src/a.ts"] }],
	invariants: ["split sempre presente"],
	contracts: [],
	states: [],
};

describe("run-metadata", () => {
	test("stableStringify ignora ordem de chaves e serializa regex", () => {
		expect(stableStringify({ b: 1, a: { d: 2, c: 3 } })).toBe(
			stableStringify({ a: { c: 3, d: 2 }, b: 1 }),
		);
		expect(stableStringify(/^src\//i)).toContain("__regex");
	});

	test("configHash muda com regra/severidade e é estável com a mesma config", () => {
		expect(configHashOf(configWith())).toBe(configHashOf(configWith()));
		expect(configHashOf(configWith("attention"))).not.toBe(
			configHashOf(configWith("blocking")),
		);
		const base = configWith();
		expect(
			aiParamsHashOf({
				...base,
				ai: { watchdogs: { alpha: { model: "deepseek-v4-pro" } } },
			}),
		).not.toBe(aiParamsHashOf(base));
	});

	test("expectedChecklistHash muda com o modelo de intenção", () => {
		const briefs = {
			alpha: [
				"## Arquivos do seu domínio (1)",
				"",
				"- `src/a.ts`",
				"",
				"## Regras (por severidade)",
				"",
				"- 1. ⚠️ **attention** — Evitar any.",
			].join("\n"),
		};
		const first = expectedChecklistHash(briefs, business);
		const second = expectedChecklistHash(briefs, {
			...business,
			flows: [{ name: "Renovação", files: ["src/a.ts"] }],
		});
		expect(first).not.toBe(second);
	});

	test("buildRunMetadata preserva hashes ausentes do manifesto anterior", () => {
		const briefs = { alpha: "brief alpha" };
		const first = buildRunMetadata({
			config: configWith(),
			briefs,
			aiPlanHash: "plan-a",
			business,
			model: "deepseek/flash",
		});
		expect(first.briefsHash).toBeDefined();
		expect(first.aiPlanHash).toBe("plan-a");
		expect(first.businessHash).toBeDefined();
		expect(first.expectedHash).toBeDefined();
		const second = buildRunMetadata({
			config: configWith(),
			previous: first,
		});
		expect(second.briefsHash).toBe(first.briefsHash);
		expect(second.businessHash).toBe(first.businessHash);
		expect(second.expectedHash).toBe(first.expectedHash);
		expect(second.model).toBe("deepseek/flash");
		// Plano de IA é hash explícito da run (não herda do manifesto anterior).
		expect(second.aiPlanHash).toBeUndefined();
	});

	test("briefsHash ignora o plano de IA; aiPlanHash separa o plano", () => {
		const base =
			"# Brief\n\n## Objetivo\n\nX\n\n## Regras (por severidade)\n\n- 1. **attention** — Evitar any.\n";
		const withPlan = [
			"# Brief",
			"",
			"## Objetivo",
			"",
			"X",
			"",
			"## Plano de revisão (IA) — sugestão",
			"",
			"- Foco A",
			"",
			"## Regras (por severidade)",
			"",
			"- 1. **attention** — Evitar any.",
			"",
		].join("\n");
		expect(stripAiPlanSection(withPlan)).toBe(base);
		expect(briefsHashOf({ alpha: withPlan })).toBe(briefsHashOf({ alpha: base }));
		expect(aiPlanHashOf({ alpha: { focus: ["A"] } })).not.toBe(
			aiPlanHashOf({ alpha: { focus: ["B"] } }),
		);
		expect(aiPlanHashOf({ alpha: { focus: ["A"] } })).toBe(
			aiPlanHashOf({ alpha: { focus: ["A"] } }),
		);
		const staged = (id: string) =>
			`${base}\n> staging \`C:\\tmp\\work\\${id}\\business-summary.json\` (versão canônica)\n`;
		expect(briefsHashOf({ alpha: staged("review-a") })).toBe(
			briefsHashOf({ alpha: staged("review-b") }),
		);
	});

	test("runDivergences acusa commit, core, config, brief, aiPlan, intent, checklist, modelo e params", () => {
		const metadata = {
			version: 1 as const,
			coreVersion: "0.25.0",
			configHash: "cfg-a",
			briefsHash: "briefs-a",
			aiPlanHash: "plan-a",
			businessHash: "intent-a",
			expectedHash: "expected-a",
			aiParamsHash: "params-a",
			model: "m-a",
		};
		expect(runDivergences({ metadata }, { metadata })).toEqual([]);
		const divergences = runDivergences(
			{ headSha: "aaaaaaa111", model: "m-a", metadata },
			{
				headSha: "bbbbbbb222",
				model: "m-b",
				metadata: {
					...metadata,
					coreVersion: "0.26.0",
					configHash: "cfg-b",
					briefsHash: "briefs-b",
					aiPlanHash: "plan-b",
					businessHash: "intent-b",
					expectedHash: "expected-b",
					aiParamsHash: "params-b",
				},
			},
		);
		// Plano presente de um lado e ausente do outro também diverge.
		expect(
			runDivergences(
				{ metadata },
				{ metadata: { ...metadata, aiPlanHash: undefined } },
			).map((item) => item.key),
		).toEqual(["aiPlanHash"]);
		expect(new Set(divergences.map((item) => item.field))).toEqual(
			new Set([
				"aiPlan",
				"briefs",
				"checklist",
				"commit",
				"config",
				"core",
				"intent",
				"model",
				"params",
			]),
		);
		expect(divergences.find((item) => item.field === "aiPlan")?.key).toBe(
			"aiPlanHash",
		);
	});
});

describe("headSha do modelo de intenção", () => {
	test("readBusinessSummary usa o commit da review quando o JSON não o traz", () => {
		const root = mkdtempSync(join(tmpdir(), "houndsman-intent-"));
		const now = "2026-01-01T00:00:00.000Z";
		const review: ReviewRecord = {
			id: "intent-review",
			repoKey: "repo",
			repoRoot: root,
			branch: "main",
			slug: "main",
			headSha: "abc1234deadbeef",
			status: "reviewing",
			createdAt: now,
			updatedAt: now,
		};
		try {
			const work = new ReviewWorkArea(review, root);
			work.ensure();
			work.writeBusinessSummary({
				source: "ai",
				flows: [{ name: "Criação", files: ["src/a.ts"] }],
				invariants: [],
				contracts: [],
				states: [],
			});
			expect(work.readBusinessSummary()?.headSha).toBe("abc1234deadbeef");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});
