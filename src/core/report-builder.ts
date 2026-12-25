/**
 * Relatórios JSON dos watchdogs: tipos, validação, normalização e dedupe.
 *
 * Entrypoint: `cli/review.ts` (via `core/orchestrator.ts`). A renderização do
 * resumo final vive em `core/renderers/resume-renderer.ts`.
 *
 * Schema dos watchdogs: asset `OUTPUT-FORMAT.md` (embarcado em `src/skill/`).
 */

import { anchorContentKey, buildAnchor } from "./finding-anchor";
import {
	declaredFilePath,
	isDeclaredRule,
	isDistinctAnchor,
	isNearDuplicate,
	normalizeFindingPath,
	occurrenceKey,
	outweighs,
	overlapRatio,
	textTokens,
} from "./finding-identity";
import { SEVERITY_ORDER, type Severity, severityRank } from "./types";
import { type FindingVerification, isInconclusive } from "./verdicts";

/**
 * Entrada de `skipped` com motivo legível (`arquivo (budget)`, `arquivo — X`).
 * Sem motivo, o arquivo não conta como cobertura declarada.
 */
const SKIPPED_WITH_REASON = /\(\s*[^)]+\)\s*$|\s(?:—|–|-|:)\s*\S/;

/** Origem do finding: regra explícita, consistência lógica ou domínio. */
export type FindingBasis = "rule" | "logic" | "domain";

export type Finding = {
	/** Id curto do finding (preenchido no `--finalize`; usado pela triagem). */
	id?: string;
	/** Id estável da regra no watchdog (`Rule.id`) — resolve a regra sem depender do texto. */
	ruleId?: string;
	rule: string;
	severity: Severity;
	file: string;
	line?: number;
	message: string;
	action: string;
	evidence?: string;
	/** Gatilho concreto que expõe o gap (obrigatório para `blocking` fora de regra). */
	scenario?: string;
	/** Consequência observável do gap. */
	impact?: string;
	/** Confiança do revisor (0–1). */
	confidence?: number;
	/** Origem do achado; inferida pelo prefixo `Lógica:`/`Domínio:` quando ausente. */
	basis?: FindingBasis;
	/**
	 * Classe de impacto de um finding emergente (`flow-break`/`contract-drift`/
	 * `degradation`/`cosmetic`). Define a severidade fora de regra — ver
	 * `core/severity.ts`; o valor emitido em `severity` é ignorado quando presente.
	 */
	impactClass?: string;
	/** Confirmado com prova por uma sessão independente (verificador). */
	corroborated?: boolean;
	/** Resultado da verificação independente (quando rodou). */
	verification?: FindingVerification;
	/**
	 * O trecho citado em `evidence` não foi localizado no arquivo (conferência do
	 * finalize). O achado continua válido — o revisor confere antes de corrigir.
	 */
	evidenceUnverified?: boolean;
	/**
	 * Commit em que o achado foi observado (interno). Preenchido nos carry-over
	 * do review incremental — preserva a referência para a verificação (verify).
	 */
	foundAtSha?: string;
};

export type WatchdogReport = {
	watchdogId: string;
	reviewedFiles: string[];
	/** Arquivos pulados **com motivo** (`arquivo (motivo)`), contam na cobertura. */
	skipped: string[];
	/**
	 * Entradas de `skipped` sem motivo — não contam como cobertura declarada.
	 * Um arquivo "pulado" sem razão é lacuna, não declaração.
	 */
	skippedWithoutReason?: string[];
	findings: Finding[];
};

/** Achado deduplicado, com todos os watchdogs que o apontaram. */
export type MergedFinding = Finding & {
	watchdogs: string[];
	/**
	 * Ocorrências do mesmo achado colapsadas neste item (>1 = repetição).
	 * Vira `count` na triagem; a `line` guarda só a primeira ocorrência.
	 */
	occurrences?: number;
};

/** Resumo do contexto da PR (objetivo/motivação/resumo das alterações), gravado pelo subagente. */
export type ContextSummary = {
	available: boolean;
	source?: {
		number?: number;
		title?: string;
		url?: string;
		base?: string;
		head?: string;
	};
	objective?: string;
	motivation?: string;
	changeSummary?: string[];
	/** Etapas que o autor declarou para depois (código ainda sem uso). */
	planned?: string[];
	/** Riscos que o autor já conhece e aceitou. */
	risks?: string[];
	/** Limites e decisões declarados pelo autor. */
	limits?: string[];
};

const VALID_SEVERITIES = new Set<string>(SEVERITY_ORDER);

/**
 * Limites do resumo da PR: o contexto abre o relatório e o resumo final, mas
 * não pode inflar os briefs — a injeção nos briefs é recortada em `brief.ts`.
 */
const CONTEXT_LIMITS = {
	objective: 400,
	motivation: 480,
	changeSummaryItem: 240,
	changeSummaryItems: 6,
	declaredItem: 280,
	declaredItems: 8,
} as const;

/** Um achado não provado não esconde o repetido que se sustentou. */
function mergeVerification(
	preferred: FindingVerification | undefined,
	other: FindingVerification | undefined,
): FindingVerification | undefined {
	if (isInconclusive(preferred) && other && !isInconclusive(other)) return other;
	return preferred ?? other;
}

/** Corta `value` em `max` caracteres, sinalizando com reticências. */
function truncate(value: string, max: number): string {
	return value.length <= max ? value : `${value.slice(0, max - 1).trimEnd()}…`;
}

// ---------------------------------------------------------------------------
// Helpers exportados (testáveis)
// ---------------------------------------------------------------------------

/** `feature/add-webhook` → `feature-add-webhook`. */
export function sanitizeBranch(branch: string): string {
	return branch
		.trim()
		.replace(/[/\\]+/g, "-")
		.replace(/[^a-zA-Z0-9._-]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.toLowerCase();
}

/** Normaliza o rótulo de uma variante A/B (`baseline` → `baseline`). */
export function sanitizeVariant(variant: string): string {
	return variant
		.trim()
		.replace(/[^a-zA-Z0-9._-]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.toLowerCase()
		.slice(0, 32);
}

/** Hash curto e estável (FNV-1a) para desambiguar slugs de variantes. */
function shortHash(value: string): string {
	let hash = 2166136261;
	for (let index = 0; index < value.length; index++) {
		hash ^= value.charCodeAt(index);
		hash = Math.imul(hash, 16777619);
	}
	return (hash >>> 0).toString(16).padStart(6, "0").slice(0, 6);
}

/**
 * Slug da run (diretório do backend de arquivos e URL da UI).
 *
 * Run principal: slug da branch. Variante A/B: `branch--variante-<hash>` — o
 * hash garante unicidade mesmo quando dois rótulos sanitizam para o mesmo texto.
 */
export function reviewSlug(branch: string, variant?: string): string {
	const base = sanitizeBranch(branch);
	const label = variant?.trim() ? sanitizeVariant(variant) : "";
	if (!label) return base;
	return `${base}--${label}-${shortHash(`${branch}\u0000${variant?.trim() ?? ""}`)}`;
}

/** Correção aplicada na leitura de um finding (registrada no manifesto). */
export type FindingCoercion = {
	/** Arquivo citado pelo finding (vazio quando o achado é descartado). */
	file: string;
	/** Campo do finding que foi corrigido. */
	field: string;
	/** Por que o valor emitido não foi aceito. */
	reason: string;
};

type CoercionSink = (coercion: FindingCoercion) => void;

/** Texto não vazio (sem espaços nas pontas) ou `undefined`. */
function textOf(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/**
 * Finding tolerante: o relatório do watchdog nunca é descartado por detalhe
 * cosmético — cada correção é reportada para o manifesto.
 *
 * Descarte só acontece quando não há como identificar o achado (`file` ausente)
 * ou quando não há `rule` nem `message`. `action` cai no `message` e `rule`
 * cai no `message` (e vice-versa).
 */
function coerceFinding(item: unknown): {
	finding: Finding;
	coercions: FindingCoercion[];
} | null {
	if (typeof item !== "object" || item === null) return null;
	const raw = item as Record<string, unknown>;

	const file = textOf(raw.file);
	const fileKey = file ?? "";
	const coercions: FindingCoercion[] = [];
	const note = (field: string, reason: string): void => {
		coercions.push({ file: fileKey, field, reason });
	};

	if (!file) return null;
	const message = textOf(raw.message);
	const rule = textOf(raw.rule);
	if (!rule && !message) return null;

	if (!rule) note("rule", "ausente — usando 'message'");
	if (!message) note("message", "ausente — usando 'rule'");

	const resolvedRule = rule ?? (message as string);
	const resolvedMessage = message ?? resolvedRule;

	let action = textOf(raw.action);
	if (!action) {
		action = resolvedMessage;
		note("action", "ausente — usando 'message'");
	}

	let severity = textOf(raw.severity);
	if (!severity || !VALID_SEVERITIES.has(severity)) {
		note("severity", `'${severity ?? ""}' inválida — derivada da regra/impactClass`);
		severity = "attention";
	}

	let line: number | undefined;
	if (typeof raw.line === "number" && Number.isFinite(raw.line)) {
		line = raw.line;
	} else if (typeof raw.line === "string" && /^\d+$/.test(raw.line.trim())) {
		line = Number(raw.line.trim());
		note("line", "string numérica convertida em número");
	}

	const basisRaw = textOf(raw.basis);
	const basis =
		basisRaw === "rule" || basisRaw === "logic" || basisRaw === "domain"
			? basisRaw
			: undefined;
	if (basisRaw && !basis) {
		note("basis", `'${basisRaw}' desconhecido — inferido pela regra`);
	}

	return {
		coercions,
		finding: {
			ruleId: textOf(raw.ruleId)?.toLowerCase(),
			rule: resolvedRule,
			severity: severity as Severity,
			file,
			line,
			message: resolvedMessage,
			action,
			evidence: textOf(raw.evidence),
			scenario: textOf(raw.scenario),
			impact: textOf(raw.impact),
			impactClass: textOf(raw.impactClass),
			corroborated: raw.corroborated === true ? true : undefined,
			confidence: typeof raw.confidence === "number" ? raw.confidence : undefined,
			basis,
		},
	};
}

/** Infere a origem do finding pelo prefixo reservado da regra. */
export function inferBasis(rule: string): FindingBasis {
	const text = rule.trim().toLowerCase();
	if (text.startsWith("lógica:") || text.startsWith("logica:")) return "logic";
	if (text.startsWith("domínio:") || text.startsWith("dominio:")) return "domain";
	return "rule";
}

/**
 * Normaliza um finding e aplica a política de severidade: fora de regra,
 * `blocking` exige `scenario` + `evidence`; sem os dois, rebaixa para
 * `attention`. A regra explícita mantém a severidade declarada pelo watchdog.
 */
export function normalizeFinding(
	finding: Finding,
	onWarn: (message: string) => void = () => {},
): Finding {
	const basis = finding.basis ?? inferBasis(finding.rule);
	const confidence =
		finding.confidence === undefined
			? undefined
			: Math.min(1, Math.max(0, finding.confidence));
	// Caminho canônico na ingestão: `./src/x.ts` e `src/x.ts` são o mesmo arquivo
	// (dedupe, escopo do diff e âncora dependem disso).
	const normalized: Finding = {
		...finding,
		file: normalizeFindingPath(finding.file),
		ruleId: finding.ruleId?.trim().toLowerCase() || undefined,
		basis,
		confidence,
	};
	if (basis !== "rule" && normalized.severity === "blocking") {
		const proven = Boolean(
			normalized.scenario?.trim() && normalized.evidence?.trim(),
		);
		if (!proven) {
			normalized.severity = "attention";
			onWarn(
				`[report-builder] ${finding.file}: finding ${basis} sem cenário+evidência rebaixado para attention.`,
			);
		}
	}
	return normalized;
}

/** Valida e normaliza um relatório. Retorna null se inválido. */
export function parseWatchdogReport(
	raw: unknown,
	source: string,
	onError: (message: string) => void = () => {},
	onCoerce: CoercionSink = () => {},
): WatchdogReport | null {
	if (typeof raw !== "object" || raw === null) {
		onError(`[report-builder] ${source}: não é um objeto JSON`);
		return null;
	}
	const obj = raw as Record<string, unknown>;
	if (typeof obj.watchdogId !== "string") {
		onError(`[report-builder] ${source}: campo 'watchdogId' ausente`);
		return null;
	}
	if (!Array.isArray(obj.findings)) {
		onError(`[report-builder] ${source}: campo 'findings' ausente`);
		return null;
	}

	const findings: Finding[] = [];
	for (const item of obj.findings) {
		const coerced = coerceFinding(item);
		if (!coerced) {
			const raw = (item ?? {}) as Record<string, unknown>;
			const file = typeof raw.file === "string" ? raw.file : "";
			onCoerce({
				file,
				field: "finding",
				reason: "descartado: sem 'file' ou sem 'rule'/'message'",
			});
			onError(
				`[report-builder] ${source}: finding sem 'file' ou sem 'rule'/'message' ignorado`,
			);
			continue;
		}
		for (const coercion of coerced.coercions) onCoerce(coercion);
		findings.push(normalizeFinding(coerced.finding, onError));
	}

	const paths = (value: unknown): string[] =>
		Array.isArray(value)
			? value
					.filter((item): item is string => typeof item === "string")
					.map(normalizeFindingPath)
			: [];

	// `skipped` pode vir como `"arquivo (motivo)"` ou como objeto
	// (`{ file, reason }`). Só entra na cobertura **com motivo**: arquivo pulado
	// sem razão é lacuna disfarçada (o watchdog "declarou" não ter olhado).
	const withoutReason: string[] = [];
	const skippedPaths = (value: unknown): string[] => {
		if (!Array.isArray(value)) return [];
		const result: string[] = [];
		const markMissingReason = (path: string): void => {
			withoutReason.push(path);
			onCoerce({
				file: path,
				field: "skipped",
				reason: "sem motivo: não conta como cobertura",
			});
		};
		for (const item of value) {
			if (typeof item === "string") {
				const path = declaredFilePath(item);
				if (!path) continue;
				if (!SKIPPED_WITH_REASON.test(item)) {
					markMissingReason(path);
					continue;
				}
				result.push(normalizeFindingPath(item));
				continue;
			}
			if (typeof item !== "object" || item === null) continue;
			const record = item as Record<string, unknown>;
			const file = textOf(record.file) ?? textOf(record.path);
			if (!file) continue;
			const reason = textOf(record.reason) ?? textOf(record.motivo);
			const path = normalizeFindingPath(file);
			if (!reason) {
				markMissingReason(path);
				continue;
			}
			result.push(`${path} (${reason})`);
		}
		return result;
	};

	return {
		watchdogId: obj.watchdogId,
		reviewedFiles: paths(obj.reviewedFiles),
		skipped: skippedPaths(obj.skipped),
		...(withoutReason.length > 0 ? { skippedWithoutReason: withoutReason } : {}),
		findings,
	};
}

/**
 * Valida/normaliza o `context-summary.json` do subagente de contexto.
 * Retorna null se indisponível ou sem conteúdo útil — a seção é omitida.
 * Aplica limites de tamanho: o resumo precisa ser curto para não confundir o
 * watchdog humano nem estourar o contexto da IA watchdog (briefs + relatório).
 */
export function parseContextSummary(raw: unknown): ContextSummary | null {
	if (typeof raw !== "object" || raw === null) return null;
	const obj = raw as Record<string, unknown>;
	if (obj.available !== true) return null;

	const text = (value: unknown, max = Number.POSITIVE_INFINITY): string | undefined => {
		const trimmed = typeof value === "string" ? value.trim() : "";
		return trimmed.length > 0 ? truncate(trimmed, max) : undefined;
	};
	const objective = text(obj.objective, CONTEXT_LIMITS.objective);
	const motivation = text(obj.motivation, CONTEXT_LIMITS.motivation);
	const changeSummary = (Array.isArray(obj.changeSummary) ? obj.changeSummary : [])
		.map((item) => text(item, CONTEXT_LIMITS.changeSummaryItem))
		.filter((item): item is string => item !== undefined)
		.slice(0, CONTEXT_LIMITS.changeSummaryItems);

	const declared = (value: unknown): string[] | undefined => {
		const items = (Array.isArray(value) ? value : [])
			.map((item) => text(item, CONTEXT_LIMITS.declaredItem))
			.filter((item): item is string => item !== undefined)
			.slice(0, CONTEXT_LIMITS.declaredItems);
		return items.length > 0 ? items : undefined;
	};
	const planned = declared(obj.planned);
	const risks = declared(obj.risks);
	const limits = declared(obj.limits);

	if (!objective && !motivation && changeSummary.length === 0) return null;

	const src = (obj.source ?? {}) as Record<string, unknown>;
	const source = {
		number: typeof src.number === "number" ? src.number : undefined,
		title: text(src.title),
		url: text(src.url),
		base: text(src.base),
		head: text(src.head),
	};

	return {
		available: true,
		source,
		objective,
		motivation,
		changeSummary,
		...(planned ? { planned } : {}),
		...(risks ? { risks } : {}),
		...(limits ? { limits } : {}),
	};
}

/** Uma fusão do dedupe (quem sumiu e em quem). */
export type DedupeMerge = {
	watchdogId: string;
	file: string;
	rule: string;
	/** Achado que absorveu a ocorrência (`regra` no arquivo). */
	mergedInto: string;
	/** Camada que fundiu (`mesma-causa` quando veio da terceira camada). */
	reason?: "mesma-causa";
};

/** Duplicatas colapsadas por camada (diagnóstico do `--finalize`). */
export type DedupeStats = {
	/** Mesmo arquivo + mesma regra (a linha é cache, não identidade). */
	collapsedByRule: number;
	/** Mesmo trecho ancorado descrito por dois achados emergentes. */
	collapsedByAnchor: number;
	/** Mesmo trecho e mesmo remédio/símbolo (defeito único com N redações). */
	collapsedByCause: number;
	/** Detalhe auditável de cada fusão (vai para `manifest.ingestion.dropped`). */
	merged?: DedupeMerge[];
};

/** Opções do dedupe. */
export type DedupeOptions = {
	/**
	 * Leitor do arquivo alterado. Sem ele roda só a camada (arquivo, regra) —
	 * a camada por âncora precisa do conteúdo para localizar o trecho.
	 */
	readFile?: (file: string) => string | null;
	/** Ajuste da camada por causa raiz (janela de linhas / remédio). */
	rootCause?: RootCauseOptions;
};

/** Resultado do dedupe, com as contagens de colapso. */
export type DedupeResult = {
	findings: MergedFinding[];
	stats: DedupeStats;
};

/**
 * Une dois achados do MESMO problema.
 *
 * O representante é o mais forte (`outweighs`: regra declarada > domínio >
 * lógica, depois severidade). A regra declarada define texto, ação e severidade
 * — ela é a fonte da política do projeto. Watchdogs e ocorrências sempre se
 * somam; campos complementares nunca se perdem.
 */
function mergeDuplicate(existing: MergedFinding, incoming: MergedFinding): MergedFinding {
	const watchdogs = [...existing.watchdogs];
	for (const watchdog of incoming.watchdogs) {
		if (!watchdogs.includes(watchdog)) watchdogs.push(watchdog);
	}
	const preferred = outweighs(incoming, existing) ? incoming : existing;
	const other = preferred === incoming ? existing : incoming;
	const confidence = Math.max(preferred.confidence ?? 0, other.confidence ?? 0);
	return {
		...other,
		...preferred,
		watchdogs,
		occurrences: (existing.occurrences ?? 1) + (incoming.occurrences ?? 1),
		ruleId: preferred.ruleId ?? other.ruleId,
		line: preferred.line ?? other.line,
		evidence: preferred.evidence ?? other.evidence,
		scenario: preferred.scenario ?? other.scenario,
		impact: preferred.impact ?? other.impact,
		impactClass: preferred.impactClass ?? other.impactClass,
		foundAtSha: preferred.foundAtSha ?? other.foundAtSha,
		corroborated: preferred.corroborated ?? other.corroborated,
		verification: mergeVerification(preferred.verification, other.verification),
		confidence: confidence > 0 ? confidence : undefined,
	};
}

/** Chave do trecho ancorado (`arquivo|âncora`), ou null sem âncora distinta. */
function anchoredKey(
	finding: MergedFinding,
	readFile: (file: string) => string | null,
): string | null {
	const file = normalizeFindingPath(finding.file);
	const content = readFile(file);
	if (!content) return null;
	const anchor = buildAnchor(content, finding.line, finding.evidence);
	if (!anchor || !isDistinctAnchor(anchor.snippet)) return null;
	return `${file}|${anchorContentKey(anchor)}`;
}

/** Ordena por severidade, arquivo e linha (a ordem de exibição). */
function sortFindings(findings: MergedFinding[]): MergedFinding[] {
	return findings.sort((a, b) => {
		const bySeverity = severityRank(a.severity) - severityRank(b.severity);
		if (bySeverity !== 0) return bySeverity;
		if (a.file !== b.file) return a.file.localeCompare(b.file);
		return (a.line ?? 0) - (b.line ?? 0);
	});
}

/**
 * Camada 3 do relatório — grupos de achados que descrevem o mesmo defeito com
 * texto diferente.
 *
 * **Não mescla**: o mesmo trecho pode abrigar assuntos distintos (um achado de
 * testabilidade e um bug concreto ancorados na mesma linha colapsam sob
 * qualquer limiar de similaridade textual). O `--finalize` usa isto para
 * avisar o revisor; a decisão de consolidar é humana.
 */
export function nearbyDuplicateGroups(
	findings: readonly MergedFinding[],
): MergedFinding[][] {
	const groups: MergedFinding[][] = [];
	for (const finding of findings) {
		const group = groups.find((members) =>
			members.some((member) => isNearDuplicate(member, finding)),
		);
		if (group) group.push(finding);
		else groups.push([finding]);
	}
	return groups.filter((group) => group.length > 1);
}

/**
 * Deduplica achados em três camadas determinísticas, mesclando atribuição de
 * watchdogs.
 *
 * 1. **(arquivo, regra)** — a linha não entra na chave: o mesmo anti-padrão
 *    apontado em N trechos do mesmo arquivo é UM achado com N ocorrências.
 * 2. **trecho ancorado** — mesmo código, ambos os achados emergentes.
 * 3. **mesma causa** — mesmo trecho (±3 linhas) com o mesmo remédio ou o mesmo
 *    símbolo citado, mesmo quando as regras diferem (`cycle-manager:584` saía
 *    6× para ~3 assuntos).
 *
 * Paráfrases entre watchdogs de **arquivos diferentes** NÃO são mescladas: o
 * mesmo defeito pode se manifestar na guarda e no chamador, e cada âncora é útil
 * para corrigir. Ver `nearbyDuplicateGroups`.
 */
export function dedupeFindingsWithStats(
	reports: readonly WatchdogReport[],
	options: DedupeOptions = {},
): DedupeResult {
	const stats: DedupeStats = {
		collapsedByRule: 0,
		collapsedByAnchor: 0,
		collapsedByCause: 0,
		merged: [],
	};

	const byRule = new Map<string, MergedFinding>();
	for (const report of reports) {
		for (const finding of report.findings) {
			const key = occurrenceKey(finding);
			const current: MergedFinding = { ...finding, watchdogs: [report.watchdogId] };
			const existing = byRule.get(key);
			if (!existing) {
				byRule.set(key, current);
				continue;
			}
			byRule.set(key, mergeDuplicate(existing, current));
			stats.collapsedByRule++;
			stats.merged?.push({
				watchdogId: report.watchdogId,
				file: finding.file,
				rule: finding.rule,
				mergedInto: `${existing.rule} (${existing.file})`,
			});
		}
	}

	const readFile = options.readFile;
	const anchored: MergedFinding[] = [];
	if (readFile) {
		const byAnchor = new Map<string, number>();
		for (const finding of byRule.values()) {
			const key = anchoredKey(finding, readFile);
			const index = key === null ? undefined : byAnchor.get(key);
			if (key === null || index === undefined) {
				if (key !== null) byAnchor.set(key, anchored.length);
				anchored.push(finding);
				continue;
			}
			const existing = anchored[index];
			if (!existing) {
				anchored.push(finding);
				continue;
			}
			// Dois achados com regra declarada no mesmo trecho: regras diferentes.
			if (isDeclaredRule(existing.rule) || isDeclaredRule(finding.rule)) {
				anchored.push(finding);
				continue;
			}
			anchored[index] = mergeDuplicate(existing, finding);
			stats.collapsedByAnchor++;
			stats.merged?.push({
				watchdogId: finding.watchdogs[0] ?? "?",
				file: finding.file,
				rule: finding.rule,
				mergedInto: `${existing.rule} (${existing.file})`,
			});
		}
	} else {
		anchored.push(...byRule.values());
	}

	// Camada 3: mesmo trecho + mesmo remédio/símbolo ⇒ mesmo defeito, mesmo com
	// regras diferentes (o texto da regra é atribuição, não assunto).
	const byCause: MergedFinding[] = [];
	for (const finding of anchored) {
		const index = byCause.findIndex((existing) =>
			sameRootCause(existing, finding, options.rootCause),
		);
		const existing = index >= 0 ? byCause[index] : undefined;
		if (!existing) {
			byCause.push(finding);
			continue;
		}
		byCause[index] = mergeDuplicate(existing, finding);
		stats.collapsedByCause++;
		stats.merged?.push({
			watchdogId: finding.watchdogs[0] ?? "?",
			file: finding.file,
			rule: finding.rule,
			mergedInto: `${existing.rule} (${existing.file})`,
			reason: "mesma-causa",
		});
	}

	return { findings: sortFindings(byCause), stats };
}

/** Decisão do dedupe por causa raiz. */
export type RootCauseOptions = {
	/** Janela de linhas para considerar o mesmo trecho. */
	window?: number;
	/** Sobreposição mínima do remédio (`action`). */
	actionRatio?: number;
};

/** Janela default: o mesmo defeito é reportado com poucas linhas de diferença. */
const SAME_CAUSE_WINDOW = 3;

/** Remédio praticamente igual (o mesmo "o que fazer"). */
const SAME_CAUSE_ACTION_RATIO = 0.6;

/**
 * `true` quando dois achados do mesmo trecho descrevem o **mesmo defeito**.
 *
 * O sinal é o **remédio**: `action` praticamente igual (mesmo vocabulário, ≥60%
 * de sobreposição com 8+ tokens em comum). A regra é atribuição, não assunto —
 * `must-efeito-centralizado` e `must-estado-derivado` podem apontar o mesmo
 * update inline.
 *
 * Deliberadamente **não** usa símbolo citado nem similaridade de mensagem:
 * atomicidade × efeitos do dono citam o mesmo `OrderStatusUpdater` no mesmo
 * trecho e são dois defeitos (`cycle-manager:584`). Consolidar assuntos
 * distintos exige causa raiz **declarada** pelo watchdog, não heurística.
 *
 * A fusão preserva o melhor (severidade/confiança/ocorrências) e é registrada
 * em `manifest.ingestion.dropped`. Só vale no **mesmo arquivo**: o defeito pode
 * se manifestar em arquivos distintos (guarda × chamador) e cada âncora é útil
 * para corrigir.
 */
export function sameRootCause(
	a: MergedFinding,
	b: MergedFinding,
	options: RootCauseOptions = {},
): boolean {
	if (normalizeFindingPath(a.file) !== normalizeFindingPath(b.file)) return false;
	if (a.line === undefined || b.line === undefined) return false;
	const window = options.window ?? SAME_CAUSE_WINDOW;
	if (Math.abs(a.line - b.line) > window) return false;

	const ratio = options.actionRatio ?? SAME_CAUSE_ACTION_RATIO;
	if (ratio <= 0) return false;
	return overlapRatio(textTokens(a.action), textTokens(b.action)) >= ratio;
}

/** Deduplica achados e devolve só a lista (sem as contagens). */
export function dedupeFindings(
	reports: readonly WatchdogReport[],
	options: DedupeOptions = {},
): MergedFinding[] {
	return dedupeFindingsWithStats(reports, options).findings;
}
