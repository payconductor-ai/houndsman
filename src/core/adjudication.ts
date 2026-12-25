/**
 * Adjudicação determinística dos findings (roda no `--finalize`).
 *
 * Antes do dedupe, cada achado é confrontado com fatos baratos: o escopo do
 * diff (linha alterada?), a linha existe no arquivo?, o texto é veredito? A
 * evidência citada é **conferida**, mas não descarta: citação de modelo quase
 * nunca é literal e o descarte levava achados reais junto (numa run real, 6 de
 * 11 descartes por `evidencia-ausente` eram defeitos verdadeiros). Evidência não
 * confirmada vira marca (`evidenceUnverified`) e aviso.
 *
 * Fail-open: sem escopo, sem leitor de arquivo ou com arquivo ilegível nada é
 * descartado. Deletados ficam isentos do gate de escopo — a deleção não tem
 * faixas e o achado pode ser exatamente o breaking change.
 */

import { type ChangedScope, isLineInScope } from "./changed-scope";
import { normalizedLines, normalizeLine } from "./finding-anchor";
import type { Finding, FindingCoercion, WatchdogReport } from "./report-builder";

/** Por que um achado foi descartado. */
export type AdjudicationReason =
	| "fora-do-escopo"
	| "linha-inexistente"
	| "veredito-positivo"
	| "inconclusivo"
	| "ausencia-sem-prova"
	| "ausencia-contraria-fato"
	| "filtro-sem-prova"
	| "premissa-sem-prova"
	| "sem-impacto-declarado";

/** Motivo de rebaixamento (o achado continua, só perde a presunção de prova). */
export type AdjudicationWarningReason = "evidencia-nao-confirmada";

/** Achado descartado, com o motivo e o detalhe auditável. */
export type AdjudicationRejection = {
	watchdogId: string;
	file: string;
	rule: string;
	line?: number;
	reason: AdjudicationReason;
	detail?: string;
};

/** Achado mantido com evidência não confirmada no arquivo. */
export type AdjudicationWarning = {
	watchdogId: string;
	file: string;
	rule: string;
	line?: number;
	reason: AdjudicationWarningReason;
	detail?: string;
};

/** Achado mantido em arquivo fora do diff — consumidor que deveria mudar junto. */
export type AdjudicationPropagation = {
	watchdogId: string;
	file: string;
	rule: string;
	line?: number;
};

export type AdjudicationOptions = {
	/** Escopo do diff por arquivo (`prepare`). */
	scope: ChangedScope;
	/** Arquivos deletados — isentos do gate de escopo. */
	deleted?: readonly string[];
	/** Leitor do arquivo atual; `null` quando ausente/ilegível (fail-open). */
	readFile: (file: string) => string | null;
	/** Versão do arquivo na base: a evidência pode citar uma linha removida. */
	readBase?: (file: string) => string | null;
	/** Gate de escopo (default `true`). */
	checkScope?: boolean;
	/** Conferência da evidência/linha (default `true`). */
	checkEvidence?: boolean;
	/**
	 * Fatos verificados do projeto (globais + domínio) por watchdog.
	 *
	 * Afirmação de ausência estrutural que contradiz um fato de geração externa
	 * (ex.: artefato produzido no pipeline) é descartada salvo se o achado citar
	 * a convenção/fato.
	 */
	factsFor?: (watchdogId: string) => readonly string[];
	/**
	 * `true` quando o verificador confirmou o achado lendo o código.
	 *
	 * As heurísticas de texto e de escopo são palpites baratos: cedem a uma prova
	 * conferida. A linha inexistente continua sendo descarte.
	 */
	isConfirmed?: (finding: Finding) => boolean;
};

export type Adjudication = {
	/** Relatórios sem os achados descartados (relatórios vazios permanecem). */
	reports: WatchdogReport[];
	rejected: AdjudicationRejection[];
	/** Achados mantidos, mas com evidência não localizada no arquivo. */
	unverified: AdjudicationWarning[];
	/** Achados mantidos em arquivo **fora** do diff (propagação a consumidores). */
	propagations: AdjudicationPropagation[];
};

/** Tamanho mínimo da evidência normalizada para valer como conferível. */
const MIN_EVIDENCE = 6;

/** Fração dos identificadores citados que precisa existir no arquivo. */
const EVIDENCE_TOKEN_RATIO = 0.7;

/** Veredito positivo no texto: não é achado, é resultado de checklist. */
const POSITIVE_VERDICT =
	/\b(?:nao ha|sem|nenhuma)\s+(?:nenhuma\s+)?violacao|verificad[ao]\s+como\s+ok|esta\s+(?:correto|ok)|nao\s+e\s+um\s+achado|nao\s+representa\s+(?:uma\s+)?violacao/;

/**
 * Afirmação de que o código está certo, sem nenhum defeito apontado.
 *
 * O anti-finding aparece quando o watchdog comenta em vez de revisar: "o filtro
 * usa constante tipada e a exclusão não muda a forma da agregação" foi
 * publicado como `nit`. Só cai quando **não** há marcador de defeito no texto —
 * "está correto, mas o cálculo perde precisão" continua sendo achado.
 */
const VERDICT_PHRASE =
	/\b(?:esta\s+corret[oa]|esta\s+ok|e\s+corret[oa]|dado\s+do\s+tipo\s+correto|nao\s+muda|nao\s+altera|nao\s+ha\s+(?:problema|defeito|risco)|nao\s+e\s+(?:um\s+)?(?:defeito|problema|bug|risco)|nada\s+a\s+corrigir)\b/;

/** Marcadores de que o texto aponta defeito (não veredito). */
const DEFECT_MARKER =
	/\b(?:bug|erro|falha|falho|incorret|errad|inconsisten|diverg|risco|perde|perda|quebra|viola|violac|ausente|falta|ignora|descarta|sobrescreve|regride|trava|duplica|vaza|orfao|orfaos)\b|\bnao\s+(?:trata|valida|verifica|confere|limpa|cancela|atualiza|propaga|replica|cobre|filtra|inclui|exclui|considera|honra|respeita|encerra|estende)\b/;

/**
 * Achado que confessa não ter verificado nada.
 *
 * "nenhuma outra camada de UI foi verificada nesta revisão" é declaração de
 * cobertura, não defeito — o lacuna pertence ao `checks`/`skipped`, não à
 * triagem.
 */
const INCONCLUSIVE_CLAIM =
	/\bnao\s+(?:foi|foram)\s+(?:verificad|avaliad|checad|analisad|inspecionad)[oa]s?\b|\bnao\s+foi\s+possivel\s+(?:verificar|conferir|analisar|avaliar)\b|\bnenhuma\s+(?:outra\s+)?(?:camada|parte|area|superficie)\b|\bfora\s+do\s+alcance\s+desta\s+revisao\b/;

/** Afirmação de ausência ("não existe X", "nenhum script"). */
const ABSENCE_CLAIM =
	/\b(?:nao existe|nao ha|nenhum|nenhuma|sem script|nao encontrad[oa])\b/;

/**
 * Afirmação de ausência de artefato estrutural (arquivo, migration, schema…).
 * Mais específica que `ABSENCE_CLAIM`: só barra o que pode contradizer um fato
 * de geração externa, sem atingir claims funcionais ("sem split").
 */
const STRUCTURAL_ABSENCE_CLAIM =
	/\b(?:falta|faltam|faltando|ausente|ausentes|inexistente|inexistentes|missing)\b|\bnao\s+(?:existe|existem|ha|foi\s+encontrad[oa]|foram\s+encontrad[oa]s?|encontrad[oa])\b|\b(?:nenhum[ao]s?|sem)\s+(?:arquivo|migration|migracao|schema|coluna|tabela|enum|script|config|registro|seed|fixture|diretorio|pasta)\b/;

/** Artefato estrutural citado pela afirmação de ausência. */
const STRUCTURAL_ARTIFACT =
	/\b(?:arquivo|file|migration|migrations|migracao|migracoes|schema|coluna|column|tabela|table|enum|script|configuracao|config|modulo|diretorio|pasta|registro|seed|fixture)\b|\b(?:alter|create)\s+type\b|\badd\s+value\b|\b[\w./-]+\.[a-z0-9]{1,5}\b/;

/**
 * Fato que declara produção externa/gerada (CI, pipeline, fora do repositório).
 * É o que torna "o arquivo não existe" uma afirmação em tensão com o projeto.
 */
const GENERATED_FACT =
	/\b(?:gerad[oa]s?|generated|auto-?generated|geracao automatica|automaticamente|no ci|in ci|pipeline|build|extern[oa]s?|external|fora do repositorio|nao versionad[oa]s?|not versioned|provisionad[oa]s?|provisioned|criad[oa]s? por)\b/;

/** Palavras genéricas que não provam relação entre claim e fato. */
const FACT_STOPWORDS = new Set([
	"arquivo",
	"arquivos",
	"codigo",
	"projeto",
	"projetos",
	"sistema",
	"dados",
	"valor",
	"valores",
	"tipo",
	"tipos",
	"campo",
	"campos",
	"lista",
	"listas",
	"funcao",
	"funcoes",
	"classe",
	"classes",
	"parte",
	"coisa",
	"todo",
	"toda",
	"todos",
	"todas",
	"quando",
	"porque",
	"ainda",
	"mesmo",
	"sobre",
	"entre",
	"para",
	"como",
	"pelo",
	"pela",
	"onde",
	"qual",
	"quais",
]);

/** Texto normalizado (sem acento/caixa) para confrontar finding e fato. */
function normalizeFactText(value: string): string {
	return value
		.normalize("NFD")
		.replace(/[\u0300-\u036f]/g, "")
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, " ")
		.trim();
}

/** Tokens significativos (4+ chars; remove plural simples). */
function factTokens(normalized: string): string[] {
	const tokens = normalized.match(/[a-z][a-z0-9_]*/g) ?? [];
	const unique = new Set<string>();
	for (const token of tokens) {
		if (token.length < 4 || FACT_STOPWORDS.has(token)) continue;
		unique.add(token.length > 4 && token.endsWith("s") ? token.slice(0, -1) : token);
	}
	return [...unique];
}

/** `true` quando dois tokens são o mesmo radical (plural/variação curta). */
function sameStem(a: string, b: string): boolean {
	if (a === b) return true;
	const shortest = Math.min(a.length, b.length);
	return shortest >= 5 && (a.startsWith(b) || b.startsWith(a));
}

/** `true` quando claim e fato compartilham ao menos um token significativo. */
function sharesFactTopic(claim: readonly string[], fact: readonly string[]): boolean {
	return claim.some((left) => fact.some((right) => sameStem(left, right)));
}

/**
 * Afirmação de ausência estrutural contra um fato de geração externa.
 *
 * Sem citar a convenção/fato (ex.: "gerada no CI", trecho do fato) ou uma
 * contradição explícita, o achado é descartado: a ausência no repositório é
 * esperada pela convenção do projeto, não prova de defeito.
 */
function factConflictRejection(
	finding: Finding,
	facts: readonly string[],
): { reason: AdjudicationReason; detail?: string } | undefined {
	if (facts.length === 0) return undefined;
	const claim = claimText(finding);
	if (!STRUCTURAL_ABSENCE_CLAIM.test(claim) || !STRUCTURAL_ARTIFACT.test(claim)) {
		return undefined;
	}
	const evidence = normalizeFactText(finding.evidence ?? "");
	const combined = `${claim} ${evidence}`;
	const claimTokens = factTokens(claim);
	for (const rawFact of facts) {
		const fact = normalizeFactText(rawFact);
		if (!fact || !GENERATED_FACT.test(fact)) continue;
		const tokens = factTokens(fact);
		if (!sharesFactTopic(claimTokens, tokens)) continue;
		// O achado cita a convenção/fato ou traz contradição explícita: mantém
		// para triagem humana; a ausência aqui não é pressuposto silencioso.
		if (combined.includes(fact) || GENERATED_FACT.test(combined)) continue;
		return {
			reason: "ausencia-contraria-fato",
			detail: `fato do projeto: ${rawFact.trim()}`,
		};
	}
	return undefined;
}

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

/**
 * Texto do **achado** (mensagem + ação), sem o campo `rule`.
 *
 * O `rule` frequentemente ecoa o texto da regra — inclusive a cláusula
 * “não é violação” e o “Verifique se…” do `reviewFocus`. Misturar isso com a
 * mensagem fazia um achado real (“efeitos do dono não rodam”) ser lido como
 * veredito positivo e descartado.
 */
function claimText(finding: Finding): string {
	return `${finding.message} ${finding.action}`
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
	const text = claimText(finding);
	const verdict = POSITIVE_VERDICT.test(text) || VERDICT_PHRASE.test(text);
	// Marcador de defeito reabre o caso: "está correto no `where`, mas o
	// `groupBy` perde a ordem" continua sendo achado.
	if (verdict && !DEFECT_MARKER.test(text)) {
		return {
			reason: "veredito-positivo",
			detail: "texto afirma que o código está correto e não aponta defeito",
		};
	}
	if (INCONCLUSIVE_CLAIM.test(text)) {
		return {
			reason: "inconclusivo",
			detail: "texto declara o que não foi verificado; lacuna pertence ao checklist/skipped",
		};
	}
	return undefined;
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
	facts: readonly string[] = [],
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
	const factConflict = factConflictRejection(finding, facts);
	if (factConflict) return factConflict;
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

/** Só o texto inteiro: "Erro 500. Sem perda de dados." descreve um impacto. */
const NO_IMPACT =
	/^(?:nenhum|n\/a|(?:nenhum impacto|sem impacto|nao ha impacto|sem degradacao)(?: \w+){0,2})[.;]?$/;
const NO_ACTION = /^(?:nenhuma acao|nenhuma correcao|nada a (?:fazer|corrigir))\b/;
const CONTRAST = /\b(?:mas|porem|contudo|entretanto|exceto|salvo|embora)\b/;

/**
 * Achado que declara não ter consequência ou não pedir correção. Vale mesmo
 * confirmado: o fato pode ser verdadeiro, mas não há o que corrigir.
 */
function noImpactRejection(
	finding: Finding,
): { reason: AdjudicationReason; detail?: string } | undefined {
	const plain = (value: string | undefined): string =>
		(value ?? "")
			.normalize("NFD")
			.replace(/[\u0300-\u036f]/g, "")
			.toLowerCase()
			.trim();
	const impact = plain(finding.impact);
	const action = plain(finding.action);
	if (NO_ACTION.test(action) && !CONTRAST.test(action)) {
		return {
			reason: "sem-impacto-declarado",
			detail: "a ação diz que não há o que corrigir",
		};
	}
	return NO_IMPACT.test(impact)
		? {
				reason: "sem-impacto-declarado",
				detail: `impacto declarado: ${finding.impact}`,
			}
		: undefined;
}

/** `true` quando nem uma confirmação do verificador manteria o achado. */
export function isPointless(
	finding: Finding,
	readFile: (file: string) => string | null,
): boolean {
	return (
		noImpactRejection(finding) !== undefined ||
		lineRejection(finding, readFile) !== undefined
	);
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

/**
 * Motivo do descarte por linha inexistente, ou `undefined`.
 *
 * Só o fato duro vale: a linha apontada não existe no arquivo.
 */
function lineRejection(
	finding: Finding,
	readFile: (file: string) => string | null,
): { reason: AdjudicationReason; detail?: string } | undefined {
	const content = safeRead(readFile, finding.file);
	if (content === null) return undefined;
	const total = lineCount(content);
	if (finding.line === undefined || finding.line <= total) return undefined;
	return {
		reason: "linha-inexistente",
		detail: `linha ${finding.line} além do fim do arquivo (${total} linha(s))`,
	};
}

/**
 * `true` quando a evidência citada aparece no arquivo.
 *
 * Comparação tolerante, nesta ordem: trecho literal (espaços normalizados) →
 * qualquer linha citada que exista no arquivo → maioria dos tokens
 * significativos presente no conteúdo. O modelo reescreve trechos, muda
 * indentação e cita símbolos de outro arquivo; exigir literalidade reprovava
 * achado correto.
 */
export function evidenceCorroborated(content: string, evidence: string): boolean {
	return quotesOf(evidence).some((quote) => quoteHolds(content, quote));
}

/** Trecho entre crases longo o bastante para identificar código. */
const INLINE_QUOTE = /`([^`]{16,})`/g;
/** Um nome solto existe em qualquer arquivo: não prova o trecho. */
const SINGLE_NAME = /^[\w$./-]+$/;

/**
 * Trechos citados: o texto inteiro e, quando a evidência mistura arquivos ou linhas do
 * diff, cada citação entre crases sem o marcador `+`/`-`.
 */
function quotesOf(evidence: string): string[] {
	const inline = [...evidence.matchAll(INLINE_QUOTE)]
		.map((match) => match[1] ?? "")
		.filter((quote) => !SINGLE_NAME.test(quote.trim()));
	return [evidence, ...inline].map((quote) => quote.replace(/^[ \t]*[+-](?=\s)/gm, ""));
}

function quoteHolds(content: string, evidence: string): boolean {
	const needle = normalizeLine(evidence);
	if (needle.length < MIN_EVIDENCE) return true;
	const haystack = normalizeLine(content);
	if (haystack.includes(needle)) return true;

	// Citações multi-linha: uma linha literal já corrobora o trecho.
	for (const line of normalizedLines(evidence)) {
		if (line.length >= MIN_EVIDENCE && haystack.includes(line)) return true;
	}

	const tokens = significantTokens(evidence);
	if (tokens.length === 0) return true;
	const found = tokens.filter((token) => haystack.includes(token)).length;
	return found / tokens.length >= EVIDENCE_TOKEN_RATIO;
}

/** Identificadores/números com 3+ caracteres (descarta pontuação e palavras curtas). */
function significantTokens(text: string): string[] {
	const found = text.match(/[A-Za-z_$][\w$]{2,}|\d{3,}/g) ?? [];
	return [...new Set(found)];
}

/**
 * Evidência não localizada no arquivo — **não** descarta: devolve o aviso.
 *
 * O achado continua na triagem marcado (`evidenceUnverified`); o revisor humano
 * confere o trecho antes de corrigir.
 */
function evidenceWarning(
	finding: Finding,
	readFile: (file: string) => string | null,
	readBase?: (file: string) => string | null,
): { reason: AdjudicationWarningReason; detail?: string } | undefined {
	const evidence = finding.evidence?.trim();
	if (!evidence || normalizeLine(evidence).length < MIN_EVIDENCE) return undefined;
	const content = safeRead(readFile, finding.file);
	if (content === null) return undefined;
	if (evidenceCorroborated(content, evidence)) return undefined;
	const base = readBase ? safeRead(readBase, finding.file) : null;
	if (base !== null && evidenceCorroborated(base, evidence)) return undefined;
	return {
		reason: "evidencia-nao-confirmada",
		detail: `trecho citado não localizado em ${finding.file}`,
	};
}

/**
 * Motivo do descarte por escopo, ou `undefined` se o achado se sustenta.
 *
 * Arquivo não tocado pela revisão é **propagação** quando o achado é de
 * lógica/domínio e a evidência citada existe no arquivo: o defeito está no
 * consumidor que deveria ter mudado junto (`flow-aggregator` contando
 * `Scheduled` como tentativa, por exemplo). Nesse caso o achado fica — o gate de
 * arquivo inteiro continua valendo para código pré-existente dentro do diff.
 */
function scopeRejection(
	finding: Finding,
	scope: ChangedScope,
	deleted: ReadonlySet<string>,
	evidenceCorroborates: boolean,
): { reason: AdjudicationReason; detail?: string } | undefined {
	if (deleted.has(finding.file)) return undefined;
	const entry = scope[finding.file];
	if (!entry) {
		// Propagação: arquivo fora do diff **com** evidência corroborada — o
		// consumidor que deveria mudar junto. Sem prova, é leitura de vizinho.
		if (evidenceCorroborates) return undefined;
		return { reason: "fora-do-escopo", detail: "arquivo fora do diff" };
	}
	// Achado de arquivo (sem linha) não depende das faixas alteradas.
	if (finding.line === undefined) return undefined;
	// Entrada com faixas vazias (renomeado/binário) não sustenta achado com linha.
	if (!isLineInScope(scope, finding.file, finding.line)) {
		return { reason: "fora-do-escopo", detail: "linha fora das faixas alteradas" };
	}
	return undefined;
}

/**
 * Descarta os achados que não se sustentam: linha inexistente, veredito
 * positivo, afirmação sem prova e escopo do diff. Evidência não confirmada não
 * descarta — marca. Não muta relatórios nem findings.
 */
export function adjudicateReports(
	reports: readonly WatchdogReport[],
	options: AdjudicationOptions,
): Adjudication {
	const checkScope = options.checkScope ?? true;
	const checkEvidence = options.checkEvidence ?? true;
	const deleted = new Set(options.deleted ?? []);
	const rejected: AdjudicationRejection[] = [];
	const unverified: AdjudicationWarning[] = [];
	const propagations: AdjudicationPropagation[] = [];

	const kept = reports.map((report) => {
		const findings: Finding[] = [];
		let changed = false;
		const facts = options.factsFor?.(report.watchdogId) ?? [];
		for (const finding of report.findings) {
			const confirmed = options.isConfirmed?.(finding) === true;
			const verdict = confirmed ? undefined : positiveVerdictRejection(finding);
			const claim = confirmed ? undefined : claimRejection(finding, facts);
			const line = checkEvidence
				? lineRejection(finding, options.readFile)
				: undefined;
			// Conferência da evidência antes do escopo: arquivo fora do diff só
			// sobrevive como propagação quando a evidência citada existe.
			const warning = checkEvidence
				? evidenceWarning(finding, options.readFile, options.readBase)
				: undefined;
			// Sem evidência citada não há prova do consumidor: exigir a citação
			// impede que leitura de vizinho vire "propagação".
			const corroborated = (finding.evidence?.trim() ?? "") !== "" && !warning;
			const rejection =
				verdict ??
				claim ??
				noImpactRejection(finding) ??
				line ??
				(checkScope && !confirmed
					? scopeRejection(finding, options.scope, deleted, corroborated)
					: undefined);
			if (rejection) {
				rejected.push({
					watchdogId: report.watchdogId,
					file: finding.file,
					rule: finding.rule,
					line: finding.line,
					reason: rejection.reason,
					detail: rejection.detail,
				});
				changed = true;
				continue;
			}
			if (
				checkScope &&
				!deleted.has(finding.file) &&
				!options.scope[finding.file]
			) {
				propagations.push({
					watchdogId: report.watchdogId,
					file: finding.file,
					rule: finding.rule,
					line: finding.line,
				});
			}
			if (!warning) {
				findings.push(finding);
				continue;
			}
			unverified.push({
				watchdogId: report.watchdogId,
				file: finding.file,
				rule: finding.rule,
				line: finding.line,
				reason: warning.reason,
				detail: warning.detail,
			});
			findings.push({ ...finding, evidenceUnverified: true });
			changed = true;
		}
		return changed ? { ...report, findings } : report;
	});

	return { reports: kept, rejected, unverified, propagations };
}

/** Rótulo por motivo (o total já carrega a contagem). */
function reasonLabel(reason: AdjudicationReason, count: number): string {
	switch (reason) {
		case "fora-do-escopo":
			return `${count} fora do escopo`;
		case "linha-inexistente":
			return `${count} com linha inexistente`;
		case "veredito-positivo":
			return `${count} com veredito positivo`;
		case "inconclusivo":
			return `${count} inconclusivo(s)`;
		case "ausencia-sem-prova":
			return `${count} de ausência sem prova`;
		case "ausencia-contraria-fato":
			return `${count} de ausência contrária a fato do projeto`;
		case "filtro-sem-prova":
			return `${count} de filtro sem prova`;
		case "premissa-sem-prova":
			return `${count} com premissa sem prova`;
		case "sem-impacto-declarado":
			return `${count} sem impacto declarado`;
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

/** Aviso dos achados mantidos com evidência não confirmada. */
export function evidenceWarningMessage(adjudication: Adjudication): string | undefined {
	const total = adjudication.unverified.length;
	if (total === 0) return undefined;
	return `Evidência: ${total} achado(s) mantido(s) com o trecho citado não localizado no arquivo — confira antes de corrigir (detalhe em manifest.json).`;
}

/** Aviso dos achados mantidos em arquivo fora do diff (propagação). */
export function propagationMessage(
	propagations: readonly AdjudicationPropagation[],
): string | undefined {
	if (propagations.length === 0) return undefined;
	const files = [...new Set(propagations.map((item) => item.file))];
	const sample = files.slice(0, 3).join(", ");
	return `Propagação: ${propagations.length} achado(s) em ${files.length} arquivo(s) fora do diff (${sample}${files.length > 3 ? ", …" : ""}) — confirme se o consumidor precisa mudar junto.`;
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

/** Converte os avisos de evidência em correções registradas no manifesto. */
export function evidenceCoercions(
	unverified: readonly AdjudicationWarning[],
): FindingCoercion[] {
	return unverified.map((warning) => ({
		file: warning.file,
		field: "evidence",
		reason: warning.detail ? `${warning.reason}: ${warning.detail}` : warning.reason,
	}));
}

/** Ação que publica a dúvida ("reverificar/confirmar") em vez da correção. */
const SPECULATIVE_ACTION = /\b(?:re-?verificar|confirmar)\b/i;

/**
 * Achados cuja `action` pede confirmação em vez de correção.
 *
 * O sintoma aparece quando o watchdog não fechou o caso: em vez de virar
 * `openQuestion`, a dúvida entra como achado e o revisor humano gasta tempo
 * nela. Aqui é só aviso — a ação pode ser legítima (“confirme o valor
 * persistido antes de migrar”).
 */
export function speculativeActions(
	reports: readonly WatchdogReport[],
): { watchdogId: string; file: string; rule: string }[] {
	const found: { watchdogId: string; file: string; rule: string }[] = [];
	for (const report of reports) {
		for (const finding of report.findings) {
			if (!SPECULATIVE_ACTION.test(finding.action)) continue;
			found.push({
				watchdogId: report.watchdogId,
				file: finding.file,
				rule: finding.rule,
			});
		}
	}
	return found;
}

/** Aviso dos achados com ação especulativa (`undefined` quando não há). */
export function speculativeMessage(
	actions: readonly { file: string }[],
): string | undefined {
	if (actions.length === 0) return undefined;
	return `Ação especulativa: ${actions.length} achado(s) pedem confirmação ("verificar/confirmar") em vez de correção — se o caso não foi fechado, ele pertence a \`checks\`/\`openQuestion\`, não à triagem.`;
}
