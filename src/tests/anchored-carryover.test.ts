/**
 * Carry-over por âncora: achado que continua no código não desaparece.
 *
 * Contexto: re-executar a mesma variante "resolvia" ~70% dos achados sem
 * nenhuma correção, porque ausência no novo relatório era lida como correção.
 */

import { describe, expect, test } from "bun:test";
import { carryOverAnchored } from "../core/engine/anchored-carryover";
import { buildAnchor } from "../core/finding-anchor";
import type { FindingState, FindingsStateFile } from "../core/findings-state";

const CONTENT = [
	"export function pay() {",
	'\tconsole.log("debug");',
	"\treturn 1;",
	"}",
].join("\n");

const SHA = "abc1234";

function state(finding: Partial<FindingState> = {}): FindingsStateFile {
	return {
		version: 2,
		branch: "main",
		slug: "main",
		order: ["f1"],
		updatedAt: "2026-01-01T00:00:00.000Z",
		findings: {
			f1: {
				id: "f1",
				fingerprint: "fp1",
				watchdogIds: ["alpha"],
				rule: "Lógica: console.log em produção",
				severity: "attention",
				file: "src/pay.ts",
				line: 2,
				message: "Log de debug no caminho de pagamento.",
				action: "Remover o log.",
				anchor: buildAnchor(CONTENT, 2),
				foundAtSha: SHA,
				count: 1,
				present: true,
				decision: "pending",
				execState: "pending",
				createdAt: "2026-01-01T00:00:00.000Z",
				updatedAt: "2026-01-01T00:00:00.000Z",
				history: [],
				...finding,
			},
		},
	};
}

const readFile = (file: string): string | null =>
	file === "src/pay.ts" ? CONTENT : null;

describe("carryOverAnchored", () => {
	test("traz o achado quando o trecho ancorado continua igual", () => {
		const carried = carryOverAnchored(state(), readFile, { headSha: SHA });

		expect(carried).toHaveLength(1);
		expect(carried[0]).toMatchObject({
			id: "f1",
			file: "src/pay.ts",
			line: 2,
			severity: "attention",
			watchdogs: ["alpha"],
		});
	});

	test("não traz quando o trecho mudou (correção real)", () => {
		const fixed = CONTENT.replace('console.log("debug");', "return log();");
		const carried = carryOverAnchored(
			state(),
			(file) => (file === "src/pay.ts" ? fixed : null),
			{ headSha: SHA },
		);
		expect(carried).toEqual([]);
	});

	test("não traz achado `ignore` (decisão explícita)", () => {
		expect(
			carryOverAnchored(state({ decision: "ignore" }), readFile, { headSha: SHA }),
		).toEqual([]);
	});

	test("não traz achado de outro commit (revisão nova re-scanou tudo)", () => {
		expect(carryOverAnchored(state(), readFile, { headSha: "outrosha" })).toEqual([]);
	});

	test("sem âncora não há como provar que o trecho permanece", () => {
		expect(
			carryOverAnchored(state({ anchor: null }), readFile, { headSha: SHA }),
		).toEqual([]);
	});

	test("arquivo deletado não é carregado", () => {
		expect(
			carryOverAnchored(state(), readFile, {
				headSha: SHA,
				deleted: new Set(["src/pay.ts"]),
			}),
		).toEqual([]);
	});

	test("reancora a linha quando o trecho se deslocou", () => {
		const moved = ["// header", "// header 2", CONTENT].join("\n");
		const carried = carryOverAnchored(
			state(),
			(file) => (file === "src/pay.ts" ? moved : null),
			{ headSha: SHA },
		);
		expect(carried[0]?.line).toBe(4);
	});
});
