/** Comando default — prepara ou finaliza a revisão. */

import { ArgParser } from "../../core/arg-parser";
import { runContextCommand } from "../../core/commands/context";
import { parseReviewArgs } from "../../core/commands/review";
import { resolveReviewWorkspace } from "../../core/engine/review-workspace";
import { displayPath, REVIEW_RESUME_FILE } from "../../core/paths";
import { prepareProgress, stepDone } from "../progress";
import type { CliContext, Command } from "./command";

/**
 * Flags aceitas pelo prepare/finalize.
 *
 * Validadas no bootstrap: uma flag desconhecida (`--verison`) antes disparava o
 * prepare inteiro, gastando IA e reescrevendo os artefatos da run.
 */
export const REVIEW_FLAGS: ReadonlySet<string> = new Set([
	"--config",
	"--base",
	"--head",
	"--branch",
	"--variant",
	"--pr",
	"--worktree",
	"--clean",
	"--full",
	"--force",
	"--no-jev",
	"--no-ast",
	"--no-ai",
	"--no-ai-briefs",
	"--no-context",
	"--refresh-intent",
	"--refresh-ai-plans",
	"--fail-on-blocking",
	"--finalize",
	"--report-only",
	"--print",
	"--dir",
	"--json",
	"--help",
	"-h",
]);

/** Primeira flag desconhecida do prepare/finalize (`undefined` quando tudo ok). */
export function unknownReviewFlag(args: readonly string[]): string | undefined {
	return args.find(
		(arg) => arg.startsWith("-") && !REVIEW_FLAGS.has(arg.split("=")[0]),
	);
}

export class ReviewCommand implements Command {
	readonly name = "";

	async run(args: string[], context: CliContext): Promise<number> {
		const options = parseReviewArgs(args);
		const parser = ArgParser.from(args);
		// O carregamento da config é logado pelo bootstrap (uma vez por processo).
		const config = await context.config();
		const workspaceStarted = Date.now();
		const workspace = resolveReviewWorkspace(
			{
				cwd: context.cwd,
				base: options.base,
				head: options.head,
				branch: options.branch,
				pr: options.pr,
				worktree: options.worktree,
			},
			{
				worktreesLocation: config.worktrees?.location,
				onProgress: (message) => context.logger.step(message),
			},
		);
		for (const message of workspace.messages) context.out(message);
		stepDone(
			context.logger,
			`Workspace: ${workspace.branch} em ${displayPath(workspace.root)}`,
			workspaceStarted,
		);

		// Sem `--pr`/`--worktree`, o engine usa o workspace gravado da review
		// (finalize após um prepare feito em worktree, por exemplo).
		const explicit = options.pr !== undefined || options.worktree !== undefined;
		const engineStarted = Date.now();
		context.logger.step("Abrindo o storage da revisão…");
		const engine = await context.engine(
			explicit ? { root: workspace.root, mainRoot: workspace.mainRoot } : undefined,
		);
		stepDone(context.logger, "Storage pronto", engineStarted);
		const resolved = {
			...options,
			branch: workspace.branch,
			base: workspace.base,
			head: workspace.head,
			pr: workspace.prNumber,
			worktreePath: workspace.worktreePath,
		};
		// Coleta o contexto via `gh` aqui, como o `hunt` faz. Sem `--pr`, a PR é achada
		// pela branch: agentes esqueciam o `houndsman context` e revisavam sem saber o que
		// o autor declarou. Sem arquivo alterado não há revisão nem o que coletar.
		if (
			!options.finalize &&
			(options.pr !== undefined ||
				workspace.git.changedFiles(workspace.base, workspace.head).length > 0) &&
			!ArgParser.from(args).has("--no-context")
		) {
			const contextStarted = Date.now();
			context.logger.step("Coletando o contexto da PR via gh…");
			try {
				const collected = runContextCommand(
					engine.config,
					engine.storage,
					engine.repo,
					{
						branch: workspace.branch,
						variant: options.variant,
						worktreePath: workspace.worktreePath,
						prNumber: workspace.prNumber,
					},
				);
				stepDone(
					context.logger,
					collected.context.available
						? "Contexto da PR coletado via gh"
						: `Contexto da PR indisponível (${collected.context.reason})`,
					contextStarted,
				);
			} catch (error) {
				context.logger.warn(
					`Contexto da PR indisponível: ${
						error instanceof Error ? error.message : String(error)
					}`,
				);
			}
		}
		if (options.finalize) context.logger.step("Consolidando os findings…");
		const session = engine.session(resolved);
		const result = await session.run(prepareProgress(context.logger));

		for (const message of result.messages) {
			// Cobertura frágil é aviso de profundidade, não erro.
			if (message.startsWith("Cobertura frágil")) context.logger.warn(message);
			else context.out(message);
		}

		// `--print`: o resumo na saída, sem exigir um segundo comando. A dica de
		// leitura (`houndsman resume`) já vem nas mensagens da pipeline.
		if (options.finalize && parser.has("--print")) {
			const resume = engine.storage.readArtifact(
				session.context.review.id,
				REVIEW_RESUME_FILE,
			);
			context.out(
				resume
					? resume.content.trimEnd()
					: "Sem review-resume.md nesta run — use `houndsman artifacts` para listar os artefatos.",
			);
		}

		if ("blockers" in result && options.failOnBlocking && result.blockers > 0) {
			return 1;
		}
		return 0;
	}
}
