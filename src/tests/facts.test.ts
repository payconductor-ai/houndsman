/**
 * Fatos do projeto — config, brief, brief de intenção e checklist do hunt.
 *
 * Um fato verificado (ex.: "o split já é aplicado no processor") não é regra:
 * ele impede o watchdog de reportar um achado que o contradiga, e por isso
 * precisa de veredito no checklist como fluxos e invariantes.
 */

import { describe, expect, test } from "bun:test";
import {
	businessAnalysisInstructions,
	businessInstructions,
} from "../core/ai/prompts/business";
import { preAnalysisPrompt } from "../core/ai/prompts/pre-analysis";
import { renderBrief } from "../core/brief";
import type { BusinessSummary } from "../core/business-summary";
import { buildBusinessBrief, buildBusinessPromptPayload } from "../core/business-summary";
import { defineHoundsmanConfig } from "../core/config";
import { briefFacts, expectedReviewItems } from "../core/hunt/review-checks";
import { ProjectConfig } from "../core/project-config";
import type { WatchdogRenderArgs } from "../core/types";
import { findWatchdog } from "../core/watchdog-registry";
import { alphaWatchdog, betaWatchdog } from "./fixtures/fake-project";

const FACTS_SECTION = "## Fatos do projeto";

const baseArgs: WatchdogRenderArgs = {
	watchdogId: "alpha",
	files: ["src/alpha/a.ts"],
	statuses: { "src/alpha/a.ts": { status: "modified" } },
	deleted: [],
	branch: "feature/x",
	outputPath: "findings/alpha.json",
	outputFormatPath: "OUTPUT-FORMAT.md",
	docs: [],
};

const business: BusinessSummary = {
	source: "ai",
	flows: [{ name: "Criação de subconta", files: ["src/alpha/a.ts"] }],
	invariants: ["A conta do pagador é preservada."],
	contracts: [],
	states: [],
};

const configWithFacts = defineHoundsmanConfig({
	projectName: "Fake",
	facts: ["O split é aplicado no processor.", "  ", "O split é aplicado no processor."],
	watchdogs: {
		alpha: {
			...alphaWatchdog,
			facts: ["Toda cobrança nasce com split.", "O split é aplicado no processor."],
		},
		beta: betaWatchdog,
	},
	exclusions: [/^dist\//],
	docMappings: [],
});

describe("fatos — config e registry", () => {
	test("ProjectConfig expõe os fatos globais (vazio quando ausentes)", () => {
		expect(new ProjectConfig(configWithFacts).facts).toEqual([
			"O split é aplicado no processor.",
			"  ",
			"O split é aplicado no processor.",
		]);
		expect(new ProjectConfig({ ...configWithFacts, facts: undefined }).facts).toEqual(
			[],
		);
	});

	test("registry concatena globais + do domínio sem repetir texto", () => {
		expect(findWatchdog(configWithFacts, "alpha")?.facts).toEqual([
			"O split é aplicado no processor.",
			"Toda cobrança nasce com split.",
		]);
		// Watchdog sem fatos próprios herda só os globais.
		expect(findWatchdog(configWithFacts, "beta")?.facts).toEqual([
			"O split é aplicado no processor.",
		]);
		// A definição declarada pelo consumidor permanece intacta.
		expect(alphaWatchdog.facts).toBeUndefined();
	});
});

describe("fatos — brief do watchdog", () => {
	test("renderiza a seção entre a prioridade de leitura e as regras", () => {
		const def = {
			...alphaWatchdog,
			reviewFocus: ["Comece pelo adapter."],
			facts: ["O split é aplicado no processor."],
		};
		const markdown = renderBrief(def, baseArgs);
		expect(markdown).toContain(FACTS_SECTION);
		expect(markdown).toContain("- O split é aplicado no processor.");
		expect(markdown).toContain("**Não** reporte achado que contrarie um fato");
		expect(markdown).toContain("registre a dúvida no campo `action`");
		const order = [
			markdown.indexOf("## Prioridade de leitura"),
			markdown.indexOf(FACTS_SECTION),
			markdown.indexOf("## Regras (por severidade)"),
		];
		expect(order.every((index) => index >= 0)).toBe(true);
		expect(order).toEqual([...order].sort((a, b) => a - b));
	});

	test("sem fatos, a seção não aparece", () => {
		expect(renderBrief(alphaWatchdog, baseArgs)).not.toContain(FACTS_SECTION);
	});
});

describe("fatos — brief de intenção", () => {
	test("buildBusinessBrief inclui a seção", () => {
		const brief = buildBusinessBrief({
			projectName: "Fake",
			branch: "main",
			outputPath: "business-summary.json",
			business,
			files: [{ path: "src/alpha/a.ts", status: "modified" }],
			facts: ["O split é aplicado no processor."],
		});
		expect(brief).toContain(FACTS_SECTION);
		expect(brief).toContain("- O split é aplicado no processor.");
	});

	test("sem fatos, o brief de intenção não traz a seção", () => {
		const brief = buildBusinessBrief({
			projectName: "Fake",
			branch: "main",
			outputPath: "business-summary.json",
			business,
			files: [{ path: "src/alpha/a.ts", status: "modified" }],
		});
		expect(brief).not.toContain(FACTS_SECTION);
	});
});

describe("fatos — prompts de IA (business e pré-análise)", () => {
	test("payload de intenção carrega os fatos e instruções exigem respeito", () => {
		const payload = buildBusinessPromptPayload({
			classification: {
				files: { "src/alpha/a.ts": { status: "modified" } },
				churn: { "src/alpha/a.ts": { additions: 2, deletions: 1 } },
				watchdogs: { alpha: ["src/alpha/a.ts"] },
			},
			facts: ["O split é aplicado no processor.", "  "],
		});
		expect(payload.facts).toEqual(["O split é aplicado no processor."]);
		expect(businessInstructions()).toContain("`facts`");
		expect(businessAnalysisInstructions()).toContain("`facts`");
	});

	test("prompt de pré-análise renderiza fatos e instrução de não contrariar", () => {
		const prompt = preAnalysisPrompt({
			watchdogId: "alpha",
			name: "Alpha",
			rules: [{ severity: "attention", text: "Evitar any." }],
			files: [{ file: "src/alpha/a.ts", snippet: "+const a = 1;" }],
			facts: ["O split é aplicado no processor."],
		});
		expect(prompt).toContain("## Fatos do projeto (não contrariar)");
		expect(prompt).toContain("- O split é aplicado no processor.");
	});

	test("sem fatos, o prompt de pré-análise não traz a seção", () => {
		const prompt = preAnalysisPrompt({
			watchdogId: "alpha",
			name: "Alpha",
			rules: [{ severity: "attention", text: "Evitar any." }],
			files: [{ file: "src/alpha/a.ts", snippet: "+const a = 1;" }],
		});
		expect(prompt).not.toContain("Fatos do projeto");
	});
});

describe("fatos — checklist do hunt", () => {
	const brief = [
		"# Brief",
		"",
		"## Arquivos do seu domínio (1)",
		"",
		"- `src/alpha/a.ts` (modified)",
		"",
		FACTS_SECTION,
		"",
		"> Fatos verificados do projeto.",
		"",
		"- O split é aplicado no processor.",
		"- Toda cobrança nasce com split.",
		"",
		"## Regras (por severidade)",
		"",
		"- 1. **blocking** — Nunca usar `any`.",
		"",
	].join("\n");

	test("briefFacts extrai os bullets da seção e para no próximo ##", () => {
		expect(briefFacts(brief)).toEqual([
			"O split é aplicado no processor.",
			"Toda cobrança nasce com split.",
		]);
		expect(briefFacts("## Regras (por severidade)\n\n- sem fatos")).toEqual([]);
	});

	test("expectedReviewItems inclui os fatos do brief", () => {
		expect(expectedReviewItems(brief, business, "alpha")).toEqual([
			"Criação de subconta",
			"A conta do pagador é preservada.",
			"O split é aplicado no processor.",
			"Toda cobrança nasce com split.",
		]);
		// Fatos valem mesmo sem modelo de intenção.
		expect(expectedReviewItems(brief, null, "alpha")).toEqual([
			"O split é aplicado no processor.",
			"Toda cobrança nasce com split.",
		]);
	});
});
