/**
 * Execução headless do maki (harness local).
 *
 * Um processo por watchdog, sem TUI: o prompt vai por stdin (`maki -p`) e o
 * houndsman lê o JSON de `--output-format json`. O watchdog não recebe
 * permissão de escrita: `write`/`edit`/`bash`/rede/`task` são negados (deny
 * vence qualquer yolo). Nenhuma config global do maki é alterada.
 */

import type { ModelPrice } from "../ai/pricing";
import { balancedObjects, extractJsonObject, tryParseJson } from "../json-recovery";
import { makiConfigEnv } from "./maki-config";
import { TurnGuard } from "./turn-guard";

export { extractJsonObject };

/** Ferramentas negadas ao watchdog (deny vence `--yolo`). */
export const MAKI_DISALLOWED_TOOLS =
	"bash,webfetch,websearch,write,edit,multiedit,edit_lines,insert_lines,task";

/**
 * Complemento ao system prompt do maki.
 *
 * O prompt nativo pede para "minimizar tokens e tool calls"; numa revisão isso
 * produz leitura rasa. Aqui a prioridade é profundidade com prova dentro do
 * orçamento de exploração declarado no brief — sem prova, descarte o achado.
 */
export const MAKI_REVIEW_SYSTEM_PROMPT = [
	"Esta sessão é uma revisão de código de um watchdog do houndsman.",
	"Profundidade vence brevidade: siga chamadores e confirme cada achado com",
	"evidência dentro do orçamento de exploração declarado no brief (leituras e",
	"buscas); sem prova no brief ou no orçamento, descarte o achado.",
	"A resposta final é sempre o objeto JSON do contrato, sem texto fora dele.",
].join(" ");

/** Pedido de execução de um watchdog. */
export type MakiRunRequest = {
	/** Prompt completo (brief + contrato). */
	prompt: string;
	/** Raiz de leitura (worktree ou clone principal). */
	cwd: string;
	/** Spec `provider/model-id`. */
	model: string;
	/** Variável nativa que o maki lê (`DEEPSEEK_API_KEY` etc.). */
	apiKeyEnv: string;
	/** Valor da chave (injetado só no processo filho). */
	apiKey: string;
	/** Sessão a retomar (retry compacto depois de saída inválida). */
	resume?: string;
	/** Teto de turnos do processo (`--max-turns` do maki). */
	maxTurns?: number;
	/** Verba da sessão em dólares: perto dela, a sessão é interrompida e conclui. */
	maxCostUsd?: number;
	/** Reserva do teto de custo usada por esta sessão. */
	costKey?: string;
	/** Tarefa simples: a chamada direta dispensa o raciocínio do modelo. */
	isSimple?: boolean;
	/** Timeout do processo (ms). */
	timeoutMs: number;
};

/** Uso de tokens normalizado. */
export type MakiUsage = {
	inputTokens?: number;
	outputTokens?: number;
	totalTokens?: number;
	cacheReadInputTokens?: number;
};

/** Métricas de uma execução. */
export type MakiRunMetrics = {
	sessionId?: string;
	durationMs: number;
	numTurns?: number;
	costUsd?: number;
	usage?: MakiUsage;
	/** Teto de turnos aplicado à passada. */
	maxTurns?: number;
	/** A passada alcançou/excedeu o teto de turnos. */
	budgetExceeded?: boolean;
};

/** Resultado de uma execução. */
export type MakiRunResult =
	| {
			ok: true;
			/** Texto final do agente (deve conter o JSON dos findings). */
			text: string;
			metrics: MakiRunMetrics;
			stderr: string;
			exitCode: number;
	  }
	| {
			ok: false;
			error: string;
			metrics: MakiRunMetrics;
			stderr: string;
			exitCode?: number;
			timedOut?: boolean;
	  };

/** Runner injetável (testes usam um fake sem processo). */
export interface MakiProcessRunner {
	run(request: MakiRunRequest): Promise<MakiRunResult>;
}

/** Saída JSON do `maki --print --output-format json`. */
export type MakiJsonOutput = {
	type?: string;
	subtype?: string;
	is_error?: boolean;
	result?: string;
	session_id?: string;
	duration_ms?: number;
	num_turns?: number;
	total_cost_usd?: number;
	usage?: {
		input_tokens?: number;
		output_tokens?: number;
		total_tokens?: number;
		cache_read_input_tokens?: number;
	};
};

/** Tipo de passada (define o orçamento de turnos). */
export type MakiPassKind =
	| "base"
	| "general"
	| "checklist"
	| "adversarial"
	| "verify"
	| "reconcile"
	| "continue"
	| "resume";

/**
 * Orçamento de turnos derivado do tamanho do brief e do número de arquivos.
 *
 * É um limite de verdade (`TurnGuard`), então acompanha a exploração que o brief
 * concede. A mediana das sessões fica entre 13 e 30 turnos.
 */
export function makiTurnBudget(
	kind: MakiPassKind,
	input: { briefChars?: number; files?: number } = {},
): number {
	const briefChars = Math.max(0, input.briefChars ?? 0);
	const files = Math.max(0, input.files ?? 0);
	const clamp = (value: number, min: number, max: number): number =>
		Math.min(max, Math.max(min, Math.round(value)));
	switch (kind) {
		case "resume":
			return 8;
		case "continue":
			return clamp(10 + files * 3, 14, 50);
		case "checklist":
			return clamp(16 + Math.ceil(files / 2), 16, 40);
		case "adversarial":
			return clamp(
				20 + Math.ceil(briefChars / 5_000) + Math.ceil(files / 2),
				24,
				45,
			);
		case "verify":
			// Refutar exige subir aos chamadores: a base é alta mesmo com um achado.
			return clamp(24 + files * 6, 30, 48);
		case "reconcile":
			return 30;
		case "general":
			return clamp(30 + Math.ceil(briefChars / 4_000) + files, 40, 80);
		default:
			return clamp(24 + Math.ceil(briefChars / 4_000) + files, 30, 50);
	}
}

/** Argumentos do processo (o prompt vai por stdin). */
export function makiArgs(model: string, resume?: string, maxTurns?: number): string[] {
	const limited = maxTurns !== undefined && maxTurns > 0;
	return [
		"-p",
		"--output-format",
		// Só o modo contínuo permite interromper a sessão no limite de turnos.
		...(limited
			? ["stream-json", "--input-format", "stream-json", "--verbose"]
			: ["json"]),
		"--model",
		model,
		"--disallowed-tools",
		MAKI_DISALLOWED_TOOLS,
		"--append-system-prompt",
		MAKI_REVIEW_SYSTEM_PROMPT,
		...(limited ? ["--max-turns", String(maxTurns)] : []),
		...(resume ? ["--resume", resume] : []),
	];
}

/** O que muda de um harness para outro na execução de uma sessão. */
export type HarnessDriver = {
	/** Nome usado nas mensagens de erro. */
	name: string;
	command(request: MakiRunRequest): string[];
	/** Ambiente completo do processo filho. */
	env(request: MakiRunRequest): Record<string, string | undefined>;
	/**
	 * Converte cada linha da saída para o `stream-json` do maki. Quem o define roda
	 * sempre em modo contínuo.
	 */
	translator?(request: MakiRunRequest): (raw: string) => string[];
};

/** Driver do maki. */
function makiDriver(binary: string): HarnessDriver {
	return {
		name: "maki",
		command: (request) => [
			binary,
			...makiArgs(request.model, request.resume, request.maxTurns),
		],
		env: (request) => ({
			...process.env,
			...makiConfigEnv(),
			[request.apiKeyEnv]: request.apiKey,
		}),
	};
}

/** Runner real, via `Bun.spawn`. */
export class SpawnMakiRunner implements MakiProcessRunner {
	private readonly driver: HarnessDriver;
	private readonly price?: ModelPrice;

	/** Sem `price`, a verba em dólares não é acompanhada: vale só o limite de turnos. */
	constructor(harness: string | HarnessDriver, price?: ModelPrice) {
		this.driver = typeof harness === "string" ? makiDriver(harness) : harness;
		this.price = price;
	}

	async run(request: MakiRunRequest): Promise<MakiRunResult> {
		const started = Date.now();
		const { name } = this.driver;
		const translate = this.driver.translator?.(request);
		const limited = request.maxTurns !== undefined && request.maxTurns > 0;
		const guard =
			limited || translate
				? new TurnGuard(
						limited ? (request.maxTurns as number) : Number.POSITIVE_INFINITY,
						request.maxCostUsd !== undefined && this.price
							? { maxUsd: request.maxCostUsd, price: this.price }
							: undefined,
					)
				: null;
		let timedOut = false;
		try {
			const proc = Bun.spawn(this.driver.command(request), {
				cwd: request.cwd,
				env: this.driver.env(request),
				stdin: "pipe",
				stdout: "pipe",
				stderr: "pipe",
			});

			try {
				if (guard) {
					proc.stdin.write(guard.start(request.prompt));
					void Promise.resolve(proc.stdin.flush()).catch(() => {});
				} else {
					proc.stdin.write(request.prompt);
					void Promise.resolve(proc.stdin.end()).catch(() => {});
				}
			} catch {
				// O processo pode ter encerrado antes de ler o stdin; o exit code
				// e o stderr abaixo explicam o motivo.
			}

			// Consome os pipes desde já para não travar em saídas grandes. Leitores
			// explícitos permitem cancelar a leitura no timeout: um filho que herda
			// os pipes segura o EOF mesmo depois que o processo direto morre.
			const stdoutReader = proc.stdout.getReader();
			const stderrReader = proc.stderr.getReader();
			const obeyLine = (raw: string): void => {
				const step = guard?.feed(raw);
				try {
					if (step?.send) {
						proc.stdin.write(step.send);
						void Promise.resolve(proc.stdin.flush()).catch(() => {});
					}
					if (step?.end) void Promise.resolve(proc.stdin.end()).catch(() => {});
				} catch {
					// O processo encerrou antes: o exit code explica.
				}
			};
			const obey = (raw: string): void => {
				for (const line of translate?.(raw) ?? [raw]) obeyLine(line);
			};
			const readAll = async (
				reader: ReadableStreamDefaultReader<Uint8Array>,
				onLine?: (line: string) => void,
			): Promise<string> => {
				const decoder = new TextDecoder();
				let text = "";
				let seen = 0;
				try {
					for (;;) {
						const { done, value } = await reader.read();
						if (done) break;
						text += decoder.decode(value, { stream: true });
						if (!onLine) continue;
						for (;;) {
							const end = text.indexOf("\n", seen);
							if (end < 0) break;
							onLine(text.slice(seen, end));
							seen = end + 1;
						}
					}
				} catch {
					// Leitura cancelada no timeout: devolve o que já chegou.
				}
				return text + decoder.decode();
			};
			const stdoutPromise = readAll(stdoutReader, guard ? obey : undefined);
			const stderrPromise = readAll(stderrReader);
			const timer = setTimeout(
				() => {
					timedOut = true;
					proc.kill();
				},
				Math.max(1_000, request.timeoutMs),
			);
			const exitCode = await proc.exited;
			clearTimeout(timer);
			if (timedOut) {
				await Promise.allSettled([stdoutReader.cancel(), stderrReader.cancel()]);
			}
			const [stdout, stderr] = await Promise.all([stdoutPromise, stderrPromise]);
			const durationMs = Date.now() - started;
			const parsed = guard?.output() ?? parseMakiOutput(stdout);
			const metrics = metricsFrom(parsed, durationMs);
			// Sessão morta no timeout não informa custo, mas gastou.
			if (metrics.costUsd === undefined && guard && guard.costUsd > 0) {
				metrics.costUsd = guard.costUsd;
			}
			applyTurnBudget(metrics, request.maxTurns, parsed);
			if (guard?.interrupted) metrics.budgetExceeded = true;

			if (timedOut) {
				return {
					ok: false,
					error: `Timeout após ${Math.round(durationMs / 1000)}s no ${name}.`,
					metrics,
					stderr,
					exitCode,
					timedOut: true,
				};
			}
			if (exitCode !== 0 || parsed?.is_error === true) {
				return {
					ok: false,
					error:
						parsed?.result?.trim() ||
						stderr.trim() ||
						`${name} saiu com código ${exitCode}.`,
					metrics,
					stderr,
					exitCode,
				};
			}
			if (typeof parsed?.result !== "string" || parsed.result.trim().length === 0) {
				return {
					ok: false,
					error: `${name} não retornou \`result\` (esperado com --output-format json).`,
					metrics,
					stderr,
					exitCode,
				};
			}
			return {
				ok: true,
				text: parsed.result,
				metrics,
				stderr,
				exitCode,
			};
		} catch (error) {
			return {
				ok: false,
				error:
					error instanceof Error
						? `Falha ao executar o ${name}: ${error.message}`
						: `Falha ao executar o ${name}: ${String(error)}`,
				metrics: { durationMs: Date.now() - started },
				stderr: "",
			};
		}
	}
}

/** Extrai o objeto JSON do stdout do maki (linha única ou objeto completo). */
export function parseMakiOutput(stdout: string): MakiJsonOutput | null {
	const whole = tryParseJson(stdout.trim());
	if (whole.ok && isObject(whole.value)) return whole.value as MakiJsonOutput;

	// Objeto indentado precedido por log: o scan por linha não enxerga o
	// objeto inteiro, então usamos os objetos balanceados do texto.
	const objects = balancedObjects(stdout);
	for (let index = objects.length - 1; index >= 0; index--) {
		const parsed = tryParseJson(objects[index]);
		if (!parsed.ok || !isObject(parsed.value)) continue;
		const value = parsed.value as Record<string, unknown>;
		if (typeof value.type === "string" || typeof value.result === "string") {
			return value as MakiJsonOutput;
		}
	}

	const lines = stdout.split(/\r?\n/);
	for (let index = lines.length - 1; index >= 0; index--) {
		const line = lines[index].trim();
		if (!line.startsWith("{")) continue;
		const parsed = tryParseJson(line);
		if (parsed.ok && isObject(parsed.value)) return parsed.value as MakiJsonOutput;
	}
	return null;
}

/**
 * Extrai o JSON dos findings da resposta final do agente.
 *
 * No `--output-format json` o maki devolve em `result` **todo** o texto do
 * agente (narração + blocos intermediários + resposta final), não só a última
 * mensagem. Por isso a busca é do fim para o começo: o relatório válido é o
 * último objeto, não o primeiro `{` do texto.
 */

/**
 * Objetos `{…}` de nível superior no texto (ignora chaves dentro de strings).
 *
 * Sem isso, o fallback "primeiro `{` até último `}`" atravessava várias
 * mensagens concatenadas e produzia um JSON inválido.
 */

/** Normaliza as métricas do JSON do maki. */
export function metricsFrom(
	output: MakiJsonOutput | null,
	durationMs: number,
): MakiRunMetrics {
	const usage = output?.usage;
	return {
		sessionId: typeof output?.session_id === "string" ? output.session_id : undefined,
		durationMs: numberOr(output?.duration_ms) ?? durationMs,
		numTurns: numberOr(output?.num_turns),
		costUsd: numberOr(output?.total_cost_usd),
		usage: usage
			? {
					inputTokens: numberOr(usage.input_tokens),
					outputTokens: numberOr(usage.output_tokens),
					totalTokens: numberOr(usage.total_tokens),
					cacheReadInputTokens: numberOr(usage.cache_read_input_tokens),
				}
			: undefined,
	};
}

/** Registra o teto de turnos e sinaliza quando a passada o alcançou. */
function applyTurnBudget(
	metrics: MakiRunMetrics,
	maxTurns: number | undefined,
	output: MakiJsonOutput | null,
): void {
	if (!maxTurns || maxTurns <= 0) return;
	metrics.maxTurns = maxTurns;
	const subtype =
		typeof output?.subtype === "string" ? output.subtype.toLowerCase() : "";
	const result = typeof output?.result === "string" ? output.result.toLowerCase() : "";
	const exceeded =
		subtype.includes("max_turn") ||
		subtype.includes("max-turn") ||
		/max(?:imum)?\s*(?:turns?|turnos?)|limite de turnos|turn limit/.test(result) ||
		(metrics.numTurns !== undefined && metrics.numTurns >= maxTurns);
	if (exceeded) metrics.budgetExceeded = true;
}

function numberOr(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
