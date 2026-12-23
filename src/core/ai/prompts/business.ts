/**
 * Prompt do modelo de intenção (`AiBusinessSummarizer`) e das hipóteses
 * (`AiBusinessAnalyzer`).
 *
 * Os dois derivam **do diff**, nunca da prosa da PR; a exceção são os itens já
 * conferidos do documento de requisitos. O primeiro descreve o
 * contrato esperado; o segundo aponta suspeitas para o revisor `general`
 * confirmar ou refutar (nunca viram achado sozinhas).
 */

import { buildSystem, clip, OUTPUT_LANGUAGE_RULE } from "./base";

/** Instruções do resumo de negócio. */
export function businessInstructions(): string {
	return buildSystem(
		"Você reconstrói a intenção de uma Pull Request a partir do diff real.",
		[
			OUTPUT_LANGUAGE_RULE,
			"Descreva o comportamento que a PR promete entregar, não a estrutura do código.",
			"Derive do diff fornecido: fluxos, invariantes, contratos e estados.",
			"Paridade de capacidade é prioridade: se um lado declara feature/método/evento, verifique se o outro lado o honra.",
			"Fluxos de ciclo de vida contam: criação, renovação, cancelamento, retry, webhook e erro.",
			"`requirements` no payload vem do documento de requisitos. Cada `rule` ligada aos arquivos alterados vira um item de `invariants`, antes dos demais, com a condição exata e o `at` entre parênteses no fim. Não a enfraqueça para combinar com o código: se o diff parecer divergir, mantenha a regra e registre a divergência em `openQuestions`.",
			"`out-of-scope` vai para `nonGoals`. `limit` é defeito conhecido, não escolha: nunca o transforme em `decisions` nem em `nonGoals`.",
			"Registre o que não estiver claro em `openQuestions`; não invente.",
			"Em `decisions`, liste trade-offs deliberados (ex.: fire-and-forget proposital, migration gerada pelo CI, retry ausente por decisão). Cada item declara `provenance`: `declared` (autor/descrição diz), `verified` (artefato do diff comprova — com `evidence`) ou `inferred` (deduzido do código, não suprime achado).",
			"`facts` no payload são fatos verificados do projeto: não proponha fluxo, invariante, contrato ou decisão que os contrarie.",
			"Trate afirmação de ausência estrutural (arquivo/script/migration/schema) como dúvida: se um fato do projeto explica a convenção, registre em `openQuestions`/`decisions` em vez de inventar requisito.",
			"Decisão declarada não cobre bug de fluxo/contrato: se o código promete X e entrega Y, continua sendo gap.",
			"NÃO produza achados, severidade, arquivo:linha ou recomendação de correção.",
			"Seja específico e curto: nomes de fluxo/contrato citam símbolos e arquivos reais.",
			"Seja econômico: `intent` em até 600 caracteres, no máximo 8 fluxos e 8 contratos, cada campo em uma frase de até 200 caracteres; excedente é cortado.",
			"Responda só o objeto JSON, sem prosa antes ou depois e sem comentários.",
		],
	);
}

/** Prompt do usuário com o payload compactado. */
export function businessPrompt(payload: unknown): string {
	return [
		"Reconstrua a intenção da PR abaixo.",
		"",
		"```json",
		clip(JSON.stringify(payload), 24_000),
		"```",
		"",
		"Produza o modelo de intenção em JSON.",
		"Responda apenas o JSON — sem texto, comentários ou cercas de código.",
	].join("\n");
}

/** Instruções das hipóteses de lógica/domínio. */
export function businessAnalysisInstructions(): string {
	return buildSystem(
		"Você aponta suspeitas de gap de lógica/domínio para um revisor confirmar.",
		[
			OUTPUT_LANGUAGE_RULE,
			"Use o modelo de intenção e os trechos alterados fornecidos.",
			"Cada hipótese precisa citar um arquivo do escopo e uma afirmação concreta.",
			"Prefira gaps de fluxo: caminho incompleto, capacidade declarada e não honrada, credencial/contexto divergente, estado sem tratamento, identificador trocado.",
			"Confiança calibrada (0–1); abaixo de 0.5 não vale reportar.",
			'`kind: "domain"` para invariantes/fluxo de negócio; `kind: "logic"` para nome/contrato vs comportamento.',
			"`facts` no payload são fatos verificados do projeto: não produza hipótese que os contrarie.",
			"NÃO invente arquivos e NÃO produza severidade — isto não é um achado.",
			"No máximo 12 hipóteses.",
		],
	);
}

/** Prompt do usuário com intenção + trechos alterados. */
export function businessAnalysisPrompt(business: unknown, payload: unknown): string {
	return [
		"## Modelo de intenção",
		"",
		"```json",
		clip(JSON.stringify(business), 8_000),
		"```",
		"",
		"## Diff compactado",
		"",
		"```json",
		clip(JSON.stringify(payload), 16_000),
		"```",
		"",
		"Produza as hipóteses em JSON.",
	].join("\n");
}
