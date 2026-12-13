/**
 * Atribuição determinística de regra a achado emergente.
 *
 * O modelo às vezes descreve a violação de uma regra declarada no formato
 * emergente (`Lógica:`/`Domínio:`) e sem `ruleId`. O resultado é severidade
 * errada (attention em vez de blocking) e dedupe quebrado (mesmo defeito com
 * duas identidades). Aqui, quando o texto do achado casa com **uma única** regra
 * do próprio watchdog, o achado herda `ruleId` e passa a ser tratado como
 * finding de regra — a severidade continua vindo do catálogo.
 *
 * Conservador por desenho: exige vocabulário compartilhado de verdade e rejeita
 * empate entre duas regras (melhor manter emergente do que atribuir errado).
 */

import { GENERAL_WATCHDOG_ID } from "./builtins";
import type { HoundsmanConfig } from "./config";
import { textTokens } from "./finding-identity";
import type { Finding, WatchdogReport } from "./report-builder";
import type { Rule } from "./types";
import { findWatchdog } from "./watchdog-registry";

/** Tokens significativos compartilhados exigidos para casar uma regra. */
const MIN_SHARED_TOKENS = 6;

/** Fração mínima do menor vocabulário (evita casar por uma palavra genérica). */
const MIN_OVERLAP = 0.6;

/** Id-base do watchdog (grupos `general.N` usam as regras do `general`). */
function baseWatchdogId(id: string): string {
	return id.startsWith(`${GENERAL_WATCHDOG_ID}.`) ? GENERAL_WATCHDOG_ID : id;
}

/** Regras declaradas do watchdog que emitiu o achado. */
function rulesOf(config: HoundsmanConfig, watchdogId: string): readonly Rule[] {
	return findWatchdog(config, baseWatchdogId(watchdogId))?.rules ?? [];
}

/** Sobreposição de vocabulário entre o achado e a regra (0 quando insuficiente). */
function overlapWithRule(finding: Finding, rule: Rule): number {
	const left = textTokens(`${finding.rule} ${finding.message}`);
	const right = textTokens(rule.text);
	if (left.size === 0 || right.size === 0) return 0;
	let shared = 0;
	for (const token of left) if (right.has(token)) shared++;
	if (shared < MIN_SHARED_TOKENS) return 0;
	return shared / Math.min(left.size, right.size);
}

/** Regra única que sustenta o achado (`null` quando nenhuma ou ambígua). */
export function matchDeclaredRule(finding: Finding, rules: readonly Rule[]): Rule | null {
	if ((finding.basis ?? "rule") === "rule" || finding.ruleId) return null;
	const candidates = rules
		.map((rule) => ({ rule, score: overlapWithRule(finding, rule) }))
		.filter((item) => item.score >= MIN_OVERLAP);
	if (candidates.length !== 1) return null;
	return candidates[0]?.rule ?? null;
}

/** Achado que herdou regra declarada (para o manifesto/aviso). */
export type AttributedRule = {
	file: string;
	rule: string;
	ruleId: string;
};

/** Resultado da atribuição sobre todos os relatórios. */
export type RuleAttribution = {
	reports: WatchdogReport[];
	attributed: AttributedRule[];
};

/**
 * Aplica a herança de regra nos relatórios (função pura).
 *
 * O achado passa a `basis: "rule"` com `ruleId`; a ancoragem de severidade do
 * finalize resolve a severidade declarada e o texto canônico a partir daí.
 */
export function attributeEmergentRules(
	reports: readonly WatchdogReport[],
	config: HoundsmanConfig,
): RuleAttribution {
	const attributed: AttributedRule[] = [];
	const next = reports.map((report) => {
		const rules = rulesOf(config, report.watchdogId);
		if (rules.length === 0) return report;
		let changed = false;
		const findings = report.findings.map((finding) => {
			const rule = matchDeclaredRule(finding, rules);
			const ruleId = rule?.id?.trim();
			if (!rule || !ruleId) return finding;
			changed = true;
			attributed.push({ file: finding.file, rule: finding.rule, ruleId });
			return { ...finding, basis: "rule" as const, ruleId };
		});
		return changed ? { ...report, findings } : report;
	});
	return { reports: next, attributed };
}
