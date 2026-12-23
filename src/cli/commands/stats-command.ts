/** Comando `stats` — métricas de todas as revisões no terminal. */

import {
	backfillRuns,
	linkPullRequests,
	readStats,
	renderStats,
} from "../../core/commands/stats";
import { ArgParser } from "../arg-parser";
import { STATS_HELP } from "../help";
import type { CliContext, Command } from "./command";

export class StatsCommand implements Command {
	readonly name = "stats";

	async run(args: string[], context: CliContext): Promise<number> {
		const parser = ArgParser.from(args);
		if (parser.has("--help") || parser.has("-h")) {
			context.out(STATS_HELP);
			return 0;
		}
		const engine = await context.engine();
		try {
			const json = parser.has("--json");
			const added = backfillRuns(engine.storage);
			const linked = parser.has("--link-prs")
				? linkPullRequests(engine.storage, engine.repo)
				: 0;
			const stats = readStats(engine.storage, {
				repo: parser.value("--repo"),
				from: parser.value("--from"),
				to: parser.value("--to"),
				version: parser.value("--version-of"),
				model: parser.value("--model"),
			});
			if (json) {
				context.out(JSON.stringify(stats, null, 2));
				return 0;
			}
			if (added > 0) {
				context.logger.info(
					`${added} revisão(ões) antiga(s) incluída(s) no registro.`,
				);
			}
			if (linked > 0) {
				context.logger.info(`${linked} execução(ões) associada(s) à sua PR.`);
			}
			context.out(renderStats(stats));
			return 0;
		} catch (error) {
			context.err(error instanceof Error ? error.message : String(error));
			return 1;
		} finally {
			engine.close();
		}
	}
}
