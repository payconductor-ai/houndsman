/**
 * Smoke test do CLI (`src/cli/index.ts`).
 *
 * O `main()` carrega cada comando por **import dinâmico** — este teste invoca o
 * CLI como processo (num projeto mínimo em disco) para garantir que os caminhos
 * lazy resolvem em runtime. É a única cobertura end-to-end do binário.
 */

import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { unknownReviewFlag } from "../cli/commands/review-command";
import { buildStateFromFindings, fileReader } from "../core/findings-state";
import { dedupeFindings, parseWatchdogReport } from "../core/report-builder";
import { buildRepoIdentity } from "../core/storage/repo-identity";
import { SQLiteStorageProvider } from "../core/storage/sqlite/sqlite-storage";

/** Caminho do executável do CLI (TS, rodado pelo Bun). */
const CLI = join(import.meta.dir, "..", "cli", "index.ts");

/** Config mínima, como objeto literal (o `loadConfig` deriva `watchdogIds`). */
const CONFIG = `export default {
	projectName: "Smoke",
	storage: { provider: "sqlite", path: "./houndsman.db" },
	watchdogs: {
		alpha: {
			id: "alpha",
			name: "Alpha",
			description: "Watchdog de smoke.",
			scope: "src/**",
			classify: [{ value: "^src/" }],
			rules: [{ severity: "attention", text: "Evitar any." }],
			contextFiles: [],
		},
	},
	exclusions: [],
	docMappings: [],
};
`;

type Project = { cwd: string; cleanup: () => void };

/** Projeto temporário: config + banco com uma run e um finding. */
function makeProject(): Project {
	const cwd = mkdtempSync(join(tmpdir(), "houndsman-cli-"));
	writeFileSync(join(cwd, "houndsman.config.ts"), CONFIG);

	const storage = new SQLiteStorageProvider(join(cwd, "houndsman.db"));
	const repo = buildRepoIdentity(null, cwd);
	const review = storage.getOrCreateReview({ repo, branch: "main", slug: "main" });
	const report = parseWatchdogReport(
		{
			watchdogId: "alpha",
			reviewedFiles: ["src/a.ts"],
			skipped: [],
			findings: [
				{
					rule: "Evitar any",
					severity: "attention",
					file: "src/a.ts",
					line: 1,
					message: "any detectado",
					action: "tipar",
				},
			],
		},
		"alpha.json",
	);
	if (report) {
		storage.writeFindings(
			review.id,
			buildStateFromFindings(dedupeFindings([report]), {
				branch: "main",
				readFile: fileReader(cwd),
			}),
		);
	}
	storage.writeArtifact(review.id, {
		name: "review-resume.md",
		kind: "resume",
		content: "# Resumo da revisão — main\n\nConteúdo do resumo.\n",
	});
	storage.writeArtifact(review.id, {
		name: "manifest.json",
		kind: "manifest",
		content: '{"projectName":"Smoke"}\n',
	});
	storage.close();

	return {
		cwd,
		cleanup: () => rmSync(cwd, { recursive: true, force: true }),
	};
}

type CliResult = { code: number; stdout: string; stderr: string };

/** Invoca o CLI como processo, no cwd informado. */
function runCli(
	cwd: string,
	args: string[],
	env: Record<string, string> = {},
): CliResult {
	const proc = Bun.spawnSync(["bun", CLI, ...args], {
		cwd,
		env: { ...process.env, ...env },
		stdout: "pipe",
		stderr: "pipe",
	});
	return {
		code: proc.exitCode ?? -1,
		stdout: proc.stdout.toString(),
		stderr: proc.stderr.toString(),
	};
}

/**
 * Semeia uma run pronta para o finalize: classification persistida e o JSON de
 * cada watchdog no staging (`<home>/work/<reviewId>/findings/`).
 */
function seedFinalizeRun(cwd: string): { home: string; reviewId: string } {
	const home = join(cwd, ".home");
	const storage = new SQLiteStorageProvider(join(cwd, "houndsman.db"));
	try {
		const repo = buildRepoIdentity(null, cwd);
		const review = storage.findReview(repo.key, "main");
		if (!review) throw new Error("review do fixture ausente");
		storage.updateReview(review.id, { status: "reviewing" });
		storage.writeArtifact(review.id, {
			name: "classification.json",
			kind: "classification",
			content: JSON.stringify({
				watchdogs: { alpha: ["src/a.ts"] },
				files: { "src/a.ts": { status: "A" } },
				churn: { "src/a.ts": { additions: 1, deletions: 0 } },
				unclassified: [],
				excluded: [],
				deleted: [],
				stats: { alpha: 1 },
				excludedCount: 0,
				base: "main",
				head: "HEAD",
				mode: "full",
			}),
		});
		const findings = join(home, "work", review.id, "findings");
		mkdirSync(findings, { recursive: true });
		writeFileSync(
			join(findings, "alpha.json"),
			JSON.stringify({
				watchdogId: "alpha",
				reviewedFiles: ["src/a.ts"],
				skipped: [],
				findings: [],
			}),
		);
		return { home, reviewId: review.id };
	} finally {
		storage.close();
	}
}

describe("cli smoke — imports dinâmicos", () => {
	test("help imprime o uso (sem carregar config)", () => {
		const result = runCli(process.cwd(), ["help"]);
		expect(result.code).toBe(0);
		expect(result.stdout).toContain("Uso: houndsman");
	});

	test("--version imprime a versão sem rodar o prepare", () => {
		const result = runCli(process.cwd(), ["--version"]);
		expect(result.code).toBe(0);
		expect(result.stdout.trim()).toMatch(/^\d+\.\d+\.\d+/);
		expect(result.stdout).not.toContain("Carregando a configuração");
	});

	test("flag desconhecida falha com exit 1 (não dispara o prepare)", () => {
		for (const args of [["--verison"], ["prepare", "--verison"]]) {
			const result = runCli(process.cwd(), args);
			expect(result.code).toBe(1);
			expect(result.stderr).toContain("Flag desconhecida");
			expect(result.stdout).not.toContain("Carregando a configuração");
		}
	});

	test("flags de cache de IA e intent são aceitas pelo prepare", () => {
		expect(unknownReviewFlag(["--refresh-intent"])).toBeUndefined();
		expect(unknownReviewFlag(["--refresh-ai-plans"])).toBeUndefined();
		expect(unknownReviewFlag(["--refresh-ai-plans=true"])).toBeUndefined();
	});

	test("help <comando> e <comando> --help imprimem a ajuda do comando", () => {
		const byHelp = runCli(process.cwd(), ["help", "findings"]);
		expect(byHelp.code).toBe(0);
		expect(byHelp.stdout).toContain("houndsman findings <sub>");

		const byFlag = runCli(process.cwd(), ["findings", "--help"]);
		expect(byFlag.code).toBe(0);
		expect(byFlag.stdout).toContain("houndsman findings <sub>");
	});

	test("help <desconhecido> falha listando o índice global", () => {
		const result = runCli(process.cwd(), ["help", "xpto"]);
		expect(result.code).toBe(1);
		expect(result.stderr).toContain("Comando desconhecido");
		expect(result.stdout).toContain("Uso: houndsman");
	});

	test("artifacts lista, lê e exporta os artefatos da run", () => {
		const project = makeProject();
		try {
			const list = runCli(project.cwd, ["artifacts", "--branch", "main"]);
			expect(list.code).toBe(0);
			expect(list.stdout).toContain("review-resume.md");

			const json = runCli(project.cwd, ["artifacts", "--json", "--branch", "main"]);
			expect(json.code).toBe(0);
			const parsed = JSON.parse(json.stdout) as { name: string }[];
			expect(parsed.map((item) => item.name)).toContain("manifest.json");

			// Abreviação de extensão (`review-resume` = `review-resume.md`).
			const cat = runCli(project.cwd, [
				"artifacts",
				"cat",
				"review-resume",
				"--branch",
				"main",
			]);
			expect(cat.code).toBe(0);
			expect(cat.stdout).toContain("Conteúdo do resumo.");

			const resume = runCli(project.cwd, ["resume", "--branch", "main"]);
			expect(resume.code).toBe(0);
			expect(resume.stdout).toContain("Conteúdo do resumo.");

			// `path` grava num arquivo temporário e imprime o caminho.
			const path = runCli(project.cwd, [
				"artifacts",
				"path",
				"manifest.json",
				"--branch",
				"main",
			]);
			expect(path.code).toBe(0);
			const written = path.stdout.trim();
			expect(readFileSync(written, "utf8")).toContain('"Smoke"');
			rmSync(dirname(written), { recursive: true, force: true });
		} finally {
			project.cleanup();
		}
	}, 20_000);

	test("artifacts com nome inexistente lista os disponíveis", () => {
		const project = makeProject();
		try {
			const result = runCli(project.cwd, [
				"artifacts",
				"cat",
				"nao-existe",
				"--branch",
				"main",
			]);
			expect(result.code).toBe(1);
			expect(result.stderr).toContain("review-resume.md");
		} finally {
			project.cleanup();
		}
	});

	test("status --json devolve o contrato de máquina", () => {
		const project = makeProject();
		try {
			const result = runCli(project.cwd, ["status", "--json", "--branch", "main"]);
			expect(result.code).toBe(0);
			const parsed = JSON.parse(result.stdout) as {
				branch: string;
				status: string | null;
				worktreePath: string | null;
				findings: Record<string, number>;
				queue: Record<string, number>;
			};
			expect(parsed.branch).toBe("main");
			expect(parsed.status).toBeNull();
			expect(parsed.findings.attention).toBe(1);
			// Sem worktree gravado, a árvore é o clone atual.
			expect(parsed.worktreePath).toBeNull();
			expect(parsed.queue).toEqual({
				execute: 0,
				pending: 1,
				disputed: 0,
				inProgress: 0,
			});

			const ping = runCli(project.cwd, [
				"status",
				"ping",
				"--json",
				"--branch",
				"main",
			]);
			expect(ping.code).toBe(0);
			expect(JSON.parse(ping.stdout).branch).toBe("main");

			const text = runCli(project.cwd, ["status", "--branch", "main"]);
			expect(text.code).toBe(0);
			expect(text.stdout).toContain("Árvore: clone atual");
			expect(text.stdout).toContain(
				"Fila: 0 a corrigir · 0 em andamento · 1 sem triagem",
			);
		} finally {
			project.cleanup();
		}
	}, 20_000);

	test("--finalize --print imprime o review-resume.md no stdout", () => {
		const project = makeProject();
		try {
			const { home } = seedFinalizeRun(project.cwd);
			const result = runCli(
				project.cwd,
				["--finalize", "--print", "--branch", "main"],
				{ HOUNDSMAN_HOME: home },
			);
			expect(result.code, result.stderr).toBe(0);
			expect(result.stdout).toContain("# Resumo da revisão — main");
			expect(result.stdout).toContain("## Conclusão");
		} finally {
			project.cleanup();
		}
	});

	test("watchdog <id> devolve o contexto (import lazy de commands/watchdog)", () => {
		const project = makeProject();
		try {
			const result = runCli(project.cwd, ["watchdog", "alpha", "--json"]);
			expect(result.code).toBe(0);
			expect(JSON.parse(result.stdout).id).toBe("alpha");
		} finally {
			project.cleanup();
		}
	});

	test("findings summary devolve a triagem (import lazy de commands/findings)", () => {
		const project = makeProject();
		try {
			const result = runCli(project.cwd, [
				"findings",
				"summary",
				"--json",
				"--branch",
				"main",
			]);
			expect(result.code).toBe(0);
			expect(JSON.parse(result.stdout).total).toBe(1);
		} finally {
			project.cleanup();
		}
	});

	test("findings submit --dry-run devolve a prévia (fail-open sem gh)", () => {
		const project = makeProject();
		try {
			const result = runCli(project.cwd, [
				"findings",
				"submit",
				"--dry-run",
				"--json",
				"--branch",
				"main",
			]);
			expect(result.code).toBe(0);
			expect(JSON.parse(result.stdout).totals.candidates).toBe(1);
		} finally {
			project.cleanup();
		}
	});

	test("findings submit filtra pela decisão (a executar)", () => {
		const project = makeProject();
		try {
			const pending = runCli(project.cwd, [
				"findings",
				"submit",
				"--dry-run",
				"--json",
				"--branch",
				"main",
				"--decision",
				"pending",
			]);
			expect(pending.code).toBe(0);
			expect(JSON.parse(pending.stdout).totals.candidates).toBe(1);

			const execute = runCli(project.cwd, [
				"findings",
				"submit",
				"--dry-run",
				"--json",
				"--branch",
				"main",
				"--decision",
				"execute",
			]);
			expect(execute.code).toBe(0);
			expect(JSON.parse(execute.stdout).totals.candidates).toBe(0);
		} finally {
			project.cleanup();
		}
	});

	test("doctor valida a config (import lazy de registry-check)", () => {
		const project = makeProject();
		try {
			// `--no-ping`: o teste cobre import lazy, não latência de rede.
			const result = runCli(project.cwd, ["doctor", "--no-ping"]);
			expect(result.code).toBe(0);
			expect(result.stdout).toContain("Validando");
			expect(result.stdout).toContain("maki (hunt local)");
		} finally {
			project.cleanup();
		}
	});

	test("doctor avisa sobre watchdog órfão em .houndsman/watchdogs", () => {
		const project = makeProject();
		try {
			const dir = join(project.cwd, ".houndsman", "watchdogs");
			mkdirSync(dir, { recursive: true });
			writeFileSync(join(dir, "default.ts"), "export default {};\n");
			const result = runCli(project.cwd, ["doctor", "--no-ping"]);
			expect(result.code).toBe(0);
			expect(result.stdout).toContain("config morta");
		} finally {
			project.cleanup();
		}
	});

	test("doctor sem a camada de watchdogs segue fail-open (sem drift)", () => {
		const project = makeProject();
		try {
			const result = runCli(project.cwd, ["doctor", "--no-ping"]);
			expect(result.code).toBe(0);
			expect(result.stdout).not.toContain("registrado sem arquivo");
		} finally {
			project.cleanup();
		}
	});

	test("context é fail-open sem PR (import lazy de commands/context)", () => {
		const project = makeProject();
		try {
			const result = runCli(project.cwd, ["context", "--branch", "main"]);
			expect(result.code).toBe(0);

			// Auditoria: o brief do contexto fica persistido mesmo sem PR.
			const storage = new SQLiteStorageProvider(join(project.cwd, "houndsman.db"));
			try {
				const repo = buildRepoIdentity(null, project.cwd);
				const review = storage.findReview(repo.key, "main");
				expect(review).not.toBeNull();
				expect(
					storage.readArtifact(review?.id ?? "", "context-brief.md")?.kind,
				).toBe("context-brief");
			} finally {
				storage.close();
			}
		} finally {
			project.cleanup();
		}
	});
});
