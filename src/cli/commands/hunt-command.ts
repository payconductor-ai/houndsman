/**
 * Comando `hunt` — harness local (maki) da capability de revisão.
 *
 * A skill `/houndsman hunt` continua sendo o caminho canônico para agentes
 * externos. Este comando é o caminho 100% CLI: usa o mesmo prepare/finalize e
 * despacha cada brief num processo maki headless.
 */

import { existsSync } from "node:fs";
import { ModelFactory } from "../../core/ai/model-factory";
import { preparationCostUsd, priceOf } from "../../core/ai/pricing";
import { runContextCommand } from "../../core/commands/context";
import { parseReviewArgs } from "../../core/commands/review";
import type { HoundsmanConfig } from "../../core/config";
import { churnOf } from "../../core/domain/budget";
import type { ReviewContext } from "../../core/engine/review-context";
import { resolveReviewWorkspace } from "../../core/engine/review-workspace";
import { resolveClaudeBinary } from "../../core/hunt/claude-runner";
import { CostCap, costLimitFor } from "../../core/hunt/cost-cap";
import { DirectRunner } from "../../core/hunt/direct-runner";
import type { VerifyEvent } from "../../core/hunt/finding-verifier";
import { type Harness, harnessKind, requireHarness } from "../../core/hunt/harness";
import { type HuntEvent, HuntRunner } from "../../core/hunt/hunt-runner";
import {
	installMaki,
	makiSourceLabel,
	probeMakiVersion,
	resolveMakiBinary,
	uninstallMaki,
} from "../../core/hunt/maki-install";
import type { MakiModel } from "../../core/hunt/maki-model";
import {
	houndsmanKeyEnvFor,
	requireMakiModel,
	resolveMakiModel,
} from "../../core/hunt/maki-model";
import type { MakiProcessRunner } from "../../core/hunt/maki-runner";
import { verifyStagedFindings } from "../../core/hunt/verify-run";
import { formatDuration, type LoggerLike, ProgressBoard } from "../../core/logging";
import { displayPath } from "../../core/paths";
import { ProjectConfig } from "../../core/project-config";
import { touchRunStatus } from "../../core/run-status";
import type { ChurnMap } from "../../core/types";
import { ArgParser } from "../arg-parser";
import { HUNT_HELP } from "../help";
import { prepareProgress, stepDone } from "../progress";
import type { CliContext, Command } from "./command";

/** Um subcomando do CLI. */
export class HuntCommand implements Command {
	readonly name = "hunt";

	async run(args: string[], context: CliContext): Promise<number> {
		if (args.includes("--help") || args.includes("-h")) {
			context.out(HUNT_HELP);
			return 0;
		}
		const first = args[0];
		const sub = first && !first.startsWith("-") ? first : undefined;
		const rest = sub ? args.slice(1) : args;
		switch (sub) {
			case undefined:
				return this.runHunt(rest, context);
			case "install":
				return this.install(rest, context);
			case "uninstall":
				return this.uninstall(context);
			case "verify":
				return this.verify(rest, context);
			case "doctor":
				return this.doctor(context);
			default:
				context.err(`Subcomando desconhecido de 'hunt': '${sub}'.`);
				context.out(HUNT_HELP);
				return 1;
		}
	}

	/** Fluxo completo: prepare → maki → finalize. */
	private async runHunt(args: string[], context: CliContext): Promise<number> {
		const parser = ArgParser.from(args);
		if (parser.has("--finalize")) {
			context.err(
				"`hunt` já finaliza a revisão; use `houndsman --finalize` isolado.",
			);
			return 1;
		}

		let options: ReturnType<typeof parseReviewArgs>;
		try {
			options = parseReviewArgs(args);
		} catch (error) {
			context.err(messageOf(error));
			return 1;
		}

		const config = await context.config();
		if (config.hunt?.enabled === false) {
			context.err("Harness local desligado (`hunt.enabled: false`).");
			return 1;
		}

		const project = new ProjectConfig(config);
		const harnessStarted = Date.now();
		context.logger.step("Verificando o harness e o modelo…");
		let model: ReturnType<typeof requireMakiModel>;
		let harness: Harness;
		try {
			model = requireMakiModel(project, parser.value("--hunt-model"));
			harness = requireHarness(project, model.spec, parser.value("--harness"));
		} catch (error) {
			context.err(messageOf(error));
			return 1;
		}
		stepDone(
			context.logger,
			`Harness pronto: ${model.spec} · ${harness.label}`,
			harnessStarted,
		);
		let workspace: ReturnType<typeof resolveReviewWorkspace>;
		const workspaceStarted = Date.now();
		try {
			workspace = resolveReviewWorkspace(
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
		} catch (error) {
			context.err(messageOf(error));
			return 1;
		}
		for (const message of workspace.messages) context.logger.info(message);
		stepDone(
			context.logger,
			`Workspace: ${workspace.branch} em ${displayPath(workspace.root)}`,
			workspaceStarted,
		);

		const engineStarted = Date.now();
		context.logger.step("Abrindo o storage da revisão…");
		const engine = await context.engine({
			root: workspace.root,
			mainRoot: workspace.mainRoot,
		});
		stepDone(context.logger, "Storage pronto", engineStarted);
		try {
			if (!parser.has("--no-context")) {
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
					context.logger.bullet(
						collected.context.available
							? "Contexto da PR coletado via gh."
							: `Contexto da PR indisponível (${collected.context.reason}): a revisão não saberá o que o autor deixou para depois.`,
					);
				} catch (error) {
					context.logger.warn(
						`Contexto da PR indisponível: ${messageOf(error)}`,
					);
				}
			}

			const session = engine.session({
				...options,
				branch: workspace.branch,
				base: workspace.base,
				head: workspace.head,
				pr: workspace.prNumber,
				worktreePath: workspace.worktreePath,
			});
			const prepared = await session.prepare(prepareProgress(context.logger));
			for (const message of prepared.messages) {
				// O CLI despacha os subagentes; os próximos passos da skill não se aplicam.
				if (SKILL_NEXT_STEPS.test(message)) continue;
				context.logger.info(message);
			}
			if (prepared.activeIds.length === 0) return 0;

			session.context.work.clearVerification();
			const concurrency =
				positiveInt(parser.value("--hunt-concurrency")) ??
				project.huntConcurrency;
			const timeoutMs =
				positiveInt(parser.value("--hunt-timeout")) ?? project.huntTimeoutMs;
			const retries = parser.has("--no-retry") ? 0 : project.huntRetries;

			// O `general` fatiado vira N grupos + reconciliação: o board conta execuções,
			// não watchdogs.
			const chunkPlan = session.context.work.readChunks<{
				chunked?: boolean;
				chunks?: unknown[];
			}>();
			const chunkRuns = chunkPlan?.chunked
				? (chunkPlan.chunks?.length ?? 0) + 1
				: 0;
			const runs = prepared.activeIds.length + chunkRuns;
			context.logger.step(
				`Harness local: ${runs} execução(ões) em ${prepared.activeIds.length} watchdog(s) ` +
					`(${model.spec}, concorrência ${concurrency}).`,
			);
			const board = new ProgressBoard({ logger: context.logger });
			board.start(runs);
			const verifies = project.huntVerify && !parser.has("--no-verify");
			const costCap = costCapFor(session.context, project, parser);
			if (verifies) costCap.reserveVerification();
			const { limitUsd, preparationUsd } = costCap.report();
			if (limitUsd !== undefined) {
				context.logger.info(
					`Teto de custo desta revisão: $${limitUsd.toFixed(2)} ` +
						`(preparação: ${preparationUsd === undefined ? "preço do modelo desconhecido" : `$${preparationUsd.toFixed(4)}`}).`,
				);
			}
			const maki = costCap.meter(harness.runner);
			const runner = new HuntRunner({
				engine: harness.kind,
				work: session.context.work,
				root: session.context.root,
				projectName: config.projectName,
				model: model.spec,
				apiKeyEnv: model.apiKeyEnv,
				apiKey: model.apiKey,
				concurrency,
				timeoutMs,
				retries,
				checklist: parser.has("--no-checklist")
					? false
					: parser.has("--checklist") || project.huntChecklist,
				secondOpinion: parser.has("--no-second-opinion")
					? false
					: parser.has("--second-opinion") || project.huntSecondOpinion,
				costCap,
				refreshIntent: options.refreshIntent,
				runner: maki,
				onEvent: (event) => this.logEvent(board, event, context.logger),
			});
			// Runs longas não podem parecer “timeout” na UI: a skill pinga antes de
			// cada onda; o CLI renova o heartbeat enquanto o maki trabalha.
			const heartbeat = setInterval(() => {
				try {
					touchRunStatus(engine.storage, session.context.review.id);
				} catch {
					// Heartbeat é diagnóstico: nunca derruba a revisão.
				}
			}, 120_000);
			let report: Awaited<ReturnType<typeof runner.run>>;
			try {
				report = await runner.run(prepared.activeIds);
			} finally {
				clearInterval(heartbeat);
				board.stop();
			}
			report.costCap = costCap.report();
			engine.storage.writeArtifact(session.context.review.id, {
				name: "hunt-report.json",
				kind: "hunt",
				content: `${JSON.stringify(report, null, 2)}\n`,
			});

			context.logger.step(
				`Harness: ${report.totals.done}/${report.totals.watchdogs} watchdog(s), ` +
					`${report.totals.findings} finding(s) em ${report.totals.reviewedFiles} arquivo(s) revisado(s) ` +
					`(${report.totals.findingsPer10Reviewed.toFixed(2)}/10), ` +
					`$${report.totals.costUsd.toFixed(4)}, ` +
					`${Math.round(report.durationMs / 1000)}s.`,
			);
			const checklistCost = report.watchdogs.reduce(
				(sum, watchdog) => sum + (watchdog.checklist?.costUsd ?? 0),
				0,
			);
			const opinionCost = report.watchdogs.reduce(
				(sum, watchdog) => sum + (watchdog.secondOpinion?.costUsd ?? 0),
				0,
			);
			if (checklistCost + opinionCost > 0) {
				context.logger.info(
					`Passadas extras: checklist $${checklistCost.toFixed(4)} · ` +
						`segunda opinião $${opinionCost.toFixed(4)}.`,
				);
			}
			const unchecked = report.watchdogs.filter(
				(watchdog) =>
					(watchdog.checks?.missing ?? 0) + (watchdog.rules?.missing ?? 0) > 0,
			);
			if (unchecked.length > 0) {
				context.logger.warn(
					`Checklist de intenção/regras incompleto em ${unchecked.length} watchdog(s): ` +
						unchecked
							.map(
								(watchdog) =>
									`${watchdog.watchdogId} (itens ${watchdog.checks?.missing ?? 0}, regras ${watchdog.rules?.missing ?? 0})`,
							)
							.join(", "),
				);
			}
			if (report.totals.budgetExceeded > 0) {
				context.logger.warn(
					`${report.totals.budgetExceeded} watchdog(s) interrompidos no limite da sessão (turnos ou verba) ` +
						"(detalhe em `hunt-report.json`).",
				);
			}
			const businessReview = report.watchdogs.find(
				(watchdog) => watchdog.business !== undefined,
			)?.business;
			if (businessReview && !businessReview.accepted) {
				context.logger.info(
					"Modelo de intenção devolvido pelo revisor foi descartado " +
						`(inferior ao já gravado: ${report.business ?? "n/d"}).`,
				);
			}
			const incomplete = report.watchdogs
				.filter((watchdog) => (watchdog.coverage?.undeclared ?? 0) > 0)
				.map(
					(watchdog) =>
						`${watchdog.watchdogId} ${watchdog.coverage?.reviewed ?? 0}/${watchdog.coverage?.total ?? 0}`,
				);
			if (incomplete.length > 0) {
				context.logger.info(
					`Cobertura declarada incompleta: ${incomplete.join(", ")} ` +
						"(detalhe em `hunt-report.json`).",
				);
			}
			const fragile = report.watchdogs
				.filter((watchdog) => watchdog.coverage?.skippedOverCap)
				.map(
					(watchdog) =>
						`${watchdog.watchdogId} ${watchdog.coverage?.skipped ?? 0}/${watchdog.coverage?.total ?? 0}`,
				);
			if (fragile.length > 0) {
				context.logger.warn(
					`Cobertura frágil (skipped acima de 20% do escopo): ${fragile.join(", ")}. ` +
						"A revisão conclui; revise esses arquivos antes de publicar.",
				);
			}

			const failed = report.watchdogs.filter(
				(watchdog) => watchdog.status === "failed",
			);
			if (failed.length > 0 && !parser.has("--allow-partial")) {
				context.logger.error(
					`Harness falhou em ${failed.length}/${report.watchdogs.length} watchdog(s): ` +
						failed.map((watchdog) => watchdog.watchdogId).join(", "),
				);
				context.logger.info(
					`Staging preservado em ${displayPath(session.context.work.root)}.`,
				);
				context.logger.info(
					"Complete os briefs e rode `houndsman --finalize`, ou repita com `--allow-partial`.",
				);
				return 1;
			}
			if (failed.length > 0) {
				for (const watchdog of failed) {
					session.context.work.writeFinding(
						watchdog.watchdogId,
						`${JSON.stringify(
							{
								watchdogId: watchdog.watchdogId,
								reviewedFiles: [],
								skipped: [`hunt: ${watchdog.error ?? "falhou"}`],
								findings: [],
							},
							null,
							2,
						)}\n`,
					);
				}
				context.logger.warn(
					`${failed.length} watchdog(s) sem findings (registrados em \`skipped\`).`,
				);
			}

			if (verifies) {
				context.logger.step("Verificando os achados em sessões independentes…");
				const pulse = setInterval(() => {
					try {
						touchRunStatus(engine.storage, session.context.review.id);
					} catch {
						// Heartbeat é diagnóstico: nunca derruba a revisão.
					}
				}, 120_000);
				try {
					const verification = await verifyStagedFindings(
						session.context,
						engine.config,
						{
							base: workspace.base,
							head: workspace.head,
							model: model.spec,
							apiKeyEnv: model.apiKeyEnv,
							apiKey: model.apiKey,
							concurrency,
							timeoutMs,
							retries,
							memory: project.huntMemory && !parser.has("--no-memory"),
							runner: maki,
							direct: directRunnerFor(project, model, costCap),
							costCap,
							onEvent: (event) => logVerifyEvent(event, context.logger),
						},
					);
					if (verification) {
						report.verification = verification.totals;
						report.costCap = costCap.report();
						report.totals.costUsd += verification.totals.costUsd;
						report.durationMs += verification.totals.durationMs;
						engine.storage.writeArtifact(session.context.review.id, {
							name: "hunt-report.json",
							kind: "hunt",
							content: `${JSON.stringify(report, null, 2)}\n`,
						});
						context.logger.step(
							`Verificação: ${verification.totals.findings} achado(s), ` +
								`$${verification.totals.costUsd.toFixed(4)}, ` +
								`${Math.round(verification.totals.durationMs / 1000)}s.`,
						);
					}
				} catch (error) {
					// Sem verificação a triagem recebe tudo: pior do que filtrar, melhor
					// do que perder a revisão.
					context.logger.warn(
						`Verificação não executada: ${messageOf(error)} Todos os achados seguem para a triagem.`,
					);
				} finally {
					clearInterval(pulse);
				}
			}

			const cost = costCap.report();
			context.logger.step(
				`Custo: preparação ${cost.preparationUsd === undefined ? "sem dado" : `$${cost.preparationUsd.toFixed(4)}`} · ` +
					`busca $${cost.searchUsd.toFixed(4)} · verificação $${cost.verificationUsd.toFixed(4)} · ` +
					`total $${cost.spentUsd.toFixed(4)}` +
					`${cost.limitUsd === undefined ? "" : ` de $${cost.limitUsd.toFixed(2)}`}.`,
			);
			context.logger.step("Consolidando os findings dos watchdogs…");
			const finalized = session.finalize();
			for (const message of finalized.messages) {
				// Cobertura frágil é aviso de profundidade, não erro: destaque sem ✖.
				if (message.startsWith("Cobertura frágil")) context.logger.warn(message);
				else context.logger.info(message);
			}
			context.logger.success("Revisão finalizada.");
			return options.failOnBlocking && finalized.blockers > 0 ? 1 : 0;
		} finally {
			engine.close();
		}
	}

	/** Verifica os achados já gravados no staging (caminho da skill). */
	private async verify(args: string[], context: CliContext): Promise<number> {
		const parser = ArgParser.from(args);
		try {
			const options = parseReviewArgs(args);
			const config = await context.config();
			const project = new ProjectConfig(config);
			const model = requireMakiModel(project, parser.value("--hunt-model"));
			const harness = requireHarness(
				project,
				model.spec,
				parser.value("--harness"),
			);
			const engine = await context.engine();
			try {
				// `finalize` só localiza a revisão existente; nada é consolidado aqui.
				const session = engine.session({ ...options, finalize: true });
				const { review } = session.context;
				const costCap = costCapFor(session.context, project, parser);
				const file = await verifyStagedFindings(session.context, engine.config, {
					base: review.base ?? session.options.base,
					head: review.head ?? session.options.head,
					model: model.spec,
					apiKeyEnv: model.apiKeyEnv,
					apiKey: model.apiKey,
					concurrency:
						positiveInt(parser.value("--hunt-concurrency")) ??
						project.huntConcurrency,
					timeoutMs:
						positiveInt(parser.value("--hunt-timeout")) ??
						project.huntTimeoutMs,
					retries: parser.has("--no-retry") ? 0 : project.huntRetries,
					memory: project.huntMemory && !parser.has("--no-memory"),
					runner: costCap.meter(harness.runner),
					direct: directRunnerFor(project, model, costCap),
					costCap,
					onEvent: (event) => logVerifyEvent(event, context.logger),
				});
				context.logger.success(
					file
						? `${file.totals.findings} achado(s) verificados ($${file.totals.costUsd.toFixed(4)}). Rode \`houndsman --finalize\`.`
						: "Nenhum achado no staging para verificar.",
				);
				return 0;
			} finally {
				engine.close();
			}
		} catch (error) {
			context.err(messageOf(error));
			return 1;
		}
	}

	/** Instala/atualiza o binário gerenciado. */
	private async install(args: string[], context: CliContext): Promise<number> {
		const parser = ArgParser.from(args);
		try {
			const result = await installMaki({
				version: parser.value("--version"),
				from: parser.value("--from"),
				force: parser.has("--force"),
				log: (message) => context.logger.bullet(message),
			});
			context.logger.success(
				result.skipped
					? `maki v${result.version} já instalado em ${displayPath(result.path)}.`
					: `maki v${result.version} instalado em ${displayPath(result.path)}.`,
			);
			return 0;
		} catch (error) {
			context.err(messageOf(error));
			return 1;
		}
	}

	/** Remove o binário gerenciado. */
	private uninstall(context: CliContext): number {
		const removed = uninstallMaki();
		if (!removed) {
			context.logger.info("Nada para remover: maki gerenciado não está instalado.");
			return 0;
		}
		context.logger.success(`Removido: ${displayPath(removed)}.`);
		return 0;
	}

	/** Diagnóstico do harness local (nunca falha por ausência do maki). */
	private async doctor(context: CliContext): Promise<number> {
		let config: HoundsmanConfig;
		try {
			config = await context.config();
		} catch (error) {
			const message = messageOf(error);
			// Diagnóstico da capability não exige um projeto configurado, mas um
			// config quebrado precisa aparecer.
			if (!message.includes("Nenhuma configuração")) {
				context.err(message);
				return 1;
			}
			context.logger.warn(
				"Sem houndsman.config.ts no diretório atual; usando defaults do harness.",
			);
			config = {
				projectName: "houndsman",
				watchdogIds: [],
				watchdogs: {},
				exclusions: [],
				docMappings: [],
			};
		}
		const project = new ProjectConfig(config);
		const binary = resolveMakiBinary(config.hunt?.binaryPath);

		context.logger.step(
			"Harness local (`hunt`) — opcional; a skill /houndsman hunt não depende dele.",
		);
		if (!binary) {
			context.logger.bullet(
				"⚠️  maki: não instalado — rode `houndsman hunt install` (ou defina HOUNDSMAN_MAKI_PATH).",
			);
		} else if (!existsSync(binary.path)) {
			context.logger.bullet(
				`❌ maki: ${displayPath(binary.path)} (${makiSourceLabel(binary.source)}) não existe.`,
			);
		} else {
			const version = binary.version ?? probeMakiVersion(binary.path);
			context.logger.bullet(
				`✅ maki: ${displayPath(binary.path)} (${makiSourceLabel(binary.source)}` +
					`${version ? `, v${version}` : ""}).`,
			);
		}

		const claude = resolveClaudeBinary(config.hunt?.claudePath);
		context.logger.bullet(
			claude && existsSync(claude)
				? `✅ Claude CLI: ${displayPath(claude)}.`
				: "⚠️  Claude CLI: não encontrado (opcional — só para `--harness claude`).",
		);
		context.logger.bullet(`harness escolhido: ${harnessKind(project)}.`);

		const model = resolveMakiModel(project);
		context.logger.bullet(
			`${model.apiKey ? "✅" : "⚠️ "} modelo: ${model.spec} ` +
				`(${model.apiKey ? "credencial presente" : `defina ${houndsmanKeyEnvFor(model.provider)}`}).`,
		);
		context.logger.bullet(
			`harness: ${project.huntEnabled ? "ligado" : "desligado"} · ` +
				`concorrência ${project.huntConcurrency} · ` +
				`timeout ${Math.round(project.huntTimeoutMs / 1000)}s · ` +
				`retries ${project.huntRetries} · ` +
				`checklist ${checklistLabel(project.huntChecklist)} · ` +
				`segunda opinião ${project.huntSecondOpinion ? "on" : "off"} · ` +
				`verificação ${project.huntVerify ? "on" : "off"}.`,
		);
		return 0;
	}

	/** Log de progresso por watchdog. */
	private logEvent(board: ProgressBoard, event: HuntEvent, logger: LoggerLike): void {
		switch (event.type) {
			case "intent":
				if (event.status === "start") {
					logger.step("Reconstruindo a intenção da PR (maki)…");
				} else if (event.status === "done") {
					logger.success(
						`Intenção da PR reconstruída (${event.source ?? "reviewer"}).`,
					);
				} else if (event.status === "skipped") {
					logger.info(`Intenção da PR já disponível (${event.source}).`);
				} else {
					logger.warn(
						`Intenção da PR manteve o modelo determinístico: ${event.error ?? "falha"}`,
					);
				}
				return;
			case "start":
				board.add(event.watchdogId, "revisando");
				return;
			case "lenses":
				logger.warn(
					`${event.watchdogId}: ${event.unresolved.length} resposta(s) de lente sem conclusão:\n${event.unresolved.map((item) => `  - ${item}`).join("\n")}`,
				);
				return;
			case "checklist":
				if (event.status === "start") {
					logger.step(
						event.missing + event.missingRules === 0
							? `${event.watchdogId}: há arquivo não declarado como revisado — cobrando a cobertura…`
							: `${event.watchdogId}: ${event.missing} item(s) e ${event.missingRules} regra(s) sem verificação — passada de checklist…`,
					);
				} else if (event.status === "failed") {
					logger.warn(
						`${event.watchdogId}: checklist falhou (${event.error ?? "erro"}); relatório da primeira passada mantido.`,
					);
				}
				return;
			case "continue":
				if (event.status === "start") {
					logger.step(
						`${event.watchdogId}: interrompido pelo limite, continuando de onde parou (${event.pending} arquivo(s) faltando)…`,
					);
				} else if (event.status === "failed") {
					logger.warn(
						`${event.watchdogId}: a retomada falhou (${event.error ?? "erro"}).`,
					);
				} else {
					logger.info(
						`${event.watchdogId}: retomada concluída, ${event.pending} arquivo(s) faltando.`,
					);
				}
				return;
			case "second-opinion":
				if (event.status === "start") {
					logger.step(
						`${event.watchdogId}: passada adversarial (credencial/estado, capacidade, identificador, idempotência, contrato)…`,
					);
				} else if (event.status === "done") {
					logger.info(
						`${event.watchdogId}: segunda opinião adicionou ${event.findings ?? 0} finding(s).`,
					);
				} else {
					logger.warn(
						`${event.watchdogId}: segunda opinião falhou (${event.error ?? "erro"}); relatório anterior mantido.`,
					);
				}
				return;
			case "retry":
				board.retry(
					event.watchdogId,
					`tentativa ${event.attempt + 1}/${event.maxAttempts}`,
					`${event.watchdogId}: ${event.error} Repetindo ` +
						`(tentativa ${event.attempt + 1}/${event.maxAttempts})…`,
				);
				return;
			case "done": {
				const cost =
					event.metrics.costUsd !== undefined
						? ` · $${event.metrics.costUsd.toFixed(4)}`
						: "";
				board.succeed(
					event.watchdogId,
					`${event.watchdogId} — ${event.findings} finding(s), ` +
						`${event.reviewedFiles} arquivo(s)${cost} ` +
						`(${formatDuration(event.metrics.durationMs)})`,
				);
				return;
			}
			case "failed":
				board.fail(
					event.watchdogId,
					`${event.watchdogId} falhou (${event.attempts} tentativa(s)): ${event.error}`,
				);
				return;
		}
	}
}

/**
 * Teto da revisão, já com o gasto da preparação. `--max-cost` vale como foi pedido;
 * sem ele, o teto acompanha as linhas alteradas até o máximo do projeto.
 */
function costCapFor(
	{ storage, review }: Pick<ReviewContext, "storage" | "review">,
	project: ProjectConfig,
	parser: ArgParser,
): CostCap {
	const read = (name: string): unknown => {
		try {
			return JSON.parse(storage.readArtifact(review.id, name)?.content ?? "null");
		} catch {
			return null;
		}
	};
	const churn = (read("classification.json") as { churn?: ChurnMap } | null)?.churn;
	const lines = churn
		? Object.keys(churn).reduce((sum, file) => sum + churnOf(file, churn), 0)
		: undefined;
	return new CostCap(
		nonNegative(parser.value("--max-cost")) ??
			costLimitFor(lines, project.huntMaxCostUsd),
		{ preparationUsd: preparationCostUsd(read("ai-usage.json"), project.ai.prices) },
	);
}

/**
 * Chamada sem agente para a verificação. Só existe quando o harness usa o provider já
 * configurado para IA; com outro provider, a verificação inteira fica no maki.
 */
function directRunnerFor(
	project: ProjectConfig,
	model: MakiModel,
	costCap: CostCap,
): MakiProcessRunner | undefined {
	const factory = new ModelFactory(project);
	if (!factory.isConfigured || model.provider !== factory.provider) return undefined;
	const modelId = model.spec.slice(model.provider.length + 1);
	return costCap.meter(
		new DirectRunner(
			() => factory.create({ model: modelId }),
			priceOf(model.spec, project.ai.prices),
		),
	);
}

/** Últimas mensagens do prepare são instruções para o harness externo. */
const SKILL_NEXT_STEPS =
	/^\s*(Próximo passo: despachar os sub-agentes|Quando os findings estiverem gravados)/;

/** Rótulo do modo de checklist. */
function checklistLabel(mode: boolean | "coverage"): string {
	if (mode === "coverage") return "só cobertura";
	return mode ? "completo" : "off";
}

/** Progresso da verificação. */
function logVerifyEvent(event: VerifyEvent, logger: LoggerLike): void {
	if (event.type === "grouped") {
		logger.info(
			`${event.findings} achado(s) em ${event.groups} grupo(s) de causa raiz.`,
		);
	} else if (event.status === "failed") {
		logger.warn(
			`Grupo ${event.index}/${event.total} sem veredito (${event.error ?? "erro"}): achados mantidos.`,
		);
	} else {
		logger.info(`Grupo ${event.index}/${event.total} verificado.`);
	}
}

/** Mensagem de erro legível. */
function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** Inteiro positivo da flag, ou `undefined`. */
function nonNegative(value: string | undefined): number | undefined {
	if (!value) return undefined;
	const parsed = Number.parseFloat(value);
	return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

function positiveInt(value: string | undefined): number | undefined {
	if (!value) return undefined;
	const parsed = Number.parseInt(value, 10);
	return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}
