/**
 * Plano de grupos do `general` (PRs muito grandes).
 *
 * Congela a partição determinística: afinidade por fluxo e por
 * import → orçamento por grupo, com o excedente virando índice (nunca sumindo).
 */

import { describe, expect, test } from "bun:test";
import type { BusinessSummary } from "../core/business-summary";
import {
	changedImportEdges,
	chunkCoveredFiles,
	planGeneralChunks,
	shouldChunkGeneral,
} from "../core/engine/general-chunks";

/** Churn uniforme: `lines` por arquivo. */
function churnOf(files: readonly string[], lines = 100) {
	return Object.fromEntries(
		files.map((file) => [file, { additions: lines, deletions: 0 }]),
	);
}

function files(prefix: string, count: number): string[] {
	return Array.from({ length: count }, (_, index) => `${prefix}${index}.ts`);
}

function business(flows: { name: string; files: string[] }[]): BusinessSummary {
	return {
		source: "ai",
		flows: flows.map((flow) => ({ name: flow.name, files: flow.files })),
		invariants: [],
		contracts: [],
		states: [],
	};
}

describe("shouldChunkGeneral", () => {
	test("PR pequena fica num brief só", () => {
		expect(shouldChunkGeneral(files("src/a", 10), churnOf(files("src/a", 10)))).toBe(
			false,
		);
	});

	test("muitas linhas ou muitos arquivos exigem grupos", () => {
		const heavy = files("src/b", 13);
		expect(shouldChunkGeneral(heavy, churnOf(heavy))).toBe(true);
		const many = files("src/c", 220);
		expect(shouldChunkGeneral(many, churnOf(many, 1))).toBe(true);
	});
});

describe("changedImportEdges", () => {
	test("liga importador e importado quando ambos mudaram", () => {
		const edges = changedImportEdges(["src/a.ts", "src/b.ts"], {
			"src/a.ts": ["src/b.ts", "src/fora.ts"],
		});
		expect([...(edges.get("src/b.ts") ?? [])]).toEqual(["src/a.ts"]);
		expect([...(edges.get("src/a.ts") ?? [])]).toEqual(["src/b.ts"]);
	});
});

describe("planGeneralChunks", () => {
	test("não fatia quando o brief único dá conta", () => {
		const files10 = files("src/a", 10);
		const plan = planGeneralChunks({
			files: files10,
			churn: churnOf(files10),
		});
		expect(plan.chunked).toBe(false);
		expect(plan.chunks).toHaveLength(0);
	});

	test("mantém o fluxo junto e respeita o orçamento por grupo", () => {
		const flowA = files("src/a", 7);
		const flowB = files("src/b", 7);
		const plan = planGeneralChunks({
			files: [...flowA, ...flowB],
			churn: churnOf([...flowA, ...flowB]),
			business: business([
				{ name: "A", files: flowA },
				{ name: "B", files: flowB },
			]),
		});
		expect(plan.chunked).toBe(true);
		expect(plan.chunks).toHaveLength(2);
		expect(plan.chunks[0]?.files).toEqual(flowA);
		expect(plan.chunks[1]?.files).toEqual(flowB);
		expect(plan.chunks[0]?.changedLines).toBe(700);
	});

	test("liga arquivos por import e marca a fronteira entre grupos", () => {
		const flowA = files("src/a/", 7);
		const flowB = files("src/b/", 7);
		const plan = planGeneralChunks({
			files: [...flowA, ...flowB],
			churn: churnOf([...flowA, ...flowB]),
			business: business([
				{ name: "A", files: flowA },
				{ name: "B", files: flowB },
			]),
			importers: { [flowB[0] as string]: [flowA[0] as string] },
		});
		expect(plan.chunks).toHaveLength(2);
		// `a0` importa `b0`: o outro grupo entra como contexto read-only.
		expect(plan.chunks[0]?.boundary).toContain(flowB[0] as string);
	});

	test("acima do teto de grupos, o excedente vira índice (cobertura não some)", () => {
		const all = files("src/c", 13);
		const plan = planGeneralChunks({
			files: all,
			churn: churnOf(all, 200),
			maxChunks: 2,
		});
		expect(plan.chunks).toHaveLength(2);
		const skim = plan.chunks.reduce((sum, chunk) => sum + chunk.skim.length, 0);
		expect(skim).toBeGreaterThan(0);
		// Todo arquivo continua coberto: patch ou índice.
		expect(new Set(chunkCoveredFiles(plan))).toEqual(new Set(all));
	});

	test("arquivo sem fluxo entra no cluster vizinho por import", () => {
		const flowA = files("src/a/", 7);
		const flowB = files("src/b/", 7);
		const orphan = "src/shared/orphan.ts";
		// Cabe com o fluxo inteiro (7 × 90 + 50): só a ligação decide o grupo.
		const churn = {
			...churnOf([...flowA, ...flowB], 90),
			[orphan]: { additions: 50, deletions: 0 },
		};
		const plan = planGeneralChunks({
			files: [...flowA, ...flowB, orphan],
			churn,
			business: business([
				{ name: "A", files: flowA },
				{ name: "B", files: flowB },
			]),
			importers: { [flowA[0] as string]: [orphan] },
		});
		// O órfão se liga ao fluxo A: cai no mesmo grupo do vizinho,
		// não como um grupo isolado no fim.
		const owner = plan.chunks.find((chunk) => chunk.files.includes(orphan));
		const anchor = plan.chunks.find((chunk) =>
			chunk.files.includes(flowA[0] as string),
		);
		expect(owner?.index).toBe(anchor?.index);
		expect(owner?.files.some((file) => flowB.includes(file))).toBe(false);
	});

	test("PR muito grande: patch no código crítico, resto no índice do código que cobre", () => {
		const code = files("src/tela/", 40);
		const critical = "src/payment/process.ts";
		const test = "src/payment/process.test.ts";
		const all = [...code, "docs/plano.md", test, critical];
		const plan = planGeneralChunks({
			files: all,
			churn: { ...churnOf(all, 110), [test]: { additions: 900, deletions: 0 } },
			importers: { [critical]: [test] },
		});
		const patched = plan.chunks.flatMap((chunk) => chunk.files);
		expect(plan.lean).toBe(true);
		expect(plan.chunks).toHaveLength(5);
		expect(plan.chunks[0]?.files).toContain(critical);
		expect(plan.chunks[0]?.skim).toContain(test);
		expect(patched).not.toContain("docs/plano.md");
		expect(chunkCoveredFiles(plan).sort()).toEqual([...all].sort());
	});

	test("é determinístico entre chamadas", () => {
		const all = [...files("src/a/", 8), ...files("src/b/", 8)];
		const args = {
			files: all,
			churn: churnOf(all),
			business: business([
				{ name: "A", files: all.slice(0, 8) },
				{ name: "B", files: all.slice(8) },
			]),
		};
		expect(planGeneralChunks(args)).toEqual(planGeneralChunks(args));
	});
});
