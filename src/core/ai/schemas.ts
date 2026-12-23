/**
 * Schemas Zod da camada de IA.
 *
 * Espelham os contratos existentes (`ContextSummary`) e os planos das features. Todo schema é fechado por validação: saída inválida do
 * modelo vira falha fail-open, nunca dado corrompido.
 */

import { z } from "zod";

/**
 * Texto com teto: trunca o excedente em vez de rejeitar.
 *
 * `.catch("")` degrada um campo grosseiramente inválido (objeto/número onde se
 * espera texto) em item vazio — o consumidor filtra vazios.
 */
function text(max: number) {
	return z
		.string()
		.transform((value) => (value.length > max ? value.slice(0, max) : value))
		.catch("");
}

/** Lista com teto: o excedente é descartado em vez de invalidar a saída. */
function list<T extends z.ZodTypeAny>(item: T, max: number) {
	return z
		.array(item)
		.transform((items) => items.slice(0, max))
		.catch([]);
}

/** Lista de textos com teto por item e por quantidade. */
function textList(max: number, cap: number) {
	return list(text(max), cap);
}

/** Número em `[0, 1]`; valor ausente/inválido vira `fallback`. */
function score(fallback: number) {
	return z
		.number()
		.transform((value) => Math.min(1, Math.max(0, value)))
		.catch(fallback);
}

export const SeveritySchema = z.enum(["blocking", "attention", "suggestion", "nit"]);

/** Resumo da PR (`context-summary.json`). */
export const ContextSummarySchema = z.object({
	available: z.boolean(),
	source: z
		.object({
			number: z.number().optional(),
			title: z.string().optional(),
			url: z.string().optional(),
			base: z.string().optional(),
			head: z.string().optional(),
		})
		.optional(),
	objective: text(400).optional(),
	motivation: text(480).optional(),
	changeSummary: textList(240, 6).optional(),
	planned: textList(280, 8).optional(),
	risks: textList(280, 8).optional(),
	limits: textList(280, 8).optional(),
});
export type ContextSummaryPlan = z.infer<typeof ContextSummarySchema>;

/** Pontos técnicos estruturais do resumo final (`technical-summary.json`). */
export const TechnicalSummarySchema = z.object({
	/** Parágrafo curto de abertura (opcional). */
	overview: text(600).optional(),
	highlights: list(
		z.object({
			area: text(80),
			detail: text(400),
		}),
		8,
	).default([]),
});
export type TechnicalSummaryPlan = z.infer<typeof TechnicalSummarySchema>;

/** Verificação sugerida — sempre ancorada em arquivo/símbolo quando possível. */
export const BriefCheckSchema = z.object({
	statement: text(240),
	file: text(200).optional(),
	symbol: text(120).optional(),
	/** Invariante que a verificação protege (`domain`). */
	invariant: text(200).optional(),
});
export type BriefCheck = z.infer<typeof BriefCheckSchema>;

/** Plano de revisão sugerido por IA para um brief. */
export const BriefPlanSchema = z.object({
	focus: textList(240, 5).default([]),
	questions: textList(240, 3).default([]),
	risks: textList(240, 3).default([]),
	/** Verificações de consistência lógica (fora das regras explícitas). */
	logic: list(BriefCheckSchema, 4).default([]),
	/** Riscos do domínio de negócio (fora das regras explícitas). */
	domain: list(BriefCheckSchema, 4).default([]),
});
export type BriefPlan = z.infer<typeof BriefPlanSchema>;

/** Modelo de intenção da PR (`business-summary.json`). */
export const BusinessSummarySchema = z.object({
	intent: text(800).optional(),
	flows: list(
		z.object({
			name: text(120),
			trigger: text(240).optional(),
			expected: text(400).optional(),
			files: textList(200, 20).optional(),
		}),
		12,
	).default([]),
	invariants: textList(300, 12).default([]),
	contracts: list(
		z.object({
			name: text(120),
			sides: textList(160, 8).optional(),
			expectation: text(400).optional(),
		}),
		12,
	).default([]),
	states: list(
		z.object({
			name: text(120),
			transitions: textList(200, 12).optional(),
		}),
		8,
	).default([]),
	nonGoals: textList(240, 8).optional(),
	/** Trade-offs deliberados — consequência delas não é achado. */
	decisions: list(
		z.object({
			text: text(240),
			rationale: text(240).optional(),
			/** `inferred` não suprime achado; `verified` exige `evidence`. */
			provenance: z
				.enum(["declared", "verified", "inferred"])
				.optional()
				.catch(undefined),
			evidence: text(200).optional(),
			files: textList(200, 20).optional(),
		}),
		8,
	).optional(),
	openQuestions: textList(300, 8).optional(),
});
export type BusinessSummaryPlan = z.infer<typeof BusinessSummarySchema>;

/** Hipóteses de lógica/domínio (candidatos, nunca achados). */
export const BusinessHypothesesSchema = z.object({
	hypotheses: list(
		z.object({
			file: z.string().min(1),
			kind: z.enum(["logic", "domain"]),
			statement: text(300),
			invariant: text(200).optional(),
			confidence: score(0.5),
		}),
		12,
	).default([]),
});
export type BusinessHypothesis = z.infer<
	typeof BusinessHypothesesSchema
>["hypotheses"][number];

/** Classificação de arquivos não classificados. */
export const ClassificationSchema = z.object({
	assignments: list(
		z.object({
			file: z.string(),
			watchdogId: z.string(),
			confidence: score(0.5).optional(),
		}),
		200,
	).default([]),
});
export type AiClassification = z.infer<typeof ClassificationSchema>;

/** Candidato de pré-análise (`JevCandidate`-like). */
export const CandidateSchema = z.object({
	candidates: list(
		z.object({
			file: z.string(),
			watchdogId: z.string(),
			rule: z.string(),
			severity: SeveritySchema,
			confidence: score(0.5),
			reason: z.string().optional(),
		}),
		200,
	).default([]),
});
export type AiCandidate = z.infer<typeof CandidateSchema>["candidates"][number];

/** Documentos de requisitos escolhidos entre os candidatos (`d1`, `d2`…). */
export const RequirementDocumentsSchema = z.object({
	documents: textList(8, 3).default([]),
});
export type RequirementDocuments = z.infer<typeof RequirementDocumentsSchema>;

/** Itens extraídos do documento de requisitos (conferidos depois). */
export const RequirementItemsSchema = z.object({
	items: list(
		z.object({
			doc: text(8),
			line: z.number().catch(1),
			quote: text(400),
			kind: z.enum(["rule", "limit", "out-of-scope"]).optional().catch(undefined),
			text: text(300),
		}),
		48,
	).default([]),
});
export type RequirementItems = z.infer<typeof RequirementItemsSchema>;

/** Veredito de verificação (confirma/refuta um finding ambíguo). */
export const VerifySchema = z.object({
	verdicts: list(
		z.object({
			id: z.string(),
			persisting: z.boolean(),
			confidence: score(0.5),
			reason: z.string().optional(),
		}),
		50,
	).default([]),
});
export type AiVerdict = z.infer<typeof VerifySchema>["verdicts"][number];
