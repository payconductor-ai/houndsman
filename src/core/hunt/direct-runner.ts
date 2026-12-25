/**
 * Chamada direta ao modelo, sem agente e sem ferramentas.
 *
 * Atende o mesmo contrato do maki, para o teto de custo valer do mesmo jeito. Serve
 * quando o prompt já traz todo o código: uma chamada em vez de dezenas de turnos.
 */

import { withConnectionRetry } from "../ai/ai-client";
import { errorMessage } from "../ai/errors";
import { type ModelPrice, tokensCostUsd } from "../ai/pricing";
import { LEAN_PROVIDER_OPTIONS } from "../ai/provider-capabilities";
import type { ModelProvider } from "../ai/types";
import type { AiProviderOptions } from "../config";
import type { MakiProcessRunner, MakiRunRequest, MakiRunResult } from "./maki-runner";

/** Teto da resposta, com folga para o raciocínio: resposta cortada é paga duas vezes. */
const MAX_OUTPUT_TOKENS = 28_000;
/** A maior resposta leva uns 2 minutos; além disso a conexão travou. */
const MAX_WAIT_MS = 180_000;

/** O raciocínio padrão gastava 13 mil tokens por grupo, a maior parte do custo. */
const LOW_EFFORT: AiProviderOptions = { deepseek: { reasoningEffort: "low" } };

export class DirectRunner implements MakiProcessRunner {
	private readonly provider: () => Promise<ModelProvider>;
	private readonly price?: ModelPrice;
	private readonly providerOptions: AiProviderOptions;

	constructor(
		provider: () => Promise<ModelProvider>,
		price?: ModelPrice,
		providerOptions: AiProviderOptions = LOW_EFFORT,
	) {
		this.providerOptions = providerOptions;
		this.provider = provider;
		this.price = price;
	}

	async run(request: MakiRunRequest): Promise<MakiRunResult> {
		const started = Date.now();
		try {
			const provider = await this.provider();
			const response = await withConnectionRetry(() =>
				provider.generate<string>({
					prompt: request.prompt,
					maxOutputTokens: MAX_OUTPUT_TOKENS,
					providerOptions: request.isSimple
						? LEAN_PROVIDER_OPTIONS
						: this.providerOptions,
					signal: AbortSignal.timeout(Math.min(request.timeoutMs, MAX_WAIT_MS)),
				}),
			);
			const { usage } = response;
			const cacheRead = usage.cachedInputTokens ?? 0;
			const input = Math.max(0, usage.inputTokens - cacheRead);
			const metrics = {
				durationMs: Date.now() - started,
				numTurns: 1,
				...(this.price
					? {
							costUsd: tokensCostUsd(this.price, {
								input,
								output: usage.outputTokens,
								cacheRead,
							}),
						}
					: {}),
				usage: {
					inputTokens: input,
					outputTokens: usage.outputTokens,
					totalTokens: usage.totalTokens,
					cacheReadInputTokens: cacheRead,
				},
			};
			// O raciocínio consumiu a resposta: o gasto conta, o texto não serve.
			if (response.finishReason === "length") {
				return { ok: false, error: "resposta truncada", metrics, stderr: "" };
			}
			return { ok: true, text: response.output, metrics, stderr: "", exitCode: 0 };
		} catch (error) {
			return {
				ok: false,
				error: errorMessage(error),
				metrics: { durationMs: Date.now() - started },
				stderr: "",
			};
		}
	}
}
