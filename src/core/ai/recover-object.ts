/**
 * Recuperação de objeto estruturado a partir do texto bruto do modelo (puro).
 *
 * O AI SDK valida o JSON contra o schema e, na menor divergência, descarta a
 * resposta inteira. Quando o texto contém JSON válido cercado de prosa ou
 * truncado no fim, o conteúdo útil é recuperável — e perder os 12 planos de um
 * prepare por um objeto incompleto custa a revisão toda.
 */

import type { ZodType } from "zod";
import { closeTruncatedJsonCandidates, extractJsonObject } from "../json-recovery";

/** Objeto recuperado e como foi obtido (vai para o `ai-usage.json`). */
export type RecoveredObject<T> = {
	output: T;
	note: string;
	/** `true` quando o texto veio truncado e precisou ser fechado. */
	truncated: boolean;
};

/**
 * Tenta validar o texto do modelo no schema.
 *
 * Ordem: JSON válido no texto → JSON truncado fechado. Devolve `null` quando
 * nada passa no schema (aí a falha é real e a feature cai no fallback).
 */
export function recoverStructuredObject<T>(
	text: string,
	schema: ZodType<T>,
): RecoveredObject<T> | null {
	if (typeof text !== "string" || text.trim() === "") return null;

	const direct = extractJsonObject(text);
	if (direct !== null) {
		// Modelo às vezes devolve `[{…}]` em vez do objeto: um único item é o objeto.
		const single =
			Array.isArray(direct) && direct.length === 1 && isRecord(direct[0])
				? direct[0]
				: direct;
		const parsed = schema.safeParse(single);
		if (parsed.success) {
			return {
				output: parsed.data,
				note: "JSON extraído do texto",
				truncated: false,
			};
		}
	}

	const closed = closeTruncatedJsonCandidates(text);
	for (const candidate of closed) {
		const repaired = extractJsonObject(candidate);
		if (repaired === null) continue;
		const parsed = schema.safeParse(repaired);
		if (parsed.success) {
			return {
				output: parsed.data,
				note: "JSON truncado fechado",
				truncated: true,
			};
		}
	}
	return null;
}

/** Objeto simples (não array, não nulo). */
function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
