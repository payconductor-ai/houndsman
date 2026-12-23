/**
 * Status da run (biblioteca) — leitura e heartbeat para a UI.
 *
 * `status ping` é o sinal de vida de uma skill em execução (revisão ou
 * correção). O heartbeat é separado de `updatedAt`: triagem/sync atualizam o
 * segundo, mas não fingem que existe uma execução em andamento.
 */

import { existsSync } from "node:fs";
import type { FindingsStateFile } from "../findings-state";
import { currentBranch } from "../pr-context";
import { type RunStatus, touchRunStatus } from "../run-status";
import type { RepoIdentity, ReviewRecord, StorageProvider } from "../storage/types";
import { isDisputed } from "../verdicts";

export type StatusFindings = {
	blocking: number;
	attention: number;
	suggestion: number;
	nit: number;
};

/** Tamanho da fila de correção (só findings presentes). */
export type StatusQueue = {
	/** `execute` ainda não concluídos — o que falta corrigir. */
	execute: number;
	/** Ainda não triados. */
	pending: number;
	/** Sem acordo entre as sessões do verificador, à espera de decisão. */
	disputed: number;
	/** Correção em andamento (`execState: in_progress`). */
	inProgress: number;
};

export type StatusResult = {
	id: string;
	branch: string;
	variant?: string;
	status: RunStatus | null;
	headSha?: string;
	reviewedSha?: string;
	startedAt?: string;
	heartbeatAt?: string;
	updatedAt: string;
	/** Árvore revisada (worktree existente); `null` = clone atual. */
	worktreePath: string | null;
	/** Achados presentes no último relatório, por severidade. */
	findings: StatusFindings;
	queue: StatusQueue;
};

/** Contagens de severidade e da fila de correção a partir do estado de triagem. */
function summarizeState(state: FindingsStateFile | null): {
	findings: StatusFindings;
	queue: StatusQueue;
} {
	const findings: StatusFindings = {
		blocking: 0,
		attention: 0,
		suggestion: 0,
		nit: 0,
	};
	const queue: StatusQueue = { execute: 0, pending: 0, disputed: 0, inProgress: 0 };
	for (const finding of Object.values(state?.findings ?? {})) {
		if (!finding.present) continue;
		// `ignore` é decisão explícita: fica visível na triagem, mas não conta
		// no veredito nem na fila de correção.
		if (finding.decision === "ignore") continue;
		if (isDisputed(finding)) {
			queue.disputed += 1;
			continue;
		}
		findings[finding.severity] += 1;
		if (finding.decision === "pending") queue.pending += 1;
		if (finding.decision === "execute" && finding.execState !== "done") {
			queue.execute += 1;
		}
		if (finding.execState === "in_progress") queue.inProgress += 1;
	}
	return { findings, queue };
}

/** Worktree gravado, quando ainda existe (senão a árvore é o clone atual). */
function worktreeOf(review: ReviewRecord): string | null {
	return review.worktreePath && existsSync(review.worktreePath)
		? review.worktreePath
		: null;
}

function toResult(storage: StorageProvider, review: ReviewRecord): StatusResult {
	const { findings, queue } = summarizeState(storage.readFindings(review.id));
	return {
		id: review.id,
		branch: review.branch,
		variant: review.variant,
		status: review.status,
		headSha: review.headSha,
		reviewedSha: review.reviewedSha,
		startedAt: review.startedAt,
		heartbeatAt: review.heartbeatAt,
		updatedAt: review.updatedAt,
		worktreePath: worktreeOf(review),
		findings,
		queue,
	};
}

/** Resolve a review da branch (explícita ou a atual do git). */
function findReview(
	storage: StorageProvider,
	repo: RepoIdentity,
	branch?: string,
	variant?: string,
): ReviewRecord {
	const target = branch ?? currentBranch();
	const review = storage.findReview(repo.key, target, variant);
	if (!review) {
		throw new Error(
			`Nenhuma revisão para '${target}'${variant ? ` (variante '${variant}')` : ""}.`,
		);
	}
	return review;
}

/** Lê o status atual da run. */
export function readStatus(
	storage: StorageProvider,
	repo: RepoIdentity,
	branch?: string,
	variant?: string,
): StatusResult {
	return toResult(storage, findReview(storage, repo, branch, variant));
}

/** Renova o heartbeat de uma execução ativa (`reviewing`/`fixing`). */
export function pingStatus(
	storage: StorageProvider,
	repo: RepoIdentity,
	branch?: string,
	variant?: string,
	now?: string,
): StatusResult {
	const review = findReview(storage, repo, branch, variant);
	return toResult(storage, touchRunStatus(storage, review.id, now));
}
