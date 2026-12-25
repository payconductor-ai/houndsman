/**
 * Limite de turnos e de custo de uma sessão, aplicado pelo houndsman.
 *
 * O maki aceita `--max-turns`, mas não o respeita: nas medições, 8% das sessões
 * passavam do teto e somavam um terço do custo. A sessão roda então em modo
 * contínuo; no teto ela é interrompida e recebe um pedido para concluir com o que
 * já leu, o que preserva a leitura já paga.
 */

import { type ModelPrice, tokensCostUsd } from "../ai/pricing";
import type { MakiJsonOutput } from "./maki-runner";

/** Turnos concedidos para responder depois da interrupção. */
const CONCLUDE_TURNS = 3;

/** Pedidos de conclusão por sessão: o segundo cobre o que a interrupção atrasada cancelou. */
const MAX_CONCLUDE_REQUESTS = 2;

const CONCLUDE_PROMPT = [
	"O limite de exploração desta sessão acabou. Não use mais ferramentas.",
	"Responda agora, no formato JSON pedido, só com o que você já comprovou.",
	"O que ficou sem prova não entra como achado; em verificação, responda `incerto`.",
	"Em revisão, `reviewedFiles` só leva arquivo cuja análise terminou; os demais vão em",
	"`skipped` como `caminho (interrompido)`.",
].join(" ");

/** Reserva para a resposta final, além do custo dos turnos de conclusão. */
const ANSWER_USD = 0.002;

/** Verba da sessão e o preço usado para acompanhá-la turno a turno. */
export type SpendLimit = { maxUsd: number; price: ModelPrice };

type Phase = "explore" | "interrupting" | "concluding" | "giving-up";

/** O que o processo deve fazer depois de uma linha do maki. */
export type GuardStep = { send?: string; end?: boolean };

function line(value: unknown): string {
	return `${JSON.stringify(value)}\n`;
}

function userMessage(text: string): string {
	return line({ type: "user", message: { role: "user", content: text } });
}

/** Acompanha uma sessão contínua do maki e decide quando interrompê-la. */
export class TurnGuard {
	private phase: Phase = "explore";
	private turns = 0;
	private requests = 0;
	private concludeRequests = 0;
	private readonly results: MakiJsonOutput[] = [];
	private readonly maxTurns: number;
	private readonly spend?: SpendLimit;
	private spent = 0;

	constructor(maxTurns: number, spend?: SpendLimit) {
		this.maxTurns = maxTurns;
		this.spend = spend;
	}

	/** Custo observado até aqui (vale quando a sessão morre sem resultado). */
	get costUsd(): number {
		return this.spent;
	}

	/** Primeira mensagem da sessão. */
	start(prompt: string): string {
		return userMessage(prompt);
	}

	/** A sessão precisou ser interrompida. */
	get interrupted(): boolean {
		return this.phase !== "explore";
	}

	/** Processa uma linha do `stream-json`. */
	feed(raw: string): GuardStep {
		const event = parse(raw);
		if (event?.type === "assistant") return this.onTurn(event);
		if (event?.type === "result") return this.onResult(event as MakiJsonOutput);
		return {};
	}

	/** Resultado da sessão, com custo, turnos e tokens de todas as etapas. */
	output(): MakiJsonOutput | null {
		const last = this.results.at(-1);
		if (!last) return null;
		const sum = (pick: (item: MakiJsonOutput) => number | undefined): number =>
			this.results.reduce((total, item) => total + (pick(item) ?? 0), 0);
		const gaveUp = this.phase === "giving-up";
		return {
			...last,
			...(gaveUp
				? { is_error: true, result: "limite de turnos atingido sem resposta." }
				: {}),
			// A duração do maki é por etapa; vale a do processo inteiro.
			duration_ms: undefined,
			num_turns: sum((item) => item.num_turns),
			total_cost_usd: sum((item) => item.total_cost_usd),
			usage: {
				input_tokens: sum((item) => item.usage?.input_tokens),
				output_tokens: sum((item) => item.usage?.output_tokens),
				cache_read_input_tokens: sum(
					(item) => item.usage?.cache_read_input_tokens,
				),
			},
		};
	}

	private onTurn(event: Record<string, unknown>): GuardStep {
		this.turns++;
		const turnUsd = this.track(event);
		// Sem ferramenta é a resposta final: não há o que interromper.
		if (!usesTool(event)) return {};
		if (this.phase === "explore" && this.exhausted(turnUsd)) {
			return this.interrupt("interrupting");
		}
		if (this.phase === "concluding" && this.turns >= CONCLUDE_TURNS) {
			return this.interrupt("giving-up");
		}
		return {};
	}

	/** Soma o custo do turno e o devolve. */
	private track(event: Record<string, unknown>): number {
		if (!this.spend) return 0;
		const usage = (event.message as { usage?: MakiJsonOutput["usage"] } | undefined)
			?.usage;
		const usd = tokensCostUsd(this.spend.price, {
			input: usage?.input_tokens,
			output: usage?.output_tokens,
			cacheRead: usage?.cache_read_input_tokens,
		});
		this.spent += usd;
		return usd;
	}

	/** Parar agora ainda deixa verba para concluir? */
	private exhausted(turnUsd: number): boolean {
		if (this.turns >= this.maxTurns) return true;
		if (!this.spend) return false;
		// O primeiro turno paga o prompt inteiro e não representa os próximos.
		const next = this.turns === 1 ? 0 : turnUsd;
		return this.spent + next + ANSWER_USD >= this.spend.maxUsd;
	}

	private onResult(result: MakiJsonOutput): GuardStep {
		this.results.push(result);
		const text = result.result?.trim() ?? "";
		// A resposta pode chegar junto com a interrupção: ela vale.
		if (result.is_error !== true && text) return { end: true };
		// O maki às vezes para sozinho no limite, sem texto. Com texto, o erro é real
		// (API, credencial) e pedir a conclusão só repetiria a falha.
		const stopped = this.phase === "explore" && this.turns > 0 && !text;
		// Se as ferramentas do último turno terminam antes da interrupção, ela fica
		// pendente e cancela o pedido de conclusão, que volta sem turno e sem texto.
		const cancelled =
			this.phase === "concluding" &&
			this.turns === 0 &&
			!text &&
			this.concludeRequests < MAX_CONCLUDE_REQUESTS;
		if (this.phase !== "interrupting" && !stopped && !cancelled) return { end: true };
		this.concludeRequests++;
		this.phase = "concluding";
		this.turns = 0;
		return { send: userMessage(CONCLUDE_PROMPT) };
	}

	private interrupt(next: Phase): GuardStep {
		this.phase = next;
		this.requests++;
		return {
			send: line({
				type: "control_request",
				request_id: `houndsman-${this.requests}`,
				request: { subtype: "interrupt" },
			}),
		};
	}
}

function parse(raw: string): Record<string, unknown> | null {
	const text = raw.trim();
	if (!text.startsWith("{")) return null;
	try {
		return JSON.parse(text) as Record<string, unknown>;
	} catch {
		return null;
	}
}

function usesTool(event: Record<string, unknown>): boolean {
	const content = (event.message as { content?: unknown } | undefined)?.content;
	return (
		Array.isArray(content) &&
		content.some((item) => (item as { type?: unknown })?.type === "tool_use")
	);
}
