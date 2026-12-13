/**
 * Higiene do registry: isenções de classificação e drift entre a camada de
 * arquivos (`.houndsman/watchdogs/`) e os ids registrados na config.
 */

import { describe, expect, test } from "bun:test";
import { GENERAL_WATCHDOG_ID, generalWatchdog } from "../core/builtins";
import { defineHoundsmanConfig } from "../core/config";
import { checkRegistry, checkWatchdogFiles } from "../core/registry-check";
import { FAKE_WATCHDOG_DEFINITIONS, fakeHoundsmanConfig } from "./fixtures/fake-project";

/** Config do projeto fake com o watchdog reservado `general` declarado. */
const configWithGeneral = defineHoundsmanConfig({
	projectName: "Fake com general",
	watchdogs: { ...FAKE_WATCHDOG_DEFINITIONS, [GENERAL_WATCHDOG_ID]: generalWatchdog },
	exclusions: [],
	docMappings: [],
});

describe("checkRegistry — id reservado", () => {
	test("general sem 'classify' não gera problema", () => {
		const { problems, warnings } = checkRegistry(configWithGeneral);
		expect(problems).toEqual([]);
		expect(
			warnings.some(
				(w) => w.includes(GENERAL_WATCHDOG_ID) && w.includes("classify"),
			),
		).toBe(false);
	});
});

describe("checkWatchdogFiles", () => {
	test("arquivo sem id registrado é config morta", () => {
		const warnings = checkWatchdogFiles(fakeHoundsmanConfig, () => [
			"alpha.ts",
			"beta.ts",
			"default.ts",
			"index.ts",
			"README.md",
		]);
		expect(warnings).toEqual([
			"watchdog 'default' declarado em arquivo mas ausente de WATCHDOG_DEFINITIONS (config morta)",
		]);
	});

	test("id registrado sem arquivo gera aviso", () => {
		const warnings = checkWatchdogFiles(fakeHoundsmanConfig, () => [
			"alpha.ts",
			"index.ts",
		]);
		expect(warnings).toEqual([
			"watchdog 'beta' registrado sem arquivo em .houndsman/watchdogs/beta.ts",
		]);
	});

	test("não reclama de arquivo do id embutido (general)", () => {
		const warnings = checkWatchdogFiles(configWithGeneral, () => [
			"alpha.ts",
			"beta.ts",
		]);
		expect(warnings).toEqual([]);
	});

	test("leitura do diretório que falha é fail-open", () => {
		const warnings = checkWatchdogFiles(fakeHoundsmanConfig, () => {
			throw new Error("boom");
		});
		expect(warnings).toEqual([]);
	});
});

describe("checkRegistry — drift de arquivos", () => {
	test("só roda a checagem quando o callback existe", () => {
		const without = checkRegistry(fakeHoundsmanConfig);
		const withFiles = checkRegistry(fakeHoundsmanConfig, {
			listWatchdogFiles: () => ["alpha.ts", "beta.ts"],
		});
		expect(withFiles.warnings).toEqual(without.warnings);

		const orphaned = checkRegistry(fakeHoundsmanConfig, {
			listWatchdogFiles: () => ["alpha.ts", "beta.ts", "default.ts"],
		});
		expect(orphaned.problems).toEqual([]);
		expect(orphaned.warnings.length).toBe(without.warnings.length + 1);
		expect(orphaned.warnings.some((w) => w.includes("config morta"))).toBe(true);
	});
});
