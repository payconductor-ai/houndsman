/**
 * Atribuição de regra a achado emergente.
 *
 * O modelo às vezes descreve a violação de uma regra no formato emergente; sem
 * herdar o `ruleId`, o mesmo defeito oscila de severidade entre runs e escapa do
 * dedupe. A herança exige vocabulário suficiente e é recusada em empate.
 */

import { describe, expect, test } from "bun:test";
import { defineHoundsmanConfig } from "../core/config";
import type { Finding, WatchdogReport } from "../core/report-builder";
import { attributeEmergentRules, matchDeclaredRule } from "../core/rule-attribution";
import { defineWatchdog } from "../core/types";

const config = defineHoundsmanConfig({
	projectName: "Attr Test",
	watchdogs: {
		payments: defineWatchdog({
			id: "payments",
			name: "Payments",
			description: "payments",
			scope: "src/payments/**",
			classify: [{ value: "^src/payments/" }],
			rules: [
				{
					id: "must-retry-reutilizar-por-estado",
					severity: "blocking",
					text: "Promover: o retry do ciclo reutiliza a charge agendada por estado, não por attemptCount.",
				},
				{
					id: "evitar-console-log",
					severity: "suggestion",
					text: "Evitar console.log no caminho de cobrança.",
				},
			],
			contextFiles: [],
		}),
	},
	exclusions: [],
	docMappings: [],
});

function emergent(overrides: Partial<Finding> = {}): Finding {
	return {
		basis: "logic",
		rule: "Lógica: reuso por attemptCount no retry do ciclo",
		severity: "attention",
		file: "src/payments/cycle.ts",
		line: 10,
		message:
			"a charge agendada é reutilizada por attemptCount; o retry do ciclo deveria decidir por estado",
		action: "decidir reuso pelo estado",
		...overrides,
	};
}

function report(findings: Finding[]): WatchdogReport {
	return { watchdogId: "payments", reviewedFiles: [], skipped: [], findings };
}

describe("matchDeclaredRule", () => {
	test("casa o emergente com a regra de vocabulário equivalente", () => {
		const rule = matchDeclaredRule(
			emergent(),
			config.watchdogs.payments?.rules ?? [],
		);
		expect(rule?.id).toBe("must-retry-reutilizar-por-estado");
	});

	test("não casa achado que já é de regra", () => {
		expect(
			matchDeclaredRule(
				emergent({ basis: "rule" }),
				config.watchdogs.payments?.rules ?? [],
			),
		).toBeNull();
	});

	test("não casa por uma palavra genérica", () => {
		expect(
			matchDeclaredRule(
				emergent({
					rule: "Lógica: console",
					message: "achado sem relação com a regra",
				}),
				config.watchdogs.payments?.rules ?? [],
			),
		).toBeNull();
	});
});

describe("attributeEmergentRules", () => {
	test("herda ruleId e passa a basis rule", () => {
		const result = attributeEmergentRules([report([emergent()])], config);
		const finding = result.reports[0]?.findings[0];
		expect(finding?.ruleId).toBe("must-retry-reutilizar-por-estado");
		expect(finding?.basis).toBe("rule");
		expect(result.attributed).toEqual([
			{
				file: "src/payments/cycle.ts",
				rule: "Lógica: reuso por attemptCount no retry do ciclo",
				ruleId: "must-retry-reutilizar-por-estado",
			},
		]);
	});

	test("empate entre duas regras não atribui", () => {
		const duplicated = defineHoundsmanConfig({
			projectName: "Attr Test",
			watchdogs: {
				payments: defineWatchdog({
					id: "payments",
					name: "Payments",
					description: "payments",
					scope: "src/payments/**",
					classify: [{ value: "^src/payments/" }],
					rules: [
						{
							id: "regra-a",
							severity: "blocking",
							text: "Promover: o retry do ciclo reutiliza a charge agendada por estado.",
						},
						{
							id: "regra-b",
							severity: "blocking",
							text: "Promover: o retry do ciclo reutiliza a charge agendada por attemptCount.",
						},
					],
					contextFiles: [],
				}),
			},
			exclusions: [],
			docMappings: [],
		});
		const result = attributeEmergentRules([report([emergent()])], duplicated);
		expect(result.attributed).toHaveLength(0);
		expect(result.reports[0]?.findings[0]?.ruleId).toBeUndefined();
	});

	test("relatório sem regra declarada fica intacto", () => {
		const plain = defineHoundsmanConfig({
			projectName: "Attr Test",
			watchdogs: {
				other: defineWatchdog({
					id: "other",
					name: "Other",
					description: "other",
					scope: "src/other/**",
					classify: [{ value: "^src/other/" }],
					rules: [],
					contextFiles: [],
				}),
			},
			exclusions: [],
			docMappings: [],
		});
		const result = attributeEmergentRules([report([emergent()])], plain);
		expect(result.reports[0]?.findings[0]).toEqual(emergent());
		expect(result.attributed).toHaveLength(0);
	});
});
