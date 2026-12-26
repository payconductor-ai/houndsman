/** Controle de custo: limite de turnos aplicado por nós e teto por revisão. */

import { describe, expect, test } from "bun:test";
import { preparationCostUsd, priceOf } from "../core/ai/pricing";
import { limited } from "../core/concurrency";
import { CostCap, costCapNote, costLimitFor, costSummary } from "../core/hunt/cost-cap";
import { FindingVerifier } from "../core/hunt/finding-verifier";
import type { MakiProcessRunner } from "../core/hunt/maki-runner";
import { TurnGuard } from "../core/hunt/turn-guard";

const tool = JSON.stringify({
	type: "assistant",
	message: { content: [{ type: "tool_use", name: "Read" }] },
});
const text = JSON.stringify({
	type: "assistant",
	message: { content: [{ type: "text", text: "{}" }] },
});
const result = (over: Record<string, unknown> = {}): string =>
	JSON.stringify({
		type: "result",
		is_error: false,
		result: "{}",
		num_turns: 2,
		total_cost_usd: 0.01,
		usage: { input_tokens: 10, output_tokens: 1 },
		...over,
	});
const stopped = result({ is_error: true, result: "" });

describe("limite de turnos", () => {
	test("sessão dentro do limite termina sem interrupção", () => {
		const guard = new TurnGuard(3);
		expect(guard.start("oi")).toContain('"content":"oi"');
		expect(guard.feed(tool)).toEqual({});
		expect(guard.feed(text)).toEqual({});
		expect(guard.feed(result())).toEqual({ end: true });
		expect(guard.interrupted).toBe(false);
		expect(guard.output()?.total_cost_usd).toBeCloseTo(0.01);
	});

	test("no limite interrompe, pede a conclusão e soma o custo das duas partes", () => {
		const guard = new TurnGuard(2);
		guard.feed(tool);
		expect(guard.feed(tool).send).toContain('"interrupt"');
		expect(guard.feed(stopped).send).toContain("Não use mais ferramentas");
		guard.feed(text);
		expect(guard.feed(result({ num_turns: 1 }))).toEqual({ end: true });
		expect(guard.interrupted).toBe(true);
		expect(guard.output()).toMatchObject({ is_error: false, num_turns: 3 });
		expect(guard.output()?.total_cost_usd).toBeCloseTo(0.02);
	});

	test("resposta final no último turno não é interrompida", () => {
		const guard = new TurnGuard(1);
		expect(guard.feed(text)).toEqual({});
		expect(guard.interrupted).toBe(false);
	});

	test("resposta que chega junto com a interrupção é aproveitada", () => {
		const guard = new TurnGuard(1);
		guard.feed(tool);
		expect(guard.feed(result())).toEqual({ end: true });
		expect(guard.output()?.is_error).toBe(false);
	});

	test("quem ignora o pedido de conclusão é encerrado como erro", () => {
		const guard = new TurnGuard(1);
		guard.feed(tool);
		guard.feed(stopped);
		guard.feed(tool);
		guard.feed(tool);
		expect(guard.feed(tool).send).toContain('"interrupt"');
		expect(guard.feed(stopped)).toEqual({ end: true });
		expect(guard.output()?.is_error).toBe(true);
	});

	test("perto da verba em dólares interrompe mesmo com turnos sobrando", () => {
		const price = { input: 1, output: 0, cacheRead: 0 };
		const turn = JSON.stringify({
			type: "assistant",
			message: {
				content: [{ type: "tool_use", name: "Read" }],
				usage: { input_tokens: 2_000 },
			},
		});
		const guard = new TurnGuard(50, { maxUsd: 0.01, price });
		expect(guard.feed(turn)).toEqual({});
		expect(guard.feed(turn)).toEqual({});
		// Gasto 0,006 + próximo turno 0,002 + resposta 0,002 = verba.
		expect(guard.feed(turn).send).toContain('"interrupt"');
		expect(guard.costUsd).toBeCloseTo(0.006);
	});

	test("ignora linhas que não são eventos", () => {
		const guard = new TurnGuard(1);
		expect(guard.feed("log solto")).toEqual({});
		expect(guard.feed("{quebrado")).toEqual({});
		expect(guard.output()).toBeNull();
	});
});

const paid = (costUsd: number, answer: string): MakiProcessRunner => ({
	run: async () => ({
		ok: true,
		text: answer,
		stderr: "",
		exitCode: 0,
		metrics: { durationMs: 1, costUsd },
	}),
});
const request = {} as Parameters<MakiProcessRunner["run"]>[0];

describe("teto de custo", () => {
	test("cresce com a PR e para no máximo", () => {
		expect(costLimitFor(500)).toBeCloseTo(0.35);
		expect(costLimitFor(50_000)).toBe(0.6);
		expect(costLimitFor(undefined)).toBe(0.6);
		expect(costLimitFor(500, 0.2)).toBe(0.2);
		expect(costLimitFor(500, 0)).toBe(0);
	});

	test("a preparação entra na conta e a verba da verificação fica guardada", async () => {
		const cap = new CostCap(1, { preparationUsd: 0.1 });
		cap.reserveVerification();
		await cap.meter(paid(0.62, "")).run(request);
		const extra = { stage: "segunda opinião", key: "x", wantUsd: 0.1 };
		expect(await cap.acquire(extra)).toBe(false);
		cap.startVerification();
		expect(cap.allows("verificação")).toBe(true);
		await cap.meter(paid(0.2, "")).run(request);
		expect(cap.report()).toEqual({
			limitUsd: 1,
			spentUsd: 0.92,
			preparationUsd: 0.1,
			searchUsd: 0.62,
			verificationUsd: 0.2,
			skipped: ["segunda opinião"],
		});
		expect(costCapNote({ costCap: cap.report() })).toContain("segunda opinião");
	});

	test("as verbas das sessões simultâneas nunca somam mais que o teto", async () => {
		const cap = new CostCap(0.3);
		cap.allocate(new Map([...Array(10).keys()].map((id) => [`b${id}`, 0.05])));
		const grants: number[] = [];
		const runner = cap.meter({
			run: async (input) => {
				grants.push(input.maxCostUsd ?? Number.NaN);
				return paid(input.maxCostUsd ?? 0, "").run(input);
			},
		});
		await Promise.all(
			[...Array(10).keys()].map((id) =>
				runner.run({ ...request, costKey: `b${id}` }),
			),
		);
		expect(grants.reduce((sum, usd) => sum + usd, 0)).toBeCloseTo(0.3);
		expect(cap.report().spentUsd).toBeCloseTo(0.3);
	});

	test("com saldo de sobra, a sessão passa da estimativa, mas com limite", async () => {
		const grants: number[] = [];
		const cap = new CostCap(1);
		cap.allocate(new Map([["base", 0.05]]));
		const runner = cap.meter({
			run: async (input) => {
				grants.push(input.maxCostUsd ?? Number.NaN);
				return paid(0.01, "").run(input);
			},
		});
		await runner.run({ ...request, costKey: "base" });
		expect(grants[0]).toBeCloseTo(0.15);
	});

	test("etapa sem saldo espera a sobra das sessões; a de maior prioridade vai antes", async () => {
		const cap = new CostCap(0.1);
		cap.allocate(new Map([["base", 0.09]]));
		const order: string[] = [];
		const ask = async (key: string, priority: number): Promise<void> => {
			const granted = await cap.acquire({
				stage: key,
				key,
				wantUsd: 0.05,
				priority,
			});
			order.push(`${key}:${granted}`);
			if (granted) {
				await cap.meter(paid(0.05, "")).run({ ...request, costKey: key });
			}
		};
		const asks = [ask("opinião", 2), ask("retomada", 0)];
		await cap.meter(paid(0.045, "")).run({ ...request, costKey: "base" });
		await Promise.all(asks);
		expect(order).toEqual(["retomada:true", "opinião:false"]);
	});

	test("custo da preparação usa o preço do modelo e não inventa o que não conhece", () => {
		const usage = { inputTokens: 1_000_000, outputTokens: 100_000, totalTokens: 0 };
		const file = (model: string) => ({ entries: [{ model, usage }] });
		expect(preparationCostUsd(file("deepseek-flash"))).toBeCloseTo(0.21);
		expect(preparationCostUsd(file("outro"))).toBeUndefined();
		expect(preparationCostUsd(null)).toBe(0);
		expect(priceOf("deepseek/deepseek-flash")).toBeDefined();
		expect(
			preparationCostUsd({
				entries: [
					{
						model: "deepseek-flash",
						usage: { ...usage, cachedInputTokens: 1_000_000 },
					},
				],
			}),
		).toBeCloseTo(0.063);
	});

	test("limited respeita o máximo simultâneo", async () => {
		let running = 0;
		let peak = 0;
		const task = limited(2, async () => {
			peak = Math.max(peak, ++running);
			await Bun.sleep(1);
			running--;
		});
		await Promise.all(Array.from({ length: 7 }, () => task()));
		expect(peak).toBe(2);
	});

	test("zero desliga o teto e não gera aviso", async () => {
		const cap = new CostCap(0);
		await cap.meter(paid(50, "")).run(request);
		expect(cap.allows("verificação")).toBe(true);
		expect(cap.report().limitUsd).toBeUndefined();
		expect(cap.report().spentUsd).toBe(50);
		expect(costCapNote({})).toBeNull();
	});

	test("sem saldo para contestar, o achado retirado volta para a triagem", async () => {
		const cap = new CostCap(0.01);
		const answer = JSON.stringify({
			verdicts: [
				{
					id: "v1",
					verdict: "refutado",
					reason: "r",
					proof: [{ at: "a.ts:1", quote: "const valor = 1;" }],
				},
			],
		});
		const file = await new FindingVerifier({
			runner: cap.meter(paid(0.02, answer)),
			root: ".",
			model: "m",
			apiKeyEnv: "X",
			apiKey: "x",
			concurrency: 1,
			timeoutMs: 1000,
			retries: 0,
			context: { projectName: "p" },
			scope: {},
			readFile: () => "const valor = 1;",
			diffOf: () => "",
			costCap: cap,
		}).run([
			{
				watchdogId: "general",
				reviewedFiles: [],
				skipped: [],
				findings: [
					{
						rule: "r",
						severity: "attention",
						file: "a.ts",
						line: 1,
						message: "m",
						action: "a",
					},
				],
			},
		]);
		expect(file.entries[0]?.verdict).toBe("incerto");
		expect(file.totals.costUsd).toBeCloseTo(0.02);
		expect(cap.report()?.skipped).toEqual(["contestação dos vereditos"]);
	});
});

test("custo no resumo: por etapa no harness; por agente, só a preparação", () => {
	expect(costSummary(null, 0.0047)).toBe(
		"preparação US$ 0.005; revisão feita por agente, custo não medido",
	);
	expect(costSummary(null, undefined)).toContain("sem preço conhecido");
	const report = {
		costCap: {
			spentUsd: 0.13,
			preparationUsd: 0.01,
			searchUsd: 0.07,
			verificationUsd: 0.05,
		},
	};
	expect(costSummary(report, 9)).toBe(
		"US$ 0.130 (preparação US$ 0.010, busca US$ 0.070, verificação US$ 0.050)",
	);
});

describe("TurnGuard — pedido de conclusão", () => {
	const turn = JSON.stringify({
		type: "assistant",
		message: { content: [{ type: "tool_use" }] },
	});
	const result = (value: object) => JSON.stringify({ type: "result", ...value });
	const empty = result({ is_error: true, result: "", total_cost_usd: 0.01 });

	test("maki que para sozinho e sem texto recebe o pedido", () => {
		const guard = new TurnGuard(14);
		guard.feed(turn);
		expect(guard.feed(empty).send).toContain("Responda agora");
		expect(guard.interrupted).toBe(true);
	});

	test("pedido cancelado pela interrupção atrasada é repetido uma vez", () => {
		const guard = new TurnGuard(1);
		expect(guard.feed(turn).send).toContain("interrupt");
		expect(guard.feed(empty).send).toContain("Responda agora");
		expect(guard.feed(empty).send).toContain("Responda agora");
		expect(guard.feed(empty)).toEqual({ end: true });
	});

	test("a resposta depois da repetição vale e soma o custo de tudo", () => {
		const guard = new TurnGuard(1);
		guard.feed(turn);
		guard.feed(empty);
		guard.feed(empty);
		const answer = result({ is_error: false, result: "{}", total_cost_usd: 0.01 });
		expect(guard.feed(answer)).toEqual({ end: true });
		expect(guard.output()?.is_error).toBe(false);
		expect(guard.output()?.total_cost_usd).toBeCloseTo(0.03);
	});

	test("erro com texto é falha real: não pede conclusão", () => {
		const guard = new TurnGuard(14);
		guard.feed(turn);
		const error = result({ is_error: true, result: "API error (402)" });
		expect(guard.feed(error)).toEqual({ end: true });
	});
});
