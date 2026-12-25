/**
 * Orquestração do harness local (`houndsman hunt`).
 *
 * Recebe os briefs já preparados e despacha um processo maki por watchdog. O
 * watchdog devolve o JSON na resposta final; validamos com o mesmo parser do
 * `--finalize` e gravamos em `findings/<id>.json`. Falhas são reportadas por
 * watchdog — a política de finalizar ou não fica com o chamador (CLI).
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { GENERAL_WATCHDOG_ID } from "../builtins";
import { type BusinessSummary, parseBusinessSummary } from "../business-summary";
import { limited } from "../concurrency";
import { HUGE_PR_SECOND_OPINIONS, skippedIsFragile } from "../defaults";
import type { GeneralPlan } from "../engine/general-chunks";
import { declaredFilePath } from "../finding-identity";
import { parseWatchdogReport, type WatchdogReport } from "../report-builder";
import { systemClock } from "../services/clock";
import type { ReviewWorkArea } from "../storage/work-area";
import type { VerificationTotals } from "../verification";
import { type CostCap, type CostCapReport, estimateBriefUsd } from "./cost-cap";
import type { HarnessKind } from "./harness";
import {
	expectedLensAnswers,
	type LensAnswer,
	mergeLensAnswers,
	parseLensAnswers,
	pendingLensAnswers,
	renderLensFollowUp,
} from "./lens-answers";
import { renderHuntIntentPrompt, renderIntentRetrySuffix } from "./maki-intent-prompt";
import {
	renderAdversarialPrompt,
	renderBookkeepingPrompt,
	renderChecklistSuffix,
	renderContinuePrompt,
	renderHuntPrompt,
	renderResumeSuffix,
	renderRetrySuffix,
} from "./maki-prompt";
import {
	extractJsonObject,
	type MakiPassKind,
	type MakiProcessRunner,
	type MakiRunMetrics,
	type MakiUsage,
	makiTurnBudget,
} from "./maki-runner";
import {
	type AtResolver,
	briefDomainFiles,
	briefOverflowFiles,
	briefRules,
	briefSkimFiles,
	businessScore,
	type CheckCoverage,
	chooseBusinessSummary,
	expectedReviewItems,
	isMaterialGap,
	mergeChecks,
	mergeFindings,
	mergeRuleChecks,
	missingReviewItems,
	missingRuleChecks,
	normalizePath,
	parseReviewChecks,
	parseRuleChecks,
	type ReviewCheck,
	type RuleCheck,
	summarizeChecks,
	summarizeRuleChecks,
	withInferredRule,
} from "./review-checks";

/** Reserva da revisão entre grupos. */
const RECONCILE_BUDGET = "revisão entre grupos";
const RECONCILE_USD = 0.02;

/** Quantas vezes uma sessão interrompida é retomada para terminar os arquivos. */
const MAX_CONTINUATIONS = 3;

/** Motivo de `skipped` que é falta de orçamento, e não decisão do revisor. */
const INTERRUPTED_REASON =
	/interromp|limite|or[çc]amento|budget|truncat|sem tempo|n[ãa]o (?:foi )?(?:abert|lid|analisad)/i;

/** Evento de progresso (CLI loga; core não escreve saída). */
export type HuntEvent =
	| {
			type: "intent";
			status: "start" | "done" | "skipped" | "failed";
			source?: BusinessSummary["source"];
			error?: string;
	  }
	| {
			type: "checklist";
			watchdogId: string;
			missing: number;
			missingRules: number;
			/** Arquivos do brief sem revisão/skipped. */
			undeclared?: number;
			status: "start" | "done" | "failed";
			error?: string;
	  }
	| {
			type: "continue";
			watchdogId: string;
			/** Arquivos que faltam. */
			pending: number;
			status: "start" | "done" | "failed";
			error?: string;
	  }
	| {
			type: "second-opinion";
			watchdogId: string;
			status: "start" | "done" | "failed";
			findings?: number;
			error?: string;
	  }
	| { type: "start"; watchdogId: string }
	/** Lentes que seguem sem conclusão depois da retomada. */
	| { type: "lenses"; watchdogId: string; unresolved: string[] }
	| {
			type: "retry";
			watchdogId: string;
			attempt: number;
			maxAttempts: number;
			error: string;
	  }
	| {
			type: "done";
			watchdogId: string;
			findings: number;
			reviewedFiles: number;
			attempts: number;
			metrics: MakiRunMetrics;
	  }
	| {
			type: "failed";
			watchdogId: string;
			error: string;
			attempts: number;
			metrics: MakiRunMetrics;
	  };

/** Resultado de um watchdog. */
export type HuntWatchdogResult = {
	watchdogId: string;
	status: "done" | "failed";
	findings: number;
	reviewedFiles: number;
	attempts: number;
	durationMs: number;
	sessionId?: string;
	numTurns?: number;
	costUsd?: number;
	usage?: MakiUsage;
	error?: string;
	/** Cobertura do checklist de intenção (fluxos + invariantes). */
	checks?: CheckCoverage;
	/** Cobertura das regras declaradas no brief (numeradas). */
	rules?: CheckCoverage;
	/** Passada de checklist (custo marginal explícito). */
	checklist?: {
		status: "done" | "failed";
		missing: number;
		missingRules: number;
		/** Arquivos do brief que ficaram sem revisão/skipped. */
		undeclared?: number;
		costUsd: number;
		numTurns: number;
		/** Findings novos trazidos pelas passadas de checklist. */
		findingsAdded: number;
	};
	/** Resultado da passada adversarial do `general` (com custo marginal). */
	secondOpinion?: {
		status: "done" | "failed";
		findings: number;
		costUsd: number;
		numTurns: number;
		error?: string;
	};
	/** Cobertura declarada dos arquivos do domínio (`reviewedFiles` ∪ `skipped`). */
	coverage?: {
		total: number;
		reviewed: number;
		skipped: number;
		undeclared: number;
		/** Arquivos que o brief mandou para "Fora do recorte". */
		outOfScope?: number;
		/** Declarados como revisados fora do escopo do brief (não contam). */
		phantom?: number;
		/** `skipped` acima do teto: cobertura em profundidade desigual. */
		skippedOverCap?: boolean;
	};
	/** Retomadas depois de uma interrupção pelo limite de turnos ou de custo. */
	continuation?: {
		rounds: number;
		/** Arquivos concluídos nas retomadas. */
		recovered: number;
		/** Arquivos que continuaram sem leitura completa. */
		pending: number;
		costUsd: number;
	};
	/** Decisão sobre o modelo de intenção devolvido pelo `general`. */
	business?: {
		accepted: boolean;
		source: BusinessSummary["source"];
		score: number;
	};
	/** Alguma passada do watchdog alcançou o teto de turnos. */
	budgetExceeded?: boolean;
};

/** Agregados do relatório. */
export type HuntTotals = {
	watchdogs: number;
	done: number;
	failed: number;
	findings: number;
	/** Arquivos declarados como revisados (soma dos watchdogs). */
	reviewedFiles: number;
	/**
	 * Rendimento: achados por 10 arquivos revisados. Comparar só custo/cobertura
	 * esconde a queda de profundidade (10 achados em 20 arquivos ≠ em 5).
	 */
	findingsPer10Reviewed: number;
	costUsd: number;
	inputTokens: number;
	outputTokens: number;
	totalTokens: number;
	/** Watchdogs que alcançaram o teto de turnos em alguma passada. */
	budgetExceeded: number;
};

/** Relatório persistido como `hunt-report.json`. */
export type HuntReport = {
	version: 1;
	/** Harness que executou as sessões. */
	engine: HarnessKind;
	model: string;
	/** Fonte do modelo de intenção usado na revisão. */
	business?: BusinessSummary["source"];
	/** Pontuação do modelo de intenção efetivo (fluxos/invariantes/contratos). */
	businessScore?: number;
	startedAt: string;
	finishedAt: string;
	durationMs: number;
	watchdogs: HuntWatchdogResult[];
	totals: HuntTotals;
	/** Verificação independente dos achados (custo já somado em `totals`). */
	verification?: VerificationTotals;
	/** Teto de custo e o que ele deixou de fora. */
	costCap?: CostCapReport;
};

/** Dependências do runner. */
export type HuntRunnerOptions = {
	/** Harness das sessões, para o relatório (default: maki). */
	engine?: HarnessKind;
	/** Staging da review (briefs/findings). */
	work: ReviewWorkArea;
	/** Raiz de leitura dos arquivos da review. */
	root: string;
	projectName: string;
	/** Spec `provider/model-id`. */
	model: string;
	apiKeyEnv: string;
	apiKey: string;
	concurrency: number;
	timeoutMs: number;
	retries: number;
	/**
	 * Passada extra por watchdog. `"coverage"` cobra só os arquivos não declarados;
	 * `true` (ou ausente) cobra também um veredito por fluxo e por regra; `false`
	 * desliga as duas.
	 */
	checklist?: boolean | "coverage";
	/**
	 * Passada adversarial do `general` (5 classes: credencial/estado, capacidade,
	 * identificador, idempotência, contrato). `"large"` roda só nos grupos de uma
	 * PR fatiada. Default: ligada.
	 */
	secondOpinion?: boolean | "large";
	/** Teto de custo da revisão: ao atingi-lo, as etapas extras não rodam. */
	costCap?: CostCap;
	/** Ignora o modelo de intenção já gravado e executa o pré-passe novamente. */
	refreshIntent?: boolean;
	runner: MakiProcessRunner;
	onEvent?: (event: HuntEvent) => void;
};

/** Despacha os briefs via maki e devolve o relatório consolidado. */
export class HuntRunner {
	private readonly options: HuntRunnerOptions;

	constructor(options: HuntRunnerOptions) {
		const { runner } = options;
		// O limite vale por sessão: quem espera saldo do teto não ocupa vaga.
		this.options = {
			...options,
			runner: {
				run: limited(options.concurrency, (request) => runner.run(request)),
			},
		};
	}

	async run(activeIds: readonly string[]): Promise<HuntReport> {
		const startedAt = systemClock();
		const startedMs = Date.now();
		// Intenção primeiro: o revisor `general` e os demais watchdogs leem o
		// mesmo `business-summary.json` do staging.
		const businessSource = await this.runIntent(activeIds);
		// Snapshot único: o `general` pode devolver outro modelo no meio da onda;
		// os demais watchdogs precisam do mesmo contrato do brief que receberam.
		const businessModel = this.options.work.readBusinessSummary();
		this.allocateBudget(activeIds);
		const watchdogs = await Promise.all(
			activeIds.map((id) => this.runWatchdog(id, businessModel)),
		);
		const finishedAt = systemClock();
		const effective = this.options.work.readBusinessSummary();
		return {
			version: 1,
			engine: this.options.engine ?? "maki",
			model: this.options.model,
			business: effective?.source ?? businessSource,
			businessScore: effective ? businessScore(effective) : undefined,
			startedAt,
			finishedAt,
			durationMs: Date.now() - startedMs,
			watchdogs,
			totals: totalsOf(watchdogs),
		};
	}

	/** Garante a verba de cada brief antes de qualquer sessão gastar. */
	private allocateBudget(activeIds: readonly string[]): void {
		const { costCap, work } = this.options;
		if (!costCap) return;
		const plan = work.readChunks<GeneralPlan>();
		const sliced = plan?.chunked && activeIds.includes(GENERAL_WATCHDOG_ID);
		if (sliced && plan.crossing !== false) {
			costCap.setAside(RECONCILE_BUDGET, RECONCILE_USD);
		}
		const ids = activeIds.flatMap((id) =>
			sliced && id === GENERAL_WATCHDOG_ID ? plan.chunks.map(({ id }) => id) : [id],
		);
		const estimates = new Map<string, number>();
		for (const id of ids) {
			try {
				const brief = readFileSync(work.briefFile(id), "utf8");
				estimates.set(
					id,
					estimateBriefUsd({
						flow: isFlowReviewer(id) && id !== GENERAL_WATCHDOG_ID,
						lenses: brief.match(/^### Lente \d+:/gm)?.length ?? 0,
						files: briefDomainFiles(brief).length,
						briefChars: brief.length,
					}),
				);
			} catch {
				// Brief ausente é reportado no próprio watchdog.
			}
		}
		costCap.allocate(estimates);
	}

	/** Verba para uma etapa extra; sem teto, sempre há. */
	private fund(
		stage: string,
		key: string,
		wantUsd: number,
		priority?: number,
	): Promise<boolean> {
		return (
			this.options.costCap?.acquire({ stage, key, wantUsd, priority }) ??
			Promise.resolve(true)
		);
	}

	/**
	 * Pré-passe de intenção (IA embutida). Reutiliza o modelo já congelado para
	 * o commit (IA/revisor do prepare) salvo `--refresh-intent` — rodar sempre
	 * mudava o alvo da revisão entre variantes da mesma PR. Falha mantém o
	 * modelo existente (fail-open).
	 */
	private async runIntent(
		activeIds: readonly string[],
	): Promise<BusinessSummary["source"] | undefined> {
		const existing = this.options.work.readBusinessSummary();
		// Modelo da IA do prepare é autoritativo (o prepare já aplicou o cache
		// ou o `--refresh-intent`); o pré-passe só enriquece determinístico ou
		// quando pedimos refresh explícito de um modelo de revisor.
		const skipIntent =
			existing &&
			(existing.source === "ai" ||
				(existing.source !== "deterministic" && !this.options.refreshIntent));
		if (skipIntent) {
			this.emit({ type: "intent", status: "skipped", source: existing.source });
			return existing.source;
		}

		let brief: string;
		try {
			brief = readFileSync(this.options.work.businessPaths.brief, "utf8");
		} catch {
			return existing?.source;
		}

		this.emit({ type: "intent", status: "start" });
		const basePrompt = renderHuntIntentPrompt({
			projectName: this.options.projectName,
			brief,
		});
		let lastError = "";
		for (let attempt = 0; attempt <= this.options.retries; attempt++) {
			const prompt =
				attempt === 0
					? basePrompt
					: `${basePrompt}\n${renderIntentRetrySuffix(lastError)}`;
			const result = await this.options.runner.run({
				prompt,
				cwd: this.options.root,
				model: this.options.model,
				apiKeyEnv: this.options.apiKeyEnv,
				apiKey: this.options.apiKey,
				timeoutMs: this.options.timeoutMs,
			});
			if (!result.ok) {
				lastError = result.error;
				continue;
			}
			const raw = extractJsonObject(result.text);
			if (raw === null) {
				lastError = "a resposta final não contém um objeto JSON.";
				continue;
			}
			const headSha = this.currentHeadSha(existing);
			const summary = parseBusinessSummary(
				{ ...raw, source: "reviewer", ...(headSha ? { headSha } : {}) },
				"reviewer",
				headSha,
			);
			if (!summary) {
				lastError = "JSON fora do schema do modelo de intenção.";
				continue;
			}
			// Modelo sem fluxo nem invariante não sustenta a revisão por
			// invariantes: repete em vez de degradar os briefs.
			if (
				summary.flows.length === 0 &&
				summary.invariants.length + summary.contracts.length < 2
			) {
				lastError =
					"modelo de intenção sem fluxos e com menos de 2 invariantes/contratos.";
				continue;
			}
			const decision = chooseBusinessSummary(
				this.options.work.readBusinessSummary(),
				summary,
				{
					force: this.options.refreshIntent === true,
					scope: this.intentScope(activeIds),
				},
			);
			if (!decision.accepted || !decision.summary) {
				// Modelo inferior: repetir não melhora e custa sessão. Mantém o vigente.
				const kept = decision.summary?.source ?? existing?.source;
				this.emit({ type: "intent", status: "skipped", source: kept });
				return kept;
			}
			this.options.work.writeBusinessSummary(decision.summary);
			this.emit({ type: "intent", status: "done", source: "reviewer" });
			return "reviewer";
		}

		this.emit({ type: "intent", status: "failed", error: lastError });
		return existing?.source ?? "deterministic";
	}

	/** Commit atual (preferindo o modelo já gravado, que traz `headSha`). */
	private currentHeadSha(existing?: BusinessSummary | null): string | undefined {
		const review = this.options.work.review;
		return existing?.headSha ?? review.headSha ?? review.reviewedSha;
	}

	/** Arquivos do escopo dos briefs ativos (valida fluxos do intent). */
	private intentScope(activeIds: readonly string[]): string[] {
		const files = new Set<string>();
		for (const id of activeIds) {
			try {
				const brief = readFileSync(this.options.work.briefFile(id), "utf8");
				for (const file of [
					...briefDomainFiles(brief),
					...briefSkimFiles(brief),
				]) {
					files.add(file);
				}
			} catch {
				// Brief ausente é reportado no próprio watchdog.
			}
		}
		return [...files];
	}

	/**
	 * Executa um watchdog. O `general` fatiado roda os grupos em paralelo e uma
	 * reconciliação final (só digests), devolvendo um resultado agregado.
	 */
	private async runWatchdog(
		watchdogId: string,
		business: BusinessSummary | null,
	): Promise<HuntWatchdogResult> {
		if (watchdogId !== GENERAL_WATCHDOG_ID) return this.runOne(watchdogId, business);
		const plan = this.options.work.readChunks<GeneralPlan>();
		if (!plan?.chunked) return this.runOne(watchdogId, business);
		const chunks = await Promise.all(
			plan.chunks.map((chunk) =>
				this.runOne(chunk.id, business, {
					secondOpinion: !plan.lean || chunk.index <= HUGE_PR_SECOND_OPINIONS,
				}),
			),
		);
		// Os grupos já passaram pela segunda opinião; a revisão entre grupos é uma
		// leitura só, com acesso ao código.
		if (
			plan.crossing === false ||
			!(await this.fund(RECONCILE_BUDGET, RECONCILE_BUDGET, RECONCILE_USD, 0))
		) {
			// O finalize espera o relatório do `general`; vazio, vale o dos grupos.
			this.options.work.writeFinding(
				watchdogId,
				`${JSON.stringify({ watchdogId, reviewedFiles: [], skipped: [], findings: [] }, null, 2)}\n`,
			);
			return mergeChunkResults(watchdogId, chunks);
		}
		const reconcile = await this.runOne(watchdogId, business, { reconcile: true });
		return mergeChunkResults(watchdogId, [...chunks, reconcile]);
	}

	private async runOne(
		watchdogId: string,
		business: BusinessSummary | null,
		pass: { reconcile?: boolean; secondOpinion?: boolean } = {},
	): Promise<HuntWatchdogResult> {
		const briefPath = this.options.work.briefFile(watchdogId);
		let brief: string;
		try {
			brief = readFileSync(briefPath, "utf8");
		} catch {
			const error = `Brief ausente: ${briefPath}`;
			this.emit({
				type: "failed",
				watchdogId,
				error,
				attempts: 0,
				metrics: { durationMs: 0 },
			});
			return failedResult(watchdogId, error, 0, { durationMs: 0 });
		}

		// Revisor de fluxo: a passada base NÃO faz bookkeeping. Ele carrega 37
		// arquivos e um brief de ~60 KB; competir com `checks`/`rules` no mesmo JSON
		// é o que fazia o `general` devolver 2 achados e 10/10 checks sem lastro.
		// Grupo do `general` (`general.N`) é revisão de fluxo como o `general` inteiro.
		const isGeneral = isFlowReviewer(watchdogId);
		const fullChecklist =
			this.options.checklist === undefined || this.options.checklist === true;
		const basePrompt = renderHuntPrompt({
			projectName: this.options.projectName,
			watchdogId,
			brief,
			bookkeeping: !isGeneral && fullChecklist,
		});
		// Checklist derivado do brief: cada fluxo/invariante do modelo de intenção
		// e cada regra numerada precisa de uma verificação declarada.
		const expected = fullChecklist
			? expectedReviewItems(brief, business, watchdogId)
			: [];
		const expectedRules = fullChecklist ? briefRules(brief) : [];
		const fileCount = briefDomainFiles(brief).length + briefSkimFiles(brief).length;
		const budgetFor = (kind: MakiPassKind): number =>
			makiTurnBudget(kind, { briefChars: brief.length, files: fileCount });
		// `at` só conta como prova quando aponta para arquivo/linha existentes.
		const resolveAt = makeAtResolver(this.options.root);

		this.emit({ type: "start", watchdogId });
		let attempts = 0;
		const accumulated: MakiRunMetrics = { durationMs: 0 };

		const first = await this.executePass(watchdogId, basePrompt, {
			maxTurns: budgetFor(
				pass.reconcile
					? "reconcile"
					: isGeneral && watchdogId !== GENERAL_WATCHDOG_ID
						? "general"
						: "base",
			),
			costKey: pass.reconcile ? RECONCILE_BUDGET : watchdogId,
		});
		mergeMetrics(accumulated, first.metrics);
		attempts += first.attempts;
		if (!first.ok) {
			this.emit({
				type: "failed",
				watchdogId,
				error: first.error,
				attempts,
				metrics: accumulated,
			});
			return failedResult(watchdogId, first.error, attempts, accumulated);
		}

		const resumed = await this.finishInterrupted(
			watchdogId,
			brief,
			first,
			accumulated,
		);
		attempts += resumed.attempts;
		/** Já foi cobrado até onde o saldo deu: pedir de novo custaria sem avançar. */
		const stuck = (resumed.continuation?.pending ?? 0) > 0;

		let report = resumed.report;
		let lensAnswers = first.lensAnswers;
		const expectedLenses = expectedLensAnswers(brief);
		const pendingLenses = pendingLensAnswers(
			expectedLenses,
			lensAnswers,
			report.findings,
			resolveAt,
		);
		const lensKey = `lentes:${watchdogId}`;
		if (
			pendingLenses.length > 0 &&
			!stuck &&
			accumulated.sessionId &&
			(await this.fund("lentes sem conclusão", lensKey, 0.01, 1))
		) {
			const followUp = await this.executePass(
				watchdogId,
				renderLensFollowUp(watchdogId, pendingLenses),
				{
					resume: accumulated.sessionId,
					maxTurns: budgetFor("checklist"),
					costKey: lensKey,
				},
			);
			mergeMetrics(accumulated, followUp.metrics);
			attempts += followUp.attempts;
			if (followUp.ok) {
				report = mergeReport(report, followUp.report);
				lensAnswers = mergeLensAnswers(lensAnswers, followUp.lensAnswers);
			}
		}
		const unresolvedLenses = pendingLensAnswers(
			expectedLenses,
			lensAnswers,
			report.findings,
			resolveAt,
		);
		if (unresolvedLenses.length > 0) {
			this.emit({ type: "lenses", watchdogId, unresolved: unresolvedLenses });
		}
		let checks = first.checks;
		let ruleChecks = first.ruleChecks;
		let reviewerBusiness = first.reviewerBusiness;
		let coverage = coverageOf(brief, report);

		let checklist: HuntWatchdogResult["checklist"];
		if (
			isGeneral &&
			this.options.checklist !== false &&
			(expected.length + expectedRules.length > 0 ||
				coverage.undeclared > 0 ||
				coverage.skippedOverCap)
		) {
			// Bookkeeping do revisor de fluxo: sessão nova, tarefa estreita e
			// barata (só vereditos com `at` comprovado).
			const costBefore = accumulated.costUsd ?? 0;
			const turnsBefore = accumulated.numTurns ?? 0;
			const findingsBeforeChecklist = report.findings.length;
			let bookkeepingOk = true;
			const bookkeepingKey = `checklist:${watchdogId}`;
			if (
				expected.length + expectedRules.length > 0 &&
				(await this.fund("checklist", bookkeepingKey, 0.015))
			) {
				this.emit({
					type: "checklist",
					watchdogId,
					missing: expected.length,
					missingRules: expectedRules.length,
					status: "start",
				});
				const verdicts = await this.executePass(
					watchdogId,
					renderBookkeepingPrompt({
						projectName: this.options.projectName,
						watchdogId,
						brief,
						items: expected,
						ruleIds: expectedRules.map((rule) => rule.id),
					}),
					{ maxTurns: budgetFor("checklist"), costKey: bookkeepingKey },
				);
				mergeMetrics(accumulated, verdicts.metrics);
				attempts += verdicts.attempts;
				bookkeepingOk = verdicts.ok;
				if (verdicts.ok) {
					// Só vereditos: achados desta passada seriam ruído de uma tarefa
					// que não foi pedida (o prompt manda `findings: []`).
					checks = mergeChecks(checks, verdicts.checks);
					ruleChecks = mergeRuleChecks(ruleChecks, verdicts.ruleChecks);
				}
				checklist = {
					status: verdicts.ok ? "done" : "failed",
					missing: missingReviewItems(expected, checks).length,
					missingRules: missingRuleChecks(expectedRules, ruleChecks).length,
					undeclared: coverage.undeclared,
					costUsd: (accumulated.costUsd ?? 0) - costBefore,
					numTurns: (accumulated.numTurns ?? 0) - turnsBefore,
					findingsAdded: report.findings.length - findingsBeforeChecklist,
				};
				this.emit({
					type: "checklist",
					watchdogId,
					missing: checklist.missing,
					missingRules: checklist.missingRules,
					undeclared: coverage.undeclared,
					status: verdicts.ok ? "done" : "failed",
					error: verdicts.ok ? undefined : verdicts.error,
				});
			}

			// Cobertura do `general`: arquivos sem declaração **ou** `skipped` acima
			// do teto (a passada recebe a lista e decide se revisa ou justifica).
			// Sem esta passada, o revisor entregava 16/36 e a run fechava como done.
			const costKey = `cobertura:${watchdogId}`;
			if (
				!stuck &&
				(coverage.undeclared > 0 || coverage.skippedOverCap) &&
				(await this.fund("cobrança de cobertura", costKey, 0.015))
			) {
				this.emit({
					type: "checklist",
					watchdogId,
					missing: 0,
					missingRules: 0,
					undeclared: coverage.undeclared,
					status: "start",
				});
				const suffix = renderChecklistSuffix(
					[],
					[],
					coverage.undeclaredFiles,
					coverage.skippedOverCap ? coverage.skippedFiles : [],
				);
				const coveragePass = accumulated.sessionId
					? await this.executePass(watchdogId, suffix, {
							resume: accumulated.sessionId,
							maxTurns: budgetFor("checklist"),
							costKey,
						})
					: await this.executePass(watchdogId, `${basePrompt}\n${suffix}`, {
							maxTurns: budgetFor("checklist"),
							costKey,
						});
				mergeMetrics(accumulated, coveragePass.metrics);
				attempts += coveragePass.attempts;
				if (coveragePass.ok) {
					report = mergeReport(report, coveragePass.report);
					checks = mergeChecks(checks, coveragePass.checks);
					ruleChecks = mergeRuleChecks(ruleChecks, coveragePass.ruleChecks);
					reviewerBusiness = richerBusiness(
						reviewerBusiness,
						coveragePass.reviewerBusiness,
					);
				}
				coverage = coverageOf(brief, report);
				checklist = {
					status:
						bookkeepingOk && coveragePass.ok && coverage.undeclared === 0
							? "done"
							: "failed",
					missing: missingReviewItems(expected, checks).length,
					missingRules: missingRuleChecks(expectedRules, ruleChecks).length,
					undeclared: coverage.undeclared,
					costUsd: (accumulated.costUsd ?? 0) - costBefore,
					numTurns: (accumulated.numTurns ?? 0) - turnsBefore,
					findingsAdded: report.findings.length - findingsBeforeChecklist,
				};
				this.emit({
					type: "checklist",
					watchdogId,
					missing: checklist.missing,
					missingRules: checklist.missingRules,
					undeclared: coverage.undeclared,
					status: checklist.status,
					error: coveragePass.ok ? undefined : coveragePass.error,
				});
			}
		}

		const missing = missingReviewItems(expected, checks);
		const missingRules = missingRuleChecks(expectedRules, ruleChecks);
		const materialGap = isMaterialGap({
			missingItems: missing.length,
			missingRules: missingRules.length,
			expectedItems: expected.length,
			expectedRules: expectedRules.length,
			coverageIssue: !stuck && (coverage.undeclared > 0 || coverage.skippedOverCap),
		});
		const gapKey = `checklist:${watchdogId}`;
		if (
			!isGeneral &&
			this.options.checklist !== false &&
			materialGap &&
			(await this.fund("cobrança de cobertura", gapKey, 0.015))
		) {
			const costBefore = accumulated.costUsd ?? 0;
			const turnsBefore = accumulated.numTurns ?? 0;
			const findingsBeforeChecklist = report.findings.length;
			this.emit({
				type: "checklist",
				watchdogId,
				missing: missing.length,
				missingRules: missingRules.length,
				undeclared: coverage.undeclared,
				status: "start",
			});
			const suffix = renderChecklistSuffix(
				missing,
				missingRules,
				coverage.undeclaredFiles,
				coverage.skippedOverCap ? coverage.skippedFiles : [],
			);
			// Sessão já tem o brief e as evidências: só pedimos os vereditos.
			const second = accumulated.sessionId
				? await this.executePass(watchdogId, suffix, {
						resume: accumulated.sessionId,
						maxTurns: budgetFor("checklist"),
						costKey: gapKey,
					})
				: await this.executePass(watchdogId, `${basePrompt}\n${suffix}`, {
						maxTurns: budgetFor("checklist"),
						costKey: gapKey,
					});
			mergeMetrics(accumulated, second.metrics);
			attempts += second.attempts;
			if (second.ok) {
				// A segunda passada não pode *perder* achados: une as duas.
				report = mergeReport(report, second.report);
				checks = mergeChecks(checks, second.checks);
				ruleChecks = mergeRuleChecks(ruleChecks, second.ruleChecks);
				reviewerBusiness = richerBusiness(
					reviewerBusiness,
					second.reviewerBusiness,
				);
				coverage = coverageOf(brief, report);
				this.emit({
					type: "checklist",
					watchdogId,
					missing: missingReviewItems(expected, checks).length,
					missingRules: missingRuleChecks(expectedRules, ruleChecks).length,
					undeclared: coverage.undeclared,
					status: "done",
				});
			} else {
				this.emit({
					type: "checklist",
					watchdogId,
					missing: missing.length,
					missingRules: missingRules.length,
					undeclared: coverage.undeclared,
					status: "failed",
					error: second.error,
				});
			}
			checklist = {
				status: second.ok && coverage.undeclared === 0 ? "done" : "failed",
				missing: second.ok
					? missingReviewItems(expected, checks).length
					: missing.length,
				missingRules: second.ok
					? missingRuleChecks(expectedRules, ruleChecks).length
					: missingRules.length,
				undeclared: coverage.undeclared,
				costUsd: (accumulated.costUsd ?? 0) - costBefore,
				numTurns: (accumulated.numTurns ?? 0) - turnsBefore,
				findingsAdded: report.findings.length - findingsBeforeChecklist,
			};
		}

		let secondOpinion: HuntWatchdogResult["secondOpinion"];
		const opinionKey = `segunda opinião:${watchdogId}`;
		if (
			this.wantsSecondOpinion(watchdogId) &&
			!pass.reconcile &&
			pass.secondOpinion !== false &&
			(await this.fund("segunda opinião", opinionKey, 0.025, 2))
		) {
			const costBefore = accumulated.costUsd ?? 0;
			const turnsBefore = accumulated.numTurns ?? 0;
			this.emit({ type: "second-opinion", watchdogId, status: "start" });
			// Sessão NOVA de propósito: retomar a sessão depois do checklist
			// ancorava o modelo nas próprias conclusões (devolvia zero achados).
			const opinion = await this.executePass(
				watchdogId,
				renderAdversarialPrompt({
					projectName: this.options.projectName,
					watchdogId,
					brief,
					candidates: report.findings.map((finding) => ({
						rule: finding.rule,
						severity: finding.severity,
						file: finding.file,
						line: finding.line,
						message: finding.message,
					})),
				}),
				{ maxTurns: budgetFor("adversarial"), costKey: opinionKey },
			);
			mergeMetrics(accumulated, opinion.metrics);
			attempts += opinion.attempts;
			const costUsd = (accumulated.costUsd ?? 0) - costBefore;
			const numTurns = (accumulated.numTurns ?? 0) - turnsBefore;
			if (opinion.ok) {
				const before = report.findings.length;
				report = mergeReport(report, opinion.report);
				checks = mergeChecks(checks, opinion.checks);
				ruleChecks = mergeRuleChecks(ruleChecks, opinion.ruleChecks);
				reviewerBusiness = richerBusiness(
					reviewerBusiness,
					opinion.reviewerBusiness,
				);
				secondOpinion = {
					status: "done",
					findings: report.findings.length - before,
					costUsd,
					numTurns,
				};
				this.emit({
					type: "second-opinion",
					watchdogId,
					status: "done",
					findings: secondOpinion.findings,
				});
			} else {
				secondOpinion = {
					status: "failed",
					findings: 0,
					costUsd,
					numTurns,
					error: opinion.error,
				};
				this.emit({
					type: "second-opinion",
					watchdogId,
					status: "failed",
					error: opinion.error,
				});
			}
		}

		const businessDecision = this.applyReviewerBusiness(watchdogId, reviewerBusiness);

		// `rule` vazio quebra a identidade do finding na triagem; infere pelo
		// prefixo do `basis` + primeira frase da mensagem.
		report = withInferredRule(report);
		this.options.work.writeFinding(
			watchdogId,
			`${JSON.stringify({ ...report, rules: ruleChecks, checks, ...(lensAnswers.length > 0 ? { lenses: lensAnswers } : {}), ...(unresolvedLenses.length > 0 ? { unresolvedLenses } : {}) }, null, 2)}\n`,
		);
		const checksCoverage = summarizeChecks(expected, checks, resolveAt);
		const rulesCoverage = summarizeRuleChecks(expectedRules, ruleChecks, resolveAt);
		coverage = coverageOf(brief, report);
		const done: HuntWatchdogResult = {
			watchdogId,
			status: "done",
			findings: report.findings.length,
			// Declarado = o que está no escopo do brief. Arquivo lido por conta
			// própria (config, vizinho) não é cobertura do diff.
			reviewedFiles:
				coverage.total > 0 ? coverage.reviewed : report.reviewedFiles.length,
			attempts,
			durationMs: accumulated.durationMs,
			sessionId: accumulated.sessionId,
			numTurns: accumulated.numTurns,
			costUsd: accumulated.costUsd,
			usage: accumulated.usage,
			checks: checksCoverage.expected > 0 ? checksCoverage : undefined,
			rules: rulesCoverage.expected > 0 ? rulesCoverage : undefined,
			checklist,
			secondOpinion,
			continuation: resumed.continuation,
			coverage:
				coverage.total > 0
					? {
							total: coverage.total,
							reviewed: coverage.reviewed,
							skipped: coverage.skipped,
							undeclared: coverage.undeclared,
							outOfScope: coverage.outOfScope,
							...(coverage.phantomFiles.length > 0
								? { phantom: coverage.phantomFiles.length }
								: {}),
							...(coverage.skippedOverCap ? { skippedOverCap: true } : {}),
						}
					: undefined,
			business: businessDecision,
			...(accumulated.budgetExceeded ? { budgetExceeded: true } : {}),
		};
		this.emit({
			type: "done",
			watchdogId,
			findings: done.findings,
			reviewedFiles: done.reviewedFiles,
			attempts,
			metrics: accumulated,
		});
		return done;
	}

	/**
	 * Continua de onde a sessão parou. Interrompida pelo limite, ela volta com os
	 * arquivos que faltam, enquanto houver saldo e cada rodada terminar algum.
	 */
	private async finishInterrupted(
		watchdogId: string,
		brief: string,
		first: Extract<PassOutcome, { ok: true }>,
		accumulated: MakiRunMetrics,
	): Promise<{
		report: WatchdogReport;
		attempts: number;
		continuation?: HuntWatchdogResult["continuation"];
	}> {
		let { report } = first;
		let pending = first.metrics.budgetExceeded ? interruptedFiles(brief, report) : [];
		if (pending.length === 0) return { report, attempts: 0 };
		const total = pending.length;
		const costBefore = accumulated.costUsd ?? 0;
		let attempts = 0;
		let rounds = 0;
		while (pending.length > 0 && rounds < MAX_CONTINUATIONS) {
			const costKey = `retomada:${watchdogId}`;
			const wantUsd = 0.01 + 0.003 * pending.length;
			if (
				!accumulated.sessionId ||
				!(await this.fund("retomada de grupo interrompido", costKey, wantUsd, 0))
			) {
				break;
			}
			rounds++;
			this.emit({
				type: "continue",
				watchdogId,
				pending: pending.length,
				status: "start",
			});
			const pass = await this.executePass(
				watchdogId,
				renderContinuePrompt(watchdogId, pending),
				{
					resume: accumulated.sessionId,
					maxTurns: makiTurnBudget("continue", { files: pending.length }),
					costKey,
				},
			);
			mergeMetrics(accumulated, pass.metrics);
			attempts += pass.attempts;
			const before = pending.length;
			if (pass.ok) {
				report = continueReport(report, pass.report, pending);
				pending = interruptedFiles(brief, report);
			}
			this.emit({
				type: "continue",
				watchdogId,
				pending: pending.length,
				status: pass.ok ? "done" : "failed",
				...(pass.ok ? {} : { error: pass.error }),
			});
			if (pending.length >= before) break;
		}
		return {
			report,
			attempts,
			continuation: {
				rounds,
				recovered: total - pending.length,
				pending: pending.length,
				costUsd: (accumulated.costUsd ?? 0) - costBefore,
			},
		};
	}

	/** Revisor de fluxo que recebe a passada adversarial. */
	private wantsSecondOpinion(watchdogId: string): boolean {
		const mode = this.options.secondOpinion ?? true;
		if (mode === false || !isFlowReviewer(watchdogId)) return false;
		return mode === true || watchdogId !== GENERAL_WATCHDOG_ID;
	}

	/** Uma passada do brief, com as retentativas de saída inválida. */
	private async executePass(
		watchdogId: string,
		basePrompt: string,
		options: { resume?: string; maxTurns?: number; costKey?: string } = {},
	): Promise<PassOutcome> {
		let attempts = 0;
		let lastError = "";
		/** A última tentativa chegou a produzir resposta? (permite retomar a sessão) */
		let canResume = false;
		const metrics: MakiRunMetrics = { durationMs: 0 };

		while (attempts <= this.options.retries) {
			attempts++;
			const resume =
				attempts === 1
					? options.resume
					: canResume
						? metrics.sessionId
						: undefined;
			const prompt =
				attempts === 1
					? basePrompt
					: resume
						? renderResumeSuffix(lastError, watchdogId)
						: `${basePrompt}\n${renderRetrySuffix(lastError)}`;
			const maxTurns =
				attempts > 1 && resume ? makiTurnBudget("resume") : options.maxTurns;
			const result = await this.options.runner.run({
				prompt,
				cwd: this.options.root,
				model: this.options.model,
				apiKeyEnv: this.options.apiKeyEnv,
				apiKey: this.options.apiKey,
				resume,
				maxTurns,
				costKey: options.costKey,
				timeoutMs: this.options.timeoutMs,
			});
			mergeMetrics(metrics, result.metrics);
			if (maxTurns && maxTurns > 0) {
				metrics.maxTurns = maxTurns;
				if (
					result.metrics.budgetExceeded ||
					(result.metrics.numTurns !== undefined &&
						result.metrics.numTurns >= maxTurns)
				) {
					metrics.budgetExceeded = true;
				}
			}

			if (!result.ok) {
				lastError = result.error;
				// Estourou o limite sem responder: repetir do zero custaria o mesmo, mas
				// a sessão guarda a leitura e ainda pode responder.
				canResume =
					result.metrics.budgetExceeded === true &&
					!result.timedOut &&
					metrics.sessionId !== undefined;
				if (result.metrics.budgetExceeded && !canResume) break;
				this.emitRetry(watchdogId, attempts, lastError);
				continue;
			}

			const raw = extractJsonObject(result.text);
			if (raw === null) {
				lastError = "a resposta final não contém um objeto JSON.";
				canResume = true;
				this.emitRetry(watchdogId, attempts, lastError);
				continue;
			}

			const warnings: string[] = [];
			const report = parseWatchdogReport(raw, `maki:${watchdogId}`, (message) =>
				warnings.push(message),
			);
			if (!report) {
				lastError = warnings[0] ?? "JSON fora do schema do watchdog.";
				canResume = true;
				this.emitRetry(watchdogId, attempts, lastError);
				continue;
			}
			if (report.watchdogId !== watchdogId) {
				lastError = `watchdogId '${report.watchdogId}' não corresponde a '${watchdogId}'.`;
				canResume = true;
				this.emitRetry(watchdogId, attempts, lastError);
				continue;
			}

			return {
				ok: true,
				report,
				checks: parseReviewChecks(raw),
				ruleChecks: parseRuleChecks(raw),
				lensAnswers: parseLensAnswers(raw),
				// O revisor de fluxo devolve o modelo de intenção no JSON.
				reviewerBusiness:
					watchdogId === GENERAL_WATCHDOG_ID
						? reviewerBusinessOf(raw, this.currentHeadSha())
						: undefined,
				attempts,
				metrics,
			};
		}

		return {
			ok: false,
			error: lastError || "falha desconhecida.",
			attempts,
			metrics,
		};
	}

	/**
	 * O `general` não sobrescreve o modelo de intenção no meio da run: os briefs
	 * e o checklist já foram derivados do vigente. Registra a recusa para
	 * diagnóstico no `hunt-report`.
	 */
	private applyReviewerBusiness(
		watchdogId: string,
		incoming: BusinessSummary | undefined,
	): HuntWatchdogResult["business"] {
		if (watchdogId !== GENERAL_WATCHDOG_ID || !incoming) return undefined;
		const existing = this.options.work.readBusinessSummary();
		return {
			accepted: false,
			source: existing?.source ?? incoming.source,
			score: businessScore(incoming),
		};
	}

	private emit(event: HuntEvent): void {
		try {
			this.options.onEvent?.(event);
		} catch {
			// Progresso nunca derruba a revisão.
		}
	}

	/** Avisa a próxima tentativa (só quando ainda há retry). */
	private emitRetry(watchdogId: string, attempt: number, error: string): void {
		if (attempt > this.options.retries) return;
		this.emit({
			type: "retry",
			watchdogId,
			attempt,
			maxAttempts: this.options.retries + 1,
			error,
		});
	}
}

/** Soma cobertura declarada de vários grupos (`undefined` quando nenhum mediu). */
function sumCoverage(
	items: readonly (CheckCoverage | undefined)[],
): CheckCoverage | undefined {
	const measured = items.filter((item): item is CheckCoverage => item !== undefined);
	if (measured.length === 0) return undefined;
	const total = {
		expected: 0,
		verified: 0,
		missing: 0,
		notApplicable: 0,
		gaps: 0,
	};
	for (const item of measured) {
		total.expected += item.expected;
		total.verified += item.verified;
		total.missing += item.missing;
		total.notApplicable += item.notApplicable;
		total.gaps += item.gaps;
	}
	return total;
}

/**
 * Agrega os grupos do `general` (e a reconciliação) num resultado só.
 *
 * O runner trata cada grupo como um watchdog independente para ter checklist e
 * retry de cobertura próprios; aqui os números voltam a ser do `general`, que é
 * o que o manifesto, o resumo e o A/B enxergam.
 */
export function mergeChunkResults(
	watchdogId: string,
	results: readonly HuntWatchdogResult[],
): HuntWatchdogResult {
	const sum = (pick: (item: HuntWatchdogResult) => number | undefined): number =>
		results.reduce((total, item) => total + (pick(item) ?? 0), 0);
	const failed = results.find((item) => item.status === "failed");
	const coverage = results.reduce(
		(total, item) => ({
			total: total.total + (item.coverage?.total ?? 0),
			reviewed: total.reviewed + (item.coverage?.reviewed ?? 0),
			skipped: total.skipped + (item.coverage?.skipped ?? 0),
			undeclared: total.undeclared + (item.coverage?.undeclared ?? 0),
			outOfScope: total.outOfScope + (item.coverage?.outOfScope ?? 0),
		}),
		{ total: 0, reviewed: 0, skipped: 0, undeclared: 0, outOfScope: 0 },
	);
	const usage = results.reduce<MakiUsage>(
		(total, item) => ({
			inputTokens: (total.inputTokens ?? 0) + (item.usage?.inputTokens ?? 0),
			outputTokens: (total.outputTokens ?? 0) + (item.usage?.outputTokens ?? 0),
			totalTokens: (total.totalTokens ?? 0) + (item.usage?.totalTokens ?? 0),
			cacheReadInputTokens:
				(total.cacheReadInputTokens ?? 0) +
				(item.usage?.cacheReadInputTokens ?? 0),
		}),
		{},
	);
	const checklists = results.flatMap((item) =>
		item.checklist ? [item.checklist] : [],
	);
	const checklist =
		checklists.length === 0
			? undefined
			: {
					status: checklists.some((item) => item.status === "failed")
						? ("failed" as const)
						: ("done" as const),
					missing: sum((item) => item.checklist?.missing),
					missingRules: sum((item) => item.checklist?.missingRules),
					undeclared: sum((item) => item.checklist?.undeclared),
					costUsd: sum((item) => item.checklist?.costUsd),
					numTurns: sum((item) => item.checklist?.numTurns),
					findingsAdded: sum((item) => item.checklist?.findingsAdded),
				};
	const opinions = results.flatMap((item) =>
		item.secondOpinion ? [item.secondOpinion] : [],
	);
	const opinionError = opinions.find((item) => item.error)?.error;
	const secondOpinion: HuntWatchdogResult["secondOpinion"] =
		opinions.length === 0
			? undefined
			: {
					status: opinions.some((item) => item.status === "failed")
						? "failed"
						: "done",
					findings: sum((item) => item.secondOpinion?.findings),
					costUsd: sum((item) => item.secondOpinion?.costUsd),
					numTurns: sum((item) => item.secondOpinion?.numTurns),
					...(opinionError ? { error: opinionError } : {}),
				};
	const continued = results.some((item) => item.continuation);
	const business = results.reduce<HuntWatchdogResult["business"]>(
		(found, item) => item.business ?? found,
		undefined,
	);
	return {
		watchdogId,
		status: failed ? "failed" : "done",
		findings: sum((item) => item.findings),
		reviewedFiles: sum((item) => item.reviewedFiles),
		attempts: sum((item) => item.attempts),
		durationMs: sum((item) => item.durationMs),
		sessionId: results[results.length - 1]?.sessionId,
		numTurns: sum((item) => item.numTurns),
		costUsd: sum((item) => item.costUsd),
		usage,
		error: failed?.error,
		checks: sumCoverage(results.map((item) => item.checks)),
		rules: sumCoverage(results.map((item) => item.rules)),
		checklist,
		secondOpinion,
		continuation: continued
			? {
					rounds: sum((item) => item.continuation?.rounds),
					recovered: sum((item) => item.continuation?.recovered),
					pending: sum((item) => item.continuation?.pending),
					costUsd: sum((item) => item.continuation?.costUsd),
				}
			: undefined,
		coverage:
			coverage.total > 0
				? {
						...coverage,
						...(skippedIsFragile(coverage.skipped, coverage.total)
							? { skippedOverCap: true }
							: {}),
					}
				: undefined,
		business,
		...(results.some((item) => item.budgetExceeded) ? { budgetExceeded: true } : {}),
	};
}

/** Resultado de uma passada do brief (com retries internos). */ type PassOutcome =
	| {
			ok: true;
			report: WatchdogReport;
			checks: ReviewCheck[];
			ruleChecks: RuleCheck[];
			lensAnswers: LensAnswer[];
			reviewerBusiness?: BusinessSummary;
			attempts: number;
			metrics: MakiRunMetrics;
	  }
	| { ok: false; error: string; attempts: number; metrics: MakiRunMetrics };

/** Modelo de intenção que o `general` devolve no JSON (se válido). */
function reviewerBusinessOf(raw: unknown, headSha?: string): BusinessSummary | undefined {
	if (typeof raw !== "object" || raw === null) return undefined;
	const summary = (raw as Record<string, unknown>).businessSummary;
	if (typeof summary !== "object" || summary === null) return undefined;
	return (
		parseBusinessSummary(
			{
				...(summary as Record<string, unknown>),
				source: "reviewer",
				...(headSha ? { headSha } : {}),
			},
			"reviewer",
			headSha,
		) ?? undefined
	);
}

/** Une as duas passadas: achados por chave, cobertura declarada por união. */
function mergeReport(first: WatchdogReport, second: WatchdogReport): WatchdogReport {
	const findings = mergeFindings(first.findings, second.findings);
	return {
		watchdogId: first.watchdogId,
		reviewedFiles: [...new Set([...first.reviewedFiles, ...second.reviewedFiles])],
		skipped: [...new Set([...first.skipped, ...second.skipped])],
		findings,
	};
}

/** Arquivos do brief que a interrupção deixou sem análise. */
function interruptedFiles(brief: string, report: WatchdogReport): string[] {
	const coverage = coverageOf(brief, report);
	const cut = coverage.skippedFiles
		.filter((entry) => INTERRUPTED_REASON.test(reasonOf(entry)))
		.map(declaredFilePath)
		.filter((file): file is string => file !== null);
	// A revisão entre grupos não tem arquivos próprios: vale o que ela disse que faltou.
	if (coverage.total === 0) {
		return [
			...new Set(
				report.skipped
					.filter((entry) => INTERRUPTED_REASON.test(reasonOf(entry)))
					.map(declaredFilePath)
					.filter((file): file is string => file !== null),
			),
		];
	}
	const left = new Set([...coverage.undeclaredFiles, ...cut]);
	// Na ordem do brief: o mais importante primeiro.
	return [...new Set([...briefDomainFiles(brief), ...briefSkimFiles(brief)])].filter(
		(file) => left.has(file),
	);
}

/** Texto do `skipped` sem o caminho (que pode conter uma das palavras do motivo). */
function reasonOf(entry: string): string {
	return entry.replace(/\\/g, "/").replace(declaredFilePath(entry) ?? "", "");
}

/** Une a retomada: vale a declaração nova dos arquivos que foram cobrados. */
function continueReport(
	report: WatchdogReport,
	next: WatchdogReport,
	asked: readonly string[],
): WatchdogReport {
	const redone = new Set(asked);
	const isRedone = (entry: string): boolean =>
		redone.has(declaredFilePath(entry) ?? "");
	return mergeReport(
		{ ...report, skipped: report.skipped.filter((entry) => !isRedone(entry)) },
		next,
	);
}

/** `true` para o `general` e para os seus grupos (`general.1`, `general.2`…). */
export function isFlowReviewer(watchdogId: string): boolean {
	return (
		watchdogId === GENERAL_WATCHDOG_ID ||
		watchdogId.startsWith(`${GENERAL_WATCHDOG_ID}.`)
	);
}

/** Cobertura declarada dos arquivos do domínio do brief. */
function coverageOf(
	brief: string,
	report: WatchdogReport,
): {
	total: number;
	reviewed: number;
	skipped: number;
	/** Entradas de `skipped` no escopo, com motivo (para reconsideração). */
	skippedFiles: string[];
	undeclared: number;
	undeclaredFiles: string[];
	outOfScope: number;
	/** Declarados como revisados mas fora do escopo do brief (não contam). */
	phantomFiles: string[];
	skippedOverCap: boolean;
} {
	const domain = new Set([...briefDomainFiles(brief), ...briefSkimFiles(brief)]);
	const outOfScope = briefOverflowFiles(brief).length;
	if (domain.size === 0) {
		return {
			total: 0,
			reviewed: 0,
			skipped: 0,
			skippedFiles: [],
			undeclared: 0,
			undeclaredFiles: [],
			outOfScope,
			phantomFiles: [],
			skippedOverCap: false,
		};
	}
	const declared = [...new Set(report.reviewedFiles.map(normalizePath))];
	const reviewed = new Set(declared.filter((file) => domain.has(file)));
	// O watchdog lê config, docs e vizinhos por conta própria e às vezes os
	// lista como revisados; contar isso inflava a cobertura (42 para 36 arquivos)
	// e escondia lacuna real do escopo.
	const phantomFiles = declared.filter((file) => !domain.has(file));
	// Entradas com motivo (`arquivo (budget)`) — a lista vai para a passada de
	// reconsideração quando o `skipped` passa do teto. Arquivo revisado na
	// passada seguinte deixa de contar como pulado (o relatório é unido).
	const skippedFiles = report.skipped.filter((entry) => {
		const file = declaredFilePath(entry);
		return file !== null && domain.has(file) && !reviewed.has(file);
	});
	const skipped = new Set(
		skippedFiles
			.map(declaredFilePath)
			.filter((file): file is string => file !== null),
	);
	const undeclaredFiles = [...domain].filter(
		(file) => !reviewed.has(file) && !skipped.has(file),
	);
	return {
		total: domain.size,
		reviewed: reviewed.size,
		skipped: skipped.size,
		skippedFiles,
		undeclared: undeclaredFiles.length,
		undeclaredFiles,
		outOfScope,
		phantomFiles,
		// Aviso (não gate): `skipped` alto deixa a cobertura desigual, mas não
		// impede fechar a revisão.
		skippedOverCap: skippedIsFragile(skipped.size, domain.size),
	};
}

/**
 * Resolver de `at` contra o disco (cache por arquivo).
 *
 * O checklist é autoavaliado pelo modelo; sem checar o `at`, um `ok` inventado
 * conta como cobertura. Aqui só vale se o arquivo existe na raiz da review e a
 * linha cabe dentro dele. Caminho fora da raiz (`..`) nunca resolve.
 */
function makeAtResolver(root: string): AtResolver {
	const cache = new Map<string, number | null>();
	const lineCount = (file: string): number | null => {
		const cached = cache.get(file);
		if (cached !== undefined) return cached;
		let total: number | null = null;
		if (!file.split("/").includes("..")) {
			try {
				const content = readFileSync(join(root, file), "utf8");
				total = content.split("\n").length;
			} catch {
				total = null;
			}
		}
		cache.set(file, total);
		return total;
	};
	return (file, line) => {
		const total = lineCount(file);
		if (total === null) return false;
		return line === undefined || (line >= 1 && line <= total);
	};
}

/** Modelo de intenção mais rico entre duas passadas. */
function richerBusiness(
	first: BusinessSummary | undefined,
	second: BusinessSummary | undefined,
): BusinessSummary | undefined {
	if (!second) return first;
	if (!first) return second;
	return businessScore(second) > businessScore(first) ? second : first;
}

/** Soma métricas de várias tentativas no acumulado. */
function mergeMetrics(target: MakiRunMetrics, source: MakiRunMetrics): void {
	target.durationMs += source.durationMs;
	target.sessionId = source.sessionId ?? target.sessionId;
	if (source.numTurns !== undefined) {
		target.numTurns = (target.numTurns ?? 0) + source.numTurns;
	}
	if (source.costUsd !== undefined) {
		target.costUsd = (target.costUsd ?? 0) + source.costUsd;
	}
	if (source.maxTurns !== undefined) target.maxTurns = source.maxTurns;
	if (source.budgetExceeded) target.budgetExceeded = true;
	if (source.usage) {
		target.usage = {
			inputTokens:
				(target.usage?.inputTokens ?? 0) + (source.usage.inputTokens ?? 0),
			outputTokens:
				(target.usage?.outputTokens ?? 0) + (source.usage.outputTokens ?? 0),
			totalTokens:
				(target.usage?.totalTokens ?? 0) + (source.usage.totalTokens ?? 0),
			cacheReadInputTokens:
				(target.usage?.cacheReadInputTokens ?? 0) +
				(source.usage.cacheReadInputTokens ?? 0),
		};
	}
}

/** Resultado de falha de um watchdog. */
function failedResult(
	watchdogId: string,
	error: string,
	attempts: number,
	metrics: MakiRunMetrics,
): HuntWatchdogResult {
	return {
		watchdogId,
		status: "failed",
		findings: 0,
		reviewedFiles: 0,
		attempts,
		durationMs: metrics.durationMs,
		sessionId: metrics.sessionId,
		numTurns: metrics.numTurns,
		costUsd: metrics.costUsd,
		usage: metrics.usage,
		...(metrics.budgetExceeded ? { budgetExceeded: true } : {}),
		error,
	};
}

/** Agrega os resultados por watchdog. */
function totalsOf(watchdogs: readonly HuntWatchdogResult[]): HuntTotals {
	const totals: HuntTotals = {
		watchdogs: watchdogs.length,
		done: 0,
		failed: 0,
		findings: 0,
		reviewedFiles: 0,
		findingsPer10Reviewed: 0,
		costUsd: 0,
		inputTokens: 0,
		outputTokens: 0,
		totalTokens: 0,
		budgetExceeded: 0,
	};
	for (const watchdog of watchdogs) {
		if (watchdog.status === "done") totals.done++;
		else totals.failed++;
		totals.findings += watchdog.findings;
		totals.reviewedFiles += watchdog.reviewedFiles;
		totals.costUsd += watchdog.costUsd ?? 0;
		totals.inputTokens += watchdog.usage?.inputTokens ?? 0;
		totals.outputTokens += watchdog.usage?.outputTokens ?? 0;
		totals.totalTokens += watchdog.usage?.totalTokens ?? 0;
		if (watchdog.budgetExceeded) totals.budgetExceeded++;
	}
	totals.costUsd = Number(totals.costUsd.toFixed(6));
	// O maki reporta entrada/saída e deixa `totalTokens` vazio: sem a soma o
	// `compare` mostrava `Tokens 0 | 0` com 374k de entrada na mesma run.
	if (totals.totalTokens === 0) {
		totals.totalTokens = totals.inputTokens + totals.outputTokens;
	}
	totals.findingsPer10Reviewed =
		totals.reviewedFiles > 0
			? Number(((totals.findings / totals.reviewedFiles) * 10).toFixed(2))
			: 0;
	return totals;
}
