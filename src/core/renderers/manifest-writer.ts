/**
 * Manifesto da run (biblioteca) — monta e grava o artefato `manifest.json`.
 *
 * Concentra o resumo do que foi ativado (watchdogs, orçamento, churn, contexto,
 * Jev e incremental). O manifesto vive no storage; os caminhos de briefs e
 * findings apontam para o staging da review.
 */

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { AiUsage } from "../ai/types";
import { type BusinessSummary, parseBusinessSummary } from "../business-summary";
import { Classification } from "../domain/classification";
import type { ClassificationResult } from "../file-classifier";
import type { JevCandidatesFile } from "../jev";
import { BUSINESS_SUMMARY_FILE, OUTPUT_FORMAT_PATH } from "../paths";
import type { ProjectConfig } from "../project-config";
import type { FindingCoercion, MergedFinding } from "../report-builder";
import { aiPlanHashOf, buildRunMetadata, type RunMetadata } from "../run-metadata";
import { systemClock } from "../services/clock";
import type { ReviewRecord, StorageProvider } from "../storage/types";
import type { ReviewWorkArea } from "../storage/work-area";
import type { Severity } from "../types";
import type { VerificationTotals } from "../verification";

/** Opções do manifesto (subset do `ReviewOptions`). */
export type ManifestOptions = {
	base: string;
	head: string;
};

/** Resumo do AST no manifesto. */
export type ManifestAst = {
	enabled: boolean;
	languages: string[];
	files: number;
	impact: {
		affectedFiles: number;
		importers: number;
		exportedChanges: number;
	};
};

/** Resumo da IA no manifesto (só quando a IA foi usada). */
export type ManifestAi = {
	enabled: boolean;
	provider: string;
	model: string;
	briefPlans: number;
	usage: AiUsage;
};

/** Resumo do modelo de intenção no manifesto. */
export type ManifestBusiness = {
	source: BusinessSummary["source"];
	model?: string;
	flows: number;
	invariants: number;
	contracts: number;
	states: number;
};

/** Finding descartado na consolidação (com motivo auditável). */
export type ManifestDropped = {
	watchdogId: string;
	file: string;
	rule: string;
	line?: number;
	reason: string;
	detail?: string;
	/** Texto e severidade do achado retirado pelo verificador. */
	message?: string;
	severity?: Severity;
	/** Achado que absorveu este item (dedupe): `regra (arquivo)`. */
	mergedInto?: string;
};

/** Cobertura efetiva de um watchdog (mesma expectativa do brief). */
export type ManifestCoverage = {
	watchdogId: string;
	expected: number;
	reviewed: number;
	skipped: number;
	undeclared: number;
	outOfScope: number;
	/** `skipped` acima do teto (sinal de cobertura frágil, não bloqueio). */
	overSkipped?: boolean;
};

/** Rastreabilidade da ingestão: bruto → persistido, descartes e cobertura. */
export type ManifestIngest = {
	coerced: FindingCoercion[];
	/** Findings brutos lidos dos relatórios. */
	raw?: number;
	/** Findings únicos persistidos na triagem. */
	persisted?: number;
	/** Descartes (adjudicação/ingestão) com motivo. */
	dropped?: ManifestDropped[];
	/** Colapsos do dedupe (com o detalhe de cada fusão). */
	/** Resumo da verificação independente (ausente = etapa não rodou). */
	verification?: VerificationTotals;
	dedupe?: {
		collapsedByRule: number;
		collapsedByAnchor: number;
		merged?: { watchdogId: string; file: string; rule: string; mergedInto: string }[];
	};
	/** Cobertura por watchdog (arquivos do brief vs declarados). */
	coverage?: ManifestCoverage[];
};

/** Recorte efetivo de um brief (orçamento padrão, recorte por fluxo ou grupos). */
export type ManifestFileSelection = {
	selected: readonly string[];
	/** Arquivos sem patch (índice "passar os olhos") — também contam na cobertura. */
	skim?: readonly string[];
	/** Grupos do `general` (PRs muito grandes): 1 brief + 1 relatório por grupo. */
	chunks?: readonly ManifestChunk[];
	overflow: readonly string[];
};

/** Grupo do `general` registrado no manifesto. */
export type ManifestChunk = {
	id: string;
	files: readonly string[];
	skim: readonly string[];
	overflow: number;
};

/** Classificação enriquecida gravada pelo prepare (modo + incremental). */
export type ManifestClassification = ClassificationResult & {
	headSha?: string;
	mode: "full" | "incremental";
	reviewedFrom?: string;
	carryover?: MergedFinding[];
};

/** Escreve o `manifest.json` de uma run. */
export class ManifestWriter {
	private readonly storage: StorageProvider;
	private readonly review: ReviewRecord;
	private readonly work: ReviewWorkArea;
	private readonly project: ProjectConfig;
	private readonly options: ManifestOptions;

	constructor(
		storage: StorageProvider,
		review: ReviewRecord,
		work: ReviewWorkArea,
		project: ProjectConfig,
		options: ManifestOptions,
	) {
		this.storage = storage;
		this.review = review;
		this.work = work;
		this.project = project;
		this.options = options;
	}

	write(
		classification: ManifestClassification,
		activeIds: string[],
		pending: string[],
		jev: JevCandidatesFile,
		ast?: ManifestAst,
		ai?: ManifestAi,
		business?: ManifestBusiness,
		ingest?: ManifestIngest,
		selections?: ReadonlyMap<string, ManifestFileSelection>,
	): void {
		const view = Classification.from(classification);
		const maxFilesPerBrief = this.project.maxFilesPerBrief;
		let filesOverBudget = 0;
		// O finalize reescreve o manifesto sem os recortes do prepare. Reaproveita
		// o que já estava gravado para não trocar o general fatiado por 40.
		const previous = selections ? undefined : this.previousSelections();

		const watchdogs = activeIds.map((id) => {
			// O recorte real (ex.: general fatiado) vence o orçamento por id.
			const selection =
				selections?.get(id) ??
				previous?.get(id) ??
				view.budgetFor(id, maxFilesPerBrief);
			filesOverBudget += selection.overflow.length;
			const domain = this.project.watchdogs.find(id);
			const skim = "skim" in selection ? selection.skim : undefined;
			const chunks = "chunks" in selection ? selection.chunks : undefined;
			return {
				id,
				name: this.project.watchdogs.nameOf(id),
				...(domain?.definition.fallback ? { fallback: true } : {}),
				files: selection.selected,
				...(skim && skim.length > 0 ? { skim } : {}),
				...(chunks && chunks.length > 0 ? { chunks } : {}),
				overflow: selection.overflow.length,
				brief: this.work.briefFile(id),
				findings: this.work.findingFile(id),
				status: pending.includes(id) ? "pending" : "done",
			};
		});

		const summary = this.work.readContextSummary();
		const metadata = buildRunMetadata({
			config: this.project.raw,
			briefs: this.readBriefs(),
			aiPlanHash: this.currentAiPlanHash(),
			business: this.currentBusiness(),
			model: this.currentModel(ai),
			// No prepare os hashes são todos frescos; herdar do ciclo anterior
			// manteria, por exemplo, o modelo do harness antigo.
			previous: selections ? null : this.previousMetadata(),
		});
		const manifest = {
			branch: this.review.branch,
			slug: this.review.slug,
			base: this.options.base,
			head: this.options.head,
			headSha: classification.headSha,
			metadata,
			generatedAt: systemClock(),
			outputFormat: OUTPUT_FORMAT_PATH,
			budget: { maxFilesPerBrief, filesOverBudget },
			churn: view.churnTotals,
			incremental:
				classification.mode === "incremental"
					? {
							from: classification.reviewedFrom,
							changedFiles: Object.keys(classification.files).length,
							carried: classification.carryover?.length ?? 0,
						}
					: undefined,
			watchdogs,
			context: summary
				? { summarized: true, source: summary.source ?? null }
				: { summarized: false, source: null },
			business: business ?? null,
			ingestion:
				ingest &&
				(ingest.coerced.length > 0 ||
					(ingest.dropped?.length ?? 0) > 0 ||
					ingest.raw !== undefined ||
					(ingest.coverage?.length ?? 0) > 0)
					? ingest
					: undefined,
			jev: jev.available
				? {
						available: true,
						model: jev.model,
						threshold: jev.threshold,
						analyzedFiles: jev.analyzedFiles,
						candidates: jev.candidates.length,
						skipped: jev.skipped?.length ?? 0,
					}
				: { available: false, reason: jev.reason },
			ast: ast ?? {
				enabled: false,
				languages: [],
				files: 0,
				impact: { affectedFiles: 0, importers: 0, exportedChanges: 0 },
			},
			ai,
			deleted: classification.deleted,
			unclassified: classification.unclassified,
			excludedCount: classification.excludedCount,
		};

		this.storage.writeArtifact(this.review.id, {
			name: "manifest.json",
			kind: "manifest",
			content: `${JSON.stringify(manifest, null, 2)}\n`,
		});
	}

	/** Briefs do staging (id → conteúdo) para o hash do prompt entregue. */
	private readBriefs(): Record<string, string> | undefined {
		try {
			const names = readdirSync(this.work.briefsDir)
				.filter((name) => name.endsWith(".md"))
				.sort();
			if (names.length === 0) return undefined;
			const briefs: Record<string, string> = {};
			for (const name of names) {
				briefs[name.slice(0, -3)] = readFileSync(
					join(this.work.briefsDir, name),
					"utf8",
				);
			}
			return briefs;
		} catch {
			return undefined;
		}
	}

	/** Hash dos planos de IA persistidos (`ai-briefs.json`), independente do prompt base. */
	private currentAiPlanHash(): string | undefined {
		const artifact = this.storage.readArtifact(this.review.id, "ai-briefs.json");
		if (!artifact) return undefined;
		try {
			const parsed = JSON.parse(artifact.content) as {
				plans?: Record<string, unknown>;
			};
			const plans = parsed.plans;
			if (!plans || typeof plans !== "object" || Array.isArray(plans)) {
				return undefined;
			}
			if (Object.keys(plans).length === 0) return undefined;
			return aiPlanHashOf(plans);
		} catch {
			return undefined;
		}
	}

	/** Modelo de intenção vigente (staging ou artefato persistido). */
	private currentBusiness(): BusinessSummary | null {
		const staged = this.work.readBusinessSummary();
		if (staged) return staged;
		const artifact = this.storage.readArtifact(this.review.id, BUSINESS_SUMMARY_FILE);
		if (!artifact) return null;
		try {
			return parseBusinessSummary(
				JSON.parse(artifact.content),
				"deterministic",
				this.review.headSha ?? this.review.reviewedSha,
			);
		} catch {
			return null;
		}
	}

	/** Modelo efetivo da revisão (hunt local quando presente, senão IA do prepare). */
	private currentModel(ai?: ManifestAi): string | undefined {
		const artifact = this.storage.readArtifact(this.review.id, "hunt-report.json");
		if (artifact) {
			try {
				const parsed = JSON.parse(artifact.content) as { model?: unknown };
				if (typeof parsed.model === "string" && parsed.model.trim()) {
					return parsed.model;
				}
			} catch {
				// Metadado de diagnóstico: fallback para o modelo da IA.
			}
		}
		return ai?.model;
	}

	/** Metadados do manifesto anterior (prepare preserva no finalize). */
	private previousMetadata(): RunMetadata | null {
		const artifact = this.storage.readArtifact(this.review.id, "manifest.json");
		if (!artifact) return null;
		try {
			const parsed = JSON.parse(artifact.content) as { metadata?: RunMetadata };
			return parsed.metadata ?? null;
		} catch {
			return null;
		}
	}

	/** Recortes de arquivos gravados no manifesto anterior (prepare). */
	private previousSelections(): Map<string, ManifestFileSelection> {
		const artifact = this.storage.readArtifact(this.review.id, "manifest.json");
		if (!artifact) return new Map();
		try {
			const parsed = JSON.parse(artifact.content) as {
				watchdogs?: {
					id?: string;
					files?: string[];
					skim?: string[];
					chunks?: ManifestChunk[];
					overflow?: number;
				}[];
			};
			const selections = new Map<string, ManifestFileSelection>();
			for (const watchdog of parsed.watchdogs ?? []) {
				if (!watchdog.id) continue;
				selections.set(watchdog.id, {
					selected: watchdog.files ?? [],
					skim: watchdog.skim ?? [],
					chunks: watchdog.chunks ?? [],
					// O manifesto guarda só a contagem do excedente.
					overflow: Array.from({ length: watchdog.overflow ?? 0 }, () => ""),
				});
			}
			return selections;
		} catch {
			return new Map();
		}
	}
}
