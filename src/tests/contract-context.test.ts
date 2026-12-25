/** Contratos alterados: quem grava ou lê fora do diff entra no brief. */

import { describe, expect, test } from "bun:test";
import type { AstAnalysis } from "../core/ast/types";
import { buildContractContext, renderContractContext } from "../core/contract-context";

const analysisOf = (name: string, kind: string): ReadonlyMap<string, AstAnalysis> =>
	new Map([
		[
			"src/schema.ts",
			{
				delta: {
					modifiedSymbols: [{ name, kind, startLine: 3, endLine: 9 }],
				},
			} as unknown as AstAnalysis,
		],
	]);

const uses = [
	{ file: "src/repo.ts", line: 10, text: "	await db.insert(people).values(row);" },
	{ file: "scripts/seed.ts", line: 4, text: "await db.insert(people).values(rows);" },
	{ file: "src/list.ts", line: 7, text: "db.select().from(people)" },
	{ file: "src/map.ts", line: 2, text: "const labels: Record<Status, string> = {" },
	{ file: "src/one.ts", line: 9, text: "if (item.status === Status.Paid) return;" },
];

const run = (name: string, kind: string, diff: string) =>
	buildContractContext({
		files: ["src/schema.ts"],
		changedFiles: new Set(["src/schema.ts", "src/repo.ts"]),
		analyses: analysisOf(name, kind),
		diffOf: () => diff,
		search: () => uses,
	});

describe("contratos alterados", () => {
	test("unicidade nova lista quem grava, com o que a PR não tocou primeiro", () => {
		const contracts = run(
			"people",
			"variable",
			'@@ -5,1 +5,2 @@\n-	index("a"),\n+	uniqueIndex("b").on(t.org, t.email),\n',
		);
		expect(contracts[0]?.uses.map((use) => [use.file, use.inPr])).toEqual([
			["scripts/seed.ts", false],
			["src/repo.ts", true],
		]);
		expect(renderContractContext(contracts).join("\n")).toContain(
			"`scripts/seed.ts:4` — **não alterado nesta PR**",
		);
	});

	test("enum alterado lista os mapas e listas que precisam do membro", () => {
		const contracts = run(
			"Status",
			"enum",
			"@@ -5,0 +5,1 @@\n+	Refunded = 'refunded',\n",
		);
		expect(contracts[0]?.uses.map((use) => use.file)).toEqual(["src/map.ts"]);
	});

	test("import do construtor ou mudança sem contrato não geram dica", () => {
		expect(run("people", "variable", "@@ -1,0 +1,1 @@\n+	uniqueIndex(\n")).toEqual(
			[],
		);
		expect(
			run("people", "variable", "@@ -5,0 +5,1 @@\n+	nome: text(),\n"),
		).toEqual([]);
		expect(renderContractContext([])).toEqual([]);
	});
});
