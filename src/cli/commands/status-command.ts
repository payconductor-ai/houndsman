/** Comando `status` — mostra o status da run ou renova o heartbeat (`status ping`). */

import { pingStatus, readStatus, type StatusResult } from "../../core/commands/status";
import { ArgParser } from "../arg-parser";
import type { CliContext, Command } from "./command";

/** Linhas de texto do status (o JSON é o contrato de máquina). */
function renderStatus(result: StatusResult): string {
	const findings = result.findings;
	const queue = result.queue;
	return [
		`Branch: ${result.branch}${result.variant ? ` (variante ${result.variant})` : ""}`,
		`Árvore: ${result.worktreePath ?? "clone atual"}`,
		`Status: ${result.status ?? "—"}`,
		`HEAD: ${result.headSha ?? "—"}`,
		`Revisado: ${result.reviewedSha ?? "—"}`,
		`Heartbeat: ${result.heartbeatAt ?? "—"}`,
		`Atualizado: ${result.updatedAt}`,
		`Findings: ${findings.blocking} bloqueante(s), ${findings.attention} atenção, ` +
			`${findings.suggestion} sugestão(ões), ${findings.nit} nit(s)`,
		`Fila: ${queue.execute} a corrigir · ${queue.inProgress} em andamento · ` +
			`${queue.pending} sem triagem`,
	].join("\n");
}

export class StatusCommand implements Command {
	readonly name = "status";

	async run(args: string[], context: CliContext): Promise<number> {
		const parser = ArgParser.from(args);
		const action = parser.command();
		const branch = parser.value("--branch");
		const variant = parser.value("--variant");
		const json = parser.has("--json");

		if (action && action !== "ping" && action !== "show") {
			context.err(
				`Ação desconhecida em 'status': '${action}'. Use 'status' ou 'status ping'.`,
			);
			return 1;
		}

		const engine = await context.engine();
		let result: StatusResult;
		try {
			result =
				action === "ping"
					? pingStatus(engine.storage, engine.repo, branch, variant)
					: readStatus(engine.storage, engine.repo, branch, variant);
		} catch (error) {
			context.err(error instanceof Error ? error.message : String(error));
			return 1;
		}

		if (json) {
			context.out(JSON.stringify(result, null, 2));
			return 0;
		}
		if (action === "ping") {
			context.out(
				result.heartbeatAt
					? `Heartbeat atualizado — ${result.branch} · ${result.status ?? "sem status"} · ${result.heartbeatAt}`
					: `Sem execução ativa — ${result.branch} · ${result.status ?? "sem status"}.`,
			);
			return 0;
		}
		context.out(renderStatus(result));
		return 0;
	}
}
