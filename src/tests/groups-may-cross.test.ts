/** Quando a revisão entre grupos do `general` pode ser dispensada. */

import { describe, expect, test } from "bun:test";
import type { AstImpact } from "../core/ast/types";
import { groupsMayCross } from "../core/engine/prepare-pipeline";

const chunk = (index: number, file: string) => ({
	id: `general.${index}`,
	index,
	files: [file],
	skim: [],
	overflow: [],
	boundary: [],
	changedLines: 1,
});
const plan = { chunks: [chunk(1, "a.ts"), chunk(2, "b.ts")] };
const impact = (importers: Record<string, string[]>): AstImpact => ({
	importers,
	affectedFiles: [],
	exportedChanges: [],
});
const base = { plan, flows: ["f1", "f2"], deleted: 0 };

describe("groupsMayCross", () => {
	test("sem nenhum import conhecido não dá para dispensar", () => {
		expect(groupsMayCross({ ...base, impact: undefined })).toBe(true);
		expect(groupsMayCross({ ...base, impact: impact({}) })).toBe(true);
	});

	test("imports conhecidos e nenhum entre grupos: dispensa", () => {
		expect(groupsMayCross({ ...base, impact: impact({ "a.ts": ["fora.ts"] }) })).toBe(
			false,
		);
	});

	test("import, fluxo repetido ou arquivo removido ligam os grupos", () => {
		const known = impact({ "a.ts": ["fora.ts"] });
		expect(groupsMayCross({ ...base, impact: impact({ "a.ts": ["b.ts"] }) })).toBe(
			true,
		);
		expect(groupsMayCross({ ...base, impact: known, flows: ["f", "f"] })).toBe(true);
		expect(groupsMayCross({ ...base, impact: known, deleted: 1 })).toBe(true);
	});
});
