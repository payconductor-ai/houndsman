/**
 * Cache e serialização determinística dos planos de brief por IA.
 *
 * O prompt determinístico (`briefsHash`) não pode mudar só porque o plano de IA
 * mudou de ordem/conteúdo; o plano tem hash próprio (`aiPlanHash`) e é
 * reutilizado entre variantes enquanto a entrada/config/modelo forem iguais.
 */

import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AiClient } from "../core/ai/ai-client";
import { defineHoundsmanConfig } from "../core/config";
import { defaultOptions, prepare, reviewContext } from "../core/orchestrator";
import { ProjectConfig } from "../core/project-config";
import { reviewSlug } from "../core/report-builder";
import { resolveRepoIdentity } from "../core/storage/repo-identity";
import { SQLiteStorageProvider } from "../core/storage/sqlite/sqlite-storage";
import { defineWatchdog } from "../core/types";
import { FakeModelProvider } from "./fixtures/fake-model-provider";

function git(cwd: string, args: string[]): string {
	const result = Bun.spawnSync(["git", ...args], {
		cwd,
		stdout: "pipe",
		stderr: "pipe",
	});
	if (result.exitCode !== 0) {
		throw new Error(`git ${args.join(" ")}: ${result.stderr.toString()}`);
	}
	return result.stdout.toString();
}

const config = defineHoundsmanConfig({
	projectName: "AI Plans Cache",
	watchdogs: {
		alpha: defineWatchdog({
			id: "alpha",
			name: "Alpha",
			description: "Watchdog alpha.",
			scope: "src/alpha/**",
			classify: [{ value: "^src/alpha/" }],
			rules: [{ severity: "attention", text: "Evitar any." }],
			contextFiles: [],
		}),
	},
	exclusions: [],
	docMappings: [],
	ai: {
		features: {
			context: false,
			business: false,
			brief: true,
			technical: false,
		},
	},
});

function planOutput(focus: string) {
	return {
		focus: [focus],
		questions: ["q"],
		risks: ["r"],
		logic: [],
		domain: [],
	};
}

describe("cache dos planos de brief (IA)", () => {
	test("reutiliza planos por commit/config/modelo e separa briefsHash de aiPlanHash", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "houndsman-ai-plans-"));
		const originalCwd = process.cwd();
		const originalHome = process.env.HOUNDSMAN_HOME;
		let storage: SQLiteStorageProvider | null = null;
		try {
			git(cwd, ["init", "-b", "main"]);
			git(cwd, ["config", "user.email", "test@example.test"]);
			git(cwd, ["config", "user.name", "Test"]);
			git(cwd, ["config", "commit.gpgsign", "false"]);
			mkdirSync(join(cwd, "src", "alpha"), { recursive: true });
			writeFileSync(join(cwd, "src", "alpha", "a.ts"), "export const a = 1;\n");
			git(cwd, ["add", "."]);
			git(cwd, ["commit", "-m", "initial"]);
			const base = git(cwd, ["rev-parse", "HEAD"]).trim();
			writeFileSync(
				join(cwd, "src", "alpha", "a.ts"),
				"export const a: any = 1;\nexport const b = 2;\n",
			);
			git(cwd, ["add", "-A"]);
			git(cwd, ["commit", "-m", "change"]);

			process.env.HOUNDSMAN_HOME = join(cwd, ".home");
			process.chdir(cwd);
			const effectiveConfig = {
				...config,
				storage: { provider: "sqlite" as const, path: join(cwd, "houndsman.db") },
			};
			storage = new SQLiteStorageProvider(join(cwd, "houndsman.db"));
			const db = storage;
			const repo = resolveRepoIdentity();
			const project = new ProjectConfig(effectiveConfig);

			const prepareVariant = async (
				variant: string,
				provider: FakeModelProvider,
				extra: {
					refreshAiPlans?: boolean;
					noAiBriefs?: boolean;
					full?: boolean;
				} = {},
			) => {
				const review = db.getOrCreateReview({
					repo,
					branch: "main",
					variant,
					slug: reviewSlug("main", variant),
					base,
					head: "HEAD",
				});
				const ctx = reviewContext(db, review, { root: cwd, mainRoot: cwd });
				const result = await prepare(
					ctx,
					effectiveConfig,
					{
						...defaultOptions(),
						base,
						head: "HEAD",
						variant,
						noJev: true,
						noAst: true,
						...extra,
					},
					{ ai: new AiClient({ project, provider }) },
				);
				const manifest = db.readArtifact(review.id, "manifest.json");
				const metadata = (
					JSON.parse(manifest?.content ?? "{}") as {
						metadata?: {
							briefsHash?: string;
							aiPlanHash?: string;
							model?: string;
						};
					}
				).metadata;
				return { review, result, metadata };
			};

			const firstProvider = new FakeModelProvider(() => planOutput("foco A"));
			const first = await prepareVariant("a", firstProvider);
			// Só o domínio: nada sobra para o revisor de fronteiras.
			expect(firstProvider.calls).toBe(1);
			expect(first.metadata?.briefsHash).toBeDefined();
			expect(first.metadata?.aiPlanHash).toBeDefined();
			const artifact = db.readArtifact(first.review.id, "ai-briefs.json");
			const parsed = JSON.parse(artifact?.content ?? "{}") as {
				model?: string;
				coreVersion?: string;
				plans?: Record<string, unknown>;
				inputHashes?: Record<string, string>;
			};
			expect(Object.keys(parsed.plans ?? {})).toEqual(["alpha"]);
			expect(Object.keys(parsed.inputHashes ?? {})).toEqual(["alpha"]);
			expect(parsed.model).toBeTruthy();
			expect(parsed.coreVersion).toBeTruthy();

			const manifestOf = (reviewId: string) =>
				JSON.parse(
					db.readArtifact(reviewId, "manifest.json")?.content ?? "{}",
				) as {
					ai?: { model?: string };
					metadata?: Record<string, unknown>;
				};
			const patchMetadata = (
				reviewId: string,
				patch: Record<string, unknown>,
			): void => {
				const manifest = manifestOf(reviewId);
				manifest.metadata = { ...manifest.metadata, ...patch };
				db.writeArtifact(reviewId, {
					name: "manifest.json",
					kind: "manifest",
					content: `${JSON.stringify(manifest, null, 2)}\n`,
				});
			};

			// O finalize grava o modelo do harness (hunt) em `metadata.model`; o
			// plano foi gerado pela IA do prepare (`manifest.ai.model`), que deve
			// continuar permitindo o cache.
			patchMetadata(first.review.id, { model: "deepseek/deepseek-v4-pro" });
			const secondProvider = new FakeModelProvider(() => planOutput("foco B"));
			const second = await prepareVariant("b", secondProvider);
			expect(secondProvider.calls).toBe(0);
			expect(second.metadata?.briefsHash).toBe(first.metadata?.briefsHash);
			expect(second.metadata?.aiPlanHash).toBe(first.metadata?.aiPlanHash);

			const thirdProvider = new FakeModelProvider(() => planOutput("foco C"));
			const third = await prepareVariant("c", thirdProvider, {
				refreshAiPlans: true,
			});
			expect(thirdProvider.calls).toBe(1);
			// Plano mudou, prompt determinístico não.
			expect(third.metadata?.briefsHash).toBe(first.metadata?.briefsHash);
			expect(third.metadata?.aiPlanHash).not.toBe(first.metadata?.aiPlanHash);

			// Cache de outra versão do core não vale: o prompt/schema pode ter mudado.
			for (const review of [first.review, second.review, third.review]) {
				patchMetadata(review.id, { coreVersion: "0.0.0" });
			}
			const fourthProvider = new FakeModelProvider(() => planOutput("foco D"));
			const fourth = await prepareVariant("d", fourthProvider);
			expect(fourthProvider.calls).toBe(1);
			expect(fourth.metadata?.aiPlanHash).not.toBe(third.metadata?.aiPlanHash);

			// Novo ciclo sem planos (`--no-ai-briefs`) não pode chamar a IA nem
			// deixar artefatos de ciclo anterior contaminando o manifesto.
			db.writeArtifact(first.review.id, {
				name: "hunt-report.json",
				kind: "hunt",
				content: JSON.stringify({ model: "hunt/modelo-antigo" }),
			});
			db.writeArtifact(first.review.id, {
				name: "ai-usage.json",
				kind: "ai-usage",
				content: JSON.stringify({ total: { totalTokens: 999 } }),
			});
			const skippedProvider = new FakeModelProvider(() => planOutput("não chamar"));
			const skipped = await prepareVariant("a", skippedProvider, {
				noAiBriefs: true,
				full: true,
			});
			expect(skippedProvider.calls).toBe(0);
			expect(skipped.metadata?.aiPlanHash).toBeUndefined();
			expect(skipped.metadata?.model).toBeUndefined();
			expect(db.readArtifact(first.review.id, "ai-briefs.json")).toBeNull();
			expect(db.readArtifact(first.review.id, "hunt-report.json")).toBeNull();
			expect(db.readArtifact(first.review.id, "ai-usage.json")).toBeNull();
		} finally {
			process.chdir(originalCwd);
			if (originalHome === undefined) delete process.env.HOUNDSMAN_HOME;
			else process.env.HOUNDSMAN_HOME = originalHome;
			storage?.close();
			rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
		}
	}, 60_000);
});
