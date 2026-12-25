/** Documento de requisitos: localizar, extrair, conferir e usar na verificação. */

import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { AiClient } from "../core/ai";
import { AiRequirementsReader } from "../core/ai/features/requirements-reader";
import { businessInstructions } from "../core/ai/prompts/business";
import { buildBusinessPromptPayload } from "../core/business-summary";
import { FindingVerifier } from "../core/hunt/finding-verifier";
import type { MakiProcessRunner } from "../core/hunt/maki-runner";
import { renderVerifyPrompt } from "../core/hunt/verify-prompt";
import { defaultOptions, prepare, reviewContext } from "../core/orchestrator";
import { ProjectConfig } from "../core/project-config";
import type { Finding } from "../core/report-builder";
import {
	findRequirementCandidates,
	groundRequirements,
	parseRequirementsFile,
	type RawRequirement,
	type RequirementItem,
	relatedRequirements,
	renderRequirementsSection,
} from "../core/requirements";
import { resolveRepoIdentity } from "../core/storage/repo-identity";
import { SQLiteStorageProvider } from "../core/storage/sqlite/sqlite-storage";
import { applyVerification, settleVerdict } from "../core/verification";
import { FakeModelProvider } from "./fixtures/fake-model-provider";
import { fakeHoundsmanConfig } from "./fixtures/fake-project";

const SPEC = [
	"# Reembolso de pedidos",
	"",
	"## Regras",
	"",
	"- O reembolso **só** pode ser criado para pedido pago.",
	"- O valor reembolsado nunca passa do valor pago,",
	"  somando os reembolsos anteriores.",
	"",
	"## Limitações conhecidas",
	"",
	"- Dois reembolsos simultâneos podem passar do valor pago.",
	"",
	"## Fora do escopo",
	"",
	"- Reembolso parcial por item do pedido.",
].join("\n");
const DOC = "docs/specs/refund.md";

const raw = (item: Partial<RawRequirement>): RawRequirement => ({
	doc: DOC,
	line: 5,
	quote: "O reembolso só pode ser criado para pedido pago.",
	kind: "rule",
	text: "Só pedido pago pode ser reembolsado.",
	...item,
});
const contents = new Map([[DOC, SPEC]]);

const items: RequirementItem[] = groundRequirements(
	[
		raw({}),
		raw({
			line: 11,
			kind: "limit",
			quote: "Dois reembolsos simultâneos podem passar do valor pago.",
			text: "Dois reembolsos simultâneos podem passar do valor pago.",
		}),
	],
	contents,
);

const finding: Finding = {
	severity: "attention",
	file: "src/refund.ts",
	line: 2,
	rule: "Lógica: soma dos reembolsos",
	message: "Dois reembolsos do mesmo pedido somam mais que o valor pago.",
	action: "Somar os reembolsos anteriores.",
};
const CODE = [
	"export function refund(order, value) {",
	"	return createRefund(order.id, value);",
	"}",
].join("\n");
const sources = {
	readFile: (file: string) =>
		file === "src/refund.ts" ? CODE : file === DOC ? SPEC : null,
	requirements: items,
};

describe("findRequirementCandidates", () => {
	const repoFiles = [
		"README.md",
		"AGENTS.md",
		"docs/specs/refund.md",
		"docs/specs/login.md",
		"docs/guides/README.md",
		"docs/notes/order refund flow.md",
		"docs/architecture.md",
		"src/refund.ts",
	];

	test("alterado, citado e contexto, nesta ordem e sem repetir", () => {
		const found = findRequirementCandidates({
			changedFiles: ["docs/specs/refund.md", "README.md", "src/refund.ts"],
			repoFiles,
			context: {
				title: "Order refund",
				body: "Ver [arquitetura](https://host.test/blob/main/docs/architecture.md#x) e docs/specs/refund.md",
			},
		});
		expect(found).toEqual([
			{ file: "docs/specs/refund.md", origin: "changed" },
			{ file: "docs/architecture.md", origin: "description" },
			{ file: "docs/notes/order refund flow.md", origin: "context" },
		]);
	});

	test("citação com espaço codificado e nome único valem; parte de outro nome não", () => {
		const citing = (body: string) =>
			findRequirementCandidates({
				changedFiles: [],
				repoFiles,
				context: { body },
			}).filter((item) => item.origin === "description");
		expect(citing("docs/notes/order%20refund%20flow.md")).toHaveLength(1);
		expect(citing("veja o login.md")).toEqual([
			{ file: "docs/specs/login.md", origin: "description" },
		]);
		expect(citing("veja o old-login.md e o README.md")).toEqual([]);
	});

	test("sem alteração nem citação, usa branch e título; assunto diferente não entra", () => {
		const byContext = (branch: string, folders?: string[]) =>
			findRequirementCandidates({
				changedFiles: [],
				repoFiles: ["docs/product/refund.md", "docs/product/login.md"],
				context: { branch },
				folders,
			}).map((item) => item.file);
		expect(byContext("feat/refunds")).toEqual([]);
		expect(byContext("feat/refunds", ["docs/product/"])).toEqual([
			"docs/product/refund.md",
		]);
		expect(byContext("feat/dashboard", ["docs/product"])).toEqual([]);
	});
});

describe("groundRequirements", () => {
	test("aceita citação sem marcação, corrige a linha e junta frase quebrada", () => {
		const [first, second] = groundRequirements(
			[
				raw({ line: 90 }),
				raw({
					line: 1,
					quote: "nunca passa do valor pago, somando os reembolsos anteriores",
				}),
			],
			contents,
		);
		expect(first).toMatchObject({ id: "r1", line: 5 });
		expect(second).toMatchObject({ id: "r2", line: 6 });
	});

	test("descarta citação inventada, documento desconhecido e repetição", () => {
		expect(
			groundRequirements(
				[
					raw({ quote: "O reembolso exige aprovação do gerente." }),
					raw({ doc: "docs/outro.md" }),
					raw({ quote: "pago" }),
				],
				contents,
			),
		).toEqual([]);
		expect(groundRequirements([raw({}), raw({})], contents)).toHaveLength(1);
	});

	test("a mesma frase como regra e limite fica como limite", () => {
		const both = groundRequirements([raw({}), raw({ kind: "limit" })], contents);
		expect(both.map((item) => item.kind)).toEqual(["limit"]);
	});
});

describe("AiRequirementsReader", () => {
	const project = new ProjectConfig(fakeHoundsmanConfig);
	const input = {
		context: { title: "Reembolso" },
		changedFiles: ["src/refund.ts"],
		candidates: [
			{ file: "docs/gone.md", origin: "changed" as const },
			{ file: DOC, origin: "description" as const },
		],
		readFile: sources.readFile,
	};

	test("localiza, extrai com linhas numeradas e confere a citação", async () => {
		const provider = new FakeModelProvider((_request, index) =>
			index === 0
				? { documents: ["d1", "d9"] }
				: {
						items: [
							{ ...raw({}), doc: "d1" },
							{ ...raw({}), doc: "d9" },
						],
					},
		);
		const reader = new AiRequirementsReader(new AiClient({ project, provider }));
		const reading = await reader.read(input);
		expect(reading?.documents).toEqual([DOC]);
		expect(reading?.items).toHaveLength(1);
		expect(provider.requests[0]?.prompt).toContain('"origin":"description"');
		expect(provider.requests[1]?.prompt).toContain("11: - Dois reembolsos");
	});

	test("nenhum serve: não extrai; falha da IA é diferente de vazio", async () => {
		const none = new FakeModelProvider(() => ({ documents: [] }));
		const reader = new AiRequirementsReader(
			new AiClient({ project, provider: none }),
		);
		expect(await reader.read(input)).toEqual({
			documents: [],
			items: [],
			truncated: [],
		});
		expect(none.calls).toBe(1);
		const broken = new FakeModelProvider(() => {
			throw new Error("sem rede");
		});
		expect(
			await new AiRequirementsReader(
				new AiClient({ project, provider: broken }),
			).read(input),
		).toBeNull();
	});
});

describe("requisitos na busca", () => {
	test("brief separa regra de limite; sem itens não há seção", () => {
		const text = renderRequirementsSection(items).join("\n");
		expect(text).toContain("descumprir é achado");
		expect(text).toContain("reporte mesmo assim");
		expect(text).toContain(`${DOC}:5`);
		expect(renderRequirementsSection([])).toEqual([]);
	});

	test("as regras chegam ao modelo de intenção", () => {
		const payload = buildBusinessPromptPayload({
			classification: { files: {}, churn: {}, watchdogs: {} },
			requirements: items,
		});
		expect(JSON.stringify(payload.requirements)).toContain(`${DOC}:5`);
		expect(businessInstructions()).toContain("requirements");
	});
});

describe("requisitos na verificação", () => {
	const verdict = (over: object) => ({
		id: "v1",
		verdict: "intencional" as const,
		reason: "x",
		proof: [{ at: `${DOC}:11`, quote: items[1]?.quote ?? "" }],
		...over,
	});

	test("limite declarado não retira o achado, nem por um trecho dele", () => {
		const whole = settleVerdict(verdict({}), sources, finding);
		expect(whole.verdict).toBe("incerto");
		expect(whole.missing).toContain("limite declarado");
		const part = verdict({
			proof: [{ at: `${DOC}:11`, quote: "simultâneos podem passar do valor" }],
		});
		expect(settleVerdict(part, sources, finding).verdict).toBe("incerto");
	});

	test("regra do documento sustenta intencional, mas não refutado", () => {
		const proof = [{ at: `${DOC}:5`, quote: "pode ser criado para pedido pago." }];
		expect(settleVerdict(verdict({ proof }), sources, finding).verdict).toBe(
			"intencional",
		);
		const refuted = verdict({ proof, verdict: "refutado" as const });
		expect(settleVerdict(refuted, sources, finding)).toMatchObject({
			verdict: "incerto",
			missing: expect.stringContaining("sem mostrar o código"),
		});
	});

	test("o prompt leva só os itens do mesmo assunto", () => {
		const related = relatedRequirements(finding, items);
		expect(related.map((item) => item.kind)).toContain("limit");
		const other: Finding = {
			...finding,
			file: "src/a.ts",
			rule: "x",
			message: "cor do botão",
			action: "trocar",
		};
		expect(relatedRequirements(other, items)).toEqual([]);
		const render = (requirements: RequirementItem[]) =>
			renderVerifyPrompt({
				context: { projectName: "Fake" },
				items: [{ id: "v1", watchdogId: "general", finding, requirements }],
				ranges: [],
				diff: "",
			});
		expect(render(related)).toContain("Limite declarado** (r2");
		expect(render([])).not.toContain("Documento de requisitos");
	});

	test("achado confirmado leva a marca do limite até a triagem", async () => {
		const runner: MakiProcessRunner = {
			run: async () => ({
				ok: true,
				text: JSON.stringify({
					verdicts: [
						{
							id: "v1",
							verdict: "confirmado",
							reason: "soma não conferida",
							proof: [
								{
									at: "src/refund.ts:2",
									quote: "return createRefund(order.id, value);",
								},
							],
							trigger: {
								at: "src/refund.ts:1",
								quote: "export function refund(order, value) {",
								values: "value = total",
							},
							origin: "novo",
							limit: "r2",
						},
					],
				}),
				metrics: { durationMs: 1 },
				stderr: "",
				exitCode: 0,
			}),
		};
		const reports = [
			{
				watchdogId: "general",
				reviewedFiles: [],
				skipped: [],
				findings: [finding],
			},
		];
		const file = await new FindingVerifier({
			runner,
			root: ".",
			model: "m",
			apiKeyEnv: "K",
			apiKey: "k",
			concurrency: 1,
			timeoutMs: 1_000,
			retries: 0,
			context: { projectName: "Fake" },
			scope: {},
			readFile: sources.readFile,
			diffOf: () => "",
			requirements: items,
		}).run(reports);
		const kept = applyVerification(reports, file).reports[0]?.findings[0];
		expect(kept?.verification).toMatchObject({
			verdict: "confirmado",
			declaredLimit: `${DOC}:11`,
		});
		expect(kept?.verification?.reason).toContain("Limite declarado pelo autor");
	});
});

describe("prepare com documento de requisitos", () => {
	function git(cwd: string, args: string[]): string {
		const result = Bun.spawnSync(["git", ...args], { cwd });
		if (result.exitCode !== 0) throw new Error(result.stderr.toString());
		return result.stdout.toString().trim();
	}
	const answers = (request: { prompt: string }) => {
		if (request.prompt.startsWith("Qual destes")) return { documents: ["d1"] };
		if (request.prompt.startsWith("Extraia as regras"))
			return { items: [{ ...raw({}), doc: "d1" }] };
		if (request.prompt.startsWith("Reconstrua"))
			return { intent: "Reembolso", flows: [{ name: "reembolso" }] };
		return {};
	};

	test("lê uma vez por commit, leva as regras ao general e, sem IA, lista os candidatos", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "houndsman-req-"));
		const originalCwd = process.cwd();
		const originalHome = process.env.HOUNDSMAN_HOME;
		let storage: SQLiteStorageProvider | null = null;
		const write = (file: string, text: string): void => {
			mkdirSync(dirname(join(cwd, file)), { recursive: true });
			writeFileSync(join(cwd, file), `${text}\n`);
		};
		try {
			git(cwd, ["init", "-b", "main"]);
			git(cwd, ["config", "user.email", "req@example.test"]);
			git(cwd, ["config", "user.name", "Req"]);
			git(cwd, ["config", "commit.gpgsign", "false"]);
			write("src/alpha/a.ts", "export const a = 1;");
			git(cwd, ["add", "."]);
			git(cwd, ["commit", "-m", "initial"]);
			const base = git(cwd, ["rev-parse", "HEAD"]);
			write("src/alpha/a.ts", "export const a = 2;");
			write(DOC, SPEC);
			git(cwd, ["add", "."]);
			git(cwd, ["commit", "-m", "change"]);
			process.env.HOUNDSMAN_HOME = join(cwd, ".home");
			process.chdir(cwd);
			storage = new SQLiteStorageProvider(join(cwd, "houndsman.db"));
			const opts = { ...defaultOptions(), base, head: "HEAD", noJev: true };
			const provider = new FakeModelProvider(answers);
			const run = async (variant: string, ai?: AiClient) => {
				if (!storage) throw new Error("sem storage");
				const record = storage.getOrCreateReview({
					repo: resolveRepoIdentity(),
					branch: "main",
					slug: variant,
					variant,
				});
				const ctx = reviewContext(storage, record);
				await prepare(ctx, fakeHoundsmanConfig, opts, { ai });
				return {
					brief: readFileSync(ctx.work.briefFile("general"), "utf8"),
					intent: readFileSync(ctx.work.businessPaths.brief, "utf8"),
					file: parseRequirementsFile(
						storage.readArtifact(record.id, "requirements.json")?.content,
					),
				};
			};
			const client = () =>
				new AiClient({
					project: new ProjectConfig(fakeHoundsmanConfig),
					provider,
				});
			const asked = (start: string) =>
				provider.requests.filter((item) => item.prompt.startsWith(start)).length;

			const first = await run("a", client());
			expect(first.file?.candidates[0]).toEqual({ file: DOC, origin: "changed" });
			expect(first.brief).toContain(
				`Só pedido pago pode ser reembolsado. (\`${DOC}:5\`)`,
			);
			const second = await run("b", client());
			expect(second.file?.items).toEqual(first.file?.items ?? []);
			expect(asked("Extraia as regras")).toBe(1);
			expect(asked("Reconstrua")).toBe(1);

			const offline = await run("c");
			expect(offline.file?.items).toEqual([]);
			expect(offline.intent).toContain("Possíveis documentos de requisitos");
			expect(offline.intent).toContain(DOC);
			expect(offline.brief).not.toContain("## Documento de requisitos");
		} finally {
			process.chdir(originalCwd);
			storage?.close();
			if (originalHome === undefined) delete process.env.HOUNDSMAN_HOME;
			else process.env.HOUNDSMAN_HOME = originalHome;
			rmSync(cwd, { recursive: true, force: true });
		}
	}, 30_000);
});
