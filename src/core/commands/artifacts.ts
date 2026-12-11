/**
 * Subcomando `artifacts` — leitura dos artefatos persistidos de uma run.
 *
 * O conteúdo relevante da revisão (`review-resume.md`, `manifest.json`,
 * `classification.json`, `ai-usage.json`…) vive no storage. Sem este comando,
 * ler o resultado de uma run finalizada exigia abrir o banco à mão.
 *
 * Biblioteca: devolve texto + exit code; o CLI decide log/exit.
 */

import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { REVIEW_RESUME_FILE } from "../paths";
import { currentBranch } from "../pr-context";
import type {
	ArtifactRecord,
	RepoIdentity,
	ReviewRecord,
	StorageProvider,
} from "../storage/types";

export type ArtifactsCommandResult = {
	output: string;
	exitCode: number;
};

/** Flags com valor (não entram nos positionais). */
const VALUE_FLAGS = new Set(["--branch", "--variant"]);

type ParsedArgs = {
	sub: string;
	name?: string;
	json: boolean;
	branch?: string;
	variant?: string;
};

function parseArgs(args: string[]): ParsedArgs {
	const parsed: ParsedArgs = { sub: "list", json: false };
	const positionals: string[] = [];
	for (let index = 0; index < args.length; index++) {
		const arg = args[index];
		if (arg === "--json") {
			parsed.json = true;
			continue;
		}
		if (VALUE_FLAGS.has(arg)) {
			const value = args[index + 1];
			if (arg === "--branch") parsed.branch = value;
			else parsed.variant = value?.trim() || undefined;
			index++;
			continue;
		}
		if (arg.startsWith("-")) continue;
		positionals.push(arg);
	}
	if (positionals.length > 0) parsed.sub = positionals[0];
	if (positionals.length > 1) parsed.name = positionals[1];
	return parsed;
}

/** Resolve a review da branch (explícita ou a atual do git). */
function findReview(
	storage: StorageProvider,
	repo: RepoIdentity,
	branch?: string,
	variant?: string,
): ReviewRecord {
	const target = branch ?? currentBranch();
	const review = storage.findReview(repo.key, target, variant);
	if (!review) {
		throw new Error(
			`Nenhuma revisão para '${target}'${variant ? ` (variante '${variant}')` : ""}. Rode \`houndsman\` (preparar) primeiro.`,
		);
	}
	return review;
}

/** Bytes UTF-8 do conteúdo (o tamanho real gravado). */
function bytesOf(content: string): number {
	return Buffer.byteLength(content, "utf8");
}

/** Nome do artefato: exato, com `.md` ou com `.json` (abreviação de extensão). */
function resolveArtifact(
	storage: StorageProvider,
	reviewId: string,
	input: string,
): ArtifactRecord {
	const names = storage.listArtifacts(reviewId).map((artifact) => artifact.name);
	for (const candidate of [input, `${input}.md`, `${input}.json`]) {
		if (!names.includes(candidate)) continue;
		const artifact = storage.readArtifact(reviewId, candidate);
		if (artifact) return artifact;
	}
	const available =
		names.length > 0 ? names.sort().join(", ") : "(nenhum artefato persistido)";
	throw new Error(`Artefato '${input}' não encontrado. Disponíveis: ${available}.`);
}

/** Tabela alinhada (sem depender do logger: `core/` devolve dados). */
function renderTable(artifacts: readonly ArtifactRecord[]): string {
	const rows = [
		["nome", "tipo", "bytes", "atualizado"],
		...artifacts.map((artifact) => [
			artifact.name,
			artifact.kind,
			String(bytesOf(artifact.content)),
			artifact.updatedAt,
		]),
	];
	const sizes = rows[0].map((_, column) =>
		Math.max(...rows.map((row) => (row[column] ?? "").length)),
	);
	return rows
		.map((row) =>
			row
				.map((cell, column) => (cell ?? "").padEnd(sizes[column] ?? 0))
				.join("  ")
				.trimEnd(),
		)
		.join("\n");
}

/** Executa `houndsman artifacts` e devolve o texto + exit code. */
export function runArtifactsCommand(
	storage: StorageProvider,
	repo: RepoIdentity,
	args: string[],
): ArtifactsCommandResult {
	try {
		const parsed = parseArgs(args);
		const review = findReview(storage, repo, parsed.branch, parsed.variant);

		if (parsed.sub === "list") {
			const artifacts = storage.listArtifacts(review.id);
			if (parsed.json) {
				return {
					output: JSON.stringify(
						artifacts.map((artifact) => ({
							name: artifact.name,
							kind: artifact.kind,
							bytes: bytesOf(artifact.content),
							updatedAt: artifact.updatedAt,
						})),
						null,
						2,
					),
					exitCode: 0,
				};
			}
			if (artifacts.length === 0) {
				return {
					output:
						`Nenhum artefato persistido em '${review.branch}'. ` +
						"Rode `houndsman` (prepare) ou `houndsman --finalize` primeiro.",
					exitCode: 0,
				};
			}
			return { output: renderTable(artifacts), exitCode: 0 };
		}

		// `cat`/`path` explícitos; qualquer outro token é lido como nome (cat implícito).
		const target =
			parsed.sub === "cat" || parsed.sub === "path" ? parsed.name : parsed.sub;
		if (!target) {
			throw new Error(
				"Informe o artefato: houndsman artifacts cat|path <nome> (ou `artifacts` para listar).",
			);
		}
		const artifact = resolveArtifact(storage, review.id, target);

		if (parsed.sub === "path") {
			const dir = mkdtempSync(join(tmpdir(), "houndsman-artifact-"));
			const file = join(dir, basename(artifact.name));
			writeFileSync(file, artifact.content);
			return { output: file, exitCode: 0 };
		}

		return { output: artifact.content.replace(/\n$/, ""), exitCode: 0 };
	} catch (error) {
		return {
			output: error instanceof Error ? error.message : String(error),
			exitCode: 1,
		};
	}
}

/** Açúcar: `houndsman resume` = `houndsman artifacts cat review-resume.md`. */
export function runResumeCommand(
	storage: StorageProvider,
	repo: RepoIdentity,
	args: string[],
): ArtifactsCommandResult {
	return runArtifactsCommand(storage, repo, ["cat", REVIEW_RESUME_FILE, ...args]);
}
