/** Divisão do `general` pela força das ligações entre os arquivos. */

import { describe, expect, test } from "bun:test";
import { groupByAffinity } from "../core/engine/chunk-affinity";

function group(args: {
	lines: Record<string, number>;
	importers?: Record<string, string[]>;
	flows?: string[][];
	maxFiles?: number;
	maxGroups?: number;
}): string[][] {
	return groupByAffinity({
		files: Object.keys(args.lines),
		flows: args.flows ?? [],
		importers: new Map(Object.entries(args.importers ?? {})),
		linesOf: (file) => args.lines[file] ?? 0,
		maxFiles: args.maxFiles ?? 20,
		maxLines: 100,
		maxGroups: args.maxGroups ?? 6,
	}).map((item) => item.files);
}

describe("groupByAffinity", () => {
	test("arquivos sem fluxo se juntam pelos imports, não pela ordem", () => {
		expect(
			group({
				lines: { "a.ts": 50, "b.ts": 50, "a2.ts": 50, "b2.ts": 50 },
				importers: { "a2.ts": ["a.ts"], "b2.ts": ["b.ts"] },
			}),
		).toEqual([
			["a.ts", "a2.ts"],
			["b.ts", "b2.ts"],
		]);
	});

	test("módulo importado por todos atrai menos que uma ligação exclusiva", () => {
		const everyone = ["a.ts", "x1.ts", "x2.ts", "x3.ts", "x4.ts"];
		expect(
			group({
				lines: { "a.ts": 50, "enums.ts": 50, "par.ts": 50 },
				importers: { "enums.ts": everyone, "par.ts": ["a.ts"] },
			})[0],
		).toEqual(["a.ts", "par.ts"]);
	});

	test("fluxo em comum vence o import", () => {
		expect(
			group({
				lines: { "a.ts": 50, "import.ts": 50, "fluxo.ts": 50 },
				importers: { "import.ts": ["a.ts"] },
				flows: [["a.ts", "fluxo.ts"]],
			})[0],
		).toEqual(["a.ts", "fluxo.ts"]);
	});

	test("teste enorme não abre grupo antes do código nem toma o lugar dele", () => {
		expect(
			group({
				lines: { "a.test.ts": 90, "a.ts": 50, "b.ts": 50 },
				importers: { "a.ts": ["a.test.ts"], "b.ts": ["a.ts", "a.test.ts"] },
			}),
		).toEqual([["a.ts", "b.ts"], ["a.test.ts"]]);
	});

	test("acima do máximo de grupos, todo o código vem antes dos testes", () => {
		const args = {
			lines: {
				"a.ts": 60,
				"b.ts": 60,
				"a.test.ts": 40,
				"b.test.ts": 90,
				"c.ts": 40,
			},
			importers: { "a.ts": ["a.test.ts"], "b.ts": ["b.test.ts"] },
		};
		expect(group(args)[0]).toEqual(["a.ts", "a.test.ts"]);
		expect(
			group({ ...args, maxGroups: 2 })
				.slice(0, 2)
				.flat()
				.sort(),
		).toEqual(["a.test.ts", "a.ts", "b.ts", "c.ts"]);
	});

	test("grupos pequenos se juntam sem passar do teto", () => {
		expect(group({ lines: { "a.ts": 40, "b.ts": 40, "c.ts": 40 } })).toHaveLength(2);
		expect(group({ lines: { "a.ts": 1, "b.ts": 1 }, maxFiles: 1 })).toHaveLength(2);
	});

	test("arquivo acima do teto fica sozinho e nenhum arquivo se perde", () => {
		const groups = group({
			lines: { "gigante.ts": 500, "a.ts": 10, "b.ts": 10 },
			importers: { "a.ts": ["gigante.ts"] },
		});
		expect(groups[0]).toEqual(["gigante.ts"]);
		expect(groups.flat().sort()).toEqual(["a.ts", "b.ts", "gigante.ts"]);
	});
});
