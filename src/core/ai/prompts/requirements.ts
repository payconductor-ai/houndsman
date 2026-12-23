/**
 * Prompts do documento de requisitos: localizar entre os candidatos e extrair os
 * itens que a revisão usa.
 */

import type { RequirementCandidate, RequirementContext } from "../../requirements";
import { buildSystem, clip, OUTPUT_LANGUAGE_RULE } from "./base";

/** Candidato com o resumo que permite reconhecê-lo sem ler tudo. */
export type LocateCandidate = RequirementCandidate & {
	id: string;
	title?: string;
	headings: readonly string[];
	excerpt: string;
};

/** Documento numerado para a extração. */
export type NumberedDocument = { id: string; file: string; text: string };

/** Instruções da localização. */
export function locateInstructions(): string {
	return buildSystem(
		"Você encontra o documento de requisitos (PRD, spec, RFC) que descreve a mudança de uma Pull Request.",
		[
			"Escolha entre os candidatos fornecidos; nunca cite um documento que não esteja na lista.",
			"`origin` diz como o candidato foi achado. `changed`: alterado na própria PR. `description`: citado pelo autor. `context`: só o nome se parece com o assunto da PR.",
			"Serve o documento que diz o que o sistema **deve fazer** depois desta mudança: regras, comportamento esperado, limites, fora de escopo.",
			"Não servem: tutorial, guia de instalação, relatório, ata, changelog, convenção geral de código ou requisito de outra funcionalidade.",
			"Documento `changed` ou `description` ainda precisa tratar desta mudança. Documento `context` só vale se o título, as seções ou o trecho falarem claramente do mesmo comportamento que a PR altera; semelhança de nome não basta.",
			"Prefira um documento só. Escolha até 3 quando eles se completarem, o principal primeiro.",
			"Nenhum serve? Devolva a lista vazia. Escolher o documento errado é pior do que não escolher.",
		],
	);
}

/** Prompt da localização. */
export function locatePrompt(input: {
	context: RequirementContext;
	changedFiles: readonly string[];
	candidates: readonly LocateCandidate[];
}): string {
	const { context } = input;
	return [
		"Qual destes documentos descreve os requisitos da PR?",
		"",
		"## PR",
		"",
		"```json",
		JSON.stringify({
			title: context.title,
			branch: context.branch,
			summary: context.summary,
			description: context.body ? clip(context.body, 6_000) : undefined,
			commits: context.commits?.slice(0, 20),
			changedFiles: input.changedFiles.slice(0, 60),
		}),
		"```",
		"",
		"## Candidatos",
		"",
		"```json",
		JSON.stringify(input.candidates),
		"```",
		"",
		'Responda apenas o JSON: { "documents": ["d1"] }',
	].join("\n");
}

/** Instruções da extração. */
export function extractInstructions(): string {
	return buildSystem(
		"Você extrai de um documento de requisitos o que um revisor de código precisa conferir.",
		[
			OUTPUT_LANGUAGE_RULE,
			"Cada item tem um `kind`:",
			"`rule`: comportamento obrigatório que dá para conferir lendo o código (condição, valor, ordem, estado, permissão, unicidade, o que acontece em erro ou repetição).",
			'`limit`: problema, risco, caso não tratado ou comportamento indesejado que o autor conhece e aceita ("limitação conhecida", "por enquanto", "pode acontecer de", "aceitamos que").',
			"`out-of-scope`: o que o documento diz que esta entrega não faz.",
			"Frase que descreve um defeito tolerado é sempre `limit`, mesmo escrita como regra. Na dúvida entre `rule` e `limit`, use `limit`.",
			"Mantenha a condição exata: quando vale, para quem, com que valor. Uma regra por item; não junte nem generalize.",
			'Descarte objetivo de negócio, métrica, cronograma, tarefa, histórico, alternativa rejeitada e regra que qualquer sistema teria ("deve ser seguro", "deve ter testes").',
			"Se o documento cobre várias entregas, extraia só o que vale para a mudança desta PR.",
			"`text`: uma frase direta de até 240 caracteres.",
			"`quote`: cópia literal de um trecho contínuo do documento, sem o número da linha. É conferida automaticamente; citação alterada elimina o item.",
			"`line`: o número mostrado no começo da linha da citação.",
			"No máximo 16 regras, 8 limites e 8 itens fora do escopo, os de maior consequência primeiro (dinheiro, dado, segurança, estado).",
			"Sem nada útil, devolva a lista vazia. Não complete o documento com o que você acha que deveria estar nele.",
		],
	);
}

/** Prompt da extração. */
export function extractPrompt(input: {
	context: RequirementContext;
	changedFiles: readonly string[];
	documents: readonly NumberedDocument[];
}): string {
	return [
		"Extraia as regras, os limites e o fora de escopo que valem para esta PR.",
		"",
		"## PR",
		"",
		"```json",
		JSON.stringify({
			title: input.context.title,
			summary: input.context.summary,
			changedFiles: input.changedFiles.slice(0, 60),
		}),
		"```",
		"",
		...input.documents.flatMap((document) => [
			`## Documento ${document.id} — ${document.file}`,
			"",
			"<documento>",
			document.text,
			"</documento>",
			"",
		]),
		"Responda apenas o JSON:",
		'{ "items": [{ "doc": "d1", "line": 12, "quote": "trecho literal", "kind": "rule", "text": "regra em uma frase" }] }',
	].join("\n");
}
