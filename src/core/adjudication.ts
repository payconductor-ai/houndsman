/**
 * Adjudicação determinística dos findings (roda no `--finalize`).
 *
 * Antes do dedupe, cada achado é confrontado com fatos baratos: o escopo do
 * diff (linha alterada?) e o conteúdo atual do arquivo (a linha existe? a
 * evidência está lá?). O que não se sustenta é descartado com motivo auditável,
 * em vez de virar ruído na triagem.
 *
 * Fail-open: sem escopo, sem leitor de arquivo ou com arquivo ilegível nada é
 * descartado. Deletados ficam isentos do gate de escopo — a deleção não tem
 * faixas e o achado pode ser exatamente o breaking change.
 */

import { type ChangedScope, isLineInScope } from "./changed-scope";
import { normalizeLine } from "./finding-anchor";
import type { Finding, FindingCoercion, WatchdogReport } from "./report-builder";

/** Por que um achado foi descartado. */
export type AdjudicationReason =
	| "fora-do-escopo"
	| "linha-inexistente"
	| "evidencia-ausente"
	| "veredito-positivo"
	| "ausencia-sem-prova"
	| "filtro-sem-prova"
	| "premissa-sem-prova";

/** Achado descartado, com o motivo e o detalhe auditável. */
export type AdjudicationRejection = {
	watchdogId: string;
	file: string;
	rule: string;
	line?: number;
	reason: AdjudicationReason;
	detail?: string;
};

export type AdjudicationOptions = {
	/** Escopo do diff por arquivo (`prepare`). */
	scope: ChangedScope;
	/** Arquivos deletados — isentos do gate de escopo. */
	deleted?: readonly string[];
	/** Leitor do arquivo atual; `null` quando ausente/ilegível (fail-open). */
	readFile: (file: string) => string | null;
	/** Gate de escopo (default `true`). */
	checkScope?: boolean;
	/** Gate de evidência/linha (default `true`). */
	checkEvidence?: boolean;
};

export type Adjudication = {
	/** Relatórios sem os achados descartados (relatórios vazios permanecem). */
	reports: WatchdogReport[];
	rejected: AdjudicationRejection[];
};

/** Tamanho mínimo da evidência normalizada para valer como prova literal. */
const MIN_EVIDENCE = 6;

/** Veredito positivo no texto: não é achado, é resultado de checklist. */
const POSITIVE_VERDICT =
	/\b(?:nao ha|sem|nenhuma)\s+(?:nenhuma\s+)?violacao|verificad[ao]\s+como\s+ok|esta\s+(?:correto|ok)|nao\s+e\s+um\s+achado|nao\s+representa\s+(?:uma\s+)?violacao/;

/** Afirmação de ausência ("não existe X", "nenhum script"). */
const ABSENCE_CLAIM =
	/\b(?:nao existe|nao ha|nenhum|nenhuma|sem script|nao encontrad[oa])\b/;

/**
 * Afirmação sobre o **caminho de escrita** ("nunca recebe X", "nunca é
 * gravado"). Exige citar o `insert`/`update` que produz o valor — o default do
 * schema não prova nada (a coluna pode ser preenchida na criação).
 */
const WRITE_CLAIM =
	/\b(?:nunca|jamais)\s+(?:recebe|grava|e\s+gravad[oa]|atribui|preenche|seta|assume|persiste)\b/;

/** Marca de caminho de escrita na evidência (`insert`, `update`, `upsert`…). */
const WRITE_EVIDENCE = /\b(?:insert|update|upsert|set|values|create|on\s+conflict)\b/i;

/** Afirmação que depende de array/lista vazia (`every([])`, `some([])`). */
const EMPTY_AGGREGATE_CLAIM =
	/\b(?:array|lista|colecao|conjunto)\s+vazi[oa]\b|\b(?:every|some)\s*\(\s*\)/;

/** Afirmação de que um filtro/consulta nunca casa. */
const FILTER_CLAIM =
	/\b(?:nunca\s+(?:casa|exclui|retorna|considera)|filtro\s+.*\bnunca\b|where\s+.*\bnunca\b)/;

/** Texto normalizado (sem acento/caixa) de regra + mensagem. */
function claimText(finding: Finding): string {
	return `${finding.rule} ${finding.message}`
		.normalize("NFD")
		.replace(/[\u0300-\u036f]/g, "")
		.toLowerCase();
}

/** Evidência literal disponível e longa o bastante. */
function hasEvidence(finding: Finding): boolean {
	return normalizeLine(finding.evidence ?? "").length >= MIN_EVIDENCE;
}

/**
 * Veredito positivo vazando como finding ("não há violação", "verificada como
 * ok"). O resultado pertence a `checks`/`rules`, não à triagem.
 */
function positiveVerdictRejection(
	finding: Finding,
): { reason: AdjudicationReason; detail?: string } | undefined {
	if (!POSITIVE_VERDICT.test(claimText(finding))) return undefined;
	return {
		reason: "veredito-positivo",
		detail: "texto contém veredito positivo; o resultado pertence ao checklist",
	};
}

/**
 * Afirmação de ausência/filtro/premissa sem a prova correspondente.
 *
 * - "não existe X" / "o filtro nunca casa" → precisa do trecho/busca;
 * - "nunca recebe/grava X" → precisa do `insert`/`update` que escreve o valor;
 * - "array vazio deriva Y" → precisa do trecho que mostra a ordem/`case`.
 */
function claimRejection(
	finding: Finding,
): { reason: AdjudicationReason; detail?: string } | undefined {
	const text = claimText(finding);
	const evidence = finding.evidence ?? "";
	const hasProof = hasEvidence(finding);
	if (WRITE_CLAIM.test(text)) {
		if (!hasProof || !WRITE_EVIDENCE.test(evidence)) {
			return {
				reason: "ausencia-sem-prova",
				detail: "afirmação de que o valor nunca é escrito exige a evidência do caminho de escrita (insert/update)",
			};
		}
		return undefined;
	}
	if (EMPTY_AGGREGATE_CLAIM.test(text) && !hasProof) {
		return {
			reason: "premissa-sem-prova",
			detail: "afirmação sobre array/lista vazia exige o trecho que mostra a ordem das regras/ramificações",
		};
	}
	if (hasProof) return undefined;
	if (ABSENCE_CLAIM.test(text)) {
		return {
			reason: "ausencia-sem-prova",
			detail: "afirmação de ausência sem evidência da busca/trecho",
		};
	}
	if (FILTER_CLAIM.test(text)) {
		return {
			reason: "filtro-sem-prova",
			detail: "afirmação de filtro que nunca casa sem evidência do valor gravado",
		};
	}
	return undefined;
}

/** Linhas do arquivo (mesma quebra usada pela âncora). */
function lineCount(content: string): number {
	return content.split(/\r?\n/).length;
}

/** Lê o arquivo sem propagar exceção do leitor (fail-open). */
function safeRead(
	readFile: (file: string) => string | null,
	file: string,
): string | null {
	try {
		return readFile(file);
	} catch {
		return null;
	}
}

/** Motivo do descarte por evidência/linha, ou `undefined` se o achado se sustenta. */
function evidenceRejection(
	finding: Finding,
	readFile: (file: string) => string | null,
): { reason: AdjudicationReason; detail?: string } | undefined {
	const evidence = finding.evidence?.trim();
	if (!evidence) return undefined;
	const content = safeRead(readFile, finding.file);
	// Arquivo ausente/ilegível: não há como refutar — fail-open.
	if (content === null) return undefined;

	const total = lineCount(content);
	if (finding.line !== undefined && finding.line > total) {
		return {
			reason: "linha-inexistente",
			detail: `linha ${finding.line} além do fim do arquivo (${total} linha(s))`,
		};
	}

	const needle = normalizeLine(evidence);
	if (needle.length < MIN_EVIDENCE) return undefined;
	if (!normalizeLine(content).includes(needle)) {
		return {
			reason: "evidencia-ausente",
			detail: `evidência não encontrada em ${finding.file}`,
		};
	}
	return undefined;
}

/** Motivo do descarte por escopo, ou `undefined` se o achado está no diff. */
function scopeRejection(
	finding: Finding,
	scope: ChangedScope,
	deleted: ReadonlySet<string>,
): { reason: AdjudicationReason; detail?: string } | undefined {
	if (deleted.has(finding.file)) return undefined;
	const entry = scope[finding.file];
	// Arquivo não tocado pela revisão: nem achado de arquivo se sustenta.
	if (!entry) return { reason: "fora-do-escopo", detail: "arquivo fora do diff" };
	// Achado de arquivo (sem linha) não depende das faixas alteradas.
	if (finding.line === undefined) return undefined;
	// Entrada com faixas vazias (renomeado/binário) não sustenta achado com linha.
	if (!isLineInScope(scope, finding.file, finding.line)) {
		return { reason: "fora-do-escopo", detail: "linha fora das faixas alteradas" };
	}
	return undefined;
}

/**
 * Descarta os achados que não se sustentam: primeiro a existência da linha e a
 * evidência literal, depois o escopo do diff. Não muta relatórios nem findings.
 */
export function adjudicateReports(
	reports: readonly WatchdogReport[],
	options: AdjudicationOptions,
): Adjudication {
	const checkScope = options.checkScope ?? true;
	const checkEvidence = options.checkEvidence ?? true;
	const deleted = new Set(options.deleted ?? []);
	const rejected: AdjudicationRejection[] = [];

	const kept = reports.map((report) => {
		const findings = report.findings.filter((finding) => {
			const verdict = positiveVerdictRejection(finding);
			const claim = claimRejection(finding);
			const evidence = checkEvidence
				? evidenceRejection(finding, options.readFile)
				: undefined;
			const rejection =
				verdict ??
				claim ??
				evidence ??
				(checkScope
					? scopeRejection(finding, options.scope, deleted)
					: undefined);
			if (!rejection) return true;
			rejected.push({
				watchdogId: report.watchdogId,
				file: finding.file,
				rule: finding.rule,
				line: finding.line,
				reason: rejection.reason,
				detail: rejection.detail,
			});
			return false;
		});
		return findings.length === report.findings.length
			? report
			: { ...report, findings };
	});

	return { reports: kept, rejected };
}

/** Rótulo por motivo (o total já carrega a contagem). */
function reasonLabel(reason: AdjudicationReason, count: number): string {
	switch (reason) {
		case "fora-do-escopo":
			return `${count} fora do escopo`;
		case "linha-inexistente":
			return `${count} com linha inexistente`;
		case "evidencia-ausente":
			return `${count} sem evidência literal`;
		case "veredito-positivo":
			return `${count} com veredito positivo`;
		case "ausencia-sem-prova":
			return `${count} de ausência sem prova`;
		case "filtro-sem-prova":
			return `${count} de filtro sem prova`;
		case "premissa-sem-prova":
			return `${count} com premissa sem prova`;
	}
}

/** Resumo em uma linha dos descartes (`undefined` quando nada foi descartado). */
export function adjudicationMessage(adjudication: Adjudication): string | undefined {
	const total = adjudication.rejected.length;
	if (total === 0) return undefined;

	const counts = new Map<AdjudicationReason, number>();
	for (const rejection of adjudication.rejected) {
		counts.set(rejection.reason, (counts.get(rejection.reason) ?? 0) + 1);
	}
	const parts = [...counts.entries()].map(([reason, count]) =>
		reasonLabel(reason, count),
	);
	return `Adjudicação: ${total} achado(s) descartado(s) — ${parts.join(", ")}.`;
}

/** Converte as rejeições em correções registradas no manifesto. */
export function adjudicationCoercions(
	rejected: readonly AdjudicationRejection[],
): FindingCoercion[] {
	return rejected.map((rejection) => ({
		file: rejection.file,
		field: "adjudication",
		reason: rejection.detail
			? `${rejection.reason}: ${rejection.detail}`
			: rejection.reason,
	}));
}
