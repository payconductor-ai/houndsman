/** Comando `artifacts` (e o atalho `resume`) — leitura dos artefatos da run. */

import { runArtifactsCommand, runResumeCommand } from "../../core/commands/artifacts";
import type { CliContext, Command } from "./command";

export class ArtifactsCommand implements Command {
	readonly name = "artifacts";
	/** `cat`/`path` devolvem conteúdo/caminho: nada de progresso no stdout. */
	readonly rawOutput = true;

	async run(args: string[], context: CliContext): Promise<number> {
		const engine = await context.engine();
		const result = runArtifactsCommand(engine.storage, engine.repo, args);
		if (result.exitCode !== 0) context.err(result.output);
		else context.out(result.output);
		return result.exitCode;
	}
}

export class ResumeCommand implements Command {
	readonly name = "resume";
	readonly rawOutput = true;

	async run(args: string[], context: CliContext): Promise<number> {
		const engine = await context.engine();
		const result = runResumeCommand(engine.storage, engine.repo, args);
		if (result.exitCode !== 0) context.err(result.output);
		else context.out(result.output);
		return result.exitCode;
	}
}
