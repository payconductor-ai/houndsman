/**
 * Cache do modelo de intenção por commit: variantes da mesma PR reutilizam o
 * intent (salvo `--refresh-intent`), removendo uma fonte grande de variação.
 */

import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AiClient } from "../core/ai/ai-client";
import { defineHoundsmanConfig } from "../core/config";
import { defaultOptions, prepare, reviewContext } from "../core/orchestrator";
import { BUSINESS_SUMMARY_FILE } from "../core/paths";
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
	projectName: "Intent Cache",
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
			business: true,
			brief: false,
			technical: false,
		},
	},
});

const businessOutput = {
	intent: "Entregar o split",
	flows: [{ name: "Criação", files: ["src/alpha/a.ts"] }],
	invariants: ["split sempre presente"],
	contracts: [],
	states: [],
};

describe("cache do modelo de intenção", () => {
	test("reutiliza intent por commit entre variantes e refaz com --refresh-intent", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "houndsman-intent-cache-"));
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
				extra: { refreshIntent?: boolean } = {},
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
				return prepare(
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
			};

			const firstProvider = new FakeModelProvider(() => businessOutput);
			const first = await prepareVariant("a", firstProvider);
			expect(firstProvider.calls).toBe(1);
			expect(first.messages.join("\n")).toContain("Intenção da PR reconstruída");

			const secondProvider = new FakeModelProvider(() => businessOutput);
			const second = await prepareVariant("b", secondProvider);
			expect(secondProvider.calls).toBe(0);
			expect(second.messages.join("\n")).toContain("Intenção da PR reutilizada");
			const reused = db.listReviews(repo.key).find((item) => item.variant === "b");
			const artifact = reused
				? db.readArtifact(reused.id, BUSINESS_SUMMARY_FILE)
				: null;
			const parsed = JSON.parse(artifact?.content ?? "{}") as {
				source?: string;
				headSha?: string;
			};
			expect(parsed.source).toBe("ai");
			expect(parsed.headSha).toBe(git(cwd, ["rev-parse", "HEAD"]).trim());

			const thirdProvider = new FakeModelProvider(() => businessOutput);
			const third = await prepareVariant("c", thirdProvider, {
				refreshIntent: true,
			});
			expect(thirdProvider.calls).toBe(1);
			expect(third.messages.join("\n")).not.toContain("reutilizada");

			// Intent de outra config (outras regras/escopo) não é cache válido.
			for (const review of db.listReviews(repo.key)) {
				const manifest = db.readArtifact(review.id, "manifest.json");
				if (!manifest) continue;
				const parsedManifest = JSON.parse(manifest.content) as {
					metadata?: { configHash?: string };
				};
				if (!parsedManifest.metadata) continue;
				parsedManifest.metadata.configHash = "outra-config";
				db.writeArtifact(review.id, {
					name: "manifest.json",
					kind: "manifest",
					content: `${JSON.stringify(parsedManifest, null, 2)}\n`,
				});
			}
			const fourthProvider = new FakeModelProvider(() => businessOutput);
			const fourth = await prepareVariant("d", fourthProvider);
			expect(fourthProvider.calls).toBe(1);
			expect(fourth.messages.join("\n")).not.toContain("reutilizada");
		} finally {
			process.chdir(originalCwd);
			if (originalHome === undefined) delete process.env.HOUNDSMAN_HOME;
			else process.env.HOUNDSMAN_HOME = originalHome;
			storage?.close();
			rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
		}
	}, 30_000);
});
