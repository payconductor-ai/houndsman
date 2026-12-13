/**
 * Ingestão tolerante dos relatórios de watchdog.
 *
 * O subagente grava JSON em disco; BOM, encoding e campos ausentes não podem
 * custar findings. Cada correção fica registrada para o manifesto.
 */

import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseWatchdogReport } from "../core/report-builder";
import type { ReviewRecord } from "../core/storage/types";
import { ReviewWorkArea } from "../core/storage/work-area";

function review(): ReviewRecord {
	return {
		id: "review-1",
		branch: "feature/x",
		slug: "feature-x",
	} as ReviewRecord;
}

describe("parseWatchdogReport — coerção", () => {
	test("completa action/rule a partir do message e corrige severidade", () => {
		const coercions: { field: string; reason: string }[] = [];
		const report = parseWatchdogReport(
			{
				watchdogId: "alpha",
				findings: [
					{
						file: "src/a.ts",
						message: "A rota acessa o db diretamente.",
						severity: "urgent",
					},
				],
			},
			"findings/alpha.json",
			() => {},
			(coercion) => coercions.push(coercion),
		);

		expect(report?.findings).toHaveLength(1);
		expect(report?.findings[0]).toMatchObject({
			rule: "A rota acessa o db diretamente.",
			action: "A rota acessa o db diretamente.",
			severity: "attention",
		});
		expect(coercions.map((item) => item.field).sort()).toEqual([
			"action",
			"rule",
			"severity",
		]);
	});

	test("aceita skipped em objeto e preserva o motivo", () => {
		const report = parseWatchdogReport(
			{
				watchdogId: "alpha",
				reviewedFiles: [],
				skipped: [
					"src/a.ts (budget)",
					{ file: "src/b.ts", reason: "truncated" },
					"src/d.ts — fora do fluxo",
				],
				findings: [],
			},
			"findings/alpha.json",
		);
		expect(report?.skipped).toEqual([
			"src/a.ts (budget)",
			"src/b.ts (truncated)",
			"src/d.ts — fora do fluxo",
		]);
		expect(report?.skippedWithoutReason).toBeUndefined();
	});

	test("skip sem motivo não conta como cobertura", () => {
		const coerced: { field: string; file: string; reason: string }[] = [];
		const report = parseWatchdogReport(
			{
				watchdogId: "alpha",
				reviewedFiles: [],
				skipped: ["src/c.ts", { path: "src/e.ts" }],
				findings: [],
			},
			"findings/alpha.json",
			() => {},
			(coercion) => coerced.push(coercion),
		);
		expect(report?.skipped).toEqual([]);
		expect(report?.skippedWithoutReason).toEqual(["src/c.ts", "src/e.ts"]);
		expect(coerced.map((item) => item.field)).toEqual(["skipped", "skipped"]);
	});

	test("descarta com aviso só quando não há como identificar o achado", () => {
		const errors: string[] = [];
		const report = parseWatchdogReport(
			{
				watchdogId: "alpha",
				findings: [
					{ rule: "x", message: "sem arquivo", severity: "attention" },
					{ file: "src/a.ts", severity: "attention" },
				],
			},
			"findings/alpha.json",
			(message) => errors.push(message),
		);
		expect(report?.findings).toHaveLength(0);
		expect(errors).toHaveLength(2);
	});
});

describe("ReviewWorkArea.readFindings — encoding", () => {
	test("aceita BOM e normaliza NFC antes de validar", () => {
		const base = mkdtempSync(join(tmpdir(), "houndsman-ingest-"));
		try {
			const area = new ReviewWorkArea(review(), base);
			area.ensure(true);
			const message = "cobran\u0063\u0327a perdida no fechamento";
			area.writeFinding(
				"alpha",
				`\uFEFF${JSON.stringify({
					watchdogId: "alpha",
					reviewedFiles: ["src/a.ts"],
					skipped: [],
					findings: [
						{
							rule: "Lógica: falha não acumulada",
							severity: "blocking",
							file: "src/a.ts",
							line: "12",
							message,
							action: "Acumular a falha.",
							basis: "logic",
							impactClass: "flow-break",
							evidence: "accumulate()",
							scenario: "fechamento",
						},
					],
				})}`,
			);

			const ingest = area.readFindings(["alpha"]);
			expect(ingest.pending).toEqual([]);
			expect(ingest.reports).toHaveLength(1);
			const finding = ingest.reports[0]?.findings[0];
			expect(finding?.line).toBe(12);
			expect(finding?.message.normalize("NFC")).toContain("cobrança");
			expect(ingest.coerced.map((item) => item.field)).toContain("line");
		} finally {
			rmSync(base, { recursive: true, force: true });
		}
	});
});
