/** Dossiê do verificador: função citada, versão anterior, chamadores e declarações. */

import { describe, expect, test } from "bun:test";
import { AstParser } from "../core/ast/parser";
import { buildDossier, unchangedQuotes } from "../core/hunt/dossier";
import type { Finding } from "../core/report-builder";

const HEAD: Record<string, string> = {
	"src/order.ts": [
		'import { save } from "./store";',
		"",
		"export async function create(id: string) {",
		"	const found = await find(id);",
		"	if (!found) await save(id);",
		"}",
	].join("\n"),
	"src/store.ts": [
		"export async function save(id: string) {",
		"	return insert(id);",
		"}",
	].join("\n"),
	"src/route.ts": [
		'import { create } from "./order";',
		"",
		"export async function post(id: string) {",
		"	return create(id);",
		"}",
	].join("\n"),
};
const BASE: Record<string, string> = {
	"src/order.ts": [
		"export async function create(id: string) {",
		"	const found = await find(id);",
		"	return insert(id);",
		"}",
	].join("\n"),
};

const parser = new AstParser();
const sources = {
	readFile: (file: string) => HEAD[file] ?? null,
	readBase: (file: string) => BASE[file] ?? null,
	parse: (file: string, content: string) => parser.parseFile(file, content),
	search: (names: readonly string[]) =>
		Object.entries(HEAD).flatMap(([file, content]) =>
			content
				.split("\n")
				.map((text, index) => ({ file, line: index + 1, text }))
				.filter((row) =>
					new RegExp(`\\b(?:${names.join("|")})\\b`).test(row.text),
				),
		),
};
const finding: Finding = {
	rule: "Lógica",
	severity: "attention",
	file: "src/order.ts",
	line: 5,
	message: "duas chamadas gravam duas vezes",
	action: "Travar.",
};

describe("dossiê", () => {
	test("traz a função, a versão da base, quem chama e o que ela chama", async () => {
		const text = await buildDossier([finding], sources);
		expect(text).toContain("5: 	if (!found) await save(id);");
		expect(text).toContain("`create` antes da PR (base)");
		expect(text).toContain("`src/route.ts:4` — usa `create`");
		expect(text).toContain("`src/store.ts:1-3` — `save`");
	});

	test("o que não cabe é declarado", async () => {
		const text = await buildDossier([finding], sources, 200);
		expect(text).toContain("Não coube no dossiê");
	});

	test("aponta a linha citada que já existia antes", () => {
		expect(unchangedQuotes({ ...finding, line: 4 }, sources)).toHaveLength(1);
		expect(unchangedQuotes(finding, sources)).toHaveLength(0);
	});
});
