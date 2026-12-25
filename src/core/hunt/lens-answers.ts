/**
 * Resposta declarada de cada lente do brief (funções puras).
 *
 * Sem isso o revisor abria o arquivo certo e devolvia `findings: []` sem concluir nada:
 * não dava para separar "conferi e está certo" de "não olhei".
 */

import { normalizeFindingPath } from "../finding-identity";
import type { Finding } from "../report-builder";
import { type AtResolver, parseLocation } from "./review-checks";

export type LensAnswer = {
	/** `1` para a lente, `P1` para um ponto calculado. */
	lens: string;
	/** `arquivo:linha` que sustenta a resposta. */
	at: string;
	hasDefect: boolean;
	why: string;
	/** `arquivo:linha` do achado que registra o defeito. */
	finding: string;
};

/** O que o brief espera ver respondido. */
export type ExpectedAnswers = {
	lenses: { lens: string; name: string }[];
	/** Pontos calculados da árvore sintática, um a um. */
	points: { id: string; text: string }[];
	/** Usos de contrato alterado, um a um (`arquivo:linha`). */
	uses: string[];
};

const CONTRACT_HEADING = "## Contratos alterados e quem depende deles";

export function expectedLensAnswers(brief: string): ExpectedAnswers {
	const lenses = [...brief.matchAll(/^### Lente (\d+): (.+)$/gm)].map((match) => ({
		lens: match[1] ?? "",
		name: match[2]?.trim() ?? "",
	}));
	const points = [...brief.matchAll(/^\s*- \*\*(P\d+)\*\* (.+)$/gm)].map((match) => ({
		id: match[1] ?? "",
		text: match[2]?.trim() ?? "",
	}));
	const start = lenses.length > 0 ? brief.indexOf(CONTRACT_HEADING) : -1;
	if (start < 0) return { lenses, points, uses: [] };
	const body = brief.slice(start + CONTRACT_HEADING.length);
	const end = body.search(/^## /m);
	const section = end < 0 ? body : body.slice(0, end);
	const uses = [...section.matchAll(/^\s*- `([^`\s]+:\d+)`/gm)].map(
		(match) => match[1] as string,
	);
	return { lenses, points, uses: [...new Set(uses)] };
}

const textOf = (value: unknown): string =>
	typeof value === "string" ? value.trim() : "";

export function parseLensAnswers(raw: unknown): LensAnswer[] {
	const entries = (raw as { lenses?: unknown } | null)?.lenses;
	if (!Array.isArray(entries)) return [];
	return entries.flatMap((entry): LensAnswer[] => {
		if (typeof entry !== "object" || entry === null) return [];
		const { lens, at, verdict, why, finding } = entry as Record<string, unknown>;
		const id = String(lens ?? "")
			.match(/P?\d+/i)?.[0]
			.toUpperCase();
		if (!id) return [];
		return [
			{
				lens: id,
				at: textOf(at),
				hasDefect: /defeito|gap/i.test(String(verdict ?? "")),
				why: textOf(why),
				finding: textOf(finding),
			},
		];
	});
}

const fileOf = (at: string): string => normalizeFindingPath(at.replace(/:\d.*$/, ""));

/** Mesmo achado: arquivo e linha exatos. Só o arquivo confundia dois defeitos vizinhos. */
function isReported(
	reference: string,
	findings: readonly Pick<Finding, "file" | "line">[],
): boolean {
	const target = parseLocation(reference);
	if (!target?.line) return false;
	const file = normalizeFindingPath(target.file);
	return findings.some(
		(finding) =>
			normalizeFindingPath(finding.file) === file && finding.line === target.line,
	);
}

/**
 * O que falta: lente, ponto ou uso sem resposta em linha existente, e defeito declarado
 * que não virou achado.
 */
export function pendingLensAnswers(
	expected: ExpectedAnswers,
	answers: readonly LensAnswer[],
	findings: readonly Pick<Finding, "file" | "line">[],
	resolve: AtResolver = () => true,
): string[] {
	const isAnswered = (id: string): boolean =>
		answers.some((item) => {
			const location = item.lens === id ? parseLocation(item.at) : null;
			return location !== null && resolve(location.file, location.line);
		});
	const pending = expected.lenses
		.filter(({ lens }) => !isAnswered(lens))
		.map(({ lens, name }) => `Lente ${lens} (${name}): sem resposta.`);
	for (const { id, text } of expected.points) {
		if (!isAnswered(id)) pending.push(`Ponto ${id} (${text}): sem resposta.`);
	}
	for (const use of expected.uses) {
		const [file, line] = [fileOf(use), use.slice(use.lastIndexOf(":") + 1)];
		const isCovered = answers.some(
			(item) => fileOf(item.at) === file || item.why.includes(`${file}:${line}`),
		);
		if (!isCovered) pending.push(`Uso de contrato \`${use}\`: sem resposta.`);
	}
	for (const { lens, at, hasDefect, why, finding } of answers) {
		if (hasDefect && !isReported(finding, findings)) {
			pending.push(
				`Lente ${lens} em \`${at}\`: defeito declarado sem achado (${why}).`,
			);
		}
	}
	return pending;
}

/** Junta as respostas da retomada; a mais nova vale para a mesma lente e local. */
export function mergeLensAnswers(
	first: readonly LensAnswer[],
	second: readonly LensAnswer[],
): LensAnswer[] {
	const keyOf = (item: LensAnswer): string =>
		item.lens.startsWith("P") ? item.lens : `${item.lens}:${item.at}`;
	return [
		...new Map([...first, ...second].map((item) => [keyOf(item), item])).values(),
	];
}

/** Pede, na mesma sessão, só o que ficou sem conclusão. */
export function renderLensFollowUp(
	watchdogId: string,
	pending: readonly string[],
): string {
	return [
		"## Lentes sem conclusão",
		"",
		"Você ainda precisa concluir os itens abaixo. Use o que já leu e abra só o que faltar.",
		"",
		...pending.map((item) => `- ${item}`),
		"",
		"Para cada item, siga um valor concreto do começo ao fim (entrada, gravação, leitura) e",
		"decida: `ok`, com a linha que protege, ou `defeito`, com o achado correspondente.",
		"Defeito fora do diff é achado quando a mudança desta PR o causa: use em `line` a linha",
		"alterada e cite o outro arquivo em `evidence`.",
		"Repita em `at` o local do item. `defeito` informa em `finding` o `arquivo:linha` exato do",
		"achado, novo ou já enviado, que descreve esse mesmo defeito.",
		"Se a suspeita não se sustentar, responda `ok` e explique o que a derruba.",
		"",
		"Responda com o mesmo JSON do contrato, com `lenses` destes itens e só os `findings` novos",
		`(\`watchdogId\` = \`${watchdogId}\`).`,
	].join("\n");
}
