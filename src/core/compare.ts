/**
 * Comparação A/B de duas revisões da mesma branch (funções puras).
 *
 * O objetivo é responder "o que mudou entre as duas execuções?" sem tentar
 * eleger um vencedor: conta achados por severidade, cobertura, tempo e tokens,
 * e lista o que apareceu/sumiu entre A e B.
 */

import { normalizeLine } from "./finding-anchor";
import {
	isDistinctAnchor,
	normalizeFindingPath,
	overlapRatio,
	ruleIdentityKey,
	textTokens,
} from "./finding-identity";
import { type RunDivergence, type RunMetadata, runDivergences } from "./run-metadata";
import { SEVERITY_ORDER, type Severity } from "./types";

/** Finding normalizado para a comparação. */
export type ComparisonFinding = {
	fingerprint: string;
	rule: string;
	/** Id estável da regra (`Rule.id`) quando o achado veio de uma regra. */
	ruleId?: string;
	severity: Severity;
	file: string;
	line?: number;
	message: string;
	/** Ação sugerida — texto auxiliar do casamento por similaridade. */
	action?: string;
	/** Trecho ancorado (sem a linha) — base do casamento por conteúdo. */
	anchorSnippet?: string;
	watchdogs: readonly string[];
};

/** Como dois achados das duas execuções foram casados. */
export type MatchReason = "fingerprint" | "rule" | "anchor" | "text";

/** Par casado entre A e B. `fingerprint`/`rule` são o mesmo defeito com segurança. */
export type ComparisonMatch = {
	a: ComparisonFinding;
	b: ComparisonFinding;
	reason: MatchReason;
};

/** Snapshot de uma execução (uma das pontas do A/B). */
export type ReviewSnapshot = {
	/** Rótulo exibido (`A`, `B` ou a variante). */
	label: string;
	slug: string;
	branch: string;
	variant?: string;
	headSha?: string;
	model?: string;
	/** Hashes de comparabilidade gravados no `manifest.json`. */
	metadata?: RunMetadata;
	/** Achados presentes no último relatório. */
	findings: readonly ComparisonFinding[];
	bySeverity: Record<Severity, number>;
	coverage: { watchdogs: number; files: number; overflow: number };
	/** Duração do ciclo (`startedAt` → `reviewedAt`), quando medida. */
	durationMs?: number;
	/** Duração do prepare (`prepare-report.json`). */
	prepareMs?: number;
	/** Duração do harness maki (`hunt-report.json`). */
	huntMs?: number;
	/**
	 * Diagnóstico do harness local: checklist de intenção e cobertura declarada.
	 * Ausente no modo skill (não há `hunt-report.json`).
	 */
	harness?: {
		checksExpected?: number;
		checksVerified?: number;
		checksGaps?: number;
		reviewedFiles?: number;
		skippedFiles?: number;
		undeclaredFiles?: number;
		businessScore?: number;
		/** Custo somado das passadas extras (checklist + segunda opinião). */
		extraCostUsd?: number;
		/** Findings adicionados pela segunda opinião. */
		secondOpinionFindings?: number;
	};
	tokens?: number;
	costUsd?: number;
};

/** Resultado da comparação. */
export type ReviewComparison = {
	branch: string;
	headSha?: string;
	a: ReviewSnapshot;
	b: ReviewSnapshot;
	onlyA: readonly ComparisonFinding[];
	onlyB: readonly ComparisonFinding[];
	/** Mesmo defeito com identidade forte (fingerprint ou regra + arquivo). */
	common: readonly ComparisonMatch[];
	/** Provável mesmo defeito (trecho ancorado com texto compatível, ou texto sobreposto). */
	probable: readonly ComparisonMatch[];
	severityChanged: readonly { a: ComparisonFinding; b: ComparisonFinding }[];
	/** Divergências de commit/config/prompt/modelo/intent que pedem cautela. */
	incomparabilities: readonly RunDivergence[];
};

/**
 * Limiar de sobreposição textual para casar dois achados como **prováveis**.
 * Abaixo disso, descrições diferentes no mesmo arquivo são achados distintos.
 */
const TEXT_MATCH_RATIO = 0.6;

/**
 * Limiar mínimo de sobreposição textual para o trecho ancorado valer como
 * casamento. O mesmo trecho pode abrigar assuntos distintos (um achado de
 * testabilidade e um bug na mesma linha): âncora sozinha não é equivalência.
 */
const ANCHOR_TEXT_RATIO = 0.25;

/** Tokens significativos que a âncora precisa compartilhar para corroborar. */
const ANCHOR_SHARED_TOKENS = 3;

/** Conta os achados por severidade. */
export function countBySeverity(
	findings: readonly ComparisonFinding[],
): Record<Severity, number> {
	const counts: Record<Severity, number> = {
		blocking: 0,
		attention: 0,
		suggestion: 0,
		nit: 0,
	};
	for (const finding of findings) counts[finding.severity]++;
	return counts;
}

/** Compara dois snapshots (ordem estável por severidade e caminho). */
export function buildComparison(a: ReviewSnapshot, b: ReviewSnapshot): ReviewComparison {
	const bByKey = new Map(b.findings.map((finding) => [finding.fingerprint, finding]));
	const onlyA: ComparisonFinding[] = [];
	const common: ComparisonMatch[] = [];
	const probable: ComparisonMatch[] = [];
	const severityChanged: { a: ComparisonFinding; b: ComparisonFinding }[] = [];
	const matchedB = new Set<string>();

	// Camada 1 — fingerprint exato: a identidade de conteúdo bate entre as runs.
	for (const finding of a.findings) {
		const other = bByKey.get(finding.fingerprint);
		if (!other) {
			onlyA.push(finding);
			continue;
		}
		common.push({ a: finding, b: other, reason: "fingerprint" });
		matchedB.add(other.fingerprint);
		if (finding.severity !== other.severity) {
			severityChanged.push({ a: finding, b: other });
		}
	}

	// Camadas 2–5 — mesma regra (reancorada), mesmo trecho e texto sobreposto.
	// A linha nunca identifica o achado: o mesmo defeito pode aparecer em outra
	// linha, com outra regra ou com o texto reescrito.
	const pool = b.findings.filter((finding) => !matchedB.has(finding.fingerprint));
	const unmatchedA: ComparisonFinding[] = [];
	for (const finding of onlyA) {
		const match = bestCandidate(finding, pool);
		if (!match) {
			unmatchedA.push(finding);
			continue;
		}
		pool.splice(pool.indexOf(match.b), 1);
		if (match.reason === "rule") {
			common.push({ a: finding, b: match.b, reason: "rule" });
		} else {
			probable.push({ a: finding, b: match.b, reason: match.reason });
		}
		if (finding.severity !== match.b.severity) {
			severityChanged.push({ a: finding, b: match.b });
		}
	}

	const sortFindings = (items: ComparisonFinding[]): ComparisonFinding[] =>
		[...items].sort(
			(x, y) =>
				SEVERITY_ORDER.indexOf(x.severity) - SEVERITY_ORDER.indexOf(y.severity) ||
				x.file.localeCompare(y.file) ||
				(x.line ?? 0) - (y.line ?? 0) ||
				x.rule.localeCompare(y.rule),
		);
	const sortMatches = (items: ComparisonMatch[]): ComparisonMatch[] =>
		[...items].sort(
			(x, y) =>
				SEVERITY_ORDER.indexOf(x.a.severity) -
					SEVERITY_ORDER.indexOf(y.a.severity) ||
				x.a.file.localeCompare(y.a.file) ||
				(x.a.line ?? 0) - (y.a.line ?? 0),
		);

	return {
		branch: a.branch,
		headSha: a.headSha ?? b.headSha,
		a,
		b,
		onlyA: sortFindings(unmatchedA),
		onlyB: sortFindings(pool),
		common: sortMatches(common),
		probable: sortMatches(probable),
		severityChanged: severityChanged.sort(
			(x, y) =>
				SEVERITY_ORDER.indexOf(x.a.severity) -
					SEVERITY_ORDER.indexOf(y.a.severity) ||
				x.a.file.localeCompare(y.a.file),
		),
		incomparabilities: runDivergences(a, b),
	};
}

/** Chave de regra do achado: `ruleId` quando houver, senão o texto normalizado. */
function ruleKeyOf(finding: ComparisonFinding): string {
	const ruleId = finding.ruleId?.trim().toLowerCase();
	if (ruleId) return `#${ruleId}`;
	return ruleIdentityKey(finding.rule);
}

/** Trecho ancorado utilizável como identidade (curto/ruidoso não conta). */
function anchorOf(finding: ComparisonFinding): string | null {
	const snippet = finding.anchorSnippet ? normalizeLine(finding.anchorSnippet) : "";
	return snippet && isDistinctAnchor(snippet) ? snippet : null;
}

/** Sobreposição textual das descrições (mesmo arquivo). */
function textSimilarityOf(a: ComparisonFinding, b: ComparisonFinding): number {
	const left = textTokens(`${a.message} ${a.action ?? ""}`);
	const right = textTokens(`${b.message} ${b.action ?? ""}`);
	return overlapRatio(left, right);
}

/**
 * Corroboração do trecho ancorado: exige vocabulário compartilhado de verdade.
 * `overlapRatio` tem piso alto (near-duplicate) e não serve aqui.
 */
function anchorsAgree(a: ComparisonFinding, b: ComparisonFinding): boolean {
	const left = textTokens(`${a.message} ${a.action ?? ""}`);
	const right = textTokens(`${b.message} ${b.action ?? ""}`);
	if (left.size === 0 || right.size === 0) return false;
	let shared = 0;
	for (const token of left) if (right.has(token)) shared++;
	if (shared < ANCHOR_SHARED_TOKENS) return false;
	return shared / Math.min(left.size, right.size) >= ANCHOR_TEXT_RATIO;
}

/** Melhor candidato de B para um achado de A (prioridade: regra → trecho → texto). */
function bestCandidate(
	finding: ComparisonFinding,
	pool: readonly ComparisonFinding[],
): { b: ComparisonFinding; reason: Exclude<MatchReason, "fingerprint"> } | null {
	const path = normalizeFindingPath(finding.file);
	const sameFile = pool.filter(
		(candidate) => normalizeFindingPath(candidate.file) === path,
	);
	if (sameFile.length === 0) return null;

	const ruleKey = ruleKeyOf(finding);
	if (ruleKey) {
		const byRule = sameFile.find((candidate) => ruleKeyOf(candidate) === ruleKey);
		if (byRule) return { b: byRule, reason: "rule" };
	}

	const anchor = anchorOf(finding);
	if (anchor) {
		const byAnchor = sameFile.find(
			(candidate) =>
				anchorOf(candidate) === anchor && anchorsAgree(finding, candidate),
		);
		if (byAnchor) return { b: byAnchor, reason: "anchor" };
	}

	let best: { b: ComparisonFinding; ratio: number } | null = null;
	for (const candidate of sameFile) {
		const ratio = textSimilarityOf(finding, candidate);
		if (ratio < TEXT_MATCH_RATIO) continue;
		if (!best || ratio > best.ratio) best = { b: candidate, ratio };
	}
	return best ? { b: best.b, reason: "text" } : null;
}

/** Duração legível (`820ms`, `12.3s`, `2m05s`). */
function formatMs(ms: number | undefined): string {
	if (ms === undefined || !Number.isFinite(ms)) return "—";
	const safe = Math.max(0, Math.round(ms));
	if (safe < 1_000) return `${safe}ms`;
	const seconds = safe / 1_000;
	if (seconds < 60) return `${seconds.toFixed(1)}s`;
	const minutes = Math.floor(seconds / 60);
	return `${minutes}m${String(Math.round(seconds % 60)).padStart(2, "0")}s`;
}

/** Contagem simples (`—` quando não medida). */
function formatCount(value: number | undefined): string {
	return value === undefined || !Number.isFinite(value) ? "—" : String(value);
}

/** Razão verificada/esperada (`4/6`). */
function formatRatio(verified: number | undefined, expected: number | undefined): string {
	if (verified === undefined || expected === undefined) return "—";
	return `${verified}/${expected}`;
}

/** Custo em dólar (`$0.1234`). */
function formatCost(value: number | undefined): string {
	return value === undefined || !Number.isFinite(value) ? "—" : `$${value.toFixed(4)}`;
}

/**
 * Rendimento por arquivo revisado — a métrica que impede ler queda de custo
 * como ganho quando a profundidade da revisão também caiu.
 */
function findingsPer10(findings: number, reviewed: number | undefined): string {
	if (reviewed === undefined || !Number.isFinite(reviewed) || reviewed <= 0) return "—";
	return ((findings / reviewed) * 10).toFixed(2);
}

/**
 * Custo por arquivo revisado — a métrica que impede ler queda de custo como
 * ganho quando a cobertura também caiu.
 */
function costPerFile(cost: number | undefined, files: number | undefined): string {
	if (cost === undefined || !Number.isFinite(cost)) return "—";
	if (files === undefined || !Number.isFinite(files) || files <= 0) return "—";
	return `$${(cost / files).toFixed(2)}`;
}

function formatDelta(
	a: number | undefined,
	b: number | undefined,
	format: (value: number) => string,
): string {
	if (a === undefined || b === undefined) return "—";
	const delta = b - a;
	return `${delta > 0 ? "+" : ""}${format(delta)}`;
}

/** Linha da tabela de métricas. */
function metricRow(label: string, a: string, b: string, delta = "—"): string {
	return `| ${label} | ${a} | ${b} | ${delta} |`;
}

/** Família de achados: mesma regra/causa em um ou mais arquivos. */
export type ComparisonFindingFamily = {
	key: string;
	rule: string;
	ruleId?: string;
	severity: Severity;
	findings: ComparisonFinding[];
	files: string[];
	locations: string[];
};

/** Agrupa achados pela identidade da regra (para visão de família com locais). */
export function groupFindingFamilies(
	findings: readonly ComparisonFinding[],
): ComparisonFindingFamily[] {
	const families = new Map<string, ComparisonFindingFamily>();
	for (const finding of findings) {
		const key = ruleKeyOf(finding) || finding.rule.trim().toLowerCase();
		let family = families.get(key);
		if (!family) {
			family = {
				key,
				rule: finding.rule,
				ruleId: finding.ruleId,
				severity: finding.severity,
				findings: [],
				files: [],
				locations: [],
			};
			families.set(key, family);
		}
		family.findings.push(finding);
		const file = normalizeFindingPath(finding.file);
		if (!family.files.includes(file)) family.files.push(file);
		const line = finding.line !== undefined ? `:${finding.line}` : "";
		family.locations.push(`${file}${line}`);
		if (
			SEVERITY_ORDER.indexOf(finding.severity) <
			SEVERITY_ORDER.indexOf(family.severity)
		) {
			family.severity = finding.severity;
		}
	}
	return [...families.values()].sort(
		(left, right) =>
			SEVERITY_ORDER.indexOf(left.severity) -
				SEVERITY_ORDER.indexOf(right.severity) ||
			left.key.localeCompare(right.key),
	);
}

/** Lista de achados (famílias cross-file agrupadas com locais; sem truncar). */
function findingList(title: string, findings: readonly ComparisonFinding[]): string[] {
	if (findings.length === 0) return [`## ${title}`, "", "_Nenhum._", ""];
	const lines = [`## ${title} (${findings.length})`, ""];
	for (const family of groupFindingFamilies(findings)) {
		const grouped = family.findings.length > 1 && family.files.length > 1;
		if (!grouped) {
			for (const finding of family.findings) {
				const line = finding.line !== undefined ? `:${finding.line}` : "";
				lines.push(
					`- **${finding.severity}** · \`${finding.file}${line}\` — ${finding.message}`,
				);
			}
			continue;
		}
		lines.push(
			`- **${family.severity}** · \`${family.rule}\` — ${family.findings.length} ocorrência(s) em ${family.files.length} arquivo(s):`,
		);
		for (const finding of family.findings) {
			const line = finding.line !== undefined ? `:${finding.line}` : "";
			lines.push(`  - \`${finding.file}${line}\` — ${finding.message}`);
		}
	}
	lines.push("");
	return lines;
}

/** Resumo de como A e B foram casados (evita ler divergência de identidade). */
function matchSummary(comparison: ReviewComparison): string[] {
	const count = (reason: MatchReason): number =>
		comparison.common.filter((match) => match.reason === reason).length +
		comparison.probable.filter((match) => match.reason === reason).length;
	const parts = [
		count("fingerprint") > 0 ? `${count("fingerprint")} por fingerprint` : "",
		count("rule") > 0 ? `${count("rule")} por regra (reancorado)` : "",
		count("anchor") > 0 ? `${count("anchor")} por trecho` : "",
		count("text") > 0 ? `${count("text")} por texto` : "",
	].filter(Boolean);
	if (parts.length === 0) return [];
	return [
		`**Casamento:** ${parts.join(" · ")}.`,
		"Confirme os prováveis antes de tratá-los como divergência real.",
		"",
	];
}

/** Pares prováveis (mesmo arquivo, trecho ou texto) — não são divergência certa. */
function probableList(matches: readonly ComparisonMatch[]): string[] {
	if (matches.length === 0) return [];
	const lines = [`## Prováveis — mesmo defeito? (${matches.length})`, ""];
	for (const match of matches) {
		const lineA = match.a.line !== undefined ? `:${match.a.line}` : "";
		const lineB = match.b.line !== undefined ? `:${match.b.line}` : "";
		const reason = match.reason === "anchor" ? "mesmo trecho" : "texto parecido";
		lines.push(
			`- \`${match.a.file}${lineA}\` (${match.a.rule}) ↔ \`${match.b.file}${lineB}\` (${match.b.rule}) — ${reason}`,
		);
	}
	lines.push("");
	return lines;
}

/** Renderiza a comparação em Markdown (artefato e stdout). */
export function renderComparison(comparison: ReviewComparison): string {
	const { a, b } = comparison;
	const severityDelta = SEVERITY_ORDER.map((severity) =>
		metricRow(
			severity,
			String(a.bySeverity[severity]),
			String(b.bySeverity[severity]),
			formatDelta(a.bySeverity[severity], b.bySeverity[severity], (value) =>
				String(value),
			),
		),
	);
	const totalA = a.findings.length;
	const totalB = b.findings.length;
	const shaA = a.headSha?.slice(0, 7);
	const shaB = b.headSha?.slice(0, 7);
	// A e B podem ter revisado commits diferentes: sem o aviso, o delta parece
	// efeito da variante quando parte dele é da base.
	const shaText =
		shaA && shaB && shaA !== shaB
			? `**Commits:** A \`${shaA}\` · B \`${shaB}\` — ⚠️ commits diferentes: runs não comparáveis; parte do delta pode vir da base, não da revisão.`
			: (shaA ?? shaB)
				? `**Commits:** \`${shaA ?? shaB}\``
				: undefined;
	const divergenceValue = (value: string | undefined): string => {
		if (!value) return "—";
		return value.length > 16 ? `${value.slice(0, 16)}…` : value;
	};
	const lines = [
		`# Comparação A/B — \`${comparison.branch}\``,
		"",
		`**A:** ${labelOf(a)} · **B:** ${labelOf(b)}`,
		...(shaText ? [shaText] : []),
		...(comparison.incomparabilities.length > 0
			? [
					"⚠️ **Runs não comparáveis** — campos divergentes (o delta pode vir do motor/config/modelo, não da variante):",
					...comparison.incomparabilities.map(
						(item) =>
							`- \`${item.key}\` (${item.label}): A \`${divergenceValue(item.a)}\` ↔ B \`${divergenceValue(item.b)}\``,
					),
				]
			: []),
		"",
		"> Compara o que apareceu/sumiu entre as execuções. Não é veredito: confirme",
		"> cada achado novo no código antes de considerá-lo ganho ou perda.",
		"> `Achados / 10 revisados`, checklist e `businessScore` são diagnóstico de",
		"> processo, não nota de qualidade.",
		"",
		"## Métricas",
		"",
		`| Métrica | A | B | Δ |`,
		`| --- | --- | --- | --- |`,
		metricRow(
			"Findings (presentes)",
			String(totalA),
			String(totalB),
			formatDelta(totalA, totalB, (value) => String(value)),
		),
		...severityDelta,
		metricRow(
			"Escopo do diff (arquivos)",
			String(a.coverage.files),
			String(b.coverage.files),
		),
		metricRow(
			"Achados / 10 revisados",
			findingsPer10(
				a.findings.length,
				a.harness?.reviewedFiles ?? a.coverage.files,
			),
			findingsPer10(
				b.findings.length,
				b.harness?.reviewedFiles ?? b.coverage.files,
			),
		),
		metricRow(
			"Watchdogs",
			String(a.coverage.watchdogs),
			String(b.coverage.watchdogs),
		),
		metricRow("Duração total", formatMs(a.durationMs), formatMs(b.durationMs)),
		metricRow("Prepare", formatMs(a.prepareMs), formatMs(b.prepareMs)),
		metricRow("Harness", formatMs(a.huntMs), formatMs(b.huntMs)),
		...(a.harness || b.harness
			? [
					metricRow(
						"Checklist verificado",
						formatRatio(a.harness?.checksVerified, a.harness?.checksExpected),
						formatRatio(b.harness?.checksVerified, b.harness?.checksExpected),
					),
					metricRow(
						"Arquivos revisados (declarado)",
						formatCount(a.harness?.reviewedFiles),
						formatCount(b.harness?.reviewedFiles),
					),
					metricRow(
						"Arquivos declarados em `skipped`",
						formatCount(a.harness?.skippedFiles),
						formatCount(b.harness?.skippedFiles),
					),
					metricRow(
						"Arquivos sem declaração",
						formatCount(a.harness?.undeclaredFiles),
						formatCount(b.harness?.undeclaredFiles),
					),
					metricRow(
						"Modelo de intenção (score)",
						formatCount(a.harness?.businessScore),
						formatCount(b.harness?.businessScore),
					),
					metricRow(
						"Passadas extras (custo)",
						formatCost(a.harness?.extraCostUsd),
						formatCost(b.harness?.extraCostUsd),
					),
					metricRow(
						"Segunda opinião (findings)",
						formatCount(a.harness?.secondOpinionFindings),
						formatCount(b.harness?.secondOpinionFindings),
					),
				]
			: []),
		metricRow(
			"Tokens",
			a.tokens !== undefined ? String(a.tokens) : "—",
			b.tokens !== undefined ? String(b.tokens) : "—",
		),
		metricRow(
			"Custo",
			a.costUsd !== undefined ? `$${a.costUsd.toFixed(4)}` : "—",
			b.costUsd !== undefined ? `$${b.costUsd.toFixed(4)}` : "—",
		),
		metricRow(
			"Custo / arquivo revisado",
			costPerFile(a.costUsd, a.harness?.reviewedFiles ?? a.coverage.files),
			costPerFile(b.costUsd, b.harness?.reviewedFiles ?? b.coverage.files),
		),
		"",
		...matchSummary(comparison),
		...probableList(comparison.probable),
		...findingList("Só em B (novos)", comparison.onlyB),
		...findingList("Só em A (não apareceram em B)", comparison.onlyA),
	];
	if (comparison.severityChanged.length > 0) {
		lines.push(`## Severidade mudou (${comparison.severityChanged.length})`, "");
		for (const item of comparison.severityChanged) {
			lines.push(
				`- \`${item.a.file}\` — ${item.a.rule}: **${item.a.severity} → ${item.b.severity}**`,
			);
		}
		lines.push("");
	}
	return `${lines.join("\n").trimEnd()}\n`;
}

/** JSON estável da comparação (artefato para automação). */
export function comparisonToJson(comparison: ReviewComparison): string {
	return `${JSON.stringify(comparison, null, 2)}\n`;
}

function labelOf(snapshot: ReviewSnapshot): string {
	const variant = snapshot.variant ? ` (variante \`${snapshot.variant}\`)` : "";
	return `\`${snapshot.slug}\`${variant} · ${snapshot.findings.length} finding(s)`;
}
