/**
 * Preço dos modelos, para somar ao custo da revisão o que o provider só informa em
 * tokens (as chamadas da preparação) e para medir uma sessão enquanto ela roda.
 */

import type { AiUsage } from "./types";

/** US$ por milhão de tokens. */
export type ModelPrice = {
	/** Entrada fora do cache. */
	input: number;
	output: number;
	/** Entrada lida do cache. */
	cacheRead: number;
};

export type ModelPrices = Readonly<Record<string, ModelPrice>>;

/** Conferidos contra o custo que o maki informa em sessões reais. */
const KNOWN_PRICES: ModelPrices = {
	"deepseek-flash": { input: 0.15, output: 0.6, cacheRead: 0.003 },
};

/** Preço do modelo (`provider/modelo` ou só `modelo`); desconhecido = `undefined`. */
export function priceOf(model: string, custom?: ModelPrices): ModelPrice | undefined {
	const id = model.slice(model.lastIndexOf("/") + 1);
	return custom?.[model] ?? custom?.[id] ?? KNOWN_PRICES[id];
}

/** Custo em dólares de um consumo de tokens. */
export function tokensCostUsd(
	price: ModelPrice,
	tokens: { input?: number; output?: number; cacheRead?: number },
): number {
	return (
		((tokens.input ?? 0) * price.input +
			(tokens.output ?? 0) * price.output +
			(tokens.cacheRead ?? 0) * price.cacheRead) /
		1_000_000
	);
}

/**
 * Custo da preparação a partir do `ai-usage.json`.
 *
 * Sem o artefato, a preparação não chamou IA (zero). Modelo sem preço conhecido
 * devolve `undefined`: custo desconhecido não pode virar zero.
 */
export function preparationCostUsd(
	aiUsage: unknown,
	custom?: ModelPrices,
): number | undefined {
	const entries = (aiUsage as { entries?: unknown } | null)?.entries;
	if (!Array.isArray(entries)) return 0;
	let total = 0;
	for (const entry of entries as { model?: string; usage?: Partial<AiUsage> }[]) {
		const price = priceOf(entry.model ?? "", custom);
		if (!price) return undefined;
		const cacheRead = entry.usage?.cachedInputTokens ?? 0;
		total += tokensCostUsd(price, {
			// O total de entrada do provider já inclui o que veio do cache.
			input: Math.max(0, (entry.usage?.inputTokens ?? 0) - cacheRead),
			output: entry.usage?.outputTokens,
			cacheRead,
		});
	}
	return total;
}
