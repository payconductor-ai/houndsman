/**
 * Contrato de persistência do houndsman (biblioteca).
 *
 * Tudo que hoje é "run" (reviews, findings, artefatos) passa por aqui. As
 * implementações (`SQLiteStorageProvider` e `FileStorageProvider`) compartilham
 * esta interface — trocar o backend é só trocar a config.
 */

import type { FindingsStateFile } from "../findings-state";
import type { RunFindingRecord, RunRecord } from "../run-ledger";

/** Estados de execução de uma run. */
export type ReviewStatus = "reviewing" | "review_done" | "fixing" | "fix_done";

/** Identidade estável de um repositório (remote normalizado ou raiz git). */
export type RepoIdentity = {
	/** Chave usada para escopar as runs (`remote:<...>` ou `path:<...>`). */
	key: string;
	/** Raiz absoluta do repositório no disco. */
	root: string;
	/** Remote `origin` cru, quando existir. */
	remote?: string;
};

/** Registro de uma revisão (run de uma branch). */
export type ReviewRecord = {
	id: string;
	repoKey: string;
	repoRoot: string;
	repoRemote?: string;
	branch: string;
	/**
	 * Rótulo da variante A/B (ausente = run principal da branch).
	 *
	 * Faz parte da identidade junto com `(repoKey, branch)`: permite rodar a
	 * mesma PR com dois experimentos sem apagar a revisão anterior.
	 */
	variant?: string;
	slug: string;
	base?: string;
	head?: string;
	headSha?: string;
	reviewedSha?: string;
	reviewedAt?: string;
	/** Worktree onde a revisão roda (ausente = clone principal). */
	worktreePath?: string;
	/** Número da PR revisada (quando iniciada via `--pr`). */
	prNumber?: number;
	status: ReviewStatus | null;
	startedAt?: string;
	/**
	 * Último sinal de vida de uma execução ativa (`reviewing`/`fixing`).
	 * Diferente de `updatedAt`: não muda com triagem/sync — só com a execução.
	 */
	heartbeatAt?: string;
	createdAt: string;
	updatedAt: string;
};

/** Campos mutáveis de uma review (os demais são identidade). */
export type ReviewPatch = Partial<
	Pick<
		ReviewRecord,
		| "branch"
		| "slug"
		| "base"
		| "head"
		| "headSha"
		| "reviewedSha"
		| "reviewedAt"
		| "worktreePath"
		| "prNumber"
		| "status"
		| "startedAt"
		| "heartbeatAt"
		| "updatedAt"
	>
> & {
	/** Reinicia o `startedAt` no início de um novo ciclo de revisão. */
	resetStartedAt?: boolean;
	/** Limpa o heartbeat (execução terminou). */
	resetHeartbeat?: boolean;
	/** Limpa `worktreePath`/`prNumber` (review voltou ao clone principal). */
	resetWorkspace?: boolean;
};

/** Entrada de `getOrCreateReview`. */
export type CreateReviewInput = {
	repo: RepoIdentity;
	branch: string;
	slug: string;
	/** Variante A/B (ausente = run principal da branch). */
	variant?: string;
	base?: string;
	head?: string;
	/** Worktree onde a revisão roda (ausente = clone principal). */
	worktreePath?: string;
	/** Número da PR revisada (quando iniciada via `--pr`). */
	prNumber?: number;
	now?: string;
};

/** Espécie de artefato (orienta a UI e o manifesto). */
export type ArtifactKind =
	| "brief"
	| "classification"
	| "manifest"
	| "candidates"
	| "context"
	| "context-brief"
	| "context-summary"
	| "business"
	| "business-brief"
	| "requirements"
	| "finding-report"
	| "resume"
	| "technical"
	| "verify"
	| "verification"
	| "ast"
	| "ast-impact"
	| "ai"
	| "ai-usage"
	| "ai-brief"
	| "hunt"
	| "prepare"
	| "compare"
	| "golden"
	| "other";

/** Artefato persistido de uma review. */
export type ArtifactRecord = {
	id: string;
	reviewId: string;
	name: string;
	kind: ArtifactKind;
	content: string;
	contentType: string;
	createdAt: string;
	updatedAt: string;
};

/** Entrada de `writeArtifact`. */
export type WriteArtifactInput = {
	name: string;
	kind: ArtifactKind;
	content: string;
	contentType?: string;
};

/**
 * Persistência síncrona de reviews, findings e artefatos.
 *
 * Síncrona de propósito: `bun:sqlite` e o filesystem são síncronos, e o motor
 * inteiro já trabalha nesse modelo.
 */
export interface StorageProvider {
	readonly kind: "sqlite" | "file";

	/** Busca por identidade `(repo, branch, variante)`; variante ausente = principal. */
	findReview(repoKey: string, branch: string, variant?: string): ReviewRecord | null;
	/** Run da branch + variante (cria quando não existe). */
	getOrCreateReview(input: CreateReviewInput): ReviewRecord;
	getReview(id: string): ReviewRecord | null;
	/** Reviews do repositório (mais recentes primeiro); sem chave = todas. */
	listReviews(repoKey?: string): ReviewRecord[];
	updateReview(id: string, patch: ReviewPatch): ReviewRecord | null;
	deleteReview(id: string): void;

	/** Estado de triagem completo; null se a review ainda não tem findings. */
	readFindings(reviewId: string): FindingsStateFile | null;
	/**
	 * Substitui o estado de triagem (transacional no SQLite) e propaga as decisões
	 * para as execuções já registradas dessa review.
	 */
	writeFindings(reviewId: string, state: FindingsStateFile): void;

	readArtifact(reviewId: string, name: string): ArtifactRecord | null;
	writeArtifact(reviewId: string, input: WriteArtifactInput): ArtifactRecord;
	listArtifacts(reviewId: string): ArtifactRecord[];
	deleteArtifact(reviewId: string, name: string): void;

	/**
	 * Grava a fotografia de uma execução. Regravar o mesmo id substitui a anterior;
	 * o registro sobrevive à exclusão da review.
	 */
	recordRun(run: RunRecord, findings: readonly RunFindingRecord[]): void;
	/** Execuções registradas (mais recentes primeiro); sem chave = todas. */
	listRuns(repoKey?: string): RunRecord[];
	/** Achados das execuções informadas; sem ids = todos. */
	listRunFindings(runIds?: readonly string[]): RunFindingRecord[];
	/** Associa a PR às execuções da branch que ainda não a conhecem. */
	linkRunsToPr(repoKey: string, branch: string, prNumber: number): number;

	/** Manutenção do backend (SQLite: `PRAGMA optimize` + `VACUUM`). */
	maintain(): void;

	/** Referência legível do armazenamento de uma review (diagnóstico/logs). */
	location(reviewId: string): string;

	close(): void;
}
