/**
 * Modelo de intenção (`business-summary.json`) e política de severidade dos
 * findings de lógica/domínio.
 */

import { describe, expect, test } from "bun:test";
import type { AstAnalysis } from "../core/ast/types";
import { defaultRenderBrief } from "../core/brief";
import { GENERAL_WATCHDOG_ID, generalWatchdog } from "../core/builtins";
import {
	buildBusinessBrief,
	buildBusinessSummary,
	parseBusinessSummary,
	renderBusinessLines,
} from "../core/business-summary";
import { normalizeFinding } from "../core/report-builder";
import { findWatchdog } from "../core/watchdog-registry";
import { alphaWatchdog, fakeHoundsmanConfig } from "./fixtures/fake-project";

const facts: AstAnalysis["facts"] = {
	language: "typescript",
	symbols: [],
	imports: [],
	exports: [],
	decorators: [],
	hasSyntaxErrors: false,
};

const delta = {
	addedSymbols: [
		{
			name: "Contrato",
			kind: "interface" as const,
			exported: true,
			startLine: 1,
			endLine: 3,
		},
		{
			name: "executar",
			kind: "function" as const,
			exported: true,
			startLine: 5,
			endLine: 9,
		},
	],
	removedSymbols: [],
	modifiedSymbols: [],
	changedSignatures: [],
	addedImports: [],
	removedImports: [],
	changedExports: [],
};

const classification = {
	files: {
		"src/alpha/a.ts": { status: "modified" as const },
		"src/beta/b.ts": { status: "modified" as const },
		"src/alpha/old.ts": { status: "deleted" as const },
	},
	churn: {
		"src/alpha/a.ts": { additions: 10, deletions: 2 },
		"src/beta/b.ts": { additions: 1, deletions: 0 },
	},
	watchdogs: {
		alpha: ["src/alpha/a.ts"],
		beta: ["src/beta/b.ts"],
		[GENERAL_WATCHDOG_ID]: ["src/alpha/a.ts", "src/beta/b.ts"],
	},
};

const domains = [
	{ id: "alpha", name: "Alpha" },
	{ id: "beta", name: "Beta" },
	{ id: GENERAL_WATCHDOG_ID, name: "Lógica e domínio (fluxo)" },
];

describe("buildBusinessSummary", () => {
	test("deriva fluxos por domínio (sem o general) e contratos do AST", () => {
		const summary = buildBusinessSummary({
			classification,
			domains,
			ast: new Map([["src/alpha/a.ts", { facts, delta }]]),
			headSha: "abc123",
			context: { objective: "Entregar o split" },
		});

		expect(summary.source).toBe("deterministic");
		expect(summary.intent).toBe("Entregar o split");
		expect(summary.headSha).toBe("abc123");
		expect(summary.flows.map((flow) => flow.name)).toEqual(["Alpha", "Beta"]);
		expect(summary.flows[0]?.files).toEqual(["src/alpha/a.ts"]);
		expect(summary.flows[0]?.expected).toContain("Contrato");
		expect(summary.contracts).toEqual([
			{
				name: "Contrato",
				sides: ["src/alpha/a.ts"],
				expectation:
					"Declaração `interface` nova — verificar se todos os lados do contrato a honram.",
			},
		]);
	});

	test("sem contexto e sem AST, mantém o esqueleto vazio (nunca inventa)", () => {
		const summary = buildBusinessSummary({ classification, domains });
		expect(summary.intent).toBeUndefined();
		expect(summary.contracts).toEqual([]);
		expect(summary.invariants).toEqual([]);
		expect(summary.flows).toHaveLength(2);
	});
});

describe("parseBusinessSummary", () => {
	test("normaliza listas e preserva a fonte", () => {
		const summary = parseBusinessSummary(
			{
				source: "reviewer",
				intent: "  Entregar Y  ",
				flows: [{ name: "Renovação", trigger: "job", files: ["src/a.ts"] }],
				invariants: ["split sempre presente"],
				contracts: [{ name: "AutomaticPix", sides: ["asaas", "processor"] }],
				states: [{ name: "authorization", transitions: ["ativa → cancelada"] }],
			},
			"deterministic",
		);
		expect(summary?.source).toBe("reviewer");
		expect(summary?.intent).toBe("Entregar Y");

		// O fonte declarado `deterministic` não pode virar `reviewer` no staging:
		// o harness usa isso para decidir se enriquece o intent.
		const deterministic = parseBusinessSummary(
			{
				source: "deterministic",
				flows: [{ name: "Renovação", files: ["src/a.ts"] }],
			},
			"reviewer",
		);
		expect(deterministic?.source).toBe("deterministic");
		expect(summary?.flows[0]?.name).toBe("Renovação");
		expect(summary?.invariants).toEqual(["split sempre presente"]);
	});

	test("rejeita documento sem conteúdo útil", () => {
		expect(parseBusinessSummary({})).toBeNull();
		expect(parseBusinessSummary(null)).toBeNull();
		expect(parseBusinessSummary({ flows: [{ name: "" }] })).toBeNull();
	});

	test("corta itens acima do limite e ignora entradas inválidas", () => {
		const summary = parseBusinessSummary({
			intent: "x",
			flows: [
				{ name: "ok" },
				{ name: "" },
				{ name: "outro", files: ["a", 1, "b"] },
			],
		});
		expect(summary?.flows.map((flow) => flow.name)).toEqual(["ok", "outro"]);
		expect(summary?.flows[1]?.files).toEqual(["a", "b"]);
	});

	test("normaliza decisões declaradas e mantém os nonGoals", () => {
		const summary = parseBusinessSummary({
			intent: "Entregar o split",
			nonGoals: ["não migra dados históricos"],
			decisions: [
				{
					text: "Envio em fire-and-forget",
					rationale: "latência do webhook",
					files: ["src/alpha/a.ts"],
				},
				{ text: "   " },
				{ rationale: "sem texto" },
				{ text: "Migration gerada pelo CI" },
			],
		});
		expect(summary?.decisions?.map((decision) => decision.text)).toEqual([
			"Envio em fire-and-forget",
			"Migration gerada pelo CI",
		]);
		expect(summary?.decisions?.[0]?.rationale).toBe("latência do webhook");
		expect(summary?.decisions?.[0]?.files).toEqual(["src/alpha/a.ts"]);
		expect(summary?.decisions?.[1]?.rationale).toBeUndefined();
		expect(summary?.nonGoals).toEqual(["não migra dados históricos"]);
	});

	test("proveniência: verified sem prova vira inferred e inferred não suprime", () => {
		const summary = parseBusinessSummary({
			intent: "Entregar o split",
			decisions: [
				{
					text: "Cancelamento antes do início age assim",
					provenance: "inferred",
				},
				{
					text: "Migration gerada pelo CI",
					provenance: "verified",
					evidence: "db/migrations/0007_split.sql",
				},
				{ text: "Schema já aceita o valor", provenance: "verified" },
				{ text: "Fire-and-forget declarado", provenance: "declared" },
			],
		});
		expect(summary?.decisions?.map((decision) => decision.provenance)).toEqual([
			"inferred",
			"verified",
			"inferred",
			"declared",
		]);
		expect(summary?.decisions?.[1]?.evidence).toBe("db/migrations/0007_split.sql");
		expect(summary?.decisions?.[2]?.evidence).toBeUndefined();
	});
});

describe("renderBusinessLines", () => {
	test("renderiza não-escopo e decisões declaradas", () => {
		const summary = parseBusinessSummary({
			intent: "Entregar o split",
			nonGoals: ["não migra dados históricos"],
			decisions: [
				{
					text: "Envio em fire-and-forget",
					rationale: "latência do webhook",
					provenance: "declared",
					files: ["src/alpha/a.ts"],
				},
			],
		});
		const lines = summary ? renderBusinessLines(summary).join("\n") : "";
		expect(lines).toContain("**Não é escopo:**");
		expect(lines).toContain("- não migra dados históricos");
		expect(lines).toContain("**Decisões declaradas (não são achados):**");
		expect(lines).toContain("- Envio em fire-and-forget — latência do webhook");
	});

	test("generalização sem arquivos vira hipótese do código", () => {
		const summary = parseBusinessSummary({
			intent: "Entregar o split",
			decisions: [
				{ text: "Todas as queries usam o mesmo filtro", provenance: "declared" },
			],
		});
		const lines = summary ? renderBusinessLines(summary).join("\n") : "";
		expect(lines).toContain(
			"**Hipóteses do código (confirmar — não suprimem achado):**",
		);
		expect(lines).not.toContain("**Decisões declaradas (não são achados):**");
	});

	test("decisão global é contexto e não suprime achado pontual", () => {
		const summary = parseBusinessSummary({
			intent: "Entregar o split",
			decisions: [{ text: "Migration gerada pelo CI", provenance: "declared" }],
		});
		const lines = summary ? renderBusinessLines(summary).join("\n") : "";
		expect(lines).toContain("**Contexto do autor (não suprime achado pontual):**");
		expect(lines).not.toContain("**Decisões declaradas (não são achados):**");
	});

	test("separar hipótese de decisão comprovada", () => {
		const summary = parseBusinessSummary({
			intent: "Entregar o split",
			decisions: [
				{
					text: "Retry ausente",
					provenance: "verified",
					evidence: "src/a.ts:9",
					files: ["src/a.ts"],
				},
				{ text: "Cancelamento antecipado é intencional" },
			],
		});
		const lines = summary ? renderBusinessLines(summary).join("\n") : "";
		expect(lines).toContain("**Decisões declaradas (não são achados):**");
		expect(lines).toContain("- Retry ausente (prova: src/a.ts:9)");
		expect(lines).toContain(
			"**Hipóteses do código (confirmar — não suprimem achado):**",
		);
		expect(lines).toContain(
			"- Cancelamento antecipado é intencional (sem prova: trate como suspeita)",
		);
	});
});

describe("buildBusinessBrief", () => {
	test("aponta o output e inclui o schema e o modelo determinístico", () => {
		const summary = buildBusinessSummary({ classification, domains });
		const brief = buildBusinessBrief({
			projectName: "Fake",
			branch: "main",
			headSha: "abc123",
			outputPath: "/tmp/work/review/business-summary.json",
			business: summary,
			files: [
				{
					path: "src/alpha/a.ts",
					status: "modified",
					ranges: [{ start: 3, end: 9 }],
					symbols: ["Contrato"],
				},
			],
			docs: ["AGENTS.md"],
			context: { objective: "Entregar o split" },
		});
		expect(brief).toContain("/tmp/work/review/business-summary.json");
		expect(brief).toContain('"invariants"');
		expect(brief).toContain('"decisions"');
		expect(brief).toContain("DECISIONS");
		expect(brief).toContain("Modelo determinístico");
		expect(brief).toContain("src/alpha/a.ts");
		expect(brief).toContain("AGENTS.md");
		expect(brief).toContain('source: "reviewer"');
	});
});

describe("política de severidade (lógica/domínio)", () => {
	const base = {
		file: "src/alpha/a.ts",
		line: 3,
		message: "gap",
		action: "corrigir",
	};

	test("blocking sem cenário+evidência vira attention", () => {
		const warnings: string[] = [];
		const finding = normalizeFinding(
			{
				...base,
				rule: "Domínio: renovação perde o split",
				severity: "blocking",
			},
			(message) => warnings.push(message),
		);
		expect(finding.basis).toBe("domain");
		expect(finding.severity).toBe("attention");
		expect(warnings).toHaveLength(1);
	});

	test("com cenário e evidência, blocking é preservado", () => {
		const finding = normalizeFinding({
			...base,
			rule: "Lógica: subscription sem authorize",
			severity: "blocking",
			scenario: "renovação de assinatura Pix",
			evidence: "this.sendAutomaticPixPayment(data)",
		});
		expect(finding.basis).toBe("logic");
		expect(finding.severity).toBe("blocking");
	});

	test("regra explícita mantém a severidade declarada", () => {
		const finding = normalizeFinding({
			...base,
			rule: "Nunca usar `any`.",
			severity: "blocking",
		});
		expect(finding.basis).toBe("rule");
		expect(finding.severity).toBe("blocking");
	});
});

describe("watchdog general", () => {
	test("resolvido como built-in mesmo sem config", () => {
		const definition = findWatchdog(fakeHoundsmanConfig, GENERAL_WATCHDOG_ID);
		expect(definition?.name).toContain("Lógica");
		expect(definition?.allowEmergentFindings).toBe(true);
		expect(definition?.fallback).toBe(false);
	});

	test("brief inclui intenção, diff e obrigação de output", () => {
		const summary = buildBusinessSummary({ classification, domains });
		const markdown = defaultRenderBrief(
			{
				watchdogId: GENERAL_WATCHDOG_ID,
				files: ["src/alpha/a.ts"],
				statuses: { "src/alpha/a.ts": { status: "modified" as const } },
				deleted: [],
				branch: "main",
				outputPath: "/tmp/findings/general.json",
				outputFormatPath: "OUTPUT-FORMAT.md",
				docs: [],
				business: summary,
				businessSummaryPath: "/tmp/business-summary.json",
				snippets: [{ file: "src/alpha/a.ts", snippet: "@@ -1 +1 @@\n-a\n+b" }],
			},
			generalWatchdog,
		).join("\n");
		expect(markdown).toContain("## Modelo de intenção (negócio)");
		expect(markdown).toContain("## Trechos alterados (diff)");
		expect(markdown).toContain("/tmp/business-summary.json");
		expect(markdown).toContain("scenario");
	});

	test("brief recorta decisões por domínio e avisa que não é achado", () => {
		const summary = parseBusinessSummary({
			intent: "Entregar o split",
			decisions: [
				{ text: "Alpha fire-and-forget", files: ["src/alpha/a.ts"] },
				{ text: "Beta sem retry", files: ["src/beta/b.ts"] },
				{ text: "Decisão global" },
			],
		});
		expect(summary).not.toBeNull();
		if (!summary) throw new Error("modelo de intenção esperado");
		const markdown = defaultRenderBrief(
			{
				watchdogId: alphaWatchdog.id,
				files: ["src/alpha/a.ts"],
				statuses: { "src/alpha/a.ts": { status: "modified" as const } },
				deleted: [],
				branch: "main",
				outputPath: "/tmp/findings/alpha.json",
				outputFormatPath: "OUTPUT-FORMAT.md",
				docs: [],
				business: summary,
			},
			alphaWatchdog,
		).join("\n");
		expect(markdown).toContain("Alpha fire-and-forget");
		expect(markdown).toContain("Decisão global");
		expect(markdown).not.toContain("Beta sem retry");
		expect(markdown).toContain("decisão declarada");
		expect(markdown).toContain("1 decisão(ões) fora do seu domínio");
	});
});
