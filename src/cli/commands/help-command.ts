/** Comando `help` — imprime o uso global ou a ajuda de um comando. */

import { HELP, helpFor } from "../help";
import type { CliContext, Command } from "./command";

export class HelpCommand implements Command {
	readonly name = "help";

	async run(args: string[], context: CliContext): Promise<number> {
		const name = args.find((arg) => !arg.startsWith("-"));
		if (!name) {
			context.out(HELP);
			return 0;
		}
		const text = helpFor(name);
		if (!text) {
			context.err(`Comando desconhecido: '${name}'.\n`);
			context.out(HELP);
			return 1;
		}
		context.out(text);
		return 0;
	}
}
