/**
 * Pipeline do finalize (Passo 2): findings → dedupe → estado de triagem →
 * resumo final (`review-resume.md`).
 *
 * O contexto da run entra no construtor; sem estado ambiente.
 */

import {
	adjudicateReports,
	adjudicationCoercions,
	adjudicationMessage,
	evidenceCoercions,
	evidenceWarningMessage,
	propagationMessage,
	speculativeActions,
	speculativeMessage,
} from "../adjudication";
import { preparationCostUsd } from "../ai/pricing";
import { GENERAL_WATCHDOG_ID } from "../builtins";
import { summarizeBusiness } from "../business-summary";
import type { HoundsmanConfig } from "../config";
import { allowedSkipped, skippedIsFragile } from "../defaults";
import { declaredFilePath, occurrenceKey } from "../finding-identity";
import { buildStateFromFindings, type FindingsStateFile } from "../findings-state";
import { syncResolvedThreads } from "../github-review";
import { costCapNote, costSummary } from "../hunt/cost-cap";
import type { JevCandidatesFile } from "../jev";
import {
	displayPath,
	OUTPUT_FORMAT_PATH,
	REVIEW_RESUME_FILE,
	VERIFICATION_FILE,
} from "../paths";
import { ProjectConfig } from "../project-config";
import {
	type ManifestAi,
	type ManifestAst,
	type ManifestBusiness,
	type ManifestDropped,
	type ManifestIngest,
	ManifestWriter,
} from "../renderers/manifest-writer";
import { type ResumeDomain, renderReviewResume } from "../renderers/resume-renderer";
import {
	dedupeFindings,
	dedupeFindingsWithStats,
	type MergedFinding,
	nearbyDuplicateGroups,
	type WatchdogReport,
} from "../report-builder";
import { attributeEmergentRules } from "../rule-attribution";
import { buildRunRecord, type LedgerDropped, runFindingsOf } from "../run-ledger";
import { writeRunStatus } from "../run-status";
import { systemClock } from "../services/clock";
import { anchorReports, severityAnchoringMessages } from "../severity";
import type { Rule } from "../types";
import { isUnproven } from "../verdicts";
import {
	applyVerification,
	verificationIndex,
	verificationKey,
	verificationMessage,
} from "../verification";
import { findWatchdog } from "../watchdog-registry";
import { carryOverAnchored } from "./anchored-carryover";
import { mergeCarryover } from "./carryover";
import type { ReviewContext } from "./review-context";
import type { ReviewOptions } from "./review-options";
import type { RunClassification } from "./review-scope";
import { RunArtifacts } from "./run-artifacts";
import { shortSha } from "./run-format";

/** Aviso no topo do resumo quando a revisão foi incremental (senão vazio). */
function incrementalNote(classification: RunClassification): string {
	if (classification.mode !== "incremental" || !classification.reviewedFrom) return "";
	const carried = classification.carryover?.length ?? 0;
	return (
		`> **Revisão incremental** — desde \`${shortSha(classification.reviewedFrom)}\`; ` +
		`${Object.keys(classification.files).length} arquivo(s) alterado(s), ` +
		`${carried} finding(s) carregado(s) do review anterior.\n\n`
	);
}

/**
 * Cobertura efetiva de um watchdog: só conta arquivos que estavam no escopo.
 *
 * `reviewedFiles` é auto-declarado pelo subagente e costuma incluir chamadores e
 * arquivos de outros domínios; sem o recorte, a tabela mostrava "25/13" e
 * escondia o que realmente ficou de fora.
 */
export function coverageOf(
	reviewedFiles: readonly string[],
	expectedFiles: readonly string[],
): { reviewed: number; expected: number } {
	const expected = new Set(expectedFiles);
	const reviewed = new Set(reviewedFiles.filter((file) => expected.has(file)));
	return { reviewed: reviewed.size, expected: expected.size };
}

/** Arquivos do escopo que não foram revisados nem declarados em `skipped`. */
export function unaccountedFiles(
	reviewedFiles: readonly string[],
	skippedFiles: readonly string[],
	expectedFiles: readonly string[],
): string[] {
	// `skipped` pode carregar o motivo (`arquivo (budget)`); a cobertura compara
	// caminhos, nunca a entrada literal.
	const skippedPaths = skippedFiles
		.map(declaredFilePath)
		.filter((file): file is string => file !== null);
	const accounted = new Set([...reviewedFiles, ...skippedPaths]);
	return expectedFiles.filter((file) => !accounted.has(file));
}

/** Arquivos do escopo declarados em `skipped` (e não revisados). */
export function skippedInScope(
	reviewedFiles: readonly string[],
	skippedFiles: readonly string[],
	expectedFiles: readonly string[],
): number {
	const reviewed = new Set(reviewedFiles);
	const expected = new Set(expectedFiles);
	return new Set(
		skippedFiles
			.map(declaredFilePath)
			.filter((file): file is string => file !== null)
			.filter((file) => expected.has(file) && !reviewed.has(file)),
	).size;
}

/** Arquivos exigidos na cobertura de um recorte (tier com patch + índice). */
function expectedFilesOf(selection: { files: string[]; skim?: string[] }): string[] {
	return [...selection.files, ...(selection.skim ?? [])];
}

/** Unidade de cobertura: um watchdog ou um grupo (`general.N`) do `general`. */

/** Unidade de cobertura: um watchdog ou um grupo (`general.N`) do `general`. */
export type CoverageUnit = {
	id: string;
	name: string;
	expected: string[];
	report: WatchdogReport;
};

/**
 * Une os relatórios dos grupos do `general` num único relatório do watchdog.
 *
 * Cada grupo grava o seu `findings/general.N.json`; a partir daqui o motor vê um
 * `general` só (dedupe, severidade, custódia e cobertura são únicos).
 */
export function mergeChunkReports(
	reports: readonly WatchdogReport[],
	parentOf: ReadonlyMap<string, string>,
): WatchdogReport[] {
	if (parentOf.size === 0) return [...reports];
	const byParent = new Map<string, WatchdogReport>();
	const order: string[] = [];
	for (const report of reports) {
		const parent = parentOf.get(report.watchdogId) ?? report.watchdogId;
		const current = byParent.get(parent);
		if (!current) {
			byParent.set(parent, {
				watchdogId: parent,
				reviewedFiles: [...report.reviewedFiles],
				skipped: [...report.skipped],
				findings: [...report.findings],
			});
			order.push(parent);
			continue;
		}
		current.reviewedFiles.push(...report.reviewedFiles);
		current.skipped.push(...report.skipped);
		current.findings.push(...report.findings);
	}
	return order.map((id) => byParent.get(id) as WatchdogReport);
}

/**
 * Cobertura por domínio (achados × arquivos revisados/esperados) para a tabela
 * do resumo final. Não grava relatório por domínio: os achados vivem na triagem
 * (`findings`), que já é filtrável por watchdog na UI.
 */
export function summarizeDomains(
	reports: readonly WatchdogReport[],
	classification: RunClassification,
	nameOf: (id: string) => string,
	selections: ReadonlyMap<
		string,
		{ files: string[]; skim?: string[]; overflow: number }
	> = new Map(),
): ResumeDomain[] {
	return reports
		.map((report) => {
			// A expectativa é o recorte que o brief realmente pediu — não a lista
			// inteira do domínio. Sem isso, o resume contava 36 e o hunt 16.
			const selection = selections.get(report.watchdogId);
			const expected = selection
				? expectedFilesOf(selection)
				: (classification.watchdogs[report.watchdogId] ?? []);
			const coverage = coverageOf(report.reviewedFiles, expected);
			const skippedFiles = skippedInScope(
				report.reviewedFiles,
				report.skipped,
				expected,
			);
			return {
				id: report.watchdogId,
				name: nameOf(report.watchdogId),
				findings: dedupeFindings([report]).length,
				reviewedFiles: coverage.reviewed,
				expectedFiles: coverage.expected,
				skippedFiles,
				// Sinal (não bloqueio): `skipped` acima do teto aparece com ⚠️.
				skippedOverCap: skippedIsFragile(skippedFiles, coverage.expected),
				outOfScopeFiles: selection?.overflow ?? 0,
				phantomFiles: phantomFiles(report.reviewedFiles, expected).length,
				undeclaredFiles: unaccountedFiles(
					report.reviewedFiles,
					report.skipped,
					expected,
				).length,
			};
		})
		.sort((a, b) => b.findings - a.findings || a.name.localeCompare(b.name));
}

/** Arquivos declarados como revisados mas fora do escopo do brief. */
export function phantomFiles(
	reviewedFiles: readonly string[],
	expectedFiles: readonly string[],
): string[] {
	const expected = new Set(expectedFiles);
	return [...new Set(reviewedFiles)].filter((file) => !expected.has(file));
}

/** Achados por motivo de descarte (fecha `bruto = persistido + descartes`). */
function countDropped(
	dropped: readonly ManifestDropped[],
): { reason: string; count: number }[] {
	const counts = new Map<string, number>();
	for (const item of dropped)
		counts.set(item.reason, (counts.get(item.reason) ?? 0) + 1);
	return [...counts.entries()].map(([reason, count]) => ({ reason, count }));
}

export type FinalizeResult = {
	reportPath: string;
	blockers: number;
	attention: number;
	messages: string[];
};

/**
 * Passo 2 — consolida os findings no resumo final (`review-resume.md`).
 * Lança se houver findings pendentes (o CLI decide o exit code).
 */
export class FinalizePipeline {
	private readonly artifacts: RunArtifacts;

	constructor(
		private readonly ctx: ReviewContext,
		private readonly config: HoundsmanConfig,
		private readonly opts: ReviewOptions,
	) {
		this.artifacts = new RunArtifacts(ctx.storage, ctx.review, ctx.work);
	}

	run(): FinalizeResult {
		const { ctx, config, opts } = this;
		const branch = ctx.review.branch;
		// `--finalize` só consolida um ciclo preparado (status `reviewing`). Sem esta
		// guarda, um prepare no-op seguido de `--finalize` reescreveria o resumo
		// anterior com a classificação antiga (perdendo a cobertura por domínio).
		// O `ctx.review` é um snapshot: relê o status atual do storage.
		const status = ctx.storage.getReview(ctx.review.id)?.status ?? null;
		if (status !== "reviewing") {
			const state = ctx.storage.readFindings(ctx.review.id);
			const present = Object.values(state?.findings ?? {}).filter(
				(finding) => finding.present && !isUnproven(finding),
			);
			return {
				reportPath: ctx.storage.location(ctx.review.id),
				blockers: present.filter((f) => f.severity === "blocking").length,
				attention: present.filter((f) => f.severity === "attention").length,
				messages: [
					`Nada a finalizar: nenhum ciclo de revisão pendente (status: ${status ?? "sem status"}).`,
					"Se nada mudou desde a última revisão, o resumo anterior foi mantido (leia com `houndsman resume`); use `--full` para re-revisar.",
				],
			};
		}

		const classification = this.artifacts.classification();
		const activeIds = Object.keys(classification.watchdogs);
		// Mesmo arquivo é lido em adjudicação, dedupe e estado; um cache evita
		// repetir o I/O por finding.
		const readFile = ctx.files.cachedReader();

		const messages: string[] = [];
		// Grupos do `general`: cada um tem relatório próprio (`general.N`). A
		// leitura/ingestão enxerga todos e o merge devolve um `general` só.
		const manifestWatchdogs = this.artifacts.manifestWatchdogs();
		const chunkParent = new Map<string, string>();
		for (const watchdog of manifestWatchdogs) {
			for (const chunk of watchdog.chunks) chunkParent.set(chunk.id, watchdog.id);
		}
		const reportIds = [...activeIds, ...chunkParent.keys()];
		const ingested = ctx.work.readFindings(reportIds);
		const mergedReports = mergeChunkReports(ingested.reports, chunkParent);
		const { pending, warnings } = ingested;
		messages.push(...warnings);
		// Auditoria: o relatório bruto de cada watchdog fica no storage antes de
		// qualquer descarte/dedupe (o staging é limpo no final do ciclo).
		for (const id of reportIds) {
			const raw = ctx.work.readFindingRaw(id);
			if (raw === null) continue;
			ctx.storage.writeArtifact(ctx.review.id, {
				name: `findings/${id}.json`,
				kind: "finding-report",
				content: raw.endsWith("\n") ? raw : `${raw}\n`,
			});
		}
		// Adjudicação: antes do dedupe, descarta o achado que não se sustenta no
		// escopo do diff ou no conteúdo atual do arquivo. O motivo vai para o
		// manifesto (`ingestion.coerced`) — o descarte é auditável.
		const project = new ProjectConfig(config);
		// Verificação independente (quando o harness a executou): uma confirmação com
		// prova vence as heurísticas de texto/escopo da adjudicação.
		const verification = ctx.work.readVerification();
		const verdicts = verificationIndex(verification);
		if (verification) {
			ctx.storage.writeArtifact(ctx.review.id, {
				name: VERIFICATION_FILE,
				kind: "verification",
				content: `${JSON.stringify(verification, null, 2)}\n`,
			});
		} else {
			ctx.storage.deleteArtifact(ctx.review.id, VERIFICATION_FILE);
		}
		const adjudicated = adjudicateReports(mergedReports, {
			scope: classification.changedScope ?? {},
			deleted: classification.deleted,
			readFile,
			readBase: ctx.git.baseReader(opts.base, opts.head),
			checkScope: project.adjudicationScope,
			checkEvidence: project.adjudicationEvidence,
			factsFor: (watchdogId) => {
				const baseId = watchdogId.startsWith(`${GENERAL_WATCHDOG_ID}.`)
					? GENERAL_WATCHDOG_ID
					: watchdogId;
				return findWatchdog(config, baseId)?.facts ?? [];
			},
			isConfirmed: (finding) =>
				verdicts.get(verificationKey(finding))?.verdict === "confirmado",
		});
		const adjudication = adjudicationMessage(adjudicated);
		if (adjudication) messages.push(adjudication);
		const verified = applyVerification(adjudicated.reports, verification);
		const verifiedNote = verificationMessage(verification, verified.removed);
		if (verifiedNote) messages.push(verifiedNote);
		if (verification?.totals.halted) {
			messages.push(
				`⚠️ Verificação interrompida: ${verification.totals.halted} Os achados sem análise seguem na triagem.`,
			);
		} else if (verification && verification.totals.failedGroups > 0) {
			messages.push(
				`Verificação incompleta: ${verification.totals.failedGroups} sessão(ões) sem resposta — na falta de um voto, o achado segue na triagem.`,
			);
		}
		const huntReport = this.huntReport();
		const costNote = costCapNote(huntReport);
		if (costNote) messages.push(costNote);
		const cost = costSummary(huntReport, this.preparationCost());
		messages.push(`Custo: ${cost}.`);
		const evidenceNote = evidenceWarningMessage(adjudicated);
		if (evidenceNote) messages.push(evidenceNote);
		const propagation = propagationMessage(adjudicated.propagations);
		if (propagation) messages.push(propagation);
		const speculative = speculativeMessage(speculativeActions(verified.reports));
		if (speculative) messages.push(speculative);
		// Atribuição de regra: achado emergente que descreve uma regra declarada
		// herda `ruleId` (e, com ele, a severidade do catálogo). Sem isso o mesmo
		// defeito sai attention numa run e blocking na seguinte.
		const attribution = attributeEmergentRules(verified.reports, config);
		if (attribution.attributed.length > 0) {
			messages.push(
				`Atribuição: ${attribution.attributed.length} achado(s) emergente(s) herdaram a regra declarada.`,
			);
		}
		const coerced = [
			...ingested.coerced,
			...adjudicationCoercions(adjudicated.rejected),
			...evidenceCoercions(adjudicated.unverified),
			...attribution.attributed.map((item) => ({
				file: item.file,
				field: "ruleId",
				reason: `herdou a regra ${item.ruleId}`,
			})),
		];
		if (ingested.coerced.length > 0) {
			messages.push(
				`Ingestão: ${ingested.coerced.length} ajuste(s)/descarte(s) em findings (detalhe em manifest.json).`,
			);
		}
		// Severidade é derivada (regra declarada ou classe de impacto), nunca a escolhida
		// pelo watchdog: o mesmo código não pode sair `blocking` numa run e `attention`
		// na seguinte. Divergências são corrigidas aqui e reportadas abaixo.
		const anchored = anchorReports(attribution.reports, this.declaredRules());
		messages.push(...severityAnchoringMessages(anchored));
		for (const unknown of anchored.unknownRuleIds) {
			coerced.push({
				file: unknown.file,
				field: "ruleId",
				reason: `regra inexistente na config (${unknown.ruleId}, basis ${unknown.basis}) removida`,
			});
		}
		const reports = anchored.reports;
		const jev = this.artifacts.candidates(config);
		const extras = this.artifacts.manifestExtras();
		const business = this.artifacts.persistBusiness(classification.headSha);
		const manifestBusiness: ManifestBusiness | undefined = business
			? { source: business.source, ...summarizeBusiness(business) }
			: extras.business;
		const nameOf = (id: string): string => findWatchdog(config, id)?.name ?? id;
		// A expectativa de cobertura é o recorte gravado no manifesto do prepare
		// (o mesmo que o subagente recebeu), não a lista inteira do domínio.
		const selections = new Map(
			manifestWatchdogs.map((watchdog) => [
				watchdog.id,
				{
					files: watchdog.files,
					skim: watchdog.skim,
					overflow: watchdog.overflow,
				},
			]),
		);
		const coverageDomains = summarizeDomains(
			reports,
			classification,
			nameOf,
			selections,
		);

		if (pending.length > 0) {
			throw new Error(
				`Faltam ${pending.length}/${activeIds.length} findings: ${pending.join(", ")}.\n` +
					`Cada watchdog deve gravar ${displayPath(ctx.work.findingsDir)}/<id>.json (schema ${OUTPUT_FORMAT_PATH}).`,
			);
		}

		const now = systemClock();
		// Findings re-reportados neste ciclo + carry-over (arquivos inalterados).
		// O dedupe recebe o leitor: a camada por âncora precisa do conteúdo para
		// reconhecer dois achados emergentes apontando o mesmo trecho.
		const deduped = dedupeFindingsWithStats(reports, { readFile });
		// Achado que continua no código não desaparece só porque o watchdog não o
		// re-reportou: enquanto a âncora existir, ele volta para a triagem. Sem
		// isso, re-executar a mesma variante "resolvia" 70% dos achados sem que
		// ninguém tivesse corrigido nada.
		const carried = carryOverAnchored(
			ctx.storage.readFindings(ctx.review.id),
			readFile,
			{
				deleted: new Set(classification.deleted ?? []),
				headSha: classification.headSha,
			},
		);
		// O verificador acabou de derrubar este achado: o ciclo anterior não pode
		// trazê-lo de volta. Decisão humana já registrada continua valendo.
		const refuted = new Set(
			verified.removed
				.filter((item) => item.reason !== "mesma-causa")
				.map((item) => occurrenceKey(item.finding)),
		);
		const previousDecisions = ctx.storage.readFindings(ctx.review.id)?.findings ?? {};
		const revived = carried.filter(
			(finding) =>
				!refuted.has(occurrenceKey(finding)) ||
				(finding.id !== undefined &&
					(previousDecisions[finding.id]?.decision ?? "pending") !== "pending"),
		);
		const merged = mergeCarryover(deduped.findings, [
			...(classification.carryover ?? []),
			...revived,
		]);
		if (revived.length > 0) {
			messages.push(
				`Preservados: ${revived.length} achado(s) do ciclo anterior com o trecho ancorado ainda presente (não re-reportados nesta passada).`,
			);
		}
		const emitted = reports.reduce((sum, report) => sum + report.findings.length, 0);
		const collapsed = emitted - deduped.findings.length;
		if (collapsed > 0) {
			messages.push(
				`Dedupe: ${emitted} achado(s) emitido(s) → ${deduped.findings.length} único(s) ` +
					`(${deduped.stats.collapsedByRule} por regra+arquivo, ` +
					`${deduped.stats.collapsedByAnchor} por trecho, ` +
					`${deduped.stats.collapsedByCause} por causa).`,
			);
		}
		// Paráfrases entre watchdogs NÃO são mescladas automaticamente: o mesmo
		// trecho pode abrigar assuntos distintos. O aviso evita que o revisor
		// trate como achados independentes o que é um defeito só.
		for (const group of nearbyDuplicateGroups(deduped.findings)) {
			const lines = group
				.map((finding) => finding.line)
				.filter((line): line is number => typeof line === "number");
			const span =
				lines.length > 0 ? `:${Math.min(...lines)}-${Math.max(...lines)}` : "";
			const watchdogs = [...new Set(group.flatMap((finding) => finding.watchdogs))];
			messages.push(
				`Possíveis duplicatas: ${group.length} achados em ${group[0].file}${span} ` +
					`(${watchdogs.join(", ")}) com descrições sobrepostas — confira se são o mesmo defeito.`,
			);
		}
		if (classification.mode === "incremental") {
			messages.push(
				`Carry-over: ${classification.carryover?.length ?? 0} finding(s) preservado(s) de ${shortSha(classification.reviewedFrom ?? "")}.`,
			);
		}

		// Estado de triagem: preserva o que já existia (casando por fingerprint) e
		// anexa o `id` de cada finding aos itens do relatório. A linha é cache —
		// recalculada por `houndsman findings sync` após edições. O commit revisado
		// (`reviewed.headSha`) habilita o review incremental e o diff focado do verify.
		const state = buildStateFromFindings(merged, {
			branch,
			readFile,
			previous: ctx.storage.readFindings(ctx.review.id),
			reviewedPaths: new Set([
				...reports.flatMap((report) => report.reviewedFiles),
				// Arquivo deletado: o achado deixou de existir junto com ele.
				...classification.deleted,
			]),
			now,
			headSha: classification.headSha,
			reviewed: classification.headSha
				? { headSha: classification.headSha, at: now }
				: undefined,
		});

		// Findings corrigidos entre revisões (ausentes + done) têm a conversa do PR
		// resolvida automaticamente; as já resolvidas no GitHub são puladas. Só
		// toca o `gh` quando há vínculo remoto pendente (fail-open).
		const threadIds = Object.values(state.findings)
			.filter(
				(finding) =>
					!finding.present &&
					finding.execState === "done" &&
					finding.github &&
					finding.github.kind !== "comment" &&
					!finding.github.resolvedAt,
			)
			.map((finding) => finding.id);
		if (threadIds.length > 0) {
			const sync = syncResolvedThreads({ state, ids: threadIds, now });
			if (!sync.available) {
				messages.push(`GitHub: threads não sincronizadas (${sync.reason}).`);
			} else if (sync.checked > 0) {
				const failures =
					sync.failed.length > 0 ? `, ${sync.failed.length} falha(s)` : "";
				messages.push(
					`GitHub: ${sync.resolved.length} thread(s) resolvida(s), ${sync.skipped.length} já resolvida(s)/pulada(s)${failures}.`,
				);
			}
		}

		ctx.storage.writeFindings(ctx.review.id, state);
		ctx.storage.updateReview(ctx.review.id, {
			base: opts.base,
			head: opts.head,
			headSha: classification.headSha,
		});

		// `ignore` continua na triagem (UI), mas não entra no veredito humano.
		const ignoredKeys = new Set(
			Object.values(state.findings)
				.filter((finding) => finding.decision === "ignore")
				.map((finding) => occurrenceKey(finding)),
		);
		const stateOf = (finding: MergedFinding) =>
			finding.id ? state.findings[finding.id] : undefined;
		const undiscarded = merged.filter(
			(finding) => stateOf(finding)?.decision !== "ignore",
		);
		// O que o verificador não provou: lista própria, fora do veredito.
		const waiting = (finding: MergedFinding) =>
			isUnproven(stateOf(finding) ?? finding);
		const unproven = undiscarded.filter(waiting);
		const reported = undiscarded.filter((finding) => !waiting(finding));
		const reportedReports = reports.map((report) => ({
			...report,
			findings: report.findings.filter(
				(finding) => !ignoredKeys.has(occurrenceKey(finding)),
			),
		}));

		this.artifacts.persistContext();
		const context = ctx.work.readContextSummary() ?? this.artifacts.contextSummary();
		const technical =
			this.artifacts.technicalSummary() ??
			this.artifacts.technicalFallback(classification);
		const domains = summarizeDomains(
			reportedReports,
			classification,
			nameOf,
			selections,
		);
		const rawFindings = mergedReports.reduce(
			(sum, report) => sum + report.findings.length,
			0,
		);
		const persistedFindings = Object.values(state.findings).filter(
			(finding) => finding.present,
		).length;
		// Funil auditável: todo bruto sai como persistido ou como descarte com
		// motivo. É o que fecha `bruto = persistido + dropped`.
		const dropped: ManifestDropped[] = [
			...ingested.coerced
				.filter((item) => item.field === "finding" || item.field === "skipped")
				.map((item) => ({
					watchdogId: "?",
					file: item.file,
					rule: "",
					reason: item.reason,
				})),
			...adjudicated.rejected.map((item) => ({
				watchdogId: item.watchdogId,
				file: item.file,
				rule: item.rule,
				line: item.line,
				reason: item.reason,
				detail: item.detail,
			})),
			...verified.removed.map((item) => ({
				watchdogId: item.watchdogId,
				file: item.finding.file,
				rule: item.finding.rule,
				line: item.finding.line,
				reason: item.reason,
				detail: item.detail,
				message: item.finding.message,
				severity: item.finding.severity,
				...(item.mergedInto ? { mergedInto: item.mergedInto } : {}),
			})),
			...(deduped.stats.merged ?? []).map((item) => ({
				watchdogId: item.watchdogId,
				file: item.file,
				rule: item.rule,
				reason: "dedupe",
				mergedInto: item.mergedInto,
			})),
		];
		this.writeManifest(
			classification,
			activeIds,
			pending,
			jev,
			extras.ast,
			extras.ai,
			manifestBusiness,
			{
				coerced,
				raw: rawFindings,
				persisted: persistedFindings,
				dropped,
				...(verification ? { verification: verification.totals } : {}),
				dedupe: deduped.stats,
				coverage: coverageDomains.map((domain) => ({
					watchdogId: domain.id,
					expected: domain.expectedFiles,
					reviewed: domain.reviewedFiles,
					skipped: domain.skippedFiles ?? 0,
					undeclared: domain.undeclaredFiles ?? 0,
					outOfScope: domain.outOfScopeFiles ?? 0,
					...(domain.skippedOverCap ? { overSkipped: true } : {}),
				})),
			},
		);
		// Resumo final — único artefato humano: negócio, técnico, cobertura e
		// conclusão. Os achados ficam na triagem (storage/UI), não duplicados aqui.
		ctx.storage.writeArtifact(ctx.review.id, {
			name: REVIEW_RESUME_FILE,
			kind: "resume",
			content: renderReviewResume({
				branch,
				date: now.slice(0, 10),
				note: incrementalNote(classification),
				context,
				business,
				classification,
				findings: reported,
				unproven,
				technical,
				domains,
				funnel: {
					raw: rawFindings,
					persisted: persistedFindings,
					dropped: countDropped(dropped),
				},
				removedByVerifier: verified.removed.map((item) => ({
					file: item.finding.file,
					line: item.finding.line,
					message: item.finding.message,
					reason: item.reason.replace("verificador:", ""),
					detail: item.detail,
				})),
				candidates: jev.available ? jev.candidates : undefined,
				cost,
				costNote: costNote ?? undefined,
			}),
		});

		messages.push(
			`Triagem: ${Object.keys(state.findings).length} finding(s) — \`houndsman findings list\`.`,
		);

		const blockers = reported.filter((f) => f.severity === "blocking").length;
		const attention = reported.filter((f) => f.severity === "attention").length;
		messages.push(
			`Resumo: ${REVIEW_RESUME_FILE} — ${blockers} bloqueante(s), ${attention} atenção.`,
		);
		if (unproven.length > 0) {
			messages.push(
				`A conferir: ${unproven.length} achado(s) não provados em lista separada, fora da contagem acima.`,
			);
		}
		messages.push("→ houndsman resume");

		// Gate de cobertura: "faltam" são arquivos do brief que o watchdog não
		// revisou nem declarou em `skipped` **com motivo**. Além disso, `skipped`
		// tem teto (20% do escopo): declarar "não olhei" em massa também é lacuna.
		// Persistimos triagem/resumo para auditoria, mas não marcamos a run como
		// `review_done`: o status continua `reviewing` para retomar e finalizar.
		const coverageUnits: CoverageUnit[] =
			selections.size > 0
				? [
						...mergedReports.map((report) => {
							const selection = selections.get(report.watchdogId);
							return {
								id: report.watchdogId,
								name: nameOf(report.watchdogId),
								expected: selection
									? expectedFilesOf(selection)
									: (classification.watchdogs[report.watchdogId] ?? []),
								report,
							};
						}),
						// Grupos do `general`: cobertura é cobrada por grupo, senão um
						// grupo pode pular tudo e se esconder na média do watchdog.
						...manifestWatchdogs.flatMap((watchdog) =>
							watchdog.chunks.flatMap((chunk) => {
								const report = ingested.reports.find(
									(item) => item.watchdogId === chunk.id,
								);
								if (!report) return [];
								return [
									{
										id: chunk.id,
										name: `${nameOf(watchdog.id)} (${chunk.id})`,
										expected: [...chunk.files, ...chunk.skim],
										report,
									},
								];
							}),
						),
					]
				: [];

		const missingUnits = coverageUnits
			.map((unit) => ({
				unit,
				files: unaccountedFiles(
					unit.report.reviewedFiles,
					unit.report.skipped,
					unit.expected,
				),
			}))
			.filter((item) => item.files.length > 0);
		if (missingUnits.length > 0) {
			const total = missingUnits.reduce((sum, item) => sum + item.files.length, 0);
			const detail = missingUnits
				.slice(0, 6)
				.map(
					(item) =>
						`${item.unit.name} (${item.unit.expected.length - item.files.length}/${item.unit.expected.length}, faltam ${item.files.length})`,
				)
				.join("; ");
			const samples = missingUnits
				.flatMap((item) =>
					item.files.slice(0, 3).map((file) => `${item.unit.id}:${file}`),
				)
				.slice(0, 9);
			const error =
				`Cobertura incompleta: ${total} arquivo(s) do brief sem revisão declarada — ${detail}. ` +
				`${samples.length > 0 ? `Exemplos: ${samples.join(", ")}. ` : ""}` +
				"Revise esses arquivos (ou registre-os em `skipped` com motivo) e rode `--finalize` de novo.";
			messages.push(error);
			throw new Error(error);
		}

		const fragileUnits = coverageUnits
			.map((unit) => ({
				unit,
				skipped: skippedInScope(
					unit.report.reviewedFiles,
					unit.report.skipped,
					unit.expected,
				),
				allowed: allowedSkipped(unit.expected.length),
			}))
			.filter((item) => item.skipped > item.allowed);
		// Aviso, não gate: a lacuna fica explícita no resumo/manifesto e a run
		// conclui. Bloquear aqui puniria um watchdog produtivo que só pulou
		// arquivos fora do alcance das suas regras.
		if (fragileUnits.length > 0) {
			const detail = fragileUnits
				.slice(0, 6)
				.map(
					(item) =>
						`${item.unit.name} (${item.skipped}/${item.unit.expected.length} declarados em \`skipped\`, teto ${item.allowed})`,
				)
				.join("; ");
			messages.push(
				`Cobertura frágil: ${detail}. A revisão segue, mas esses arquivos ficaram fora do recorte — revise antes de publicar.`,
			);
		}

		this.recordRun(state, dropped, now);
		writeRunStatus(ctx.storage, ctx.review.id, { status: "review_done" });
		// O staging já cumpriu o papel (briefs/findings/contexto estão no storage).
		ctx.work.clean();

		return {
			reportPath: ctx.storage.location(ctx.review.id),
			blockers,
			attention,
			messages,
		};
	}

	/** Custo das chamadas de IA do prepare. */
	private preparationCost(): number | undefined {
		const { storage, review } = this.ctx;
		try {
			return preparationCostUsd(
				JSON.parse(
					storage.readArtifact(review.id, "ai-usage.json")?.content ?? "null",
				),
				this.config.ai?.prices,
			);
		} catch {
			return undefined;
		}
	}

	/** Relatório do harness desta rodada; o de uma rodada anterior não vale. */
	private huntReport(): unknown {
		const { storage, review } = this.ctx;
		try {
			const report = JSON.parse(
				storage.readArtifact(review.id, "hunt-report.json")?.content ?? "null",
			) as { startedAt?: string } | null;
			const since = storage.getReview(review.id)?.startedAt;
			return since && (report?.startedAt ?? "") < since ? null : report;
		} catch {
			return null;
		}
	}

	/** Fotografa a execução no registro permanente (base do dashboard). */
	private recordRun(
		state: FindingsStateFile,
		dropped: readonly LedgerDropped[],
		finishedAt: string,
	): void {
		const { storage } = this.ctx;
		const review = storage.getReview(this.ctx.review.id) ?? this.ctx.review;
		const read = (name: string): unknown => {
			try {
				return JSON.parse(
					storage.readArtifact(review.id, name)?.content ?? "null",
				);
			} catch {
				return null;
			}
		};
		const run = buildRunRecord({
			review,
			finishedAt,
			sources: {
				manifest: read("manifest.json"),
				huntReport: read("hunt-report.json"),
				classification: read("classification.json"),
				aiUsage: read("ai-usage.json"),
			},
			prices: this.config.ai?.prices,
		});
		storage.recordRun(run, runFindingsOf(run.id, state, dropped));
	}

	/**
	 * União das regras declaradas (todos os watchdogs ativos + o piso embutido do
	 * `general`). É a fonte da severidade dos findings de regra.
	 */
	private declaredRules(): Rule[] {
		const ids = new Set<string>([...this.config.watchdogIds, GENERAL_WATCHDOG_ID]);
		const rules: Rule[] = [];
		for (const id of ids) {
			const definition = findWatchdog(this.config, id);
			if (definition) rules.push(...definition.rules);
		}
		return rules;
	}

	/** Grava o manifesto da run (delegado ao `ManifestWriter`). */
	private writeManifest(
		classification: RunClassification,
		activeIds: string[],
		pending: string[],
		jev: JevCandidatesFile,
		ast?: ManifestAst,
		ai?: ManifestAi,
		business?: ManifestBusiness,
		ingest?: ManifestIngest,
	): void {
		new ManifestWriter(
			this.ctx.storage,
			this.ctx.review,
			this.ctx.work,
			new ProjectConfig(this.config),
			this.opts,
		).write(classification, activeIds, pending, jev, ast, ai, business, ingest);
	}
}
