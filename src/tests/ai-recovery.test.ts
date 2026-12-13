/**
 * Recuperação de saída estruturada: JSON truncado/prosa e schema tolerante.
 *
 * Contexto: um prepare real perdeu 8 de 12 chamadas com `No object generated`
 * (JSON cortado no fim) e `response did not match schema` (item acima do teto).
 * Perder o plano inteiro por isso é desperdício — o conteúdo estava lá.
 */

import { describe, expect, test } from "bun:test";
import type { LanguageModel } from "ai";
import { z } from "zod";
import type { ModelProvider } from "../core/ai";
import { AiClient } from "../core/ai";
import { AiSdkModelProvider } from "../core/ai/ai-sdk-model-provider";
import { errorDetail } from "../core/ai/errors";
import { recoverStructuredObject } from "../core/ai/recover-object";
import { BriefPlanSchema, BusinessSummarySchema } from "../core/ai/schemas";
import {
	closeTruncatedJson,
	closeTruncatedJsonCandidates,
	extractJsonObject,
} from "../core/json-recovery";
import { ProjectConfig } from "../core/project-config";
import { fakeUsage } from "./fixtures/fake-model-provider";
import { fakeHoundsmanConfig } from "./fixtures/fake-project";

const project = new ProjectConfig(fakeHoundsmanConfig);

describe("closeTruncatedJson", () => {
	test("fecha string e estruturas abertas", () => {
		const closed = closeTruncatedJson('{"focus":["a","b');
		expect(closed).not.toBeNull();
		expect(JSON.parse(closed as string)).toEqual({ focus: ["a", "b"] });
	});

	test("descarta vírgula pendente antes de fechar", () => {
		const closed = closeTruncatedJson('{"focus":["a","b"],"questions":["c",');
		expect(JSON.parse(closed as string)).toEqual({
			focus: ["a", "b"],
			questions: ["c"],
		});
	});

	test("objeto já balanceado devolve null (nada a recuperar)", () => {
		expect(closeTruncatedJson('{"a":1}')).toBeNull();
	});

	test("texto sem objeto devolve null", () => {
		expect(closeTruncatedJson("sem json aqui")).toBeNull();
	});

	test("recua até o último valor completo quando a chave ficou pela metade", () => {
		const candidates = closeTruncatedJsonCandidates('{"focus":["a"],"quest');
		expect(candidates.length).toBeGreaterThan(1);
		const parsed = candidates
			.map((candidate) => {
				try {
					return JSON.parse(candidate);
				} catch {
					return null;
				}
			})
			.find((value) => value !== null);
		expect(parsed).toEqual({ focus: ["a"] });
	});
});

describe("recoverStructuredObject", () => {
	test("recupera plano cortado no meio de uma pergunta", () => {
		const truncated = [
			'{"focus":["Cancelamento de assinatura antes do início: consistência entre status, charge e ciclo",',
			'"Ativação de charge Scheduled no primeiro ciclo: claim atômico"],',
			'"questions":["No cancelamento antes do início, o ciclo pendente é marcado como Skipped mas não há verificação se a charge já foi promovida',
		].join("");
		const recovered = recoverStructuredObject(truncated, BriefPlanSchema);
		expect(recovered).not.toBeNull();
		expect(recovered?.output.focus).toHaveLength(2);
		expect(recovered?.output.questions).toHaveLength(1);
		expect(recovered?.note).toBe("JSON truncado fechado");
	});

	test("recupera JSON cercado de prosa", () => {
		const text =
			'Segue o plano:\n```json\n{"focus":["a"],"questions":[],"risks":[]}\n```';
		const recovered = recoverStructuredObject(text, BriefPlanSchema);
		expect(recovered?.output.focus).toEqual(["a"]);
	});

	test("trunca em vez de rejeitar texto acima do teto", () => {
		const text = JSON.stringify({
			logic: [{ statement: "x".repeat(400), file: "a.ts" }],
		});
		const recovered = recoverStructuredObject(text, BriefPlanSchema);
		expect(recovered?.output.logic[0].statement).toHaveLength(240);
	});

	test("recupera JSON cortado no meio de uma chave", () => {
		const recovered = recoverStructuredObject(
			'{"focus":["a"],"quest',
			BriefPlanSchema,
		);
		expect(recovered?.output.focus).toEqual(["a"]);
	});

	test("sem JSON utilizável devolve null", () => {
		expect(recoverStructuredObject("nada de útil", BriefPlanSchema)).toBeNull();
		expect(recoverStructuredObject("", BriefPlanSchema)).toBeNull();
	});
});

describe("schemas tolerantes", () => {
	test("plano de brief corta excedente de lista e de texto", () => {
		const plan = BriefPlanSchema.parse({
			focus: ["a", "b", "c", "d", "e", "f"],
			risks: ["r".repeat(300)],
			domain: [{ statement: "s".repeat(300), file: "f.ts" }],
		});
		expect(plan.focus).toHaveLength(5);
		expect(plan.risks[0]).toHaveLength(240);
		expect(plan.domain[0].statement).toHaveLength(240);
	});

	test("item grosseiramente inválido vira vazio sem derrubar o plano", () => {
		const plan = BriefPlanSchema.parse({ logic: [{ statement: { nope: true } }] });
		expect(plan.logic[0].statement).toBe("");
	});

	test("intenção da PR corta excedente e tolera proveniência inválida", () => {
		const plan = BusinessSummarySchema.parse({
			intent: "i".repeat(900),
			flows: Array.from({ length: 15 }, (_, index) => ({ name: `fluxo ${index}` })),
			decisions: [{ text: "decisão", provenance: "declarado" }],
		});
		expect(plan.intent).toHaveLength(800);
		expect(plan.flows).toHaveLength(12);
		expect(plan.decisions?.[0].provenance).toBeUndefined();
	});
});

describe("errorDetail", () => {
	test("issues do schema vêm antes da resposta bruta", () => {
		const error = Object.assign(new Error("No object generated"), {
			text: `resposta longa ${"x".repeat(900)}`,
			issues: [{ path: ["logic", 0, "statement"], message: "Too big" }],
			finishReason: "length",
		});
		const detail = errorDetail(error) ?? "";
		expect(detail.indexOf("issues:")).toBeLessThan(detail.indexOf("resposta:"));
		expect(detail).toContain("finishReason: length");
	});
});

describe("AiClient com saída recuperada", () => {
	const buildProvider = (recovered?: string): ModelProvider => ({
		name: "deepseek",
		modelId: "fake-model",
		async generate<T>() {
			return {
				output: { ok: true } as T,
				usage: fakeUsage(),
				finishReason: "length",
				...(recovered ? { recovered } : {}),
			};
		},
	});

	test("saída truncada mas fechada é aceita e registrada", async () => {
		const client = new AiClient({
			project,
			provider: buildProvider("JSON truncado fechado"),
		});
		const result = await client.generateObject("brief:x", {
			prompt: "oi",
			outputSchema: z.object({ ok: z.boolean() }),
		});
		expect(result.ok).toBe(true);
		expect(client.recorder.recoveries).toBe(1);
		expect(client.recorder.failures).toHaveLength(0);
		expect(client.recorder.summary.recoveries).toBe(1);
	});

	test("truncada sem recuperação continua falha", async () => {
		const client = new AiClient({ project, provider: buildProvider() });
		const result = await client.generateObject("brief:x", {
			prompt: "oi",
			outputSchema: z.object({ ok: z.boolean() }),
		});
		expect(result.ok).toBe(false);
		expect(client.recorder.recoveries).toBe(0);
	});
});

describe("extractJsonObject", () => {
	test("pega o último objeto válido de um texto concatenado", () => {
		expect(extractJsonObject('{"a":1}\ntexto\n{"b":2}')).toEqual({ b: 2 });
	});
});

/** Modelo fake com a interface v4 do AI SDK (sem rede). */
function fakeLanguageModel(text: string, finishReason = "length"): LanguageModel {
	return {
		specificationVersion: "v4",
		provider: "fake",
		modelId: "fake-model",
		supportedUrls: {},
		async doGenerate() {
			return {
				content: [{ type: "text", text }],
				finishReason,
				usage: { inputTokens: 100, outputTokens: 900, totalTokens: 1_000 },
				warnings: [],
			};
		},
		async doStream() {
			throw new Error("stream não suportado no fake");
		},
	} as unknown as LanguageModel;
}

describe("AiSdkModelProvider", () => {
	test("recupera JSON truncado em vez de falhar a chamada", async () => {
		const text =
			'{"focus":["Cancelamento antes do início: consistência entre status, charge e ciclo"],"questions":["No cancelamento antes do início, o ciclo pendente é marcado como Skipped mas não há verificação se a charge já foi promovida';
		const provider = new AiSdkModelProvider(
			"deepseek",
			"fake-model",
			fakeLanguageModel(text),
		);
		const response = await provider.generate({
			prompt: "oi",
			outputSchema: BriefPlanSchema,
		});
		expect(response.recovered).toBe("JSON truncado fechado");
		expect(response.finishReason).toBe("length");
		expect(response.output.focus).toHaveLength(1);
		expect(response.output.questions).toHaveLength(1);
	});

	test("resposta válida não passa pela recuperação", async () => {
		const provider = new AiSdkModelProvider(
			"deepseek",
			"fake-model",
			fakeLanguageModel('{"focus":["a"]}', "stop"),
		);
		const response = await provider.generate({
			prompt: "oi",
			outputSchema: BriefPlanSchema,
		});
		expect(response.recovered).toBeUndefined();
		expect(response.output.focus).toEqual(["a"]);
	});

	test("texto sem JSON continua falhando (fail-open no cliente)", async () => {
		const provider = new AiSdkModelProvider(
			"deepseek",
			"fake-model",
			fakeLanguageModel("desculpe, não consigo"),
		);
		await expect(
			provider.generate({ prompt: "oi", outputSchema: BriefPlanSchema }),
		).rejects.toThrow(/No object generated/);
	});
});
