/**
 * Harness local — prompt, parser de saída, runner e política de retry.
 *
 * Testa o `core/hunt` sem processo real: o `MakiProcessRunner` é injetado.
 * A execução via `Bun.spawn` é coberta em plataformas POSIX nos testes abaixo.
 */

import { afterEach, describe, expect, test } from "bun:test";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineHoundsmanConfig } from "../core/config";
import { CostCap, costCapNote } from "../core/hunt/cost-cap";
import { type HuntEvent, HuntRunner, mergeChunkResults } from "../core/hunt/hunt-runner";
import { requireMakiModel, resolveMakiModel } from "../core/hunt/maki-model";
import {
	renderAdversarialPrompt,
	renderBookkeepingPrompt,
	renderChecklistSuffix,
	renderHuntPrompt,
	renderResumeSuffix,
} from "../core/hunt/maki-prompt";
import {
	extractJsonObject,
	MAKI_DISALLOWED_TOOLS,
	MAKI_REVIEW_SYSTEM_PROMPT,
	type MakiProcessRunner,
	makiArgs,
	makiTurnBudget,
	parseMakiOutput,
	SpawnMakiRunner,
} from "../core/hunt/maki-runner";
import {
	briefRules,
	businessScore,
	chooseBusinessSummary,
	expectedReviewItems,
	isMaterialGap,
	mergeFindings,
	missingReviewItems,
	missingRuleChecks,
	parseReviewChecks,
	parseRuleChecks,
	summarizeRuleChecks,
	withInferredRule,
} from "../core/hunt/review-checks";
import { ProjectConfig } from "../core/project-config";
import type { ReviewRecord } from "../core/storage/types";
import { ReviewWorkArea } from "../core/storage/work-area";
import { defineWatchdog } from "../core/types";

const config = defineHoundsmanConfig({
	projectName: "Hunt Test",
	watchdogs: {
		alpha: defineWatchdog({
			id: "alpha",
			name: "Alpha",
			description: "alpha",
			scope: "src/alpha/**",
			classify: [{ value: "^src/alpha/" }],
			rules: [{ severity: "attention", text: "Evitar any." }],
			contextFiles: [],
		}),
		beta: defineWatchdog({
			id: "beta",
			name: "Beta",
			description: "beta",
			scope: "src/beta/**",
			classify: [{ value: "^src/beta/" }],
			rules: [{ severity: "attention", text: "Evitar console.log." }],
			contextFiles: [],
		}),
	},
	exclusions: [],
	docMappings: [],
});

const project = new ProjectConfig(config);

/** Review fake (o staging só precisa de id/branch). */
function fakeReview(root: string): ReviewRecord {
	const now = "2026-01-01T00:00:00.000Z";
	return {
		id: "review-hunt",
		repoKey: "repo",
		repoRoot: root,
		branch: "main",
		slug: "main",
		status: "reviewing",
		createdAt: now,
		updatedAt: now,
	};
}

/** Staging temporário com briefs prontos. */
function makeWork(ids: string[]): {
	root: string;
	work: ReviewWorkArea;
	cleanup: () => void;
} {
	const root = mkdtempSync(join(tmpdir(), "houndsman-hunt-"));
	const work = new ReviewWorkArea(fakeReview(root), root);
	work.ensure();
	// Arquivos reais: o checklist agora só aceita `at` que existe em disco.
	const files = new Set(["src/alpha/a.ts", ...ids.map((id) => `src/${id}/a.ts`)]);
	for (const file of files) {
		mkdirSync(join(root, "src", file.split("/")[1]), { recursive: true });
		writeFileSync(join(root, file), "linha 1\nlinha 2\nlinha 3\n", "utf8");
	}
	for (const id of ids) work.writeBrief(id, `brief de ${id}`);
	return { root, work, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

function reportJson(watchdogId: string, findings = 1): string {
	return JSON.stringify({
		watchdogId,
		reviewedFiles: [`src/${watchdogId}/a.ts`],
		skipped: [],
		findings: Array.from({ length: findings }, (_, index) => ({
			rule: "Evitar any",
			severity: "attention",
			file: `src/${watchdogId}/a.ts`,
			line: index + 1,
			message: "any detectado",
			action: "tipar",
		})),
	});
}

/**
 * Relatório de uma passada extra: repete o achado da passada base (mesma regra,
 * outro trecho) e traz um achado novo — a união deve colapsar a repetição.
 */
function reportJsonWithRepeat(watchdogId: string): string {
	return JSON.stringify({
		watchdogId,
		reviewedFiles: [`src/${watchdogId}/a.ts`],
		skipped: [],
		findings: [
			{
				rule: "Evitar any",
				severity: "attention",
				file: `src/${watchdogId}/a.ts`,
				line: 1,
				message: "any detectado",
				action: "tipar",
			},
			{
				rule: "Promover: tipagem explícita",
				severity: "suggestion",
				file: `src/${watchdogId}/a.ts`,
				line: 2,
				message: "tipo inferido",
				action: "tipar",
			},
		],
	});
}

describe("maki — contrato de execução", () => {
	test("args são headless e negam escrita/bash/rede sem yolo/trust", () => {
		const args = makiArgs("deepseek/deepseek-v4-pro");
		expect(args).toEqual([
			"-p",
			"--output-format",
			"json",
			"--model",
			"deepseek/deepseek-v4-pro",
			"--disallowed-tools",
			MAKI_DISALLOWED_TOOLS,
			"--append-system-prompt",
			MAKI_REVIEW_SYSTEM_PROMPT,
		]);
		expect(args).not.toContain("--yolo");
		expect(args).not.toContain("--trust");
		expect(MAKI_REVIEW_SYSTEM_PROMPT).toContain("Profundidade vence brevidade");
		expect(MAKI_REVIEW_SYSTEM_PROMPT).toContain("orçamento de exploração");
		expect(MAKI_REVIEW_SYSTEM_PROMPT).not.toContain("não economize");
		for (const tool of ["bash", "write", "edit", "task", "webfetch"]) {
			expect(MAKI_DISALLOWED_TOOLS.split(",")).toContain(tool);
		}
	});

	test("orçamento de turnos entra nos args e cresce com brief/arquivos", () => {
		const withTurns = makiArgs("deepseek/deepseek-v4-pro", undefined, 40);
		expect(withTurns).toContain("--max-turns");
		expect(withTurns[withTurns.indexOf("--max-turns") + 1]).toBe("40");
		const small = makiTurnBudget("base", { briefChars: 1_000, files: 1 });
		const large = makiTurnBudget("base", { briefChars: 60_000, files: 20 });
		expect(large).toBeGreaterThan(small);
		expect(makiTurnBudget("resume", { briefChars: 60_000, files: 20 })).toBe(8);
		expect(makiTurnBudget("checklist", { briefChars: 1, files: 0 })).toBe(16);
		expect(makiTurnBudget("general", { briefChars: 1_000_000, files: 500 })).toBe(80);
	});

	test("prompt inclui brief e proíbe escrita", () => {
		const prompt = renderHuntPrompt({
			projectName: "Proj",
			watchdogId: "alpha",
			brief: "# Brief alpha",
		});
		expect(prompt).toContain("# Brief alpha");
		expect(prompt).toContain("não escreva arquivos");
		expect(prompt).toContain('"watchdogId": "alpha"');
	});

	test("resume entra nos args do maki e o sufixo é compacto", () => {
		expect(makiArgs("deepseek/deepseek-v4-pro", "sess-1")).toContain("--resume");
		expect(makiArgs("deepseek/deepseek-v4-pro", "sess-1")).toContain("sess-1");
		expect(makiArgs("deepseek/deepseek-v4-pro")).not.toContain("--resume");
		const suffix = renderResumeSuffix("sem JSON", "alpha");
		expect(suffix).toContain("sessão retomada");
		expect(suffix).toContain('"watchdogId": "alpha"');
		expect(suffix).not.toContain("## Brief");
	});

	test("extrai JSON puro, cercado por markdown ou texto", () => {
		const payload = { watchdogId: "alpha", findings: [] };
		expect(extractJsonObject(JSON.stringify(payload))).toEqual(payload);
		expect(
			extractJsonObject(`\`\`\`json\n${JSON.stringify(payload)}\n\`\`\``),
		).toEqual(payload);
		expect(extractJsonObject(`Aqui está:\n${JSON.stringify(payload)}\nfim`)).toEqual(
			payload,
		);
		expect(extractJsonObject("sem json")).toBeNull();
	});

	test("extrai o último objeto quando o result concatena a narração do agente", () => {
		const first = { businessSummary: { flows: [] }, note: "rascunho" };
		const last = { watchdogId: "general", findings: [] };
		const transcript = [
			"Vou revisar o diff. {isso não é JSON}",
			JSON.stringify(first),
			"Agora tenho evidências. Segue o relatório:",
			`\`\`\`json\n${JSON.stringify(last, null, 2)}\n\`\`\``,
		].join("\n");
		expect(extractJsonObject(transcript)).toEqual(last);

		const withoutFence = `narração com { e } no meio\n${JSON.stringify(first)}\nfinal:\n${JSON.stringify(last)}`;
		expect(extractJsonObject(withoutFence)).toEqual(last);
	});

	test("parseia o JSON do maki (linha única e multi-linha)", () => {
		const single = '{"type":"result","result":"ok","session_id":"s1"}';
		expect(parseMakiOutput(single)?.result).toBe("ok");

		const pretty = JSON.stringify(
			{ type: "result", result: "ok", total_cost_usd: 0.5 },
			null,
			2,
		);
		expect(parseMakiOutput(pretty)?.total_cost_usd).toBe(0.5);
		expect(parseMakiOutput(`log\n${single}`)?.session_id).toBe("s1");
		expect(parseMakiOutput(`log antes\n${pretty}\nlog depois`)?.result).toBe("ok");
		expect(parseMakiOutput("nada")).toBeNull();
	});
});

describe("maki — modelo e credencial", () => {
	const original = {
		deepseek: process.env.HOUNDSMAN_DEEP_SEEK_API_KEY,
		openai: process.env.HOUNDSMAN_OPENAI_API_KEY,
	};

	afterEach(() => {
		if (original.deepseek === undefined)
			delete process.env.HOUNDSMAN_DEEP_SEEK_API_KEY;
		else process.env.HOUNDSMAN_DEEP_SEEK_API_KEY = original.deepseek;
		if (original.openai === undefined) delete process.env.HOUNDSMAN_OPENAI_API_KEY;
		else process.env.HOUNDSMAN_OPENAI_API_KEY = original.openai;
	});

	test("deriva deepseek/<model> e injeta DEEPSEEK_API_KEY", () => {
		process.env.HOUNDSMAN_DEEP_SEEK_API_KEY = "sk-deepseek";
		const model = requireMakiModel(project);
		expect(model.spec).toBe("deepseek/deepseek-flash");
		expect(model.apiKeyEnv).toBe("DEEPSEEK_API_KEY");
		expect(model.apiKey).toBe("sk-deepseek");
	});

	test("prefixo reconhecido troca provider e credencial", () => {
		process.env.HOUNDSMAN_OPENAI_API_KEY = "sk-openai";
		const model = resolveMakiModel(project, "openai/gpt-5");
		expect(model.spec).toBe("openai/gpt-5");
		expect(model.provider).toBe("openai");
		expect(model.apiKeyEnv).toBe("OPENAI_API_KEY");
		expect(model.apiKey).toBe("sk-openai");
	});

	test("sem chave, requireMakiModel falha com a env correta", () => {
		delete process.env.HOUNDSMAN_DEEP_SEEK_API_KEY;
		expect(() => requireMakiModel(project)).toThrow("HOUNDSMAN_DEEP_SEEK_API_KEY");
	});
});

describe("HuntRunner", () => {
	test("grava findings e agrega métricas", async () => {
		const staging = makeWork(["alpha", "beta"]);
		try {
			const runner = new HuntRunner({
				work: staging.work,
				root: staging.root,
				projectName: "Proj",
				model: "deepseek/deepseek-v4-pro",
				apiKeyEnv: "DEEPSEEK_API_KEY",
				apiKey: "sk",
				concurrency: 2,
				timeoutMs: 10_000,
				retries: 1,
				runner: {
					run: async (request) => {
						const id = request.prompt.includes("brief de alpha")
							? "alpha"
							: "beta";
						return {
							ok: true,
							text: reportJson(id),
							metrics: {
								durationMs: 10,
								costUsd: 0.01,
								sessionId: `s-${id}`,
								numTurns: 2,
								usage: {
									totalTokens: 100,
									inputTokens: 60,
									outputTokens: 40,
								},
							},
							stderr: "",
							exitCode: 0,
						};
					},
				},
			});

			const report = await runner.run(["alpha", "beta"]);
			expect(report.totals.watchdogs).toBe(2);
			expect(report.totals.done).toBe(2);
			expect(report.totals.failed).toBe(0);
			expect(report.totals.findings).toBe(2);
			expect(report.totals.reviewedFiles).toBe(2);
			expect(report.totals.findingsPer10Reviewed).toBe(10);
			expect(report.totals.costUsd).toBeCloseTo(0.02);
			expect(report.totals.totalTokens).toBe(200);
			expect(report.totals.budgetExceeded).toBe(0);
			expect(staging.work.readFindings(["alpha", "beta"]).pending).toEqual([]);
		} finally {
			staging.cleanup();
		}
	});

	test("aplica teto de turnos por passada e registra budgetExceeded", async () => {
		const staging = makeWork(["alpha"]);
		try {
			const turns: (number | undefined)[] = [];
			const runner = new HuntRunner({
				work: staging.work,
				root: staging.root,
				projectName: "Proj",
				model: "deepseek/deepseek-v4-pro",
				apiKeyEnv: "DEEPSEEK_API_KEY",
				apiKey: "sk",
				concurrency: 1,
				timeoutMs: 10_000,
				retries: 0,
				runner: {
					run: async (request) => {
						turns.push(request.maxTurns);
						return {
							ok: true,
							text: reportJson("alpha"),
							metrics: { durationMs: 5, numTurns: 500 },
							stderr: "",
							exitCode: 0,
						};
					},
				},
			});

			const report = await runner.run(["alpha"]);
			expect(turns[0]).toBeGreaterThan(0);
			expect(report.watchdogs[0].budgetExceeded).toBe(true);
			expect(report.totals.budgetExceeded).toBe(1);
		} finally {
			staging.cleanup();
		}
	});

	test("pré-passe de intenção reutiliza o modelo do commit sem --refresh-intent", async () => {
		const staging = makeWork(["alpha"]);
		staging.work.writeBusinessBrief("# Brief de intenção");
		staging.work.writeBusinessSummary({
			source: "ai",
			headSha: "abc1234",
			intent: "Entregar split e renovação",
			flows: [
				{ name: "Criação", files: ["src/alpha/a.ts"] },
				{ name: "Renovação", files: ["src/alpha/a.ts"] },
				{ name: "Cancelamento", files: ["src/alpha/a.ts"] },
			],
			invariants: ["split sempre presente"],
			contracts: [{ name: "SplitPort", sides: ["src/alpha/a.ts"] }],
			states: [],
			decisions: [{ text: "retry fire-and-forget por decisão" }],
		});
		try {
			let intentCalls = 0;
			const runner = new HuntRunner({
				work: staging.work,
				root: staging.root,
				projectName: "Proj",
				model: "deepseek/deepseek-v4-pro",
				apiKeyEnv: "DEEPSEEK_API_KEY",
				apiKey: "sk",
				concurrency: 1,
				timeoutMs: 10_000,
				retries: 2,
				runner: {
					run: async (request) => {
						if (request.prompt.includes("passo de intenção")) intentCalls++;
						return {
							ok: true,
							text: reportJson("alpha"),
							metrics: { durationMs: 5 },
							stderr: "",
							exitCode: 0,
						};
					},
				},
			});

			const report = await runner.run(["alpha"]);
			expect(intentCalls).toBe(0);
			expect(report.business).toBe("ai");
			const summary = staging.work.readBusinessSummary();
			expect(summary?.source).toBe("ai");
			expect(summary?.flows).toHaveLength(3);
			expect(summary?.headSha).toBe("abc1234");
		} finally {
			staging.cleanup();
		}
	});

	test("--refresh-intent reexecuta o pré-passe de um modelo de revisor", async () => {
		const staging = makeWork(["alpha"]);
		staging.work.writeBusinessBrief("# Brief de intenção");
		staging.work.writeBusinessSummary({
			source: "reviewer",
			headSha: "abc1234",
			intent: "Entregar split e renovação",
			flows: [
				{ name: "Criação", files: ["src/alpha/a.ts"] },
				{ name: "Renovação", files: ["src/alpha/a.ts"] },
				{ name: "Cancelamento", files: ["src/alpha/a.ts"] },
			],
			invariants: ["split sempre presente"],
			contracts: [{ name: "SplitPort", sides: ["src/alpha/a.ts"] }],
			states: [],
			decisions: [{ text: "retry fire-and-forget por decisão" }],
		});
		try {
			let intentCalls = 0;
			const runner = new HuntRunner({
				work: staging.work,
				root: staging.root,
				projectName: "Proj",
				model: "deepseek/deepseek-v4-pro",
				apiKeyEnv: "DEEPSEEK_API_KEY",
				apiKey: "sk",
				concurrency: 1,
				timeoutMs: 10_000,
				retries: 0,
				refreshIntent: true,
				runner: {
					run: async (request) => {
						if (request.prompt.includes("passo de intenção")) {
							intentCalls++;
							return {
								ok: true,
								text: JSON.stringify({
									intent: "Entregar o split",
									flows: [
										{ name: "Renovação", files: ["src/alpha/a.ts"] },
									],
									invariants: [],
									contracts: [],
									states: [],
								}),
								metrics: { durationMs: 5 },
								stderr: "",
								exitCode: 0,
							};
						}
						return {
							ok: true,
							text: reportJson("alpha"),
							metrics: { durationMs: 5 },
							stderr: "",
							exitCode: 0,
						};
					},
				},
			});

			const report = await runner.run(["alpha"]);
			expect(intentCalls).toBe(1);
			expect(report.business).toBe("reviewer");
			const summary = staging.work.readBusinessSummary();
			expect(summary?.source).toBe("reviewer");
			expect(summary?.flows).toHaveLength(1);
		} finally {
			staging.cleanup();
		}
	});

	test("pré-passe de intenção grava o modelo antes dos watchdogs", async () => {
		const staging = makeWork(["alpha"]);
		staging.work.writeBusinessBrief("# Brief de intenção");
		try {
			let intentCalls = 0;
			const runner = new HuntRunner({
				work: staging.work,
				root: staging.root,
				projectName: "Proj",
				model: "deepseek/deepseek-v4-pro",
				apiKeyEnv: "DEEPSEEK_API_KEY",
				apiKey: "sk",
				concurrency: 1,
				timeoutMs: 10_000,
				retries: 0,
				runner: {
					run: async (request) => {
						if (request.prompt.includes("passo de intenção")) {
							intentCalls++;
							return {
								ok: true,
								text: JSON.stringify({
									intent: "Entregar o split",
									flows: [
										{ name: "Renovação", files: ["src/alpha/a.ts"] },
									],
									invariants: ["split sempre presente"],
									contracts: [],
									states: [],
								}),
								metrics: { durationMs: 5 },
								stderr: "",
								exitCode: 0,
							};
						}
						return {
							ok: true,
							text: reportJson("alpha"),
							metrics: { durationMs: 5 },
							stderr: "",
							exitCode: 0,
						};
					},
				},
			});

			const report = await runner.run(["alpha"]);
			expect(intentCalls).toBe(1);
			expect(report.business).toBe("reviewer");
			const summary = staging.work.readBusinessSummary();
			expect(summary?.source).toBe("reviewer");
			expect(summary?.intent).toBe("Entregar o split");
			expect(summary?.invariants).toEqual(["split sempre presente"]);
		} finally {
			staging.cleanup();
		}
	});

	test("repete uma vez quando a saída não tem JSON válido", async () => {
		const staging = makeWork(["alpha"]);
		try {
			const prompts: string[] = [];
			let calls = 0;
			const runner = new HuntRunner({
				work: staging.work,
				root: staging.root,
				projectName: "Proj",
				model: "deepseek/deepseek-v4-pro",
				apiKeyEnv: "DEEPSEEK_API_KEY",
				apiKey: "sk",
				concurrency: 1,
				timeoutMs: 10_000,
				retries: 1,
				runner: {
					run: async (request) => {
						prompts.push(request.prompt);
						calls++;
						return calls === 1
							? {
									ok: true,
									text: "não é json",
									metrics: { durationMs: 5 },
									stderr: "",
									exitCode: 0,
								}
							: {
									ok: true,
									text: reportJson("alpha"),
									metrics: { durationMs: 5 },
									stderr: "",
									exitCode: 0,
								};
					},
				},
			});

			const report = await runner.run(["alpha"]);
			expect(calls).toBe(2);
			expect(report.watchdogs[0].attempts).toBe(2);
			expect(report.watchdogs[0].status).toBe("done");
			expect(prompts[1]).toContain("Correção obrigatória");
		} finally {
			staging.cleanup();
		}
	});

	test("emite evento de retry antes da segunda tentativa", async () => {
		const staging = makeWork(["alpha"]);
		try {
			const events: HuntEvent[] = [];
			let calls = 0;
			const runner = new HuntRunner({
				work: staging.work,
				root: staging.root,
				projectName: "Proj",
				model: "deepseek/deepseek-v4-pro",
				apiKeyEnv: "DEEPSEEK_API_KEY",
				apiKey: "sk",
				concurrency: 1,
				timeoutMs: 10_000,
				retries: 1,
				onEvent: (event) => events.push(event),
				runner: {
					run: async () => {
						calls++;
						return calls === 1
							? {
									ok: true,
									text: "não é json",
									metrics: { durationMs: 5 },
									stderr: "",
									exitCode: 0,
								}
							: {
									ok: true,
									text: reportJson("alpha"),
									metrics: { durationMs: 5 },
									stderr: "",
									exitCode: 0,
								};
					},
				},
			});

			await runner.run(["alpha"]);
			const retry = events.find((event) => event.type === "retry");
			expect(retry).toMatchObject({
				type: "retry",
				watchdogId: "alpha",
				attempt: 1,
				maxAttempts: 2,
			});
			expect(events.some((event) => event.type === "done")).toBe(true);
		} finally {
			staging.cleanup();
		}
	});

	test("falha após os retries e não grava findings", async () => {
		const staging = makeWork(["alpha"]);
		try {
			const runner = new HuntRunner({
				work: staging.work,
				root: staging.root,
				projectName: "Proj",
				model: "deepseek/deepseek-v4-pro",
				apiKeyEnv: "DEEPSEEK_API_KEY",
				apiKey: "sk",
				concurrency: 1,
				timeoutMs: 10_000,
				retries: 1,
				runner: {
					run: async () => ({
						ok: true,
						text: "{}",
						metrics: { durationMs: 1 },
						stderr: "",
						exitCode: 0,
					}),
				},
			});

			const report = await runner.run(["alpha"]);
			expect(report.watchdogs[0].status).toBe("failed");
			expect(report.watchdogs[0].error).toContain("watchdogId");
			expect(existsSync(staging.work.findingFile("alpha"))).toBe(false);
		} finally {
			staging.cleanup();
		}
	});

	test("watchdogId divergente é rejeitado", async () => {
		const staging = makeWork(["alpha"]);
		try {
			const runner = new HuntRunner({
				work: staging.work,
				root: staging.root,
				projectName: "Proj",
				model: "deepseek/deepseek-v4-pro",
				apiKeyEnv: "DEEPSEEK_API_KEY",
				apiKey: "sk",
				concurrency: 1,
				timeoutMs: 10_000,
				retries: 0,
				runner: {
					run: async () => ({
						ok: true,
						text: reportJson("beta"),
						metrics: { durationMs: 1 },
						stderr: "",
						exitCode: 0,
					}),
				},
			});

			const report = await runner.run(["alpha"]);
			expect(report.watchdogs[0].status).toBe("failed");
			expect(report.watchdogs[0].error).toContain("não corresponde");
		} finally {
			staging.cleanup();
		}
	});
});

/** Brief mínimo com a seção de arquivos do domínio (usada pelo checklist). */
function briefWithFiles(id: string, files: string[], rules: string[] = []): string {
	return [
		`# Brief — ${id}`,
		"",
		`## Arquivos do seu domínio (${files.length})`,
		"",
		...files.map((file) => `- \`${file}\` (modified, +10/−0)`),
		"",
		...(rules.length > 0
			? [
					"## Regras (por severidade)",
					"",
					...rules.map(
						(rule, index) => `- ${index + 1}. ⚠️ **attention** — ${rule}`,
					),
					"",
				]
			: []),
		"## Procedimento",
		"",
	].join("\n");
}

describe("harness — checklist de intenção", () => {
	const business = {
		source: "ai" as const,
		intent: "Entregar split",
		flows: [
			{ name: "Criação de subconta", files: ["src/alpha/a.ts"] },
			{ name: "Fluxo beta", files: ["src/beta/b.ts"] },
		],
		invariants: ["Split sempre presente"],
		contracts: [],
		states: [],
	};

	test("prompt declara protocolo, calibração e o campo checks", () => {
		const prompt = renderHuntPrompt({
			projectName: "Proj",
			watchdogId: "alpha",
			brief: "# Brief alpha",
		});
		expect(prompt).toContain("## Protocolo de revisão");
		expect(prompt).toContain("AUTOVERIFICAÇÃO");
		expect(prompt).toContain('"checks"');
		expect(prompt).toContain("blocking`");
	});

	test("lacuna só é material quando representa fatia relevante do checklist", () => {
		expect(
			isMaterialGap({
				missingItems: 0,
				missingRules: 0,
				expectedItems: 5,
				expectedRules: 5,
				coverageIssue: false,
			}),
		).toBe(false);
		// 1 regra de 20 = 5%: não justifica uma sessão extra.
		expect(
			isMaterialGap({
				missingItems: 0,
				missingRules: 1,
				expectedItems: 0,
				expectedRules: 20,
				coverageIssue: false,
			}),
		).toBe(false);
		// 1 fluxo de 5 = 20%: não pode ser diluído por 15 regras.
		expect(
			isMaterialGap({
				missingItems: 1,
				missingRules: 0,
				expectedItems: 5,
				expectedRules: 15,
				coverageIssue: false,
			}),
		).toBe(true);
		// Única lacuna de um checklist de 1 item é material (100%).
		expect(
			isMaterialGap({
				missingItems: 0,
				missingRules: 1,
				expectedItems: 0,
				expectedRules: 1,
				coverageIssue: false,
			}),
		).toBe(true);
		expect(
			isMaterialGap({
				missingItems: 2,
				missingRules: 0,
				expectedItems: 50,
				expectedRules: 50,
				coverageIssue: false,
			}),
		).toBe(true);
		expect(
			isMaterialGap({
				missingItems: 0,
				missingRules: 0,
				expectedItems: 50,
				expectedRules: 50,
				coverageIssue: true,
			}),
		).toBe(true);
	});

	test("não dispara segunda passada por uma lacuna imaterial (1 de 20 regras)", async () => {
		const staging = makeWork(["alpha"]);
		const rules = Array.from(
			{ length: 20 },
			(_, index) => `Evitar regra ${index + 1}.`,
		);
		staging.work.writeBrief(
			"alpha",
			briefWithFiles("alpha", ["src/alpha/a.ts"], rules),
		);
		try {
			let calls = 0;
			const runner = new HuntRunner({
				work: staging.work,
				root: staging.root,
				projectName: "Proj",
				model: "deepseek/deepseek-v4-pro",
				apiKeyEnv: "DEEPSEEK_API_KEY",
				apiKey: "sk",
				concurrency: 1,
				timeoutMs: 10_000,
				retries: 0,
				runner: {
					run: async () => {
						calls++;
						return {
							ok: true,
							text: JSON.stringify({
								watchdogId: "alpha",
								reviewedFiles: ["src/alpha/a.ts"],
								skipped: [],
								rules: Array.from({ length: 19 }, (_, index) => ({
									id: index + 1,
									verdict: "ok",
									at: "src/alpha/a.ts:1",
								})),
								findings: [],
							}),
							metrics: { durationMs: 5 },
							stderr: "",
							exitCode: 0,
						};
					},
				},
			});
			const report = await runner.run(["alpha"]);
			expect(calls).toBe(1);
			expect(report.watchdogs[0]?.rules?.missing).toBe(1);
			expect(report.watchdogs[0]?.checklist).toBeUndefined();
		} finally {
			staging.cleanup();
		}
	});

	test("sufixo de checklist lista os itens pendentes", () => {
		const suffix = renderChecklistSuffix(["Split sempre presente"]);
		expect(suffix).toContain("Verificação obrigatória (checklist)");
		expect(suffix).toContain("- Split sempre presente");
		expect(suffix).toContain("relatório **completo**");
	});

	test("sufixo pede reconsideração dos arquivos pulados acima do teto", () => {
		const suffix = renderChecklistSuffix(
			[],
			[],
			[],
			["src/alpha/f1.ts (budget)", "src/alpha/f2.ts (budget)"],
		);
		expect(suffix).toContain("acima do limite");
		expect(suffix).toContain("- `src/alpha/f1.ts (budget)`");
		expect(suffix).toContain("abra o arquivo e decida");
	});

	test("itens esperados recortam fluxos por domínio e mantêm invariantes", () => {
		const brief = briefWithFiles("alpha", ["src/alpha/a.ts"]);
		expect(expectedReviewItems(brief, business, "alpha")).toEqual([
			"Criação de subconta",
			"Split sempre presente",
		]);
		expect(expectedReviewItems(brief, business, "general")).toEqual([
			"Criação de subconta",
			"Fluxo beta",
			"Split sempre presente",
		]);
		expect(expectedReviewItems(brief, null, "alpha")).toEqual([]);
	});

	test("checklist ignora acento/caixa e lê variações de veredito", () => {
		const checks = parseReviewChecks({
			checks: [
				{ item: "split SEMPRE presente", verdict: "OK", at: "a.ts:1" },
				{ item: "Outro item", verdict: "gap" },
				"Item sem objeto",
			],
		});
		expect(checks[0]).toMatchObject({ verdict: "ok", at: "a.ts:1" });
		expect(checks[1].verdict).toBe("gap");
		expect(checks[2].verdict).toBe("n/a");
		expect(missingReviewItems(["Split sempre presente"], checks)).toEqual([]);
		expect(missingReviewItems(["Invariante ausente"], checks)).toEqual([
			"Invariante ausente",
		]);
	});

	test("merge de findings preserva a maior severidade e deduplica", () => {
		const suggestion = {
			rule: "Evitar any",
			severity: "suggestion" as const,
			file: "src/alpha/a.ts",
			line: 4,
			message: "any",
			action: "tipar",
		};
		const blocking = { ...suggestion, severity: "blocking" as const };
		expect(mergeFindings([suggestion], [blocking])).toHaveLength(1);
		expect(mergeFindings([suggestion], [blocking])[0].severity).toBe("blocking");
		expect(mergeFindings([suggestion], [suggestion])).toHaveLength(1);
	});

	test("lê as regras numeradas do brief e valida a cobertura", () => {
		const brief = briefWithFiles(
			"alpha",
			["src/alpha/a.ts"],
			["Evitar any.", "Promover: validar a entrada."],
		);
		const rules = briefRules(brief);
		expect(rules).toEqual([
			{ id: 1, severity: "attention", text: "Evitar any." },
			{ id: 2, severity: "attention", text: "Promover: validar a entrada." },
		]);
		const checks = parseRuleChecks({
			rules: [{ id: 1, verdict: "ok", at: "src/alpha/a.ts:1" }, "2: gap"],
		});
		expect(checks).toMatchObject([
			{ id: 1, verdict: "ok" },
			{ id: 2, verdict: "gap" },
		]);
		expect(missingRuleChecks(rules, checks)).toEqual([]);
		// Verdicto sem `at` não é prova: só a regra 1 comprova localização.
		expect(summarizeRuleChecks(rules, checks)).toEqual({
			expected: 2,
			verified: 1,
			missing: 0,
			notApplicable: 0,
			gaps: 1,
		});
	});

	test("checklist dispara por regra não verificada e retoma a sessão", async () => {
		const staging = makeWork(["alpha"]);
		staging.work.writeBrief(
			"alpha",
			briefWithFiles(
				"alpha",
				["src/alpha/a.ts"],
				["Evitar any.", "Evitar console.log."],
			),
		);
		const requests: { prompt: string; resume?: string }[] = [];
		try {
			let calls = 0;
			const runner = new HuntRunner({
				work: staging.work,
				root: staging.root,
				projectName: "Proj",
				model: "deepseek/deepseek-v4-pro",
				apiKeyEnv: "DEEPSEEK_API_KEY",
				apiKey: "sk",
				concurrency: 1,
				timeoutMs: 10_000,
				retries: 0,
				runner: {
					run: async (request) => {
						requests.push({ prompt: request.prompt, resume: request.resume });
						calls++;
						return calls === 1
							? {
									ok: true,
									text: reportJson("alpha"),
									metrics: {
										durationMs: 5,
										sessionId: "sess-1",
										costUsd: 0.01,
									},
									stderr: "",
									exitCode: 0,
								}
							: {
									ok: true,
									text: JSON.stringify({
										watchdogId: "alpha",
										reviewedFiles: ["src/alpha/a.ts"],
										skipped: [],
										rules: [
											{
												id: 1,
												verdict: "ok",
												at: "src/alpha/a.ts:1",
											},
											{
												id: 2,
												verdict: "ok",
												at: "src/alpha/a.ts:2",
											},
										],
										checks: [],
										findings: [],
									}),
									metrics: {
										durationMs: 5,
										sessionId: "sess-1",
										costUsd: 0.005,
									},
									stderr: "",
									exitCode: 0,
								};
					},
				},
			});

			const report = await runner.run(["alpha"]);
			expect(requests).toHaveLength(2);
			expect(requests[1].resume).toBe("sess-1");
			expect(requests[1].prompt).toContain("Regras não verificadas");
			expect(requests[1].prompt).toContain("1, 2");
			expect(report.watchdogs[0].findings).toBe(1);
			expect(report.watchdogs[0].rules).toEqual({
				expected: 2,
				verified: 2,
				missing: 0,
				notApplicable: 0,
				gaps: 0,
			});
			expect(report.watchdogs[0].checklist?.costUsd).toBeCloseTo(0.005);
			expect(report.watchdogs[0].checklist?.numTurns).toBe(0);
		} finally {
			staging.cleanup();
		}
	});

	test("segunda opinião do general roda em sessão nova com os achados já cobertos", async () => {
		const staging = makeWork(["general"]);
		staging.work.writeBrief(
			"general",
			briefWithFiles("general", ["src/general/a.ts"], ["Evitar any"]),
		);
		const requests: { prompt: string; resume?: string }[] = [];
		try {
			let calls = 0;
			const runner = new HuntRunner({
				work: staging.work,
				root: staging.root,
				projectName: "Proj",
				model: "deepseek/deepseek-v4-pro",
				apiKeyEnv: "DEEPSEEK_API_KEY",
				apiKey: "sk",
				concurrency: 1,
				timeoutMs: 10_000,
				retries: 0,
				runner: {
					run: async (request) => {
						requests.push({ prompt: request.prompt, resume: request.resume });
						calls++;
						// 1 = fluxo, 2 = bookkeeping (só vereditos), 3 = adversarial.
						const text =
							calls === 2
								? JSON.stringify({
										watchdogId: "general",
										reviewedFiles: ["src/general/a.ts"],
										skipped: [],
										rules: [
											{
												id: 1,
												verdict: "ok",
												at: "src/general/a.ts:1",
											},
										],
										checks: [],
										findings: [],
									})
								: calls === 1
									? reportJson("general", 1)
									: reportJsonWithRepeat("general");
						return {
							ok: true,
							text,
							metrics: {
								durationMs: 5,
								sessionId: `sess-${calls}`,
								costUsd: 0.02,
								numTurns: 3,
							},
							stderr: "",
							exitCode: 0,
						};
					},
				},
			});

			const report = await runner.run(["general"]);
			expect(requests).toHaveLength(3);
			// Passada base: só achados, sem bookkeeping no schema.
			expect(requests[0].prompt).toContain("Seu produto é **achado provado**");
			expect(requests[0].prompt).not.toContain('"checks"');
			// Bookkeeping: sessão nova, tarefa estreita.
			expect(requests[1].prompt).toContain("verificador de checklist");
			expect(requests[1].resume).toBeUndefined();
			// Adversarial: sessão nova, com os achados já cobertos.
			expect(requests[2].prompt).toContain("Classes a atacar");
			expect(requests[2].prompt).toContain("Já cobertos");
			expect(requests[2].resume).toBeUndefined();
			expect(report.watchdogs[0].findings).toBe(2);
			expect(report.watchdogs[0].secondOpinion).toMatchObject({
				status: "done",
				findings: 1,
			});
			expect(report.watchdogs[0].secondOpinion?.costUsd).toBeCloseTo(0.02);
			expect(report.watchdogs[0].secondOpinion?.numTurns).toBe(3);
		} finally {
			staging.cleanup();
		}
	});

	test("prompt adversarial em sessão nova cita as cinco classes e não pede bookkeeping", () => {
		const prompt = renderAdversarialPrompt({
			projectName: "Proj",
			watchdogId: "general",
			brief: "# Brief general",
			candidates: [
				{
					rule: "Evitar any",
					severity: "attention",
					file: "a.ts",
					line: 1,
					message: "m",
				},
			],
		});
		for (const term of [
			"Credencial e contexto compartilhado",
			"Capacidade anunciada",
			"Identificador persistido",
			"Idempotência e transição de estado",
			"Contrato entre lados",
		]) {
			expect(prompt).toContain(term);
		}
		expect(prompt).toContain("sessão nova");
		expect(prompt).toContain("Já cobertos");
		expect(prompt).not.toContain('"checks"');
		// Não pode herdar o pedido de "relatório completo" da passada em sessão.
		expect(prompt).not.toContain("findings anteriores + novos");
	});

	test("prompt de bookkeeping pede só vereditos com `at`", () => {
		const prompt = renderBookkeepingPrompt({
			projectName: "Proj",
			watchdogId: "general",
			brief: "# Brief general",
			items: ["Criação de subconta"],
			ruleIds: [1],
		});
		expect(prompt).toContain("- Criação de subconta");
		expect(prompt).toContain('"findings"');
		expect(prompt).toContain("`findings` deve ser sempre `[]`");
	});

	test("rule vazio é inferido com o prefixo do basis", () => {
		const report = withInferredRule({
			watchdogId: "alpha",
			reviewedFiles: [],
			skipped: [],
			findings: [
				{
					rule: "",
					severity: "attention",
					file: "src/alpha/a.ts",
					line: 1,
					message: "Split ausente na criação. Detalhe adicional.",
					action: "enviar split",
					basis: "domain",
				},
				{
					rule: "  ",
					severity: "attention",
					file: "src/alpha/a.ts",
					line: 2,
					message: "Outro problema",
					action: "corrigir",
				},
			],
		});
		expect(report.findings[0].rule).toBe("Domínio: Split ausente na criação");
		expect(report.findings[1].rule).toBe("Lógica: Outro problema");
	});

	test("retry de conteúdo retoma a sessão e envia só o sufixo", async () => {
		const staging = makeWork(["alpha"]);
		try {
			const requests: { prompt: string; resume?: string }[] = [];
			let calls = 0;
			const runner = new HuntRunner({
				work: staging.work,
				root: staging.root,
				projectName: "Proj",
				model: "deepseek/deepseek-v4-pro",
				apiKeyEnv: "DEEPSEEK_API_KEY",
				apiKey: "sk",
				concurrency: 1,
				timeoutMs: 10_000,
				retries: 1,
				runner: {
					run: async (request) => {
						requests.push({ prompt: request.prompt, resume: request.resume });
						calls++;
						return calls === 1
							? {
									ok: true,
									text: "narração sem JSON",
									metrics: { durationMs: 5, sessionId: "sess-1" },
									stderr: "",
									exitCode: 0,
								}
							: {
									ok: true,
									text: reportJson("alpha"),
									metrics: { durationMs: 5, sessionId: "sess-1" },
									stderr: "",
									exitCode: 0,
								};
					},
				},
			});

			const report = await runner.run(["alpha"]);
			expect(report.watchdogs[0].status).toBe("done");
			expect(requests[1].resume).toBe("sess-1");
			expect(requests[1].prompt).toContain("sessão retomada");
			expect(requests[1].prompt).not.toContain("brief de alpha");
		} finally {
			staging.cleanup();
		}
	});

	test("modelo de intenção mais fraco não substitui o da IA", () => {
		const weak = {
			...business,
			source: "reviewer" as const,
			flows: [],
			invariants: ["Split sempre presente"],
		};
		expect(businessScore(weak)).toBeLessThan(businessScore(business));
		const kept = chooseBusinessSummary(business, weak);
		expect(kept.accepted).toBe(false);
		expect(kept.summary).toBe(business);

		const deterministic = { ...business, source: "deterministic" as const };
		expect(chooseBusinessSummary(deterministic, weak).accepted).toBe(true);
		expect(chooseBusinessSummary(null, weak).accepted).toBe(true);
	});

	test("businessScore deduplica itens e penaliza fluxo fora do escopo", () => {
		const duplicated = {
			...business,
			flows: [
				{ name: "Criação", files: ["src/alpha/a.ts"] },
				{ name: "criacao", files: ["src/alpha/a.ts"] },
			],
			invariants: ["Split sempre presente", "Split sempre presente!"],
		};
		const unique = {
			...business,
			flows: [{ name: "Criação", files: ["src/alpha/a.ts"] }],
			invariants: ["Split sempre presente"],
		};
		expect(businessScore(duplicated)).toBe(businessScore(unique));

		const scoped = businessScore(unique, ["src/alpha/a.ts"]);
		const offScope = businessScore(unique, ["src/other/z.ts"]);
		expect(scoped).toBeGreaterThan(offScope);
	});

	test("modelo degenerado (só intent) não troca o vigente", () => {
		const degenerate = {
			...business,
			source: "reviewer" as const,
			intent: "Introduzir o status Scheduled",
			flows: [],
			invariants: [],
			contracts: [],
			states: [],
			decisions: [],
		};
		const kept = chooseBusinessSummary(business, degenerate);
		expect(kept.accepted).toBe(false);
		expect(kept.summary).toBe(business);
		// Sem modelo vigente, o degenerado ainda é melhor que nada.
		expect(chooseBusinessSummary(null, degenerate).accepted).toBe(true);
	});

	test("runner repete o brief para cobrir itens não verificados e une achados", async () => {
		const staging = makeWork(["alpha"]);
		staging.work.writeBrief("alpha", briefWithFiles("alpha", ["src/alpha/a.ts"]));
		staging.work.writeBusinessSummary(business);
		const prompts: string[] = [];
		try {
			const runner = new HuntRunner({
				work: staging.work,
				root: staging.root,
				projectName: "Proj",
				model: "deepseek/deepseek-v4-pro",
				apiKeyEnv: "DEEPSEEK_API_KEY",
				apiKey: "sk",
				concurrency: 1,
				timeoutMs: 10_000,
				retries: 0,
				runner: {
					run: async (request) => {
						prompts.push(request.prompt);
						if (prompts.length === 1) {
							return {
								ok: true,
								text: reportJson("alpha"),
								metrics: { durationMs: 5 },
								stderr: "",
								exitCode: 0,
							};
						}
						return {
							ok: true,
							text: JSON.stringify({
								watchdogId: "alpha",
								reviewedFiles: ["src/alpha/a.ts"],
								skipped: [],
								checks: [
									{
										item: "Criação de subconta",
										verdict: "ok",
										at: "src/alpha/a.ts:1",
									},
									{
										item: "Split sempre presente",
										verdict: "gap",
										at: "src/alpha/a.ts:2",
									},
								],
								findings: [
									{
										rule: "Promover: enviar split",
										severity: "attention",
										file: "src/alpha/a.ts",
										line: 2,
										message: "split ausente",
										action: "enviar split",
									},
								],
							}),
							metrics: { durationMs: 5 },
							stderr: "",
							exitCode: 0,
						};
					},
				},
			});

			const report = await runner.run(["alpha"]);
			expect(prompts).toHaveLength(2);
			expect(prompts[1]).toContain("Verificação obrigatória (checklist)");
			expect(prompts[1]).toContain("Criação de subconta");
			expect(report.watchdogs[0].findings).toBe(2);
			expect(report.watchdogs[0].checklist?.findingsAdded).toBe(1);
			expect(report.watchdogs[0].checks).toEqual({
				expected: 2,
				verified: 2,
				missing: 0,
				notApplicable: 0,
				gaps: 1,
			});
		} finally {
			staging.cleanup();
		}
	});

	test("businessSummary do general não sobrescreve o intent no meio da run", async () => {
		const staging = makeWork(["general"]);
		staging.work.writeBrief("general", briefWithFiles("general", ["src/alpha/a.ts"]));
		staging.work.writeBusinessSummary(business);
		try {
			const runner = new HuntRunner({
				work: staging.work,
				root: staging.root,
				projectName: "Proj",
				model: "deepseek/deepseek-v4-pro",
				apiKeyEnv: "DEEPSEEK_API_KEY",
				apiKey: "sk",
				concurrency: 1,
				timeoutMs: 10_000,
				retries: 0,
				runner: {
					run: async () => ({
						ok: true,
						text: JSON.stringify({
							watchdogId: "general",
							reviewedFiles: ["src/alpha/a.ts"],
							skipped: [],
							checks: [
								{
									item: "Criação de subconta",
									verdict: "ok",
									at: "src/alpha/a.ts:1",
								},
								{ item: "Fluxo beta", verdict: "n/a" },
								{
									item: "Split sempre presente",
									verdict: "ok",
									at: "src/alpha/a.ts:3",
								},
							],
							findings: [],
							businessSummary: {
								invariants: ["Split sempre presente", "Outro invariante"],
								flows: [
									{
										name: "Criação de subconta",
										files: ["src/alpha/a.ts"],
									},
									{ name: "Fluxo beta", files: ["src/beta/b.ts"] },
									{ name: "Fluxo extra", files: ["src/alpha/a.ts"] },
								],
								contracts: [],
								states: [],
							},
						}),
						metrics: { durationMs: 5 },
						stderr: "",
						exitCode: 0,
					}),
				},
			});

			const report = await runner.run(["general"]);
			expect(report.watchdogs[0].business).toMatchObject({
				accepted: false,
				source: "ai",
			});
			expect(report.business).toBe("ai");
			const summary = staging.work.readBusinessSummary();
			expect(summary?.source).toBe("ai");
			expect(summary?.flows).toHaveLength(2);
			// `n/a` é veredito, não prova: 2 itens comprovados + 1 não aplicável.
			expect(report.watchdogs[0].checks).toEqual({
				expected: 3,
				verified: 2,
				missing: 0,
				notApplicable: 1,
				gaps: 0,
			});
		} finally {
			staging.cleanup();
		}
	});
});

describe("SpawnMakiRunner (POSIX)", () => {
	const dirs: string[] = [];

	afterEach(() => {
		for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	test.skipIf(process.platform === "win32")(
		"lê o JSON do stdout e respeita o timeout",
		async () => {
			const dir = mkdtempSync(join(tmpdir(), "houndsman-maki-bin-"));
			dirs.push(dir);
			const binary = join(dir, "maki");
			writeFileSync(
				binary,
				[
					"#!/bin/sh",
					"cat > /dev/null",
					`printf '%s\\n' '{"type":"result","result":"{\\"findings\\":[]}","session_id":"s1","total_cost_usd":0.01,"usage":{"total_tokens":10}}'`,
				].join("\n"),
			);
			chmodSync(binary, 0o755);

			const runner = new SpawnMakiRunner(binary);
			const result = await runner.run({
				prompt: "brief",
				cwd: dir,
				model: "deepseek/deepseek-v4-pro",
				apiKeyEnv: "DEEPSEEK_API_KEY",
				apiKey: "sk",
				timeoutMs: 5_000,
			});
			expect(result.ok).toBe(true);
			if (result.ok) {
				expect(result.text).toContain('"findings"');
				expect(result.metrics.sessionId).toBe("s1");
				expect(result.metrics.costUsd).toBe(0.01);
			}

			const slow = join(dir, "maki-slow");
			writeFileSync(slow, "#!/bin/sh\nsleep 10\n");
			chmodSync(slow, 0o755);
			const timedOut = await new SpawnMakiRunner(slow).run({
				prompt: "brief",
				cwd: dir,
				model: "deepseek/deepseek-v4-pro",
				apiKeyEnv: "DEEPSEEK_API_KEY",
				apiKey: "sk",
				timeoutMs: 100,
			});
			expect(timedOut.ok).toBe(false);
			if (!timedOut.ok) expect(timedOut.timedOut).toBe(true);
		},
	);
});

describe("maki — general fatiado", () => {
	test("agrega checklist dos grupos somando custo, turnos e achados", () => {
		const base = {
			status: "done" as const,
			findings: 0,
			reviewedFiles: 0,
			attempts: 1,
			durationMs: 1,
		};
		const merged = mergeChunkResults("general", [
			{
				...base,
				watchdogId: "general.1",
				checklist: {
					status: "done",
					missing: 1,
					missingRules: 2,
					undeclared: 0,
					costUsd: 0.01,
					numTurns: 3,
					findingsAdded: 1,
				},
			},
			{
				...base,
				watchdogId: "general.2",
				checklist: {
					status: "failed",
					missing: 0,
					missingRules: 1,
					undeclared: 2,
					costUsd: 0.02,
					numTurns: 4,
					findingsAdded: 0,
				},
			},
		]);
		expect(merged.checklist?.status).toBe("failed");
		expect(merged.checklist?.missing).toBe(1);
		expect(merged.checklist?.missingRules).toBe(3);
		expect(merged.checklist?.undeclared).toBe(2);
		expect(merged.checklist?.costUsd).toBeCloseTo(0.03);
		expect(merged.checklist?.numTurns).toBe(7);
		expect(merged.checklist?.findingsAdded).toBe(1);
	});

	test("roda os grupos, a reconciliação e agrega num resultado só", async () => {
		const staging = makeWork(["alpha"]);
		try {
			// Plano com dois grupos; a reconciliação usa o brief canônico `general`.
			staging.work.writeChunks({
				chunked: true,
				totalFiles: 2,
				changedLines: 1_400,
				chunks: [
					{
						id: "general.1",
						index: 1,
						files: ["src/alpha/a.ts"],
						skim: [],
						overflow: [],
						boundary: [],
						changedLines: 700,
					},
					{
						id: "general.2",
						index: 2,
						files: ["src/alpha/a.ts"],
						skim: [],
						overflow: [],
						boundary: [],
						changedLines: 700,
					},
				],
			});
			const domainSection =
				"## Arquivos do seu domínio (1)\n\n- `src/alpha/a.ts`\n\n";
			staging.work.writeBrief("general.1", `${domainSection}brief do grupo 1`);
			staging.work.writeBrief("general.2", `${domainSection}brief do grupo 2`);
			staging.work.writeBrief("general", "brief da reconciliação");

			const calls: string[] = [];
			const runner = new HuntRunner({
				work: staging.work,
				root: staging.root,
				projectName: "Proj",
				model: "deepseek/deepseek-v4-pro",
				apiKeyEnv: "DEEPSEEK_API_KEY",
				apiKey: "sk",
				concurrency: 2,
				timeoutMs: 10_000,
				retries: 0,
				checklist: false,
				secondOpinion: false,
				runner: {
					run: async (request) => {
						const id = request.prompt.includes("brief do grupo 1")
							? "general.1"
							: request.prompt.includes("brief do grupo 2")
								? "general.2"
								: request.prompt.includes("reconciliação")
									? "general"
									: "alpha";
						calls.push(id);
						return {
							ok: true,
							text: reportJson(id),
							metrics: {
								durationMs: 10,
								costUsd: 0.01,
								sessionId: `s-${id}`,
								numTurns: 2,
								usage: {
									totalTokens: 100,
									inputTokens: 60,
									outputTokens: 40,
								},
							},
							stderr: "",
							exitCode: 0,
						};
					},
				},
			});

			const report = await runner.run(["alpha", "general"]);
			// Dois grupos + reconciliação + alpha; o `general` aparece uma vez.
			expect(calls.filter((id) => id.startsWith("general")).sort()).toEqual([
				"general",
				"general.1",
				"general.2",
			]);
			expect(report.totals.watchdogs).toBe(2);
			expect(report.totals.findings).toBe(4);
			const general = report.watchdogs.find(
				(item) => item.watchdogId === "general",
			);
			expect(general?.findings).toBe(3);
			expect(general?.status).toBe("done");
			expect(general?.coverage?.total).toBe(2);
			// Cada grupo grava o seu relatório; a reconciliação grava o canônico.
			expect(existsSync(staging.work.findingFile("general.1"))).toBe(true);
			expect(existsSync(staging.work.findingFile("general.2"))).toBe(true);
			expect(existsSync(staging.work.findingFile("general"))).toBe(true);
		} finally {
			staging.cleanup();
		}
	});
});

describe("maki — etapas extras sob controle de custo", () => {
	/** Roda um `general` com dois grupos e devolve o brief lido em cada sessão. */
	async function runChunked(options: {
		crossing?: boolean;
		costCap?: CostCap;
		secondOpinion?: boolean | "large";
	}): Promise<{ first: string[]; adversarial: number; reportExists: boolean }> {
		const staging = makeWork(["alpha"]);
		const chunk = (index: number) => ({
			id: `general.${index}`,
			index,
			files: ["src/alpha/a.ts"],
			skim: [],
			overflow: [],
			boundary: [],
			changedLines: 700,
		});
		try {
			staging.work.writeChunks({
				chunked: true,
				totalFiles: 2,
				changedLines: 1_400,
				crossing: options.crossing,
				chunks: [chunk(1), chunk(2)],
			});
			for (const id of ["general.1", "general.2", "general"]) {
				staging.work.writeBrief(id, `brief-de-${id}-fim`);
			}
			const first: string[] = [];
			let adversarial = 0;
			const sessions: MakiProcessRunner = {
				run: async (request) => {
					const id =
						/brief-de-(general(?:\.\d)?)-fim/.exec(request.prompt)?.[1] ??
						"?";
					if (first.includes(id)) adversarial++;
					else first.push(id);
					return {
						ok: true,
						text: JSON.stringify({
							watchdogId: id,
							reviewedFiles: [],
							skipped: [],
							findings: [],
						}),
						metrics: { durationMs: 1, costUsd: 0.1 },
						stderr: "",
						exitCode: 0,
					};
				},
			};
			await new HuntRunner({
				work: staging.work,
				root: staging.root,
				projectName: "Proj",
				model: "m",
				apiKeyEnv: "X",
				apiKey: "x",
				concurrency: 1,
				timeoutMs: 1_000,
				retries: 0,
				checklist: false,
				secondOpinion: options.secondOpinion ?? false,
				costCap: options.costCap,
				runner: options.costCap?.meter(sessions) ?? sessions,
			}).run(["general"]);
			return {
				first: first.sort(),
				adversarial,
				reportExists: existsSync(staging.work.findingFile("general")),
			};
		} finally {
			staging.cleanup();
		}
	}

	test("sem ligação entre grupos, a revisão entre grupos não roda", async () => {
		const run = await runChunked({ crossing: false });
		expect(run.first).toEqual(["general.1", "general.2"]);
		// O finalize ainda encontra o relatório do `general`.
		expect(run.reportExists).toBe(true);
	});

	test("com ligação entre grupos ela roda", async () => {
		const run = await runChunked({ crossing: true });
		expect(run.first).toEqual(["general", "general.1", "general.2"]);
	});

	test("no teto, os grupos são lidos e só as etapas extras param", async () => {
		const costCap = new CostCap(0.1);
		const run = await runChunked({ crossing: true, costCap, secondOpinion: true });
		expect(run.first).toEqual(["general.1", "general.2"]);
		expect(run.adversarial).toBe(0);
		expect(costCap.report()?.skipped.sort()).toEqual([
			"revisão entre grupos",
			"segunda opinião",
		]);
	});

	test("segunda opinião no modo padrão roda nos grupos da PR grande", async () => {
		const run = await runChunked({ crossing: false, secondOpinion: "large" });
		expect(run.adversarial).toBe(2);
	});

	test("segunda opinião no modo padrão não roda em PR pequena", async () => {
		const staging = makeWork(["general"]);
		let calls = 0;
		try {
			await new HuntRunner({
				work: staging.work,
				root: staging.root,
				projectName: "Proj",
				model: "m",
				apiKeyEnv: "X",
				apiKey: "x",
				concurrency: 1,
				timeoutMs: 1_000,
				retries: 0,
				checklist: false,
				secondOpinion: "large",
				runner: {
					run: async () => {
						calls++;
						return {
							ok: true,
							text: reportJson("general"),
							metrics: { durationMs: 1 },
							stderr: "",
							exitCode: 0,
						};
					},
				},
			}).run(["general"]);
			expect(calls).toBe(1);
		} finally {
			staging.cleanup();
		}
	});
});

describe("maki — sessão interrompida", () => {
	const files = Array.from({ length: 6 }, (_, index) => `src/alpha/f${index}.ts`);

	/** Cada sessão termina `perSession` arquivos e é interrompida com o resto. */
	async function interruptedRun(perSession: number, costCap?: CostCap, listed = files) {
		const staging = makeWork(["alpha"]);
		staging.work.writeBrief(
			"alpha",
			briefWithFiles("alpha", listed, ["Evitar any."]),
		);
		const requests: { prompt: string; resume?: string }[] = [];
		let read = 0;
		const runner: MakiProcessRunner = {
			run: async (request) => {
				requests.push({ prompt: request.prompt, resume: request.resume });
				const done = files.slice(read, read + perSession);
				read += perSession;
				return {
					ok: true,
					text: JSON.stringify({
						watchdogId: "alpha",
						reviewedFiles: done,
						skipped: files
							.slice(read)
							.map((file) => `${file} (interrompido)`),
						findings: [
							{
								rule: "Evitar any",
								severity: "attention",
								file: files[requests.length - 1],
								line: 1,
								message: `achado ${requests.length}`,
								action: "tipar",
							},
						],
					}),
					metrics: {
						durationMs: 1,
						costUsd: 0.05,
						sessionId: "s-1",
						budgetExceeded: read < files.length,
					},
					stderr: "",
					exitCode: 0,
				};
			},
		};
		try {
			const report = await new HuntRunner({
				work: staging.work,
				root: staging.root,
				projectName: "Proj",
				model: "m",
				apiKeyEnv: "X",
				apiKey: "x",
				concurrency: 1,
				timeoutMs: 1_000,
				retries: 0,
				checklist: "coverage",
				secondOpinion: false,
				costCap,
				runner: costCap?.meter(runner) ?? runner,
			}).run(["alpha"]);
			const [result] = report.watchdogs;
			if (!result) throw new Error("sem resultado");
			return { requests, result };
		} finally {
			staging.cleanup();
		}
	}

	test("continua a mesma sessão só com os arquivos que faltam e une os achados", async () => {
		const { requests, result } = await interruptedRun(2);
		expect(requests.map((request) => request.resume)).toEqual([
			undefined,
			"s-1",
			"s-1",
		]);
		expect(requests[1]?.prompt).toContain("continuar de onde");
		expect(requests[1]?.prompt).not.toContain(files[1] as string);
		expect(requests[2]?.prompt).not.toContain(files[3] as string);
		expect(requests[2]?.prompt).toContain(files[4] as string);
		expect(result.coverage).toMatchObject({ reviewed: 6, skipped: 0 });
		expect(result.findings).toBe(3);
		expect(result.continuation).toMatchObject({
			rounds: 2,
			recovered: 4,
			pending: 0,
		});
	});

	test("brief sem arquivos próprios retoma pelo que a sessão disse que faltou", async () => {
		const { requests, result } = await interruptedRun(3, undefined, []);
		expect(requests).toHaveLength(2);
		expect(requests[1]?.prompt).toContain(files[3] as string);
		expect(result.continuation).toMatchObject({ recovered: 3, pending: 0 });
	});

	test("retomada que não avança para, sem cobrar os mesmos arquivos de novo", async () => {
		const { requests, result } = await interruptedRun(0);
		expect(requests).toHaveLength(2);
		expect(result.continuation?.pending).toBe(6);
	});

	test("sem saldo não retoma, e o que faltou fica registrado", async () => {
		const costCap = new CostCap(0.05);
		const { requests, result } = await interruptedRun(2, costCap);
		expect(requests).toHaveLength(1);
		expect(result.continuation).toMatchObject({ rounds: 0, pending: 4 });
		expect(costCap.report().skipped).toEqual(["retomada de grupo interrompido"]);
		expect(costCapNote({ watchdogs: [result] })).toContain("4 arquivo(s)");
	});
});

describe("maki — cobertura frágil", () => {
	test("skipped acima do teto pede uma passada de reconsideração", async () => {
		const staging = makeWork(["alpha"]);
		const files = Array.from({ length: 7 }, (_, index) => `src/alpha/f${index}.ts`);
		staging.work.writeBrief("alpha", briefWithFiles("alpha", files, ["Evitar any."]));
		try {
			const prompts: string[] = [];
			const runner = new HuntRunner({
				work: staging.work,
				root: staging.root,
				projectName: "Proj",
				model: "deepseek/deepseek-v4-pro",
				apiKeyEnv: "DEEPSEEK_API_KEY",
				apiKey: "sk",
				concurrency: 1,
				timeoutMs: 10_000,
				retries: 0,
				checklist: true,
				secondOpinion: false,
				runner: {
					run: async (request) => {
						prompts.push(request.prompt);
						// 6 de 7 pulados (> teto de 20%, piso 3) na primeira passada.
						const retry = request.prompt.includes("acima do limite");
						const report = retry
							? {
									watchdogId: "alpha",
									reviewedFiles: files,
									skipped: [],
									findings: [],
									rules: [],
								}
							: {
									watchdogId: "alpha",
									reviewedFiles: [files[0]],
									skipped: files
										.slice(1)
										.map((file) => `${file} (budget)`),
									findings: [],
									rules: [],
								};
						return {
							ok: true,
							text: JSON.stringify(report),
							metrics: {
								durationMs: 10,
								costUsd: 0.01,
								sessionId: "s-alpha",
								numTurns: 1,
								usage: {
									totalTokens: 10,
									inputTokens: 5,
									outputTokens: 5,
								},
							},
							stderr: "",
							exitCode: 0,
						};
					},
				},
			});

			const report = await runner.run(["alpha"]);
			expect(prompts).toHaveLength(2);
			expect(prompts[1]).toContain("acima do limite");
			expect(report.watchdogs[0]?.coverage?.reviewed).toBe(files.length);
			expect(report.watchdogs[0]?.coverage?.skipped).toBe(0);
			expect(report.watchdogs[0]?.coverage?.skippedOverCap).toBeUndefined();
		} finally {
			staging.cleanup();
		}
	});
});
