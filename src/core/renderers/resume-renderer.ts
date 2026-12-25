/**
 * Resumo final da revisão (`review-resume.md`).
 *
 * Artefato somente-leitura para humanos: não entra em briefs, não é lido pelos
 * watchdogs e não participa de nenhuma etapa seguinte. Une o contexto de
 * negócio da PR aos pontos técnicos estruturais da revisão, com limite de
 * `RESUME_MAX_CHARS`.
 */

import { type BusinessSummary, renderBusinessLines } from "../business-summary";
import type { JevCandidate } from "../jev";
import type { ContextSummary, MergedFinding } from "../report-builder";
import { systemClock } from "../services/clock";
import type { TechnicalSummary } from "../technical-summary";

/**
 * Teto de caracteres do artefato (inclui cabeçalho e quebras de linha).
 *
 * As tabelas e a conclusão têm orçamento reservado — só o texto narrativo
 * (negócio/técnico) é cortado quando o resumo cresce.
 */
export const RESUME_MAX_CHARS = 8000;

/** Fração do orçamento narrativo destinada ao resumo de negócio. */
const BUSINESS_SHARE = 0.6;

/** Piso do orçamento narrativo mesmo em PRs com muitos domínios. */
const MIN_NARRATIVE_CHARS = 1200;

/** Dados de classificação usados no resumo. */
export type ResumeClassification = {
	files: Record<string, { status: string }>;
	watchdogs: Record<string, string[]>;
};

/** Cobertura de um domínio (watchdog) na revisão. */
export type ResumeDomain = {
	id: string;
	name: string;
	findings: number;
	reviewedFiles: number;
	expectedFiles: number;
	/** Arquivos do escopo declarados em `skipped` (não revisados por decisão). */
	skippedFiles?: number;
	/** `skipped` acima do teto (20%): sinal de cobertura frágil, não bloqueio. */
	skippedOverCap?: boolean;
	/** Arquivos que o brief marcou como fora do recorte (orçamento/fluxo). */
	outOfScopeFiles?: number;
	/** Arquivos do brief sem `reviewedFiles` nem `skipped` (lacuna real). */
	undeclaredFiles?: number;
	/** Arquivos declarados como revisados fora do escopo do brief (ignorados). */
	phantomFiles?: number;
};

/** Funil de persistência: brutos → persistidos + descartes por motivo. */
export type ResumeFunnel = {
	raw: number;
	persisted: number;
	/** Descarte por motivo (`fora-do-escopo`, `dedupe`, `evidencia-nao-confirmada`…). */
	dropped: { reason: string; count: number }[];
};

export type ReviewResumeInput = {
	branch: string;
	/** `YYYY-MM-DD`; default: data corrente do sistema. */
	date?: string;
	context?: ContextSummary | null;
	/** Modelo de intenção da PR (negócio). */
	business?: BusinessSummary | null;
	classification: ResumeClassification;
	findings: readonly MergedFinding[];
	/** Pontos técnicos estruturais (não achados). */
	technical?: TechnicalSummary | null;
	/** Cobertura por domínio (arquivos revisados × esperados). */
	domains?: readonly ResumeDomain[];
	/** Funil de persistência dos achados (bruto → persistido + descartes). */
	funnel?: ResumeFunnel;
	/** Achados retirados pela verificação independente, com o motivo. */
	removedByVerifier?: readonly ResumeRemoved[];
	/** Achados que o verificador não provou (fora da contagem). */
	unproven?: readonly MergedFinding[];
	/** Custo da revisão por etapa. */
	cost?: string;
	/** Etapas que o teto de custo deixou de fora. */
	costNote?: string;
	/** Candidatos da pré-análise que nenhum watchdog confirmou. */
	candidates?: readonly JevCandidate[];
	/** Aviso opcional no topo (ex.: revisão incremental). */
	note?: string;
};

/** Achado retirado pelo verificador. */
export type ResumeRemoved = {
	file: string;
	line?: number;
	message: string;
	reason: string;
	detail: string;
};

const STATUS_BY_SEVERITY: Record<
	"blocking" | "incomplete" | "attention" | "clean",
	string
> = {
	blocking: "❌ Mudanças necessárias",
	incomplete: "⚠️ Revisão incompleta (cobertura)",
	attention: "⚠️ Aprovado com ressalvas",
	clean: "✅ Aprovado",
};

/** Corta o texto em `max` caracteres, sinalizando com reticências. */
function truncate(value: string, max: number): string {
	const text = value.trim().replace(/\s+/g, " ");
	return text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`;
}

function plural(count: number, singular: string, plural: string): string {
	return `${count} ${count === 1 ? singular : plural}`;
}

/** Resumo de negócio: modelo de intenção; sem ele, contexto da PR/branch. */
function businessSection(input: ReviewResumeInput): string[] {
	const lines = ["## Resumo de negócio", ""];
	const business = input.business;

	if (
		business &&
		(business.intent || business.flows.length > 0 || business.invariants.length > 0)
	) {
		if (business.intent) lines.push(business.intent, "");
		else if (input.context?.objective) lines.push(input.context.objective, "");
		const rendered = renderBusinessLines(business).filter(
			(line) => !line.startsWith("**Intenção:**"),
		);
		while (rendered[0] === "") rendered.shift();
		if (rendered.length > 0) lines.push(...rendered, "");
		if (input.context?.motivation) {
			lines.push(`**Por quê:** ${truncate(input.context.motivation, 480)}`, "");
		}
		return lines;
	}

	const context = input.context;
	const hasContext =
		context?.available === true &&
		Boolean(
			context.objective ||
				context.motivation ||
				(context.changeSummary && context.changeSummary.length > 0),
		);

	if (!hasContext) {
		const domainCount = Object.keys(input.classification.watchdogs).length;
		lines.push(
			`A branch \`${input.branch}\` altera ${plural(
				Object.keys(input.classification.files).length,
				"arquivo",
				"arquivos",
			)} em ${plural(domainCount, "domínio", "domínios")} de revisão.`,
			"Sem resumo de contexto da PR disponível.",
			"",
		);
		return lines;
	}

	if (context.objective) lines.push(context.objective, "");
	if (context.motivation) lines.push(`**Por quê:** ${context.motivation}`, "");
	if (context.changeSummary && context.changeSummary.length > 0) {
		for (const item of context.changeSummary.slice(0, 6)) {
			lines.push(`- ${truncate(item, 240)}`);
		}
		lines.push("");
	}
	return lines;
}

/** Pontos técnicos estruturais (módulos, contratos, impacto) — não achados. */
function technicalSection(summary: TechnicalSummary | null | undefined): string[] {
	const lines = ["## Pontos técnicos", ""];
	if (!summary || (!summary.overview && summary.highlights.length === 0)) {
		lines.push("Sem mudanças estruturais detectadas nesta revisão.", "");
		return lines;
	}
	if (summary.overview) lines.push(summary.overview, "");
	for (const highlight of summary.highlights) {
		lines.push(`- **${highlight.area}** — ${truncate(highlight.detail, 300)}`);
	}
	lines.push("");
	return lines;
}

/** Garante o teto de caracteres cortando em uma quebra de linha. */
function clamp(markdown: string, max: number): string {
	if (markdown.length <= max) return markdown;
	const head = markdown.slice(0, max - 2);
	const cut = head.lastIndexOf("\n");
	return `${(cut > 0 ? head.slice(0, cut) : head).trimEnd()}\n…`;
}

/** Conclusão com os totais por severidade. */
function conclusionSection(findings: readonly MergedFinding[]): string[] {
	const counts = {
		blocking: findings.filter((f) => f.severity === "blocking").length,
		attention: findings.filter((f) => f.severity === "attention").length,
		suggestion: findings.filter((f) => f.severity === "suggestion").length,
		nit: findings.filter((f) => f.severity === "nit").length,
	};
	return [
		"## Conclusão",
		"",
		`**Resumo:** ${counts.blocking} bloqueantes · ${counts.attention} atenção · ${counts.suggestion} sugestões · ${counts.nit} nits.`,
		"",
	];
}

/** Cobertura por domínio: revisados, declarados fora do recorte e lacunas. */
function coverageSection(domains: readonly ResumeDomain[]): string[] {
	if (domains.length === 0) return [];
	const lines = [
		"## Cobertura por domínio",
		"",
		"| Domínio | Achados | Revisados | Skipped | Fora do recorte | Faltam |",
		"|---|---|---|---|---|---|",
	];
	for (const domain of domains) {
		const skipped = domain.skippedFiles ?? 0;
		const skippedCell =
			skipped > 0 ? `${domain.skippedOverCap ? "⚠️ " : ""}${skipped}` : "—";
		const outOfScope = domain.outOfScopeFiles ?? 0;
		const missing =
			domain.undeclaredFiles ??
			Math.max(0, domain.expectedFiles - domain.reviewedFiles - skipped);
		const phantom = domain.phantomFiles ?? 0;
		const reviewedCell = `${domain.reviewedFiles}/${domain.expectedFiles}${
			phantom > 0 ? ` (+${phantom} fora do brief)` : ""
		}`;
		lines.push(
			`| ${domain.name} | ${domain.findings} | ${reviewedCell} | ${skippedCell} | ${outOfScope > 0 ? outOfScope : "—"} | ${missing > 0 ? missing : "—"} |`,
		);
	}
	lines.push(
		"",
		"> `Fora do recorte` = arquivos que o brief não pediu para revisar (orçamento/fluxo).",
		"> `Faltam` = arquivos do brief sem `reviewedFiles` e sem `skipped`.",
		"> `(+N fora do brief)` = declarado como revisado, mas fora do escopo — não conta como cobertura.",
		"> `⚠️` em `Skipped` = acima de 20% do escopo declarado fora do recorte: a revisão",
		"> segue, mas o domínio foi coberto em profundidade desigual.",
		"",
	);
	return lines;
}

/** Funil de persistência: quanto foi emitido, quanto ficou e por quê. */
function funnelSection(funnel: ResumeFunnel | undefined): string[] {
	if (!funnel || funnel.raw <= 0) return [];
	const dropped = funnel.dropped.reduce((sum, item) => sum + item.count, 0);
	// Nada descartado: não há o que auditar (o resumo já lista todos os achados).
	if (dropped === 0) return [];
	const reasons = funnel.dropped
		.filter((item) => item.count > 0)
		.sort((a, b) => b.count - a.count)
		.map((item) => `${item.count} ${item.reason}`)
		.join(", ");
	return [
		"## Funil dos achados",
		"",
		`**Emitidos:** ${funnel.raw} · **persistidos:** ${funnel.persisted} · **descartados:** ${dropped} (${reasons}).`,
		"",
		"> Todo descarte tem motivo no `manifest.json` (`ingestion.dropped`). Achado com",
		"> `evidência não confirmada` continua na lista — confira o trecho antes de corrigir.",
		"",
	];
}

/** Retirados pelo verificador: ficam à vista para quem quiser contestar. */
function removedSection(removed: readonly ResumeRemoved[]): string[] {
	if (removed.length === 0) return [];
	const lines = [
		`## Retirados pelo verificador (${removed.length})`,
		"",
		"> Uma sessão independente derrubou ou uniu estes achados, com prova no código.",
		"> Detalhe completo em `verification.json`.",
		"",
	];
	for (const item of removed.slice(0, 12)) {
		const place = item.line === undefined ? item.file : `${item.file}:${item.line}`;
		lines.push(
			`- **${item.reason}** · \`${place}\` — ${truncate(item.message, 120)} → ${truncate(item.detail, 180)}`,
		);
	}
	if (removed.length > 12) lines.push(`- … +${removed.length - 12}`);
	lines.push("");
	return lines;
}

/** Não provados pelo verificador: não contam no veredito, mas podem ser reais. */
function unprovenSection(unproven: readonly MergedFinding[]): string[] {
	if (unproven.length === 0) return [];
	const lines = [
		`## A conferir (${unproven.length})`,
		"",
		"> O verificador não conseguiu provar nem derrubar. Não contam na conclusão, mas",
		"> podem ser reais: a análise está no cartão de cada achado.",
		"",
	];
	for (const item of unproven.slice(0, 12)) {
		const place = item.line === undefined ? item.file : `${item.file}:${item.line}`;
		lines.push(`- ${item.severity} · \`${place}\` — ${truncate(item.message, 160)}`);
	}
	if (unproven.length > 12) lines.push(`- … +${unproven.length - 12}`);
	lines.push("");
	return lines;
}

/** Candidatos da pré-análise que nenhum watchdog confirmou (não bloqueiam). */
function candidatesSection(
	candidates: readonly JevCandidate[],
	findings: readonly MergedFinding[],
): string[] {
	if (candidates.length === 0) return [];
	const confirmed = new Set(findings.map((f) => `${f.file}|${f.rule}`));
	const pending = candidates.filter((c) => !confirmed.has(`${c.file}|${c.rule}`));
	if (pending.length === 0) return [];
	const lines = [
		`## Candidatos não verificados (${pending.length})`,
		"",
		"> Indícios da pré-análise que nenhum watchdog confirmou. Não bloqueiam.",
		"",
	];
	for (const candidate of pending.slice(0, 8)) {
		lines.push(
			`- \`${candidate.file}\` · ${candidate.severity} · ${truncate(candidate.rule, 160)}`,
		);
	}
	if (pending.length > 8) lines.push(`- … +${pending.length - 8}`);
	lines.push("");
	return lines;
}

/**
 * Renderiza o resumo final. Determinístico e sem chamadas externas: o texto
 * nasce do contexto já disponível, do modelo de intenção, dos pontos técnicos
 * e da cobertura por domínio. `review-resume.md` é o único artefato humano.
 */
export function renderReviewResume(input: ReviewResumeInput): string {
	const blockers = input.findings.filter((f) => f.severity === "blocking").length;
	const attention = input.findings.filter((f) => f.severity === "attention").length;
	const incomplete = (input.domains ?? []).some(
		(domain) => (domain.undeclaredFiles ?? 0) > 0,
	);
	const status =
		blockers > 0
			? STATUS_BY_SEVERITY.blocking
			: incomplete
				? STATUS_BY_SEVERITY.incomplete
				: attention > 0
					? STATUS_BY_SEVERITY.attention
					: STATUS_BY_SEVERITY.clean;

	const header = [
		`# Resumo da revisão — ${input.branch}`,
		"",
		`**Data:** ${input.date ?? systemClock().slice(0, 10)} · **Status:** ${status}`,
		...(input.cost ? ["", `**Custo:** ${input.cost}.`] : []),
		...(input.note?.trim() ? ["", input.note.trim()] : []),
	].join("\n");

	const coverage = coverageSection(input.domains ?? []).join("\n");
	const funnel = funnelSection(input.funnel).join("\n");
	const candidates = candidatesSection(input.candidates ?? [], input.findings).join(
		"\n",
	);
	const removed = removedSection(input.removedByVerifier ?? []).join("\n");
	const unproven = unprovenSection(input.unproven ?? []).join("\n");
	const costNote = input.costNote ? `> ⚠️ ${input.costNote}` : "";
	const conclusion = conclusionSection(input.findings).join("\n");

	// Tabelas e conclusão primeiro: o que sobra é o orçamento do texto narrativo.
	const reserved = [
		header,
		costNote,
		coverage,
		funnel,
		unproven,
		removed,
		candidates,
		conclusion,
	]
		.filter((part) => part.length > 0)
		.join("\n\n").length;
	const budget = Math.max(MIN_NARRATIVE_CHARS, RESUME_MAX_CHARS - reserved);
	const businessMax = Math.floor(budget * BUSINESS_SHARE);
	const business = clamp(businessSection(input).join("\n"), businessMax);
	const technical = clamp(
		technicalSection(input.technical).join("\n"),
		budget - businessMax,
	);

	const body = [
		header,
		costNote,
		business,
		technical,
		coverage,
		funnel,
		unproven,
		removed,
		candidates,
		conclusion,
	]
		.map((part) => part.trim())
		.filter((part) => part.length > 0)
		.join("\n\n");
	return `${body}\n`;
}
