/**
 * Contexto de fluxo dos briefs do `general` (funções puras).
 *
 * O diff com duas linhas de contexto esconde justamente o que decide um achado:
 * o lock aberto no começo da função, o fim do laço, quem chama e com quais
 * valores. Aqui o brief passa a levar a função alterada inteira e os pontos que
 * a chamam.
 */

import type { AstAnalysis, AstImpact, AstSymbol } from "./ast/types";

/** Função alterada, com o corpo inteiro e os chamadores conhecidos. */
export type FlowFunction = {
	file: string;
	name: string;
	startLine: number;
	endLine: number;
	code: string;
	/** `arquivo:linha — trecho` de quem usa a função. */
	callers: string[];
};

export type FlowContext = {
	functions: FlowFunction[];
	/** Funções alteradas que não couberam (`arquivo:linha nome`). */
	omitted: string[];
};

/** Teto do bloco; o que não cabe é listado para leitura sob demanda. */
export const FLOW_CONTEXT_CHARS = 40_000;
const FUNCTION_CHARS = 9_000;
const MAX_CALLERS = 6;
/** Função curta já aparece inteira no diff. */
const MIN_LINES = 8;

const CALLABLE = new Set<AstSymbol["kind"]>(["function", "method", "variable"]);

/** Funções alteradas, sem repetir a que contém outra já escolhida. */
function changedFunctions(analysis: AstAnalysis | undefined): AstSymbol[] {
	const symbols = (analysis?.delta?.modifiedSymbols ?? []).filter(
		(symbol) =>
			CALLABLE.has(symbol.kind) &&
			symbol.endLine - symbol.startLine + 1 >= MIN_LINES,
	);
	return symbols.filter(
		(outer) =>
			!symbols.some(
				(inner) =>
					inner !== outer &&
					inner.startLine >= outer.startLine &&
					inner.endLine <= outer.endLine &&
					inner.endLine - inner.startLine < outer.endLine - outer.startLine,
			),
	);
}

function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Linhas que usam `name` nos arquivos informados. */
function callersOf(
	name: string,
	own: { file: string; startLine: number; endLine: number },
	files: readonly string[],
	readFile: (file: string) => string | null,
): string[] {
	const usage = new RegExp(`(?<![\\w$])${escapeRegExp(name)}(?![\\w$])`);
	const found: string[] = [];
	for (const file of files) {
		const lines = readFile(file)?.split(/\r?\n/) ?? [];
		for (const [index, text] of lines.entries()) {
			if (found.length >= MAX_CALLERS) return found;
			const line = index + 1;
			if (file === own.file && line >= own.startLine && line <= own.endLine)
				continue;
			const code = text.trim();
			if (!usage.test(code) || /^(import|export \{|\/\/|\*|\/\*)/.test(code))
				continue;
			// Linha solta do import em várias linhas: só o nome e a vírgula.
			if (/^(type )?[\w$]+,?$/.test(code)) continue;
			found.push(`${file}:${line} — ${code.slice(0, 160)}`);
		}
	}
	return found;
}

/** Monta o contexto das funções alteradas nos arquivos de um brief. */
export function buildFlowContext(input: {
	files: readonly string[];
	analyses?: ReadonlyMap<string, AstAnalysis>;
	impact?: AstImpact;
	readFile: (file: string) => string | null;
	maxChars?: number;
}): FlowContext {
	const context: FlowContext = { functions: [], omitted: [] };
	let room = input.maxChars ?? FLOW_CONTEXT_CHARS;
	for (const file of input.files) {
		const symbols = changedFunctions(input.analyses?.get(file));
		if (symbols.length === 0) continue;
		const lines = input.readFile(file)?.split(/\r?\n/);
		if (!lines) continue;
		for (const symbol of symbols) {
			const code = lines.slice(symbol.startLine - 1, symbol.endLine).join("\n");
			if (code.length > FUNCTION_CHARS || code.length > room) {
				context.omitted.push(`${file}:${symbol.startLine} ${symbol.name}`);
				continue;
			}
			room -= code.length;
			context.functions.push({
				file,
				name: symbol.name,
				startLine: symbol.startLine,
				endLine: symbol.endLine,
				code,
				callers: callersOf(
					symbol.name,
					{ file, startLine: symbol.startLine, endLine: symbol.endLine },
					[file, ...(input.impact?.importers[file] ?? [])],
					input.readFile,
				),
			});
		}
	}
	return context;
}
