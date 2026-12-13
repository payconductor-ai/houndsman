/**
 * Recuperação de JSON em texto livre (puro).
 *
 * Duas origens usam isto: a resposta do maki (narração + blocos + JSON final) e
 * a saída de modelo estruturado que veio truncada ou cercada de prosa. Em
 * ambos o JSON válido existe no texto — o trabalho é localizá-lo (ou fechá-lo)
 * sem inventar conteúdo.
 */

/** Resultado de um parse otimista. */
export type JsonParseResult = { ok: true; value: unknown } | { ok: false };

/** `JSON.parse` sem lançar. */
export function tryParseJson(text: string): JsonParseResult {
	try {
		return { ok: true, value: JSON.parse(text) };
	} catch {
		return { ok: false };
	}
}

/**
 * Extrai o último objeto `{…}` válido do texto.
 *
 * No maki (`--output-format json`) o `result` traz **toda** a narrativa do
 * agente, não só a última mensagem; e uma resposta de modelo pode vir truncada
 * ou com prosa em volta. Por isso a busca é do fim para o começo: o relatório
 * válido é o último objeto, não o primeiro `{` do texto.
 */
export function extractJsonObject(text: string): unknown | null {
	const trimmed = text.trim();
	if (trimmed.length === 0) return null;

	const direct = tryParseJson(trimmed);
	if (direct.ok) return direct.value;

	const fences = [...trimmed.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)];
	for (let index = fences.length - 1; index >= 0; index--) {
		const parsed = tryParseJson(fences[index][1].trim());
		if (parsed.ok) return parsed.value;
	}

	const objects = balancedObjects(trimmed);
	for (let index = objects.length - 1; index >= 0; index--) {
		const parsed = tryParseJson(objects[index]);
		if (parsed.ok) return parsed.value;
	}
	return null;
}

/**
 * Fecha strings/estruturas abertas de um JSON truncado.
 *
 * Modelo que estoura `maxOutputTokens` no meio do objeto entrega JSON inválido
 * e a feature inteira caía no fallback. `closeTruncatedJsonCandidates` devolve
 * fechamentos do mais completo ao mais curto: o corte no meio de uma chave ou
 * de um literal não fecha (o membro ficou pela metade), então recuar até o
 * último valor completo é o que salva o resto.
 */
export function closeTruncatedJsonCandidates(text: string): string[] {
	const start = text.indexOf("{");
	if (start < 0) return [];
	const body = text.slice(start);

	const candidates: string[] = [];
	const full = closeAt(body, body.length);
	if (full !== null) candidates.push(full);
	for (const cut of boundaryCuts(body)) {
		const closed = closeAt(body.slice(0, cut), cut);
		if (closed !== null) candidates.push(closed);
	}
	return [...new Set(candidates)];
}

/** Primeiro fechamento possível (o mais completo) — `null` se já está fechado. */
export function closeTruncatedJson(text: string): string | null {
	return closeTruncatedJsonCandidates(text)[0] ?? null;
}

/**
 * Fecha o JSON cortado em `cut`.
 *
 * `null` quando o trecho já está balanceado (nada a fazer).
 */
function closeAt(body: string, cut: number): string | null {
	const slice = body.slice(0, cut);
	const stack: string[] = [];
	let inString = false;
	let escaped = false;
	for (const char of slice) {
		if (inString) {
			if (escaped) escaped = false;
			else if (char === "\\") escaped = true;
			else if (char === '"') inString = false;
			continue;
		}
		if (char === '"') inString = true;
		else if (char === "{") stack.push("}");
		else if (char === "[") stack.push("]");
		else if (char === "}" || char === "]") stack.pop();
	}
	if (stack.length === 0 && !inString) return null;

	let repaired = slice;
	// Barra invertida solta no fim escaparia o fechamento da string.
	if (/\\$/.test(repaired)) repaired = repaired.slice(0, -1);
	if (inString) repaired += '"';
	repaired = repaired.replace(/[,:\s]+$/, "");
	for (let index = stack.length - 1; index >= 0; index--) repaired += stack[index];
	return repaired;
}

/** Cortes seguros do fim para o começo: logo após `,`, `}` ou `]`. */
function boundaryCuts(body: string): number[] {
	const cuts: number[] = [];
	let inString = false;
	let escaped = false;
	for (let index = 0; index < body.length; index++) {
		const char = body[index];
		if (inString) {
			if (escaped) escaped = false;
			else if (char === "\\") escaped = true;
			else if (char === '"') inString = false;
			continue;
		}
		if (char === '"') inString = true;
		else if (char === "," || char === "}" || char === "]") cuts.push(index + 1);
	}
	return cuts.slice(-6).reverse();
}

/** Objetos `{…}` de nível superior no texto (ignora chaves dentro de strings). */
export function balancedObjects(text: string): string[] {
	const objects: string[] = [];
	let depth = 0;
	let start = -1;
	let inString = false;
	let escaped = false;
	for (let index = 0; index < text.length; index++) {
		const char = text[index];
		if (inString) {
			if (escaped) escaped = false;
			else if (char === "\\") escaped = true;
			else if (char === '"') inString = false;
			continue;
		}
		if (char === '"') {
			inString = true;
			continue;
		}
		if (char === "{") {
			if (depth === 0) start = index;
			depth++;
			continue;
		}
		if (char === "}" && depth > 0) {
			depth--;
			if (depth === 0 && start >= 0) {
				objects.push(text.slice(start, index + 1));
				start = -1;
			}
		}
	}
	return objects;
}
