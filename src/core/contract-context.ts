/**
 * Contratos que a PR alterou e quem depende deles (funções puras).
 *
 * Uma restrição nova quebra quem grava, e esse código quase nunca está no diff: seed,
 * script, outro serviço. O grafo de imports também não ajuda quando a tabela chega
 * por um arquivo que reexporta tudo. Aqui a busca é pelo uso, no repositório inteiro.
 */

import type { AstAnalysis, AstSymbol } from "./ast/types";

export type ContractUse = {
	file: string;
	line: number;
	text: string;
	/** O arquivo também foi alterado nesta PR. */
	inPr: boolean;
};

export type ContractChange = {
	file: string;
	name: string;
	/** O que mudou, em uma frase. */
	change: string;
	uses: ContractUse[];
	/** Usos que não couberam. */
	omitted: number;
};

type Rule = {
	matches: (line: string, symbol: AstSymbol) => boolean;
	change: string;
	/** Usos afetados por essa mudança. */
	uses: (name: string) => RegExp;
};

const MAX_USES = 12;
const MAX_TEXT = 140;

const writes = (name: string): RegExp =>
	new RegExp(`\\b(?:insert|update|upsert|create|save)\\w*\\(\\s*${name}\\b`, "i");

const RULES: readonly Rule[] = [
	{
		matches: (line, { kind }) =>
			kind !== "enum" && /\bunique(?:Index|Key)?\s*\(/i.test(line),
		change: "ganhou uma restrição de unicidade",
		uses: writes,
	},
	{
		matches: (line, { kind }) => kind !== "enum" && /\.notNull\s*\(/.test(line),
		change: "ganhou uma coluna obrigatória",
		uses: writes,
	},
	{
		matches: (line, { kind }) => kind === "enum" && /\w/.test(line),
		change: "teve membros alterados",
		uses: (name) =>
			new RegExp(
				`Record<\\s*${name}\\b|case\\s+${name}\\.|Object\\.(?:values|keys|entries)\\(\\s*${name}\\b|(?:enum|Enum)\\(\\s*${name}\\b`,
			),
	},
];

/** Linhas adicionadas de um diff unificado, com o número no arquivo atual. */
function addedLines(diff: string): { line: number; text: string }[] {
	const added: { line: number; text: string }[] = [];
	let line = 0;
	for (const row of diff.split(/\r?\n/)) {
		const hunk = row.match(/^@@ -\d+(?:,\d+)? \+(\d+)/);
		if (hunk) line = Number(hunk[1]);
		else if (line === 0 || row.startsWith("-") || row.startsWith("\\")) continue;
		else {
			if (row.startsWith("+")) added.push({ line, text: row.slice(1) });
			line++;
		}
	}
	return added;
}

/** Contratos alterados nos arquivos informados e os usos que eles afetam. */
export function buildContractContext(input: {
	files: readonly string[];
	/** Todos os arquivos da PR, para separar os usos que ela não tocou. */
	changedFiles: ReadonlySet<string>;
	analyses?: ReadonlyMap<string, AstAnalysis>;
	diffOf: (file: string) => string;
	search: (names: readonly string[]) => readonly Omit<ContractUse, "inPr">[];
}): ContractChange[] {
	const found: { file: string; name: string; rule: Rule }[] = [];
	for (const file of input.files) {
		const symbols = input.analyses?.get(file)?.delta?.modifiedSymbols ?? [];
		if (symbols.length === 0) continue;
		for (const { line, text } of addedLines(input.diffOf(file))) {
			const symbol = symbols.find(
				(item) =>
					/^[A-Za-z_]\w*$/.test(item.name) &&
					item.startLine <= line &&
					item.endLine >= line,
			);
			const rule = symbol && RULES.find((item) => item.matches(text, symbol));
			if (!symbol || !rule) continue;
			if (!found.some((item) => item.name === symbol.name && item.rule === rule)) {
				found.push({ file, name: symbol.name, rule });
			}
		}
	}
	if (found.length === 0) return [];
	const lines = input.search([...new Set(found.map((item) => item.name))]);
	return found.map(({ file, name, rule }) => {
		const pattern = rule.uses(name);
		const uses = lines
			.filter((use) => pattern.test(use.text))
			.map((use) => ({
				...use,
				text: use.text.trim().slice(0, MAX_TEXT),
				inPr: input.changedFiles.has(use.file),
			}))
			// O que a PR não tocou é o que ela mais provavelmente esqueceu.
			.sort((a, b) => Number(a.inPr) - Number(b.inPr));
		return {
			file,
			name,
			change: rule.change,
			uses: uses.slice(0, MAX_USES),
			omitted: Math.max(0, uses.length - MAX_USES),
		};
	});
}

/** Seção do brief; vazia quando nenhum contrato mudou. */
export function renderContractContext(contracts: readonly ContractChange[]): string[] {
	const relevant = contracts.filter((contract) => contract.uses.length > 0);
	if (relevant.length === 0) return [];
	return [
		"## Contratos alterados e quem depende deles",
		"",
		"> Confira **cada uso** da lista contra o contrato novo, inclusive seeds, scripts e",
		"> rotinas de carga: um uso que passa a falhar é achado, mesmo fora do diff (cite a",
		"> linha do contrato em `line` e o uso em `evidence`).",
		"",
		...relevant.flatMap((contract) => [
			`### \`${contract.name}\` (\`${contract.file}\`) ${contract.change}`,
			"",
			...contract.uses.map(
				(use) =>
					`- \`${use.file}:${use.line}\`${use.inPr ? "" : " — **não alterado nesta PR**"} — \`${use.text.replace(/`/g, "'")}\``,
			),
			...(contract.omitted > 0 ? [`- … +${contract.omitted}`] : []),
			"",
		]),
	];
}
