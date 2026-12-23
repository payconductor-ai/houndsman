/**
 * Registro permanente das execuções (funções puras).
 *
 * A review é um estado vivo: refazer a revisão reescreve relatórios e excluir a
 * run apaga tudo. O registro guarda uma fotografia por execução finalizada, sem
 * vínculo de exclusão, para que a evolução do revisor possa ser medida.
 */

import { type ModelPrices, preparationCostUsd } from "./ai/pricing";
import { hashKey } from "./finding-anchor";
import type { FindingState, FindingsStateFile } from "./findings-state";
import type { ReviewRecord } from "./storage/types";
import type { Severity } from "./types";
import type { DiscardReason, Verdict } from "./verdicts";

/** Fotografia de uma execução finalizada. */
export type RunRecord = {
	id: string;
	reviewId: string;
	repoKey: string;
	prNumber?: number;
	branch: string;
	variant?: string;
	slug: string;
	headSha?: string;
	finishedAt: string;
	mode?: "full" | "incremental";
	coreVersion?: string;
	model?: string;
	configHash?: string;
	briefsHash?: string;
	/** Busca + verificação. */
	costUsd?: number;
	/** IA da preparação (ausente = não foi medido). */
	preparationCostUsd?: number;
	durationMs?: number;
	verificationCostUsd?: number;
	files?: number;
	changedLines?: number;
	coverage?: { expected: number; reviewed: number };
	funnel?: { raw: number; persisted: number };
	/** Montada depois, a partir do que ainda existia no banco. */
	reconstructed?: boolean;
};

/** Um achado dentro de uma execução. */
export type RunFindingRecord = {
	runId: string;
	/** Fingerprint do achado, ou uma chave própria quando foi retirado antes da triagem. */
	key: string;
	/** `triage` chegou à triagem; `removed` foi retirado pelo houndsman. */
	stage: "triage" | "removed";
	removedReason?: string;
	severity?: Severity;
	ruleId?: string;
	rule: string;
	watchdogs: string[];
	file: string;
	line?: number;
	message?: string;
	confidence?: number;
	verdict?: Verdict;
	present: boolean;
	decision?: FindingState["decision"];
	reason?: DiscardReason;
	comment?: string;
	/** Quem decidiu (`ui`, `cli`, `agente`…). */
	by?: string;
	decidedAt?: string;
};

/** Achado retirado antes da triagem, como o manifesto o registra. */
export type LedgerDropped = {
	watchdogId: string;
	file: string;
	rule: string;
	line?: number;
	reason: string;
	message?: string;
	severity?: Severity;
};

/**
 * Identidade de uma execução.
 *
 * Determinística: finalizar duas vezes o mesmo ciclo grava a mesma linha.
 */
export function runIdOf(review: ReviewRecord, headSha?: string): string {
	return hashKey(
		[review.id, review.startedAt ?? review.createdAt, headSha ?? ""].join("|"),
	);
}

/** Campos da triagem que mudam depois da execução. */
export function triageFieldsOf(
	finding: FindingState,
): Pick<
	RunFindingRecord,
	"severity" | "present" | "decision" | "reason" | "comment" | "by" | "decidedAt"
> {
	const decided = finding.decision !== "pending";
	// A decisão atual começou na última mudança de decisão, não no último comentário.
	let since: (typeof finding.history)[number] | undefined;
	for (const entry of finding.history) {
		if (entry.decision !== finding.decision) since = undefined;
		else since ??= entry;
	}
	return {
		severity: finding.severity,
		present: finding.present,
		decision: finding.decision,
		reason: finding.reason,
		comment: finding.comment || undefined,
		by: decided ? since?.by : undefined,
		decidedAt: decided ? (since?.at ?? finding.updatedAt) : undefined,
	};
}

/** Achados de uma execução: os da triagem e os retirados antes dela. */
export function runFindingsOf(
	runId: string,
	state: FindingsStateFile | null,
	dropped: readonly LedgerDropped[] = [],
): RunFindingRecord[] {
	const triage = Object.values(state?.findings ?? {}).map(
		(finding): RunFindingRecord => ({
			runId,
			key: finding.fingerprint,
			stage: "triage",
			ruleId: finding.ruleId,
			rule: finding.rule,
			watchdogs: [...finding.watchdogIds],
			file: finding.file,
			line: finding.line ?? undefined,
			message: finding.message,
			confidence: finding.confidence,
			verdict: finding.verification?.verdict,
			...triageFieldsOf(finding),
		}),
	);
	const removed = dropped.map(
		(item, index): RunFindingRecord => ({
			runId,
			key: hashKey(
				`removed|${index}|${item.watchdogId}|${item.file}|${item.line ?? ""}|${item.rule}|${item.reason}`,
			),
			stage: "removed",
			removedReason: item.reason,
			severity: item.severity,
			rule: item.rule,
			watchdogs: [item.watchdogId],
			file: item.file,
			line: item.line,
			message: item.message,
			present: false,
		}),
	);
	return [...triage, ...removed];
}

type Json = Record<string, unknown>;

function objectOf(value: unknown): Json {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Json)
		: {};
}

function numberOf(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function stringOf(value: unknown): string | undefined {
	return typeof value === "string" && value !== "" ? value : undefined;
}

/** Artefatos JSON de onde a fotografia é montada (ausente = sem dado). */
export type RunSources = {
	manifest?: unknown;
	huntReport?: unknown;
	classification?: unknown;
	/** `ai-usage.json`; `null` quando a preparação não chamou IA. */
	aiUsage?: unknown;
};

/** Monta a fotografia; dado inexistente fica ausente, nunca zero. */
export function buildRunRecord(input: {
	review: ReviewRecord;
	finishedAt: string;
	sources: RunSources;
	reconstructed?: boolean;
	prices?: ModelPrices;
}): RunRecord {
	const { review } = input;
	const manifest = objectOf(input.sources.manifest);
	const metadata = objectOf(manifest.metadata);
	const ingestion = objectOf(manifest.ingestion);
	const hunt = objectOf(input.sources.huntReport);
	const totals = objectOf(hunt.totals);
	const verification = objectOf(ingestion.verification);
	const classification = objectOf(input.sources.classification);
	const churn = Object.values(objectOf(classification.churn)).map(objectOf);
	const files = classification.files
		? Object.keys(objectOf(classification.files)).length
		: undefined;
	const coverage = (Array.isArray(ingestion.coverage) ? ingestion.coverage : []).map(
		objectOf,
	);
	const sum = (items: readonly Json[], field: string): number =>
		items.reduce((total, item) => total + (numberOf(item[field]) ?? 0), 0);
	const headSha =
		stringOf(classification.headSha) ?? review.headSha ?? review.reviewedSha;
	const raw = numberOf(ingestion.raw);
	const persisted = numberOf(ingestion.persisted);
	const mode = classification.mode;
	return {
		id: runIdOf(review, headSha),
		reviewId: review.id,
		repoKey: review.repoKey,
		prNumber: review.prNumber,
		branch: review.branch,
		variant: review.variant,
		slug: review.slug,
		headSha,
		finishedAt: input.finishedAt,
		mode: mode === "incremental" || mode === "full" ? mode : undefined,
		coreVersion: stringOf(metadata.coreVersion),
		model: stringOf(hunt.model) ?? stringOf(metadata.model),
		configHash: stringOf(metadata.configHash),
		briefsHash: stringOf(metadata.briefsHash),
		costUsd: numberOf(totals.costUsd),
		preparationCostUsd:
			numberOf(objectOf(hunt.costCap).preparationUsd) ??
			(input.sources.aiUsage === undefined
				? undefined
				: preparationCostUsd(input.sources.aiUsage, input.prices)),
		durationMs: numberOf(hunt.durationMs),
		verificationCostUsd: numberOf(verification.costUsd),
		files,
		changedLines:
			churn.length > 0
				? sum(churn, "additions") + sum(churn, "deletions")
				: undefined,
		coverage:
			coverage.length > 0
				? {
						expected: sum(coverage, "expected"),
						reviewed: sum(coverage, "reviewed"),
					}
				: undefined,
		funnel:
			raw !== undefined && persisted !== undefined ? { raw, persisted } : undefined,
		...(input.reconstructed ? { reconstructed: true } : {}),
	};
}

/** Retirados registrados num manifesto já gravado. */
export function droppedOfManifest(manifest: unknown): LedgerDropped[] {
	const dropped = objectOf(objectOf(manifest).ingestion).dropped;
	return (Array.isArray(dropped) ? dropped : []).map(objectOf).map((item) => ({
		watchdogId: stringOf(item.watchdogId) ?? "?",
		file: stringOf(item.file) ?? "",
		rule: stringOf(item.rule) ?? "",
		line: numberOf(item.line),
		reason: stringOf(item.reason) ?? "?",
		message: stringOf(item.message),
		severity: item.severity as Severity | undefined,
	}));
}
