/** Escolha do harness que executa as sessões do `hunt`: maki (padrão) ou Claude CLI. */

import { priceOf } from "../ai/pricing";
import { displayPath } from "../paths";
import type { ProjectConfig } from "../project-config";
import { assertClaudeProvider, claudeRunner, requireClaudeBinary } from "./claude-runner";
import { requireMakiBinary } from "./maki-install";
import { type MakiProcessRunner, SpawnMakiRunner } from "./maki-runner";

/** Harnesses suportados. */
export const HARNESSES = ["maki", "claude"] as const;

export type HarnessKind = (typeof HARNESSES)[number];

/** Harness pronto para executar sessões. */
export type Harness = { kind: HarnessKind; label: string; runner: MakiProcessRunner };

/** Harness pedido: flag > `hunt.harness` > maki. */
export function harnessKind(project: ProjectConfig, override?: string): HarnessKind {
	const wanted = override?.trim() || project.hunt.harness || "maki";
	const kind = HARNESSES.find((item) => item === wanted);
	if (kind) return kind;
	throw new Error(`Harness desconhecido: ${wanted}. Use ${HARNESSES.join(" ou ")}.`);
}

/** Resolve o binário e monta o executor; lança erro acionável quando algo falta. */
export function requireHarness(
	project: ProjectConfig,
	modelSpec: string,
	override?: string,
): Harness {
	const kind = harnessKind(project, override);
	const price = priceOf(modelSpec, project.ai.prices);
	if (kind === "claude") {
		assertClaudeProvider(modelSpec);
		const path = requireClaudeBinary(project.hunt.claudePath);
		return {
			kind,
			label: `Claude CLI · ${displayPath(path)}`,
			runner: claudeRunner(path, price),
		};
	}
	const { path } = requireMakiBinary(project.hunt.binaryPath);
	return {
		kind,
		label: `maki · ${displayPath(path)}`,
		runner: new SpawnMakiRunner(path, price),
	};
}
