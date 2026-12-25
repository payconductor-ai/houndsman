import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
	assertClaudeProvider,
	ClaudeStream,
	claudeArgs,
	claudeEnv,
} from "../core/hunt/claude-runner";
import { harnessKind } from "../core/hunt/harness";
import { TurnGuard } from "../core/hunt/turn-guard";
import { ProjectConfig } from "../core/project-config";

const PRICE = { input: 1, output: 2, cacheRead: 0.1 };

function message(id: string, block: Record<string, unknown>): string {
	return JSON.stringify({
		type: "assistant",
		message: { id, content: [block], usage: { input_tokens: 100, output_tokens: 0 } },
	});
}

function result(total: number, session = "s1"): string {
	return JSON.stringify({
		type: "result",
		subtype: "success",
		result: "{}",
		session_id: session,
		num_turns: 9,
		total_cost_usd: total,
		usage: {
			input_tokens: 100,
			cache_creation_input_tokens: 50,
			cache_read_input_tokens: 1_000,
			output_tokens: 200,
		},
	});
}

const thinking = { type: "thinking", thinking: "x" };
const tool = { type: "tool_use", name: "Read", input: {} };
const text = { type: "text", text: "{}" };

function project(hunt: Record<string, unknown>): ProjectConfig {
	return new ProjectConfig({
		projectName: "p",
		watchdogIds: [],
		watchdogs: {},
		exclusions: [],
		docMappings: [],
		hunt,
	} as never);
}

describe("ClaudeStream", () => {
	test("os blocos da mesma mensagem contam um turno só", () => {
		const stream = new ClaudeStream({ price: PRICE });
		const lines = [
			message("a", thinking),
			message("a", tool),
			message("a", tool),
			message("b", thinking),
			message("b", text),
			result(9),
		].flatMap((line) => stream.translate(line));
		const events = lines.map((line) => JSON.parse(line));
		expect(events.map((event) => event.type)).toEqual([
			"assistant",
			"assistant",
			"result",
		]);
		expect(events[2].num_turns).toBe(2);
	});

	test("o turno com ferramenta sai na hora, para o limite agir", () => {
		const stream = new ClaudeStream({ price: PRICE });
		const guard = new TurnGuard(1);
		const [line] = [message("a", thinking), message("a", tool)].flatMap((raw) =>
			stream.translate(raw),
		);
		expect(guard.feed(line).send).toContain("interrupt");
	});

	test("o custo usa o preço do modelo, não o que o CLI informa", () => {
		const [line] = new ClaudeStream({ price: PRICE }).translate(result(9));
		// 150 de entrada, 200 de saída e 1.000 de cache.
		expect(JSON.parse(line).total_cost_usd).toBeCloseTo(0.00065, 8);
	});

	test("sem preço conhecido o custo fica ausente", () => {
		const [line] = new ClaudeStream({}).translate(result(9));
		expect(JSON.parse(line).total_cost_usd).toBeUndefined();
	});

	test("com modelo da Anthropic, desconta o acumulado já contado na sessão", () => {
		const costs = new Map<string, number>();
		const cost = (raw: string): number => {
			const [line] = new ClaudeStream({ ownCost: true, costs }).translate(raw);
			return JSON.parse(line).total_cost_usd;
		};
		expect(cost(result(1))).toBeCloseTo(1);
		expect(cost(result(1.25))).toBeCloseTo(0.25);
		expect(cost(result(0.5, "s2"))).toBeCloseTo(0.5);
	});
});

describe("Claude CLI: processo", () => {
	test("não herda a configuração nem as chaves do usuário", () => {
		const env = claudeEnv(
			"deepseek/deepseek-flash",
			"chave",
			{
				PATH: "p",
				ANTHROPIC_API_KEY: "pessoal",
				CLAUDE_CODE_USE_BEDROCK: "1",
				HOUNDSMAN_OPENAI_API_KEY: "outra",
			},
			"home",
		);
		expect(env.PATH).toBe("p");
		expect(env.ANTHROPIC_API_KEY).toBeUndefined();
		expect(env.CLAUDE_CODE_USE_BEDROCK).toBeUndefined();
		expect(env.HOUNDSMAN_OPENAI_API_KEY).toBeUndefined();
		expect(env.ANTHROPIC_AUTH_TOKEN).toBe("chave");
		expect(env.ANTHROPIC_BASE_URL).toContain("deepseek");
		expect(env.CLAUDE_CONFIG_DIR).toBe(join("home", "claude-config"));
	});

	test("modelo da Anthropic usa o endpoint padrão", () => {
		const env = claudeEnv("anthropic/claude-opus-5-6", "chave", {}, "home");
		expect(env.ANTHROPIC_BASE_URL).toBeUndefined();
		expect(env.ANTHROPIC_API_KEY).toBe("chave");
	});

	test("só oferece leitura e tira o provider do nome do modelo", () => {
		const args = claudeArgs("deepseek/deepseek-flash", "s1");
		expect(args[args.indexOf("--tools") + 1]).toBe("Read,Grep,Glob");
		expect(args[args.indexOf("--model") + 1]).toBe("deepseek-flash");
		expect(args[args.indexOf("--resume") + 1]).toBe("s1");
	});

	test("recusa provider sem endpoint compatível", () => {
		expect(() => assertClaudeProvider("openai/gpt")).toThrow("openai");
		expect(() => assertClaudeProvider("deepseek/deepseek-flash")).not.toThrow();
	});
});

test("harness: flag vence a config, maki é o padrão e nome errado falha", () => {
	expect(harnessKind(project({}))).toBe("maki");
	expect(harnessKind(project({ harness: "claude" }))).toBe("claude");
	expect(harnessKind(project({ harness: "claude" }), "maki")).toBe("maki");
	expect(() => harnessKind(project({}), "outro")).toThrow("outro");
});
