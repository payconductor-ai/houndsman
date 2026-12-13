/**
 * Severidade determinística (biblioteca) — a regra manda, não a opinião do watchdog.
 *
 * Finding de regra (`basis: "rule"`) usa a severidade declarada em `Rule.severity`;
 * finding emergente (`Lógica:`/`Domínio:`) usa a tabela fixa de `impactClass`. Regra
 * sem casamento ainda tenta o caminho de impacto quando o achado traz `impactClass`.
 * O valor emitido só prevalece quando não há como resolver (paráfrase sem casamento e
 * sem classe válida, relatório legado) — fail-open. `blocking` fora de regra exige
 * prova (cenário + evidência) **e** corroboração por duas passadas independentes;
 * sem isso o achado cai para `attention` e a confiança é penalizada. Toda divergência
 * é contabilizada para o finalize avisar e para o `compare` provar a estabilidade
 * entre runs.
 */

import { type Finding, inferBasis, type WatchdogReport } from "./report-builder";
import { type Rule, type Severity, severityRank } from "./types";

/** Classe de impacto de um finding emergente — define a severidade fora de regra. */
export type ImpactClass = "flow-break" | "contract-drift" | "degradation" | "cosmetic";

/** Classes válidas, da mais para a menos grave. */
export const IMPACT_CLASSES: readonly ImpactClass[] = [
	"flow-break",
	"contract-drift",
	"degradation",
	"cosmetic",
];

/** Tabela fixa `impactClass` → severidade. */
export const SEVERITY_BY_IMPACT: Record<ImpactClass, Severity> = {
	"flow-break": "blocking",
	"contract-drift": "attention",
	degradation: "suggestion",
	cosmetic: "nit",
};

const IMPACT_SET = new Set<string>(IMPACT_CLASSES);

/** Tamanho mínimo para casar uma regra com o trecho citado pelo watchdog. */
const MIN_FRAGMENT_CHARS = 24;

/** `true` quando `value` é uma classe de impacto conhecida. */
export function isImpactClass(value: unknown): value is ImpactClass {
	return typeof value === "string" && IMPACT_SET.has(value);
}

/**
 * Texto canônico da regra para casar `findings[].rule` com `rules[].text`.
 *
 * O brief imprime `- ❌ **blocking** — Promover: …`; o watchdog às vezes copia a
 * linha inteira, às vezes só o trecho. A normalização remove markdown, emoji,
 * bullet e o prefixo de severidade antes de comparar.
 */
export function normalizeRuleText(text: string): string {
	return text
		.normalize("NFC")
		.replace(/[`*_]/g, "")
		.replace(/\p{Extended_Pictographic}|\uFE0F/gu, "")
		.replace(/\s+/g, " ")
		.trim()
		.toLowerCase()
		.replace(/^[-•]\s*/u, "")
		.replace(/^(?:\d+[.)]\s+)?/u, "")
		.replace(/^(blocking|attention|suggestion|nit)\s*[—–-]\s*/u, "")
		.replace(/^\[[a-z0-9][a-z0-9-]*\]\s*/u, "")
		.replace(/[.:;]+$/u, "")
		.trim();
}

/** Regra declarada correspondente a um texto/`ruleId` de finding. */
export type DeclaredSeverity = {
	rule: Rule;
	severity: Severity;
	/** Como a regra foi localizada: identidade estável ou texto. */
	matchedBy: "id" | "text";
};

/** Entre regras candidatas, a mais grave (empate preserva a primeira). */
function mostSevere(rules: readonly Rule[]): Rule {
	let best = rules[0] as Rule;
	for (const rule of rules) {
		if (severityRank(rule.severity) < severityRank(best.severity)) best = rule;
	}
	return best;
}

/**
 * Resolve a regra declarada que corresponde ao achado.
 *
 * `ruleId` primeiro (identidade estável — imune a paráfrase e a mudanças de
 * texto); depois exato por texto; por fim contenção (o modelo citou a regra
 * inteira ou um trecho com pelo menos `MIN_FRAGMENT_CHARS`). Empate entre
 * watchdogs fica com a regra mais grave — determinístico e coerente com o dedupe.
 */
export function resolveDeclaredSeverity(
	ruleText: string,
	rules: readonly Rule[],
	ruleId?: string,
): DeclaredSeverity | null {
	const id = ruleId?.trim().toLowerCase();
	if (id) {
		const byId = rules.filter((rule) => rule.id?.trim().toLowerCase() === id);
		if (byId.length > 0) {
			const best = mostSevere(byId);
			return { rule: best, severity: best.severity, matchedBy: "id" };
		}
	}

	const needle = normalizeRuleText(ruleText);
	if (!needle) return null;

	const candidates = rules.map((rule) => ({
		rule,
		text: normalizeRuleText(rule.text),
	}));
	const exact = candidates.filter((item) => item.text === needle);
	const matches =
		exact.length > 0
			? exact
			: candidates.filter((item) => isFragment(needle, item.text));
	if (matches.length === 0) return null;

	const best = mostSevere(matches.map((item) => item.rule));
	return { rule: best, severity: best.severity, matchedBy: "text" };
}

/** Contenção nos dois sentidos, exigindo fragmento longo o bastante. */
function isFragment(a: string, b: string): boolean {
	if (a.length < MIN_FRAGMENT_CHARS || b.length < MIN_FRAGMENT_CHARS) return false;
	return a.includes(b) || b.includes(a);
}

/** De onde veio a severidade aplicada. */
export type SeveritySource = "rule" | "impact";

/** Divergência entre o valor emitido e o resolvido (para aviso no finalize). */
export type SeverityDivergence = {
	watchdogId: string;
	file: string;
	rule: string;
	emitted: Severity;
	resolved: Severity;
	source: SeveritySource;
};

/** Resultado da ancoragem sobre os relatórios de uma run. */
export type SeverityAnchoring = {
	reports: WatchdogReport[];
	/** Findings de regra cujo texto casou com uma regra declarada. */
	anchored: number;
	/** Findings emergentes com `impactClass` válido. */
	classified: number;
	/** Findings de regra sem casamento nem `impactClass` (severidade emitida mantida). */
	unmatched: number;
	diverged: SeverityDivergence[];
	/** `ruleId` emitido que não existe no catálogo (removido do achado). */
	unknownRuleIds: { watchdogId: string; file: string; ruleId: string; basis: string }[];
};

type Resolution = {
	severity: Severity;
	source: SeveritySource;
	/** Regra declarada casada (fonte do texto canônico e do `ruleId`). */
	rule?: Rule;
	matchedBy?: "id" | "text";
};

/** Severidade declarada pelo motor (null = manter a emitida). */
function resolveSeverity(finding: Finding, rules: readonly Rule[]): Resolution | null {
	if ((finding.basis ?? inferBasis(finding.rule)) !== "rule") {
		return impactResolution(finding);
	}
	const declared = resolveDeclaredSeverity(finding.rule, rules, finding.ruleId);
	if (declared) {
		return {
			severity: declared.severity,
			source: "rule",
			rule: declared.rule,
			matchedBy: declared.matchedBy,
		};
	}
	// Regra não casada: a classe de impacto ainda resolve (o watchdog pode ter
	// parafraseado a regra, mas a consequência descrita continua sendo a mesma).
	return impactResolution(finding);
}

/** Severidade pela tabela de impacto (null quando a classe não é conhecida). */
function impactResolution(finding: Finding): Resolution | null {
	const impact = finding.impactClass;
	if (!isImpactClass(impact)) return null;
	return { severity: SEVERITY_BY_IMPACT[impact], source: "impact" };
}

/** Resultado do gate de prova: severidade e, se rebaixado, a confiança ajustada. */
type ProvenOutcome = {
	severity: Severity;
	/** Confiança reduzida pelo rebaixamento (`undefined` = manter a do finding). */
	confidence?: number;
};

/**
 * Gate de prova: fora de regra, `blocking` exige gatilho + evidência **e**
 * corroboração por uma segunda passada independente (fluxo + adversarial).
 *
 * `normalizeFinding` aplica a parte de cenário/evidência na leitura do relatório;
 * a checagem aqui cobre findings construídos em memória e adiciona a exigência de
 * `corroborated`. Sem a prova completa, o achado cai para `attention` e a
 * confiança (quando declarada) é reduzida em 20%. Finding de regra resolvida não
 * passa por aqui — a severidade declarada é a política do projeto.
 */
function provenSeverity(finding: Finding, resolution: Resolution): ProvenOutcome {
	if (resolution.source !== "impact" || resolution.severity !== "blocking") {
		return { severity: resolution.severity };
	}
	const proven =
		Boolean(finding.scenario?.trim() && finding.evidence?.trim()) &&
		finding.corroborated === true;
	if (proven) return { severity: "blocking" };
	return {
		severity: "attention",
		confidence:
			typeof finding.confidence === "number"
				? Math.round(finding.confidence * 0.8 * 100) / 100
				: undefined,
	};
}

/**
 * Ancora a severidade de todos os relatórios (função pura — devolve novos objetos).
 * `rules` é a união das regras de todos os watchdogs ativos (inclui o piso do `general`).
 */
export function anchorReports(
	reports: readonly WatchdogReport[],
	rules: readonly Rule[],
): SeverityAnchoring {
	const anchoring: SeverityAnchoring = {
		reports: [],
		anchored: 0,
		classified: 0,
		unmatched: 0,
		diverged: [],
		unknownRuleIds: [],
	};

	for (const report of reports) {
		const findings = report.findings.map((finding) => {
			// `ruleId` é identidade estável **se existir no catálogo**: o modelo
			// inventa ids em snake_case (`logica-...`) que parecem regra e ficam
			// com severidade/atribuição erradas na triagem. Emergente não tem regra.
			const basis = finding.basis ?? inferBasis(finding.rule);
			const known = finding.ruleId
				? rules.some(
						(rule) =>
							rule.id?.trim().toLowerCase() ===
							finding.ruleId?.trim().toLowerCase(),
					)
				: false;
			let base: Finding = finding;
			if (finding.ruleId && (basis !== "rule" || !known)) {
				anchoring.unknownRuleIds.push({
					watchdogId: report.watchdogId,
					file: finding.file,
					ruleId: finding.ruleId,
					basis,
				});
				const { ruleId: _dropped, ...rest } = finding;
				base = rest;
			}

			const resolution = resolveSeverity(base, rules);
			if (!resolution) {
				if ((base.basis ?? inferBasis(base.rule)) === "rule") {
					anchoring.unmatched++;
				}
				return base;
			}

			if (resolution.source === "rule") anchoring.anchored++;
			else anchoring.classified++;

			// Regra resolvida pelo `ruleId`: o texto do catálogo é a fonte da
			// identidade — duas execuções passam a gerar o mesmo fingerprint mesmo
			// quando o modelo parafraseia a regra.
			const ruleId = resolution.rule?.id?.trim().toLowerCase();
			const rule =
				resolution.matchedBy === "id" && resolution.rule
					? resolution.rule.text
					: base.rule;
			const anchored =
				(ruleId && ruleId !== base.ruleId) || rule !== base.rule
					? { ...base, rule, ruleId: ruleId ?? base.ruleId }
					: base;

			const proven = provenSeverity(base, resolution);
			const changedConfidence =
				proven.confidence !== undefined && proven.confidence !== base.confidence;
			if (proven.severity === base.severity && !changedConfidence) return anchored;

			if (proven.severity !== base.severity) {
				anchoring.diverged.push({
					watchdogId: report.watchdogId,
					file: base.file,
					rule: base.rule,
					emitted: base.severity,
					resolved: proven.severity,
					source: resolution.source,
				});
			}
			const next: Finding = { ...anchored, severity: proven.severity };
			if (proven.confidence !== undefined) next.confidence = proven.confidence;
			return next;
		});
		anchoring.reports.push({ ...report, findings });
	}

	return anchoring;
}

/** Texto curto do finding nas mensagens do finalize. */
function describe(divergence: SeverityDivergence, max = 72): string {
	const text =
		divergence.rule.length <= max
			? divergence.rule
			: `${divergence.rule.slice(0, max - 1).trimEnd()}…`;
	return `· ${divergence.watchdogId} \`${divergence.file}\` — ${divergence.emitted} → ${divergence.resolved} (${divergence.source === "rule" ? "regra" : "impacto"}): ${text}`;
}

/**
 * Mensagens de resumo da ancoragem (vazias quando nada foi resolvido nem corrigido).
 * `limit` controla quantos exemplos de divergência aparecem.
 */
export function severityAnchoringMessages(
	anchoring: SeverityAnchoring,
	limit = 3,
): string[] {
	const messages: string[] = [];
	if (anchoring.anchored > 0 || anchoring.classified > 0) {
		const parts = [
			anchoring.anchored > 0 ? `${anchoring.anchored} pela regra` : "",
			anchoring.classified > 0 ? `${anchoring.classified} pelo impacto` : "",
		].filter(Boolean);
		const corrected =
			anchoring.diverged.length > 0
				? ` — ${anchoring.diverged.length} divergência(s) corrigida(s).`
				: ".";
		messages.push(`Severidade: ${parts.join(", ")}${corrected}`);
	}
	for (const divergence of anchoring.diverged.slice(0, limit)) {
		messages.push(describe(divergence));
	}
	if (anchoring.unmatched > 0) {
		messages.push(
			`Severidade: ${anchoring.unmatched} finding(s) de regra sem casamento com as regras declaradas e sem \`impactClass\` (valor emitido mantido).`,
		);
	}
	if (anchoring.unknownRuleIds.length > 0) {
		messages.push(
			`Regra: ${anchoring.unknownRuleIds.length} \`ruleId\` inexistente na config foi removido do achado (derivação, não regra).`,
		);
	}
	return messages;
}
