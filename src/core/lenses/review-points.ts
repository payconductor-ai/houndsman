/**
 * Pontos que o revisor precisa responder um a um, calculados da árvore sintática.
 *
 * São perguntas, não achados: a diferença pode ser exigida pelo caso.
 */

import type { FlowEffect, FlowFacts } from "../ast/flow";
import type { AstSymbol } from "../ast/types";

export type ReviewPoint = {
	/** Lente que responde. */
	lens: "caminho-irmao" | "comportamento-removido";
	file: string;
	line: number;
	text: string;
	/** Quanto os lados se parecem; ordena o que cabe. */
	weight: number;
};

export type PointSource = {
	file: string;
	flow: FlowFacts;
	/** Funções criadas ou alteradas, com as linhas atuais. */
	functions: readonly AstSymbol[];
	addedLines: ReadonlySet<number>;
	/** Efeitos de cada função na versão anterior. */
	before: ReadonlyMap<string, readonly FlowEffect[]>;
};

const MAX_NAMES = 5;
/** Fração de chamadas em comum para dois ramos serem o mesmo caminho com variações. */
const MIN_SIMILARITY = 0.25;

const contains = (range: { startLine: number; endLine: number }, line: number): boolean =>
	line >= range.startLine && line <= range.endLine;

const list = (effects: readonly FlowEffect[]): string =>
	[...new Map(effects.map((effect) => [effect.name, effect])).values()]
		.slice(0, MAX_NAMES)
		.map(({ name, line }) => `\`${name}\` (linha ${line})`)
		.join(", ");

/** Último nome: a mesma chamada por outra variável não é diferença. */
const methodOf = (name: string): string => name.split(".").at(-1) ?? name;

function forkPoints({ file, flow, functions, addedLines }: PointSource): ReviewPoint[] {
	return flow.forks.flatMap((fork): ReviewPoint[] => {
		const owner = functions
			.filter((symbol) => contains(symbol, fork.line))
			.sort((a, b) => a.endLine - a.startLine - (b.endLine - b.startLine))[0];
		const [left, right] = fork.branches;
		const isChanged = [...addedLines].some(
			(line) => contains(left, line) || contains(right, line),
		);
		if (!owner || !isChanged) return [];
		const names = (effects: readonly FlowEffect[]): Set<string> =>
			new Set(effects.map(({ name }) => methodOf(name)));
		const [inLeft, inRight] = [names(left.effects), names(right.effects)];
		// Sem nada em comum são casos diferentes, não caminhos parecidos.
		const shared = [...inLeft].filter((name) => inRight.has(name)).length;
		const similarity = shared / new Set([...inLeft, ...inRight]).size;
		const onlyLeft = left.effects.filter(({ name }) => !inRight.has(methodOf(name)));
		const onlyRight = right.effects.filter(({ name }) => !inLeft.has(methodOf(name)));
		if (shared === 0 || similarity < MIN_SIMILARITY) return [];
		if (onlyLeft.length + onlyRight.length === 0) return [];
		// Saída antecipada que não faz nada de próprio é guarda.
		if (fork.isEarlyExit && onlyLeft.length === 0) return [];
		const sides = [
			{ branch: left, only: onlyLeft },
			{ branch: right, only: onlyRight },
		].map(
			({ branch, only }) =>
				`linhas ${branch.startLine}–${branch.endLine}: ${only.length > 0 ? `só aqui ${list(only)}` : "nada exclusivo"}`,
		);
		return [
			{
				lens: "caminho-irmao",
				file,
				line: fork.line,
				text: `\`${owner.name}\` decide entre dois ramos parecidos; ${sides.join("; ")}. O que falta em um lado faz diferença no resultado?`,
				weight: shared,
			},
		];
	});
}

function removedPoints(
	{ file, flow, functions, before }: PointSource,
	current: ReadonlySet<string>,
): ReviewPoint[] {
	return functions.flatMap((symbol): ReviewPoint[] => {
		const now = new Set(
			flow.effects
				.filter(({ line }) => contains(symbol, line))
				.map(({ name }) => methodOf(name)),
		);
		const gone = (before.get(symbol.name) ?? []).filter(
			({ name }) => !now.has(methodOf(name)) && !current.has(name),
		);
		if (gone.length === 0) return [];
		const names = gone.slice(0, MAX_NAMES).map(({ name }) => `\`${name}\``);
		return [
			{
				lens: "comportamento-removido",
				file,
				line: symbol.startLine,
				text: `\`${symbol.name}\` deixou de chamar ${names.join(", ")}, e a PR não chama em outro lugar. Quem faz isso agora?`,
				weight: gone.length,
			},
		];
	});
}

export function buildReviewPoints(sources: readonly PointSource[]): ReviewPoint[] {
	const current = new Set(
		sources.flatMap(({ flow }) => flow.effects.map(({ name }) => name)),
	);
	return sources
		.flatMap((source) => [...forkPoints(source), ...removedPoints(source, current)])
		.sort(
			(a, b) =>
				b.weight - a.weight || a.file.localeCompare(b.file) || a.line - b.line,
		);
}
