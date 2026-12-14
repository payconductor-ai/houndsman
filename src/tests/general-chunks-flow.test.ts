/**
 * Integração dos grupos do `general`: prepare grava um brief por grupo + o de
 * reconciliação e o finalize junta os relatórios num `general` só.
 *
 * Congela o contrato que evita a cobertura "invisível": todo arquivo do grupo
 * (com patch ou no índice) precisa ser declarado, e o gate não fecha a run com
 * lacuna.
 */

import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GeneralPlan } from "../core/engine/general-chunks";
import { defaultOptions, finalize, prepare, reviewContext } from "../core/orchestrator";
import { resolveRepoIdentity } from "../core/storage/repo-identity";
import { SQLiteStorageProvider } from "../core/storage/sqlite/sqlite-storage";
import { fakeHoundsmanConfig } from "./fixtures/fake-project";

type Repo = { cwd: string; base: string; cleanup: () => void };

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

/** Repositório com 14 arquivos de `src/alpha/` alterados em ~100 linhas cada. */
function makeBigRepo(): Repo {
	const cwd = mkdtempSync(join(tmpdir(), "houndsman-chunks-"));
	git(cwd, ["init", "-b", "main"]);
	git(cwd, ["config", "user.email", "chunks@example.test"]);
	git(cwd, ["config", "user.name", "Chunks"]);
	git(cwd, ["config", "commit.gpgsign", "false"]);
	git(cwd, ["config", "tag.gpgsign", "false"]);

	mkdirSync(join(cwd, "src", "alpha"), { recursive: true });
	writeFileSync(join(cwd, "README.md"), "# Fake\n");
	for (let index = 0; index < 14; index++) {
		writeFileSync(
			join(cwd, "src", "alpha", `file${index}.ts`),
			`export const base${index} = 1;\n`,
		);
	}
	git(cwd, ["add", "."]);
	git(cwd, ["commit", "-m", "initial"]);
	const base = git(cwd, ["rev-parse", "HEAD"]).trim();

	for (let index = 0; index < 14; index++) {
		const lines = Array.from(
			{ length: 100 },
			(_, line) => `export const value${index}_${line} = ${line};`,
		);
		writeFileSync(
			join(cwd, "src", "alpha", `file${index}.ts`),
			`${lines.join("\n")}\n`,
		);
	}
	git(cwd, ["add", "-A"]);
	git(cwd, ["commit", "-m", "big change"]);

	return { cwd, base, cleanup: () => rmSync(cwd, { recursive: true, force: true }) };
}

function writeReport(path: string, report: unknown): void {
	writeFileSync(path, `${JSON.stringify(report, null, 2)}\n`);
}

describe("general fatiado (prepare/finalize)", () => {
	test("grava briefs por grupo, junta relatórios e cobra cobertura", async () => {
		const repo = makeBigRepo();
		const originalCwd = process.cwd();
		const originalHome = process.env.HOUNDSMAN_HOME;
		let storage: SQLiteStorageProvider | null = null;
		try {
			process.env.HOUNDSMAN_HOME = join(repo.cwd, ".home");
			process.chdir(repo.cwd);
			storage = new SQLiteStorageProvider(join(repo.cwd, "houndsman.db"));
			const record = storage.getOrCreateReview({
				repo: resolveRepoIdentity(),
				branch: "main",
				slug: "main",
			});
			const opts = {
				...defaultOptions(),
				base: repo.base,
				head: "HEAD",
				noJev: true,
			};

			let ctx = reviewContext(storage, record);
			await prepare(ctx, fakeHoundsmanConfig, opts);

			const plan = ctx.work.readChunks<GeneralPlan>();
			expect(plan?.chunked).toBe(true);
			const chunks = plan?.chunks ?? [];
			expect(chunks.length).toBeGreaterThan(1);
			for (const chunk of chunks) {
				expect(readFileSync(ctx.work.briefFile(chunk.id), "utf8")).toContain(
					chunk.id,
				);
			}
			// Reconciliação tem brief próprio no caminho canônico do `general`.
			expect(readFileSync(ctx.work.briefFile("general"), "utf8")).toContain(
				"Reconciliação",
			);

			const manifest = JSON.parse(
				storage.readArtifact(record.id, "manifest.json")?.content ?? "{}",
			) as { watchdogs?: { id: string; chunks?: { id: string }[] }[] };
			const general = manifest.watchdogs?.find((item) => item.id === "general");
			expect(general?.chunks?.map((chunk) => chunk.id)).toEqual(
				chunks.map((chunk) => chunk.id),
			);

			// Grupos revisam tudo; a reconciliação não declara arquivos.
			for (const chunk of chunks) {
				writeReport(ctx.work.findingFile(chunk.id), {
					watchdogId: chunk.id,
					reviewedFiles: [...chunk.files, ...chunk.skim],
					skipped: [],
					findings: [],
				});
			}
			writeReport(ctx.work.findingFile("general"), {
				watchdogId: "general",
				reviewedFiles: [],
				skipped: [],
				findings: [],
			});
			writeReport(ctx.work.findingFile("alpha"), {
				watchdogId: "alpha",
				reviewedFiles:
					ctx.work
						.readChunks<GeneralPlan>()
						?.chunks.flatMap((chunk) => chunk.files) ?? [],
				skipped: [],
				findings: [],
			});

			ctx = reviewContext(storage, storage.getReview(record.id) ?? record);
			finalize(ctx, fakeHoundsmanConfig, opts);
			expect(storage.getReview(record.id)?.status).toBe("review_done");

			const resume =
				storage.readArtifact(record.id, "review-resume.md")?.content ?? "";
			expect(resume).toContain("## Cobertura por domínio");
			// Os relatórios brutos dos grupos ficam persistidos para auditoria.
			expect(
				storage.readArtifact(record.id, `findings/${chunks[0]?.id}.json`),
			).toBeTruthy();
		} finally {
			process.env.HOUNDSMAN_HOME = originalHome;
			process.chdir(originalCwd);
			storage?.close();
			repo.cleanup();
		}
	}, 30_000);

	test("lacuna em um grupo impede o review_done", async () => {
		const repo = makeBigRepo();
		const originalCwd = process.cwd();
		const originalHome = process.env.HOUNDSMAN_HOME;
		let storage: SQLiteStorageProvider | null = null;
		try {
			process.env.HOUNDSMAN_HOME = join(repo.cwd, ".home");
			process.chdir(repo.cwd);
			storage = new SQLiteStorageProvider(join(repo.cwd, "houndsman.db"));
			const record = storage.getOrCreateReview({
				repo: resolveRepoIdentity(),
				branch: "main",
				slug: "main",
			});
			const opts = {
				...defaultOptions(),
				base: repo.base,
				head: "HEAD",
				noJev: true,
			};

			let ctx = reviewContext(storage, record);
			await prepare(ctx, fakeHoundsmanConfig, opts);
			const plan = ctx.work.readChunks<GeneralPlan>();
			const chunks = plan?.chunks ?? [];

			// Primeiro grupo esquece metade dos arquivos (nem reviewed nem skipped).
			for (const [index, chunk] of chunks.entries()) {
				writeReport(ctx.work.findingFile(chunk.id), {
					watchdogId: chunk.id,
					reviewedFiles:
						index === 0
							? [...chunk.files, ...chunk.skim].slice(0, 1)
							: [...chunk.files, ...chunk.skim],
					skipped: [],
					findings: [],
				});
			}
			writeReport(ctx.work.findingFile("general"), {
				watchdogId: "general",
				reviewedFiles: [],
				skipped: [],
				findings: [],
			});
			writeReport(ctx.work.findingFile("alpha"), {
				watchdogId: "alpha",
				reviewedFiles: chunks.flatMap((chunk) => chunk.files),
				skipped: [],
				findings: [],
			});

			ctx = reviewContext(storage, storage.getReview(record.id) ?? record);
			expect(() => finalize(ctx, fakeHoundsmanConfig, opts)).toThrow(
				/Cobertura incompleta/,
			);
			expect(storage.getReview(record.id)?.status).toBe("reviewing");
		} finally {
			process.env.HOUNDSMAN_HOME = originalHome;
			process.chdir(originalCwd);
			storage?.close();
			repo.cleanup();
		}
	}, 30_000);

	test("skipped acima do teto é aviso, não bloqueio", async () => {
		const repo = makeBigRepo();
		const originalCwd = process.cwd();
		const originalHome = process.env.HOUNDSMAN_HOME;
		let storage: SQLiteStorageProvider | null = null;
		try {
			process.env.HOUNDSMAN_HOME = join(repo.cwd, ".home");
			process.chdir(repo.cwd);
			storage = new SQLiteStorageProvider(join(repo.cwd, "houndsman.db"));
			const record = storage.getOrCreateReview({
				repo: resolveRepoIdentity(),
				branch: "main",
				slug: "main",
			});
			const opts = {
				...defaultOptions(),
				base: repo.base,
				head: "HEAD",
				noJev: true,
			};

			let ctx = reviewContext(storage, record);
			await prepare(ctx, fakeHoundsmanConfig, opts);
			const chunks = ctx.work.readChunks<GeneralPlan>()?.chunks ?? [];

			// Primeiro grupo declara quase tudo em `skipped` (com motivo, portanto
			// `undeclared` fica 0): é o teto de 20% que precisa sinalizar.
			for (const [index, chunk] of chunks.entries()) {
				const all = [...chunk.files, ...chunk.skim];
				writeReport(ctx.work.findingFile(chunk.id), {
					watchdogId: chunk.id,
					reviewedFiles: index === 0 ? all.slice(0, 1) : all,
					skipped:
						index === 0 ? all.slice(1).map((file) => `${file} (budget)`) : [],
					findings: [],
				});
			}
			writeReport(ctx.work.findingFile("general"), {
				watchdogId: "general",
				reviewedFiles: [],
				skipped: [],
				findings: [],
			});
			writeReport(ctx.work.findingFile("alpha"), {
				watchdogId: "alpha",
				reviewedFiles: chunks.flatMap((chunk) => chunk.files),
				skipped: [],
				findings: [],
			});

			ctx = reviewContext(storage, storage.getReview(record.id) ?? record);
			// A revisão **conclui** com aviso: os achados já foram encontrados e
			// travar no fim por `skipped` alto não ajuda ninguém.
			const result = finalize(ctx, fakeHoundsmanConfig, opts);
			expect(result.messages.join("\n")).toContain("Cobertura frágil");
			expect(storage.getReview(record.id)?.status).toBe("review_done");

			const manifest = JSON.parse(
				storage.readArtifact(record.id, "manifest.json")?.content ?? "{}",
			) as { ingestion?: { coverage?: { overSkipped?: boolean }[] } };
			expect(manifest.ingestion?.coverage?.some((item) => item.overSkipped)).toBe(
				true,
			);
			const resume =
				storage.readArtifact(record.id, "review-resume.md")?.content ?? "";
			expect(resume).toContain("⚠️");
		} finally {
			process.env.HOUNDSMAN_HOME = originalHome;
			process.chdir(originalCwd);
			storage?.close();
			repo.cleanup();
		}
	}, 30_000);

	test("`--full` numa variante finalizada é recusado (e `--force` libera)", async () => {
		const repo = makeBigRepo();
		const originalCwd = process.cwd();
		const originalHome = process.env.HOUNDSMAN_HOME;
		let storage: SQLiteStorageProvider | null = null;
		try {
			process.env.HOUNDSMAN_HOME = join(repo.cwd, ".home");
			process.chdir(repo.cwd);
			storage = new SQLiteStorageProvider(join(repo.cwd, "houndsman.db"));
			const record = storage.getOrCreateReview({
				repo: resolveRepoIdentity(),
				branch: "main",
				slug: "main",
			});
			const opts = {
				...defaultOptions(),
				base: repo.base,
				head: "HEAD",
				noJev: true,
			};

			let ctx = reviewContext(storage, record);
			await prepare(ctx, fakeHoundsmanConfig, opts);
			const chunks = ctx.work.readChunks<GeneralPlan>()?.chunks ?? [];
			for (const chunk of chunks) {
				writeReport(ctx.work.findingFile(chunk.id), {
					watchdogId: chunk.id,
					reviewedFiles: [...chunk.files, ...chunk.skim],
					skipped: [],
					findings: [],
				});
			}
			writeReport(ctx.work.findingFile("general"), {
				watchdogId: "general",
				reviewedFiles: [],
				skipped: [],
				findings: [],
			});
			writeReport(ctx.work.findingFile("alpha"), {
				watchdogId: "alpha",
				reviewedFiles: chunks.flatMap((chunk) => chunk.files),
				skipped: [],
				findings: [
					{
						rule: "Promover: não usar console em produção",
						severity: "attention",
						file: chunks[0]?.files[0] ?? "src/alpha/file0.ts",
						line: 1,
						message: "Log de debug no caminho de produção.",
						action: "Remover o log.",
					},
				],
			});
			ctx = reviewContext(storage, storage.getReview(record.id) ?? record);
			const result = finalize(ctx, fakeHoundsmanConfig, opts);
			expect(result.blockers + result.attention).toBeGreaterThan(0);

			// Re-executar substituiria o resultado (26 achados → 21, na prática).
			ctx = reviewContext(storage, storage.getReview(record.id) ?? record);
			await expect(
				prepare(ctx, fakeHoundsmanConfig, { ...opts, full: true }),
			).rejects.toThrow(/já foi finalizada/);

			// `--force` é a saída explícita para re-executar a mesma variante.
			ctx = reviewContext(storage, storage.getReview(record.id) ?? record);
			const forced = await prepare(ctx, fakeHoundsmanConfig, {
				...opts,
				full: true,
				force: true,
			});
			expect(forced.messages.join("\n")).not.toContain("já foi finalizada");
		} finally {
			process.env.HOUNDSMAN_HOME = originalHome;
			process.chdir(originalCwd);
			storage?.close();
			repo.cleanup();
		}
	}, 30_000);
});
