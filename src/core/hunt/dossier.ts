/**
 * Dossiê de um grupo de achados: o código que decide o caso, já reunido.
 *
 * Uma sessão com ferramentas gasta a maior parte dos turnos procurando a mesma coisa:
 * a função citada, quem a chama, o que ela chama e como era antes da PR. Aqui isso é
 * montado sem IA, para a primeira análise caber em uma chamada só.
 */

import type { AstFacts, AstSymbol } from "../ast/types";
import { normalizeLine } from "../finding-anchor";
import { normalizeFindingPath } from "../finding-identity";
import type { Finding } from "../report-builder";

/** Ocorrência de um nome no commit revisado. */
export type CodeMatch = { file: string; line: number; text: string };

export type DossierSources = {
	readFile: (file: string) => string | null;
	/** Versão anterior à PR; `null` quando o arquivo é novo. */
	readBase: (file: string) => string | null;
	/** Símbolos de um conteúdo; `null` quando a linguagem não é suportada. */
	parse: (file: string, content: string) => Promise<AstFacts | null>;
	/** Usos de cada nome inteiro em todo o repositório, em uma busca só. */
	search: (names: readonly string[]) => readonly CodeMatch[];
};

export const DOSSIER_CHARS = 48_000;
const MAX_BLOCK_LINES = 170;
/** Linhas em volta do ponto citado quando não há função que o contenha. */
const WINDOW = 25;
const CALLER_BEFORE = 6;
const CALLER_AFTER = 10;
const MAX_CALLERS = 5;
const MAX_WRITERS = 8;
const MAX_REFERENCES = 8;
const MAX_REFERENCE_LINES = 60;
/** Nome usado em mais lugares do que isto não identifica um chamador. */
const COMMON_NAME = 60;
const MAX_NAMES = 40;

const TEST_FILE =
	/(?:^|\/)(?:tests?|__tests__|__fixtures__|fixtures)\/|\.(?:test|spec)\./;
const KEYWORDS = new Set(
	"if for while switch catch return await typeof new function super constructor".split(
		" ",
	),
);

type Range = { file: string; start: number; end: number };

/** Código numerado, com a linha do arquivo. */
function numbered(lines: readonly string[], start: number, end: number): string {
	return lines
		.slice(start - 1, end)
		.map((text, index) => `${start + index}: ${text}`)
		.join("\n");
}

function linesOf(content: string): string[] {
	return content.split(/\r?\n/);
}

function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** `Pedido.confirmar` → `confirmar`: a chamada pode vir por `this` ou por instância. */
function shortName(name: string): string {
	return name.split(".").at(-1) ?? name;
}

function wordIn(name: string, text: string): boolean {
	return new RegExp(`(?<![\\w$])${escapeRegExp(name)}(?![\\w$])`).test(text);
}

/** Quantas pastas os dois caminhos têm em comum, a partir da raiz. */
function sharedPath(left: string, right: string): number {
	const other = right.split("/");
	const index = left.split("/").findIndex((part, at) => part !== other[at]);
	return index < 0 ? other.length : index;
}

/** Pontos do código que o achado cita: a própria linha e `arquivo:linha` no texto. */
export function placesOf(finding: Finding): { file: string; line: number }[] {
	const file = normalizeFindingPath(finding.file);
	const places = [{ file, line: finding.line ?? 1 }];
	const text = [finding.message, finding.scenario, finding.evidence, finding.action]
		.filter(Boolean)
		.join("\n");
	for (const match of text.matchAll(/([\w@./()[\]-]+\.\w{1,5}):(\d+)/g)) {
		places.push({
			file: normalizeFindingPath(match[1] ?? ""),
			line: Number(match[2]),
		});
	}
	for (const match of text.matchAll(/\blinhas?\s+(\d+)/gi)) {
		places.push({ file, line: Number(match[1]) });
	}
	return places;
}

/** Menor declaração que contém a linha e cabe no dossiê. */
function enclosing(symbols: readonly AstSymbol[], line: number): AstSymbol | undefined {
	return symbols
		.filter(
			(symbol) =>
				symbol.startLine <= line &&
				symbol.endLine >= line &&
				symbol.endLine > symbol.startLine &&
				symbol.kind !== "property",
		)
		.sort((a, b) => a.endLine - a.startLine - (b.endLine - b.startLine))
		.find((symbol) => symbol.kind !== "class");
}

/** Monta o dossiê; seções que não cabem são listadas no fim. */
export async function buildDossier(
	findings: readonly Finding[],
	sources: DossierSources,
	maxChars = DOSSIER_CHARS,
): Promise<string> {
	const sections: string[] = [];
	const omitted: string[] = [];
	const shown: Range[] = [];
	let room = maxChars;
	const parsed = new Map<string, Promise<AstFacts | null>>();
	const factsOf = (file: string): Promise<AstFacts | null> => {
		const known = parsed.get(file);
		if (known) return known;
		const content = sources.readFile(file);
		const facts =
			content === null ? Promise.resolve(null) : sources.parse(file, content);
		parsed.set(file, facts);
		return facts;
	};
	const isShown = (file: string, line: number): boolean =>
		shown.some(
			(range) => range.file === file && line >= range.start && line <= range.end,
		);
	const add = (title: string, code: string): boolean => {
		const text = `### ${title}\n\n\`\`\`\n${code}\n\`\`\`\n`;
		if (text.length > room) {
			omitted.push(title);
			return false;
		}
		room -= text.length;
		sections.push(text);
		return true;
	};
	const show = (title: string, range: Range, lines: readonly string[]): void => {
		if (add(title, numbered(lines, range.start, range.end))) shown.push(range);
	};

	// 1. O código citado e a versão dele antes da PR.
	const cited: { file: string; symbol: AstSymbol; code: string }[] = [];
	for (const { file, line } of findings.flatMap(placesOf)) {
		if (isShown(file, line)) continue;
		const content = sources.readFile(file);
		if (content === null) continue;
		const lines = linesOf(content);
		if (line > lines.length) continue;
		const facts = await factsOf(file);
		const symbol = enclosing(facts?.symbols ?? [], line);
		const fits = symbol && symbol.endLine - symbol.startLine < MAX_BLOCK_LINES;
		const half = symbol ? MAX_BLOCK_LINES / 2 : WINDOW;
		const range = {
			file,
			start: fits
				? symbol.startLine
				: Math.max(symbol?.startLine ?? 1, line - half),
			end: fits
				? symbol.endLine
				: Math.min(symbol?.endLine ?? lines.length, line + half),
		};
		show(
			`\`${file}:${range.start}-${range.end}\`${symbol ? ` — \`${symbol.name}\`` : ""} (atual)`,
			range,
			lines,
		);
		if (symbol && !cited.some((item) => item.symbol === symbol)) {
			cited.push({
				file,
				symbol,
				code: lines.slice(range.start - 1, range.end).join("\n"),
			});
		}
		const base = sources.readBase(file);
		if (base === null) {
			sections.push(`\`${file}\` não existia antes desta PR.\n`);
			continue;
		}
		if (!symbol) continue;
		const before = (await sources.parse(file, base))?.symbols.find(
			(item) => item.name === symbol.name && item.kind === symbol.kind,
		);
		if (!before) {
			sections.push(
				`\`${symbol.name}\` não existia em \`${file}\` antes desta PR (pode ter sido extraída de outra função: veja o diff).\n`,
			);
			continue;
		}
		const old = linesOf(base).slice(before.startLine - 1, before.endLine);
		const current = lines.slice(symbol.startLine - 1, symbol.endLine);
		if (normalizeLine(old.join("\n")) === normalizeLine(current.join("\n"))) {
			sections.push(`\`${symbol.name}\` não mudou nesta PR.\n`);
		} else if (old.length <= MAX_BLOCK_LINES) {
			add(`\`${symbol.name}\` antes da PR (base)`, old.join("\n"));
		} else {
			omitted.push(`\`${symbol.name}\` antes da PR (base)`);
		}
	}

	// Uma busca só para todos os nomes: cada `git grep` varre o repositório inteiro.
	const called = new Set<string>();
	const imported = new Set<string>();
	for (const { file, code } of cited) {
		for (const match of code.matchAll(/([A-Za-z_$][\w$]*)\s*\(/g)) {
			if (match[1] && !KEYWORDS.has(match[1])) called.add(match[1]);
		}
		for (const name of (await factsOf(file))?.imports.flatMap((item) => item.names) ??
			[]) {
			if (wordIn(name, code)) imported.add(name);
		}
	}
	const names = [...new Set([...called, ...imported])].slice(0, MAX_NAMES);
	const uses = sources.search([
		...new Set([...cited.map(({ symbol }) => shortName(symbol.name)), ...names]),
	]);
	const usesOf = (name: string): CodeMatch[] =>
		uses.filter((use) => wordIn(name, use.text));

	// 2. Quem chama; de um nome muito usado, só quem grava.
	for (const { file, symbol } of cited) {
		const name = shortName(symbol.name);
		const all = usesOf(name).filter(
			(use) =>
				!isShown(use.file, use.line) &&
				!(use.file === file && use.line === symbol.startLine) &&
				!/^\s*(?:import\b|export \{|\/\/|\*|\/\*)/.test(use.text),
		);
		const isCommon = all.length > COMMON_NAME;
		const write = new RegExp(
			`(?:insert|update|upsert|delete|create|save)\\w*\\(\\s*${escapeRegExp(name)}\\b`,
			"i",
		);
		const relevant = isCommon ? all.filter((use) => write.test(use.text)) : all;
		if (isCommon) {
			sections.push(
				`\`${name}\` aparece em ${all.length} lugares; abaixo, só os que gravam.\n`,
			);
		}
		const module =
			file
				.split("/")
				.at(-1)
				?.replace(/\.\w+$/, "") ?? file;
		const rank = (use: CodeMatch): number =>
			(!isCommon && TEST_FILE.test(use.file) ? 2 : 0) +
			(isCommon || use.file === file || sources.readFile(use.file)?.includes(module)
				? 0
				: 1);
		const ordered = [...relevant].sort((x, y) => rank(x) - rank(y));
		let count = 0;
		for (const use of ordered) {
			if (count >= (isCommon ? MAX_WRITERS : MAX_CALLERS)) break;
			if (isShown(use.file, use.line)) continue;
			const content = sources.readFile(use.file);
			if (content === null) continue;
			const lines = linesOf(content);
			const start = Math.max(1, use.line - CALLER_BEFORE);
			const end = Math.min(lines.length, use.line + CALLER_AFTER);
			show(
				`\`${use.file}:${use.line}\` — usa \`${name}\``,
				{ file: use.file, start, end },
				lines,
			);
			count++;
		}
		const rest = ordered.filter((use) => !isShown(use.file, use.line));
		if (rest.length > 0) {
			sections.push(
				`Outros usos de \`${name}\`: ${rest
					.slice(0, 12)
					.map((use) => `\`${use.file}:${use.line}\``)
					.join(", ")}.\n`,
			);
		}
	}

	// 3. O que o código citado usa: funções chamadas e declarações importadas.
	const origin = cited[0]?.file ?? "";
	let references = 0;
	for (const name of names) {
		if (references >= MAX_REFERENCES) break;
		// `update`, `set`, `insert`: o nome sozinho levaria a uma função qualquer.
		if (!imported.has(name) && usesOf(name).length > COMMON_NAME) continue;
		const declaration = new RegExp(
			`(?:function|const|enum|async|static|private|public|protected)\\s+(?:\\w+\\s+)*${escapeRegExp(name)}\\b`,
		);
		const match = usesOf(name)
			.filter((use) => declaration.test(use.text) && !TEST_FILE.test(use.file))
			.sort((x, y) => sharedPath(y.file, origin) - sharedPath(x.file, origin))[0];
		if (!match || isShown(match.file, match.line)) continue;
		const symbol = (await factsOf(match.file))?.symbols.find(
			(item) =>
				shortName(item.name) === name &&
				item.startLine <= match.line &&
				item.endLine >= match.line,
		);
		const content = sources.readFile(match.file);
		// Constante de uma linha não decide nada e ocuparia o lugar de uma função.
		if (!symbol || symbol.kind === "class" || content === null) continue;
		if (symbol.endLine === symbol.startLine) continue;
		const end = Math.min(symbol.endLine, symbol.startLine + MAX_REFERENCE_LINES);
		show(
			`\`${match.file}:${symbol.startLine}-${end}\` — \`${name}\``,
			{ file: match.file, start: symbol.startLine, end },
			linesOf(content),
		);
		references++;
	}

	if (omitted.length > 0) {
		sections.push(`Não coube no dossiê: ${[...new Set(omitted)].join("; ")}.\n`);
	}
	return sections.join("\n");
}

/** Linhas citadas pelo achado que já existiam na base, sem mudança. */
export function unchangedQuotes(
	finding: Finding,
	sources: Pick<DossierSources, "readFile" | "readBase">,
): string[] {
	const file = normalizeFindingPath(finding.file);
	const base = sources.readBase(file);
	const current = sources.readFile(file);
	if (base === null || current === null) return [];
	const currentLines = linesOf(current);
	const known = new Set(linesOf(base).map(normalizeLine));
	const lines = placesOf(finding)
		.filter((place) => place.file === file)
		.map((place) => normalizeLine(currentLines[place.line - 1] ?? ""))
		.filter((line) => line.length >= 12 && known.has(line));
	return [...new Set(lines)];
}
