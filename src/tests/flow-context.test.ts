/** Contexto de fluxo: função inteira, chamadores e ligação entre grupos. */

import { expect, test } from "bun:test";
import type { AstAnalysis, AstSymbol } from "../core/ast/types";
import { groupBoundaries } from "../core/engine/prepare-pipeline";
import { buildFlowContext } from "../core/flow-context";

const body = ["export function pay() {", ...Array(10).fill("	step();"), "}"];
const FILES: Record<string, string> = {
	"a.ts": body.join("\n"),
	"b.ts": 'import { pay } from "./a";\n\nexport const run = () => pay();\nrepay();',
};
const readFile = (file: string): string | null => FILES[file] ?? null;

function analysis(symbols: Partial<AstSymbol>[]): AstAnalysis {
	return {
		delta: {
			modifiedSymbols: symbols.map((symbol) => ({
				name: "pay",
				kind: "function",
				exported: true,
				startLine: 1,
				endLine: 12,
				...symbol,
			})),
		},
	} as unknown as AstAnalysis;
}

const input = {
	files: ["a.ts"],
	analyses: new Map([["a.ts", analysis([{}])]]),
	impact: { importers: { "a.ts": ["b.ts"] }, affectedFiles: [], exportedChanges: [] },
	readFile,
};

test("traz a função inteira e os usos, sem a linha do import", () => {
	const { functions } = buildFlowContext(input);
	expect(functions[0]?.code).toBe(FILES["a.ts"] as string);
	expect(functions[0]?.callers).toEqual(["b.ts:3 — export const run = () => pay();"]);
});

test("função que não cabe é listada em vez de cortada", () => {
	const context = buildFlowContext({ ...input, maxChars: 20 });
	expect(context.functions).toHaveLength(0);
	expect(context.omitted).toEqual(["a.ts:1 pay"]);
});

test("prefere o método à função que o contém", () => {
	const analyses = new Map([
		["a.ts", analysis([{ name: "outer" }, { startLine: 2, endLine: 11 }])],
	]);
	const { functions } = buildFlowContext({ ...input, analyses });
	expect(functions.map((item) => item.name)).toEqual(["pay"]);
});

test("fronteira lista só o import que atravessa grupos", () => {
	const chunk = (id: string, files: string[]) => ({ id, files, skim: [] });
	const links = groupBoundaries(
		{
			chunks: [chunk("general.1", ["a.ts", "c.ts"]), chunk("general.2", ["b.ts"])],
		} as never,
		{
			importers: { "a.ts": ["b.ts", "c.ts", "fora.ts"] },
			affectedFiles: [],
			exportedChanges: [],
		},
	);
	expect(links).toEqual(["`b.ts` (general.2) → `a.ts` (general.1)"]);
});
