#!/usr/bin/env bun

/**
 * Entrypoint único do `houndsman` — `houndsman [comando]`.
 *
 * Carrega a configuração do projeto (`HoundsmanConfig`) em runtime (a partir do
 * cwd) e orquestra funções/classes de `core/`. Não importa nenhum caminho do
 * projeto consumidor estaticamente.
 *
 * Cada comando carrega seus módulos por import dinâmico (lazy) — o startup não
 * paga por `server`, Jev (axios) ou `orchestrator` que o comando não usa.
 *
 * Comandos:
 *   (default), prepare   Passo 1 — preparar (classificação + briefs + manifesto)
 *   --finalize           Passo 3 — consolidar os findings no resumo final
 *   artifacts <sub>      Lê os artefatos da run (list/cat/path) sem abrir o server
 *   resume               Imprime o review-resume.md (atalho de artifacts cat)
 *   context              Passo 0 — coletar o contexto da PR via `gh`
 *   findings <sub>       Triagem/correção dos findings (list/set/done/sync/batch/verify/submit/...)
 *   hunt [flags]         Harness local (maki): prepare → watchdogs via maki → finalize
 *   status [ping]        Status da run (`--json`); `ping` renova o heartbeat
 *   stats                Métricas de todas as revisões (texto ou `--json`)
 *   server               Sobe a UI local de triagem (Bun.serve)
 *   setup                Cria a configuração inicial do projeto (config + skills)
 *   update               Sincroniza os arquivos auto-gerados (.houndsman/core)
 *   doctor               Valida a configuração, o ambiente e a credencial Jev (anti-drift)
 *   test                 Roda a suíte de testes da lib
 *   watchdog <id>        Contexto de um watchdog (`--rules`, `--json`)
 *   help [comando]       Ajuda global ou de um comando
 *
 * Flags: `--base <b>` · `--head <ref>` · `--branch <b>` · `--config <path>` ·
 *   `--clean` · `--full` · `--no-jev` · `--no-ast` · `--no-ai` · `--no-ai-briefs` ·
 *   `--fail-on-blocking` · `--print` · `--json` · `--version` · `--help`.
 */

import type { HoundsmanConfig } from "../core/config";
import { loadConfig } from "../core/config-loader";
import { HoundsmanEngine } from "../core/engine/houndsman-engine";
import { formatDuration, logger } from "../core/logging";
import { syncProjectLayerForRoot } from "../core/services/worktree-manager";
import { ArgParser } from "./arg-parser";
import { ArtifactsCommand, ResumeCommand } from "./commands/artifacts-command";
import type { CliContext } from "./commands/command";
import { CompareCommand } from "./commands/compare-command";
import { ContextCommand } from "./commands/context-command";
import { DoctorCommand } from "./commands/doctor-command";
import { FindingsCommand } from "./commands/findings-command";
import { GoldenCommand } from "./commands/golden-command";
import { HelpCommand } from "./commands/help-command";
import { HuntCommand } from "./commands/hunt-command";
import { CommandRegistry } from "./commands/registry";
import { ReviewCommand, unknownReviewFlag } from "./commands/review-command";
import { ServerCommand } from "./commands/server-command";
import { SetupCommand, TestCommand, UpdateCommand } from "./commands/setup-command";
import { StatsCommand } from "./commands/stats-command";
import { StatusCommand } from "./commands/status-command";
import { WatchdogCommand } from "./commands/watchdog-command";
import { WorktreeCommand } from "./commands/worktree-command";
import { HELP, helpFor } from "./help";
import { VERSION } from "./version";

// ---------------------------------------------------------------------------
// Registry de comandos
// ---------------------------------------------------------------------------

/** Monta o registry com todos os comandos do binário. */
function buildRegistry(): CommandRegistry {
	const doctor = new DoctorCommand();
	const review = new ReviewCommand();
	return new CommandRegistry()
		.register(review, { fallback: true })
		.registerAs("prepare", review)
		.register(new HelpCommand())
		.register(new HuntCommand())
		.register(new ContextCommand())
		.register(new CompareCommand())
		.register(new GoldenCommand())
		.register(new FindingsCommand())
		.register(new ArtifactsCommand())
		.register(new ResumeCommand())
		.register(new StatusCommand())
		.register(new StatsCommand())
		.register(new WatchdogCommand())
		.register(new WorktreeCommand())
		.register(new ServerCommand())
		.register(new SetupCommand())
		.register(new UpdateCommand())
		.register(new TestCommand())
		.register(doctor)
		.registerAs("check", doctor);
}

/**
 * `--help`/`-h` só é interceptado como pedido de ajuda na primeira ou na segunda
 * posição — assim um valor de flag (`--comment "-h"`) não imprime ajuda.
 */
function helpRequest(argv: readonly string[]): boolean {
	return (
		argv[0] === "--help" ||
		argv[0] === "-h" ||
		argv[1] === "--help" ||
		argv[1] === "-h"
	);
}

/**
 * Bootstrap do CLI: resolve o comando no registry, carrega a config sob demanda
 * e delega a execução (o comando decide log/exit).
 */
export async function main(): Promise<void> {
	const argv = process.argv.slice(2);
	const parser = ArgParser.from(argv);

	// `--version`/`-v` como primeiro token nunca dispara o prepare (a versão é
	// resolvida sem carregar a config do projeto).
	if (argv[0] === "--version" || argv[0] === "-v") {
		logger.info(VERSION);
		return;
	}

	if (helpRequest(argv)) {
		logger.info(helpFor(parser.command()) ?? HELP);
		return;
	}

	const commandName = parser.command();
	const registry = buildRegistry();
	const command = registry.resolve(commandName);

	if (!command) {
		logger.error(`Subcomando desconhecido: '${commandName}'.\n`);
		logger.info(HELP);
		process.exit(1);
	}

	// Sem subcomando (ou `prepare`) o registry usa o ReviewCommand: validar as
	// flags evita que um typo (`--verison`) gaste IA e reescreva os artefatos de
	// uma run em curso.
	if (commandName === undefined || commandName === "prepare") {
		const unknown = unknownReviewFlag(argv);
		if (unknown) {
			logger.error(`Flag desconhecida: '${unknown}'.`);
			logger.info("Use `houndsman help prepare` para ver as flags aceitas.");
			process.exit(1);
		}
	}

	let loaded: Awaited<ReturnType<typeof loadConfig>> | null = null;
	// `--json` (e comandos de saída crua) é contrato de máquina: nada de
	// progresso no stdout.
	const silentProgress = parser.has("--json") || command.rawOutput === true;
	const config = async (): Promise<HoundsmanConfig> => {
		loaded ??= await (async () => {
			const started = Date.now();
			if (!silentProgress) logger.step("Carregando a configuração do projeto…");
			// Rodando dentro de um worktree, a camada gerada (`.houndsman/core`)
			// não existe (é ignorada pelo git). Repõe a partir do clone principal
			// antes de importar a config — sem isso os watchdogs não resolvem
			// `../core/types`. No clone principal é no-op.
			syncProjectLayerForRoot(process.cwd());
			const result = await loadConfig({ configPath: parser.value("--config") });
			if (!silentProgress) {
				logger.success(
					`Configuração: ${result.config.projectName} · ` +
						`${result.config.watchdogIds.length} watchdog(s) ` +
						`(${formatDuration(Date.now() - started)})`,
				);
			}
			return result;
		})();
		return loaded.config;
	};

	const context: CliContext = {
		cwd: process.cwd(),
		logger,
		out: (message) => logger.info(message),
		err: (message) => logger.error(message),
		config,
		engine: async (options = {}) => {
			return new HoundsmanEngine(await config(), {
				root: options.root,
				mainRoot: options.mainRoot,
			});
		},
	};

	const code = await command.run(parser.rest(), context);
	if (code !== 0) process.exit(code);
}

if (import.meta.main) {
	await main().catch((error) => {
		logger.error(error instanceof Error ? error.message : String(error));
		process.exit(1);
	});
}
