/**
 * Artefatos persistidos de uma run (engine) — leitura/escrita tipada.
 *
 * Concentra `classification`, `candidates`, `manifest`, resumos e contexto para
 * que as pipelines não repitam `storage.readArtifact(...)`.
 */

import type { AstAnalysis, AstImpact } from "../ast/types";
import { GENERAL_WATCHDOG_ID } from "../builtins";
import { type BusinessSummary, parseBusinessSummary } from "../business-summary";
import type { HoundsmanConfig } from "../config";
import { type JevCandidatesFile, JevCandidatesStore, parseCandidates } from "../jev";
import {
	BUSINESS_BRIEF_FILE,
	BUSINESS_SUMMARY_FILE,
	REQUIREMENTS_FILE,
	TECHNICAL_SUMMARY_FILE,
} from "../paths";
import type {
	ManifestAi,
	ManifestAst,
	ManifestBusiness,
} from "../renderers/manifest-writer";
import { type ContextSummary, parseContextSummary } from "../report-builder";
import { parseRequirementsFile, type RequirementsFile } from "../requirements";
import type { ReviewRecord, StorageProvider } from "../storage/types";
import type { ReviewWorkArea } from "../storage/work-area";
import {
	buildTechnicalSummary,
	parseTechnicalSummary,
	type TechnicalSummary,
} from "../technical-summary";
import type { RunClassification } from "./review-scope";

/** Acesso tipado aos artefatos de uma review. */
export class RunArtifacts {
	constructor(
		private readonly storage: StorageProvider,
		private readonly review: ReviewRecord,
		private readonly work: ReviewWorkArea,
	) {}

	/** JSON persistido, ou `null` quando ausente/inválido. */
	json<T>(name: string): T | null {
		const artifact = this.storage.readArtifact(this.review.id, name);
		if (!artifact) return null;
		try {
			return JSON.parse(artifact.content) as T;
		} catch {
			return null;
		}
	}

	/**
	 * Recortes por watchdog gravados no manifesto do prepare (`files` selecionados
	 * e contagem de `overflow`). O finalize usa a mesma expectativa do brief para
	 * não divergir do `hunt-report`.
	 */
	manifestWatchdogs(): {
		id: string;
		files: string[];
		/** Arquivos do índice "passar os olhos" (sem patch, mas exigidos na cobertura). */
		skim: string[];
		/** Grupos do `general` (cada um com seu relatório próprio). */
		chunks: { id: string; files: string[]; skim: string[]; overflow: number }[];
		overflow: number;
	}[] {
		const artifact = this.storage.readArtifact(this.review.id, "manifest.json");
		if (!artifact) return [];
		try {
			const parsed = JSON.parse(artifact.content) as {
				watchdogs?: {
					id?: unknown;
					files?: unknown;
					skim?: unknown;
					chunks?: unknown;
					overflow?: unknown;
				}[];
			};
			const strings = (value: unknown): string[] =>
				Array.isArray(value)
					? value.filter((file): file is string => typeof file === "string")
					: [];
			return (parsed.watchdogs ?? []).flatMap((watchdog) => {
				if (typeof watchdog.id !== "string") return [];
				const chunks = Array.isArray(watchdog.chunks)
					? watchdog.chunks.flatMap((chunk) => {
							if (typeof chunk !== "object" || chunk === null) return [];
							const entry = chunk as Record<string, unknown>;
							if (typeof entry.id !== "string") return [];
							return [
								{
									id: entry.id,
									files: strings(entry.files),
									skim: strings(entry.skim),
									overflow:
										typeof entry.overflow === "number"
											? entry.overflow
											: 0,
								},
							];
						})
					: [];
				return [
					{
						id: watchdog.id,
						files: strings(watchdog.files),
						skim: strings(watchdog.skim),
						chunks,
						overflow:
							typeof watchdog.overflow === "number" ? watchdog.overflow : 0,
					},
				];
			});
		} catch {
			return [];
		}
	}

	/** Reaproveita `ast`/`ai`/`business` do manifesto anterior. */
	manifestExtras(): {
		ast?: ManifestAst;
		ai?: ManifestAi;
		business?: ManifestBusiness;
	} {
		const artifact = this.storage.readArtifact(this.review.id, "manifest.json");
		if (!artifact) return {};
		try {
			const parsed = JSON.parse(artifact.content) as {
				ast?: ManifestAst;
				ai?: ManifestAi;
				business?: ManifestBusiness;
			};
			return {
				ast: parsed.ast,
				ai: parsed.ai,
				business: parsed.business ?? undefined,
			};
		} catch {
			return {};
		}
	}

	/** Lê o `classification.json` persistido pelo prepare (lança se ausente). */
	classification(): RunClassification {
		const artifact = this.storage.readArtifact(this.review.id, "classification.json");
		if (!artifact) {
			throw new Error(
				`Não encontrei a classificação da review. Rode \`bun run houndsman\` (preparar) primeiro.`,
			);
		}
		return JSON.parse(artifact.content) as RunClassification;
	}

	/** Lê os candidatos Jev persistidos (unavailable se ausente/inválido). */
	candidates(config: HoundsmanConfig): JevCandidatesFile {
		const artifact = this.storage.readArtifact(this.review.id, "candidates.json");
		if (!artifact) return JevCandidatesStore.unavailable("candidates.json ausente");
		try {
			return (
				parseCandidates(JSON.parse(artifact.content), [
					...config.watchdogIds,
					GENERAL_WATCHDOG_ID,
				]) ?? JevCandidatesStore.unavailable("candidates.json inválido")
			);
		} catch {
			return JevCandidatesStore.unavailable("candidates.json inválido");
		}
	}

	/** Resumo do contexto persistido (usado quando o staging já foi limpo). */
	contextSummary(): ContextSummary | null {
		const artifact = this.storage.readArtifact(
			this.review.id,
			"context-summary.json",
		);
		if (!artifact) return null;
		try {
			return parseContextSummary(JSON.parse(artifact.content));
		} catch {
			return null;
		}
	}

	/** Modelo de intenção persistido pelo prepare/revisor; `null` quando ausente. */
	businessSummary(): BusinessSummary | null {
		const raw = this.json<unknown>(BUSINESS_SUMMARY_FILE);
		return raw
			? parseBusinessSummary(
					raw,
					"deterministic",
					this.review.headSha ?? this.review.reviewedSha,
				)
			: null;
	}

	/** Documento de requisitos lido pelo `prepare`; `null` quando ausente. */
	requirements(): RequirementsFile | null {
		return parseRequirementsFile(
			this.storage.readArtifact(this.review.id, REQUIREMENTS_FILE)?.content,
		);
	}

	/** Pontos técnicos persistidos pelo `prepare`; `null` quando ausentes. */
	technicalSummary(): TechnicalSummary | null {
		const raw = this.json<unknown>(TECHNICAL_SUMMARY_FILE);
		return raw ? parseTechnicalSummary(raw) : null;
	}

	/** Fallback para runs antigas: reconstrói os destaques dos artefatos de AST. */
	technicalFallback(classification: RunClassification): TechnicalSummary {
		const ast = this.json<{ files?: Record<string, AstAnalysis> }>(
			"ast-summary.json",
		);
		return buildTechnicalSummary({
			classification,
			ast: ast?.files ? new Map(Object.entries(ast.files)) : undefined,
			impact: this.json<AstImpact>("ast-impact.json") ?? undefined,
			headSha: classification.headSha,
		});
	}

	/** Persiste o contexto da PR (bruto + resumo) como artefatos, quando existirem. */
	persistContext(): void {
		const raw = this.work.readContextRaw();
		if (raw !== null) {
			this.storage.writeArtifact(this.review.id, {
				name: "context.json",
				kind: "context",
				content: raw,
			});
		}
		const summary = this.work.readContextSummaryRaw();
		if (summary !== null) {
			this.storage.writeArtifact(this.review.id, {
				name: "context-summary.json",
				kind: "context-summary",
				content: summary,
			});
		}
		const brief = this.work.readContextBriefRaw();
		if (brief !== null) {
			this.storage.writeArtifact(this.review.id, {
				name: "context-brief.md",
				kind: "context-brief",
				content: brief,
			});
		}
	}

	/**
	 * Persiste o `business-summary.json` final: o revisor `general` pode ter
	 * reescrito o modelo no staging durante a revisão.
	 */
	persistBusiness(headSha?: string): BusinessSummary | null {
		let raw = this.work.readBusinessSummaryRaw();
		if (raw === null) return this.businessSummary();
		try {
			const parsed = JSON.parse(raw) as Record<string, unknown>;
			// O vínculo com o commit é o que permite reutilizar o intent entre
			// variantes; um JSON sem `headSha` nunca entra no cache.
			if (
				headSha &&
				typeof parsed === "object" &&
				parsed !== null &&
				!Array.isArray(parsed) &&
				typeof parsed.headSha !== "string"
			) {
				raw = `${JSON.stringify({ ...parsed, headSha }, null, 2)}\n`;
			}
		} catch {
			// JSON inválido segue para o parse tolerante abaixo.
		}
		this.storage.writeArtifact(this.review.id, {
			name: BUSINESS_SUMMARY_FILE,
			kind: "business",
			content: raw.endsWith("\n") ? raw : `${raw}\n`,
		});
		const brief = this.work.readBusinessBriefRaw();
		if (brief !== null) {
			this.storage.writeArtifact(this.review.id, {
				name: BUSINESS_BRIEF_FILE,
				kind: "business-brief",
				content: brief.endsWith("\n") ? brief : `${brief}\n`,
			});
		}
		try {
			return parseBusinessSummary(
				JSON.parse(raw),
				"reviewer",
				headSha ?? this.review.headSha ?? this.review.reviewedSha,
			);
		} catch {
			return this.businessSummary();
		}
	}
}
