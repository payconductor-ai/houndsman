/**
 * Adapter do AI SDK (`generateText` + `Output.object`).
 *
 * O resto do motor depende só de `ModelProvider`; trocar de SDK é trocar este
 * arquivo. Timeout/cancelamento vêm do `AbortSignal`.
 */

import type { LanguageModel } from "ai";
import { generateText, NoObjectGeneratedError, Output } from "ai";
import type { AiProviderKind } from "../config";
import { AiProviderError } from "./errors";
import { temperatureApplies } from "./provider-capabilities";
import { recoverStructuredObject } from "./recover-object";
import {
	type AiUsage,
	emptyUsage,
	type ModelProvider,
	type ModelRequest,
	type ModelResponse,
} from "./types";

/** Mapeia o uso do SDK de forma defensiva (campos opcionais por provider). */
export function mapUsage(raw: unknown): AiUsage {
	const usage = (raw ?? {}) as Record<string, unknown>;
	const input = numberOrZero(usage.inputTokens ?? usage.promptTokens);
	const output = numberOrZero(usage.outputTokens ?? usage.completionTokens);
	const total = numberOrZero(usage.totalTokens) || input + output;
	const details = usage.inputTokenDetails as { cacheReadTokens?: unknown } | undefined;
	const cached = numberOrZero(details?.cacheReadTokens ?? usage.cachedInputTokens);
	return {
		inputTokens: input,
		outputTokens: output,
		totalTokens: total,
		calls: 1,
		...(cached > 0 ? { cachedInputTokens: cached } : {}),
	};
}

function numberOrZero(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/**
 * Silencia o emissor default de avisos do AI SDK.
 *
 * O default usa `process.emitWarning` — com stack trace — a cada chamada, o que
 * polui o stderr do CLI. Os avisos continuam disponíveis no resultado da
 * chamada (`ModelResponse.warnings`). Um chamador que queira o comportamento
 * original basta definir `AI_SDK_LOG_WARNINGS` antes de usar o SDK.
 */
function installWarningSink(): void {
	if (globalThis.AI_SDK_LOG_WARNINGS === undefined) {
		globalThis.AI_SDK_LOG_WARNINGS = () => {};
	}
}

installWarningSink();

/** Normaliza um aviso do provider em texto legível (puro). */
export function formatSdkWarning(raw: unknown): string {
	const warning = (raw ?? {}) as Record<string, unknown>;
	const label = [warning.type, warning.feature, warning.setting]
		.filter((value): value is string => typeof value === "string" && value !== "")
		.join(": ");
	const detail =
		typeof warning.details === "string"
			? warning.details
			: typeof warning.message === "string"
				? warning.message
				: "";
	const head = label || "aviso";
	return detail ? `${head} — ${detail}` : head;
}

/** Lista de avisos do provider em texto (puro). */
export function formatSdkWarnings(raw: unknown): string[] {
	return Array.isArray(raw) ? raw.map(formatSdkWarning) : [];
}

/** Argumentos aceitos por `generateText` (inclui `providerOptions` do SDK). */
type GenerateTextArgs = Parameters<typeof generateText>[0];

/**
 * Argumentos de `generateText` derivados do pedido (puro — testável sem rede).
 *
 * `temperature` só é enviada quando o provider de fato a aplica: em thinking
 * mode (DeepSeek V4 default) o AI SDK a descarta e emite warning por chamada.
 */
export function buildGenerateTextArgs<T>(
	model: LanguageModel,
	request: ModelRequest<T>,
	provider: AiProviderKind,
	modelId: string,
) {
	const providerOptions = request.providerOptions
		? (request.providerOptions as GenerateTextArgs["providerOptions"])
		: undefined;
	const temperature =
		request.temperature !== undefined &&
		temperatureApplies(provider, modelId, request.providerOptions)
			? request.temperature
			: undefined;
	return {
		model,
		system: request.instructions,
		prompt: request.prompt,
		...(request.outputSchema
			? { output: Output.object({ schema: request.outputSchema }) }
			: {}),
		...(request.maxOutputTokens ? { maxOutputTokens: request.maxOutputTokens } : {}),
		...(providerOptions ? { providerOptions } : {}),
		...(temperature !== undefined ? { temperature } : {}),
		maxRetries: 0,
	};
}

/** Provider de modelo apoiado no AI SDK. */
export class AiSdkModelProvider implements ModelProvider {
	constructor(
		readonly name: AiProviderKind,
		readonly modelId: string,
		private readonly model: LanguageModel,
	) {}

	async generate<T>(request: ModelRequest<T>): Promise<ModelResponse<T>> {
		try {
			const result = await generateText({
				...buildGenerateTextArgs(this.model, request, this.name, this.modelId),
				...(request.signal ? { abortSignal: request.signal } : {}),
			});

			const output = request.outputSchema
				? (result.output as T)
				: ((result.text ?? "") as unknown as T);
			const warnings = formatSdkWarnings(result.warnings);
			return {
				output,
				usage: mapUsage(result.usage),
				finishReason: result.finishReason ?? "unknown",
				...(warnings.length > 0 ? { warnings } : {}),
			};
		} catch (error) {
			if (error instanceof Error && error.name === "AbortError") {
				throw new AiProviderError("Chamada de IA cancelada ou expirada.", error);
			}
			// Saída truncada/cercada de prosa: o JSON existe no texto, só não passou
			// na validação do SDK. Recuperar preserva a feature inteira.
			if (request.outputSchema && NoObjectGeneratedError.isInstance(error)) {
				const recovered = recoverStructuredObject(
					error.text ?? "",
					request.outputSchema,
				);
				if (recovered) {
					return {
						output: recovered.output,
						usage: mapUsage(error.usage),
						// O SDK não repassa o `finishReason` no erro; truncamento fechado
						// é a evidência de que a resposta bateu no teto de tokens.
						finishReason:
							error.finishReason ??
							(recovered.truncated ? "length" : "unknown"),
						warnings: [recovered.note],
						recovered: recovered.note,
					};
				}
			}
			throw new AiProviderError(
				error instanceof Error ? error.message : String(error),
				error,
			);
		}
	}
}

export { emptyUsage };
