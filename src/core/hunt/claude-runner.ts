/**
 * Claude Code CLI como harness local (`hunt.harness: "claude"`).
 *
 * A sessão usa o modelo e a chave do houndsman, em configuração própria: o login, os
 * hooks, os plugins e as instruções pessoais do usuário não entram na revisão.
 */

import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { type ModelPrice, tokensCostUsd } from "../ai/pricing";
import type { AiProviderKind } from "../config";
import { ENV_NAMES, env } from "../env";
import { houndsmanHome } from "../storage/paths";
import {
	type HarnessDriver,
	MAKI_REVIEW_SYSTEM_PROMPT,
	type MakiJsonOutput,
	SpawnMakiRunner,
} from "./maki-runner";

/** Só leitura: as demais ferramentas nem são oferecidas ao modelo. */
export const CLAUDE_TOOLS = "Read,Grep,Glob";

/** Esforço de raciocínio, no mesmo nível usado com o maki. */
export const CLAUDE_EFFORT = "medium";

/** Endpoint compatível com a API da Anthropic, por provider (`null` = a própria). */
const ENDPOINTS: Partial<Record<AiProviderKind, string | null>> = {
	anthropic: null,
	deepseek: "https://api.deepseek.com/anthropic",
};

/** Caracteres por token, para estimar a saída que o evento do turno não informa. */
const CHARS_PER_TOKEN = 3.5;

type ClaudeUsage = {
	input_tokens?: number;
	cache_creation_input_tokens?: number;
	cache_read_input_tokens?: number;
	output_tokens?: number;
};

type ClaudeBlock = { type?: string };

type ClaudeMessage = { id?: string; content: ClaudeBlock[]; usage?: ClaudeUsage };

type ClaudeEvent = {
	type?: string;
	message?: ClaudeMessage;
	usage?: ClaudeUsage;
	session_id?: string;
	total_cost_usd?: number;
};

/** Separa `provider/modelo`. */
function splitModel(spec: string): { provider: string; id: string } {
	const slash = spec.indexOf("/");
	return { provider: spec.slice(0, slash), id: spec.slice(slash + 1) };
}

/** Lança se o provider do modelo não atende o Claude CLI. */
export function assertClaudeProvider(spec: string): void {
	const { provider } = splitModel(spec);
	if (ENDPOINTS[provider as AiProviderKind] !== undefined) return;
	throw new Error(
		`O harness claude não atende o provider ${provider}: use ${Object.keys(ENDPOINTS).join(" ou ")}, ou o harness maki.`,
	);
}

/** Argumentos do processo (o prompt vai por stdin). */
export function claudeArgs(model: string, resume?: string): string[] {
	return [
		"-p",
		"--output-format",
		"stream-json",
		"--input-format",
		"stream-json",
		"--verbose",
		"--model",
		splitModel(model).id,
		"--effort",
		CLAUDE_EFFORT,
		// Sem `--allowed-tools`: ler fora da pasta da revisão continua negado.
		"--tools",
		CLAUDE_TOOLS,
		"--append-system-prompt",
		MAKI_REVIEW_SYSTEM_PROMPT,
		"--setting-sources",
		"user",
		"--strict-mcp-config",
		"--disable-slash-commands",
		...(resume ? ["--resume", resume] : []),
	];
}

/** Ambiente do processo filho, sem a configuração e as credenciais do usuário. */
export function claudeEnv(
	model: string,
	apiKey: string,
	parent: Record<string, string | undefined> = process.env,
	home = houndsmanHome(),
): Record<string, string | undefined> {
	const { provider, id } = splitModel(model);
	const endpoint = ENDPOINTS[provider as AiProviderKind];
	const clean = Object.fromEntries(
		Object.entries(parent).filter(
			([name]) =>
				!/^(CLAUDE|ANTHROPIC)/i.test(name) && !/^HOUNDSMAN_.*_KEY$/i.test(name),
		),
	);
	return {
		...clean,
		...(endpoint
			? { ANTHROPIC_BASE_URL: endpoint, ANTHROPIC_AUTH_TOKEN: apiKey }
			: { ANTHROPIC_API_KEY: apiKey }),
		// As tarefas internas do CLI usam estes nomes: sem eles, pediriam um Claude.
		ANTHROPIC_DEFAULT_HAIKU_MODEL: id,
		ANTHROPIC_DEFAULT_SONNET_MODEL: id,
		ANTHROPIC_DEFAULT_OPUS_MODEL: id,
		CLAUDE_CONFIG_DIR: join(home, "claude-config"),
		CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
		DISABLE_AUTOUPDATER: "1",
	};
}

/**
 * Converte o `stream-json` do Claude CLI para o formato que o `TurnGuard` lê.
 *
 * O CLI repete a mensagem a cada bloco de conteúdo, o que contaria turnos demais, e
 * acumula o custo da sessão pelo preço da Anthropic, mesmo com modelo de outro provider.
 */
export class ClaudeStream {
	private readonly price?: ModelPrice;
	private readonly ownCost: boolean;
	private readonly costs: Map<string, number>;
	private readonly emitted = new Set<string>();
	private current: { id: string; message: ClaudeMessage } | null = null;
	private turns = 0;

	/** `costs`: custo acumulado por sessão, para descontar o que já foi contado. */
	constructor(options: {
		price?: ModelPrice;
		ownCost?: boolean;
		costs?: Map<string, number>;
	}) {
		this.price = options.price;
		this.ownCost = options.ownCost ?? false;
		this.costs = options.costs ?? new Map();
	}

	/** Linhas equivalentes a uma linha do Claude CLI. */
	translate(raw: string): string[] {
		const event = parse(raw);
		if (event?.type === "assistant" && event.message)
			return this.onMessage(event.message);
		if (event?.type === "result") return this.onResult(event);
		return [];
	}

	private onMessage(message: ClaudeMessage): string[] {
		const id = message.id ?? "";
		const lines: string[] = [];
		if (this.current?.id === id) {
			this.current.message.content.push(...message.content);
		} else {
			lines.push(...this.emit());
			this.turns++;
			this.current = { id, message: { ...message, content: [...message.content] } };
		}
		// Com ferramenta o turno sai já: o limite precisa agir antes do próximo.
		if (message.content.some((block) => block.type === "tool_use")) {
			lines.push(...this.emit());
		}
		return lines;
	}

	/** Entrega a mensagem atual, uma única vez. */
	private emit(): string[] {
		if (!this.current || this.emitted.has(this.current.id)) return [];
		const { id, message } = this.current;
		this.emitted.add(id);
		const estimated = Math.ceil(
			JSON.stringify(message.content).length / CHARS_PER_TOKEN,
		);
		const usage = normalizeUsage(message.usage);
		return [
			JSON.stringify({
				type: "assistant",
				message: {
					...message,
					usage: { ...usage, output_tokens: usage.output_tokens || estimated },
				},
			}),
		];
	}

	private onResult(event: ClaudeEvent): string[] {
		const lines = this.emit();
		this.current = null;
		const usage = normalizeUsage(event.usage);
		const result = {
			...event,
			num_turns: this.turns,
			usage,
			total_cost_usd: this.costOf(event, usage),
		};
		this.turns = 0;
		return [...lines, JSON.stringify(result)];
	}

	private costOf(
		event: ClaudeEvent,
		usage: ReturnType<typeof normalizeUsage>,
	): number | undefined {
		if (this.ownCost && event.total_cost_usd !== undefined) {
			const session = event.session_id ?? "";
			const before = this.costs.get(session) ?? 0;
			this.costs.set(session, event.total_cost_usd);
			return Math.max(0, event.total_cost_usd - before);
		}
		if (!this.price) return undefined;
		return tokensCostUsd(this.price, {
			input: usage.input_tokens,
			output: usage.output_tokens,
			cacheRead: usage.cache_read_input_tokens,
		});
	}
}

/** Driver do Claude CLI para o executor de sessões. */
export function claudeDriver(binary: string, price?: ModelPrice): HarnessDriver {
	const costs = new Map<string, number>();
	return {
		name: "Claude CLI",
		command: (request) => [binary, ...claudeArgs(request.model, request.resume)],
		env: (request) => claudeEnv(request.model, request.apiKey),
		translator: (request) => {
			const ownCost = splitModel(request.model).provider === "anthropic";
			const stream = new ClaudeStream({ price, ownCost, costs });
			return (raw) => stream.translate(raw);
		},
	};
}

/** Executor de sessões com o Claude CLI. */
export function claudeRunner(binary: string, price?: ModelPrice): SpawnMakiRunner {
	return new SpawnMakiRunner(claudeDriver(binary, price), price);
}

/** Executável do Claude CLI: `HOUNDSMAN_CLAUDE_PATH` > `hunt.claudePath` > PATH. */
export function resolveClaudeBinary(configPath?: string): string | null {
	const explicit = env.claudePath ?? configPath?.trim();
	if (explicit) return resolve(explicit);
	const found = Bun.which("claude");
	return found ? nativeClaude(found) : null;
}

/** Como `resolveClaudeBinary`, mas lança erro acionável quando falta. */
export function requireClaudeBinary(configPath?: string): string {
	const binary = resolveClaudeBinary(configPath);
	if (binary && existsSync(binary)) return binary;
	throw new Error(
		`Claude CLI não encontrado${binary ? ` em ${binary}` : ""}: instale com ` +
			`\`npm install -g @anthropic-ai/claude-code\` ou defina ${ENV_NAMES.claudePath}.`,
	);
}

/**
 * Troca o atalho `.cmd` do npm pelo executável que ele chama: encerrar o atalho no
 * timeout deixaria a sessão viva, gastando.
 */
function nativeClaude(shim: string): string {
	if (process.platform !== "win32" || shim.toLowerCase().endsWith(".exe")) return shim;
	const native = join(
		dirname(shim),
		"node_modules",
		"@anthropic-ai",
		"claude-code",
		"bin",
		"claude.exe",
	);
	return existsSync(native) ? native : shim;
}

function normalizeUsage(
	usage: ClaudeUsage = {},
): Required<
	Pick<ClaudeUsage, "input_tokens" | "output_tokens" | "cache_read_input_tokens">
> &
	NonNullable<MakiJsonOutput["usage"]> {
	return {
		input_tokens:
			(usage.input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0),
		output_tokens: usage.output_tokens ?? 0,
		cache_read_input_tokens: usage.cache_read_input_tokens ?? 0,
	};
}

function parse(raw: string): ClaudeEvent | null {
	const text = raw.trim();
	if (!text.startsWith("{")) return null;
	try {
		return JSON.parse(text) as ClaudeEvent;
	} catch {
		return null;
	}
}
