/**
 * Comando `golden` — avalia as runs da branch contra defeitos congelados.
 *
 * Exemplo:
 *   houndsman golden .houndsman/golden/checkout.json
 *   houndsman golden .houndsman/golden/checkout.json --variant otimizado-4
 */

import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { exportGoldenSet, runGolden } from "../../core/commands/golden";
import { ArgParser } from "../arg-parser";
import { GOLDEN_HELP } from "../help";
import type { CliContext, Command } from "./command";

/** Flags com valor (não entram nos positionais). */
const VALUE_FLAGS = new Set(["--branch", "--variant", "--slug", "--config", "--out"]);

/** Primeiro argumento posicional (ignora flags com valor). */
function positionalFile(args: readonly string[]): string | undefined {
	for (let index = 0; index < args.length; index++) {
		const arg = args[index];
		if (arg.startsWith("--")) {
			if (VALUE_FLAGS.has(arg)) index++;
			continue;
		}
		return arg;
	}
	return undefined;
}

export class GoldenCommand implements Command {
	readonly name = "golden";

	async run(args: string[], context: CliContext): Promise<number> {
		const parser = ArgParser.from(args);
		if (parser.has("--help") || parser.has("-h")) {
			context.logger.info(GOLDEN_HELP);
			return 0;
		}

		const file = positionalFile(args);
		if (!file) {
			context.logger.info(GOLDEN_HELP);
			return 1;
		}

		const engine = await context.engine();
		try {
			if (file === "export") {
				const { set, pending } = exportGoldenSet(engine.storage, engine.repo, {
					branch: parser.value("--branch"),
					variant: parser.value("--variant"),
					slug: parser.value("--slug"),
				});
				const content = `${JSON.stringify(set, null, 2)}\n`;
				const out = parser.value("--out");
				if (!out) {
					context.out(content.trimEnd());
					return 0;
				}
				writeFileSync(resolve(out), content);
				context.logger.success(
					`Golden set gravado em ${out}: ${set.expected.length} defeito(s), ${set.noise?.length ?? 0} falso(s) positivo(s)` +
						`${pending > 0 ? `; ${pending} pendente(s) de fora` : ""}.`,
				);
				return 0;
			}
			const result = runGolden(engine.storage, engine.repo, {
				file,
				branch: parser.value("--branch"),
				variant: parser.value("--variant"),
				slug: parser.value("--slug"),
			});
			if (parser.has("--json")) {
				context.logger.info(result.json.trimEnd());
			} else {
				context.logger.info(result.markdown.trimEnd());
				context.logger.success(
					`Golden salvo em ${result.artifacts?.markdown} (run ${result.target.slug}).`,
				);
			}
			return 0;
		} catch (error) {
			context.logger.error(error instanceof Error ? error.message : String(error));
			return 1;
		} finally {
			engine.close();
		}
	}
}
