/**
 * Subcomando default — parse de flags + prepare/finalize.
 *
 * Biblioteca: NÃO usa `process.argv`/`process.exit` (o CLI decide o exit code).
 */

import { ArgParser } from "../arg-parser";
import { defaultOptions, type ReviewOptions } from "../orchestrator";

/** Converte argv (sem o subcomando) nas opções de prepare/finalize. */
export function parseReviewArgs(args: string[]): ReviewOptions {
	const parser = ArgParser.from(args);
	if (parser.has("--dir")) {
		throw new Error(
			"--dir foi removido; configure `storage` no houndsman.config.ts.",
		);
	}
	const opts = defaultOptions();

	const base = parser.value("--base");
	const head = parser.value("--head");
	const branch = parser.value("--branch");
	const pr = parser.value("--pr");
	const worktree = parser.value("--worktree");
	const variant = parser.value("--variant");
	if (base) opts.base = base;
	if (head) opts.head = head;
	if (branch) opts.branch = branch;
	if (worktree) opts.worktree = worktree;
	if (variant !== undefined) {
		const label = variant.trim();
		if (!label) throw new Error("--variant não pode ser vazio.");
		opts.variant = label;
	}
	if (pr) {
		const number = Number.parseInt(pr, 10);
		if (!Number.isFinite(number) || number <= 0) {
			throw new Error(`--pr inválido: '${pr}'.`);
		}
		opts.pr = number;
	}
	if (opts.pr !== undefined && opts.worktree !== undefined) {
		throw new Error("Use --pr ou --worktree, não os dois.");
	}

	if (parser.has("--finalize") || parser.has("--report-only")) opts.finalize = true;
	if (parser.has("--fail-on-blocking")) opts.failOnBlocking = true;
	if (parser.has("--clean")) opts.clean = true;
	if (parser.has("--no-jev")) opts.noJev = true;
	if (parser.has("--no-ast")) opts.noAst = true;
	if (parser.has("--full")) opts.full = true;
	if (parser.has("--force")) opts.force = true;
	if (parser.has("--no-ai")) opts.noAi = true;
	if (parser.has("--no-ai-briefs")) opts.noAiBriefs = true;
	if (parser.has("--refresh-intent")) opts.refreshIntent = true;
	if (parser.has("--refresh-ai-plans")) opts.refreshAiPlans = true;

	return opts;
}
