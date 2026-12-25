/**
 * Erros da camada de IA — mensagens claras e sem segredos.
 */

/** Configuração ausente/inválida (provider, modelo ou chave). */
export class AiConfigurationError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "AiConfigurationError";
	}
}

/** Teto de chamadas/tokens por review estourado. */
export class AiBudgetError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "AiBudgetError";
	}
}

/** Falha do provider (rede, timeout, resposta inválida). */
export class AiProviderError extends Error {
	constructor(
		message: string,
		readonly cause?: unknown,
	) {
		super(message);
		this.name = "AiProviderError";
	}
}

/** Mensagem segura de um erro desconhecido. */
export function errorMessage(error: unknown): string {
	if (error instanceof Error) return error.message;
	return String(error);
}

const CERTIFICATE = /certificate|CERT_|UNABLE_TO_(?:GET|VERIFY)/i;
const CONNECTION =
	/ECONNRESET|ECONNREFUSED|EPIPE|ENOTFOUND|EAI_AGAIN|socket (?:hang up|connection was closed)|unable to connect|fetch failed/i;

/** Textos e códigos do erro e das suas causas. */
function traceOf(error: unknown): string {
	const parts: string[] = [];
	let current = error;
	for (let depth = 0; current && depth < 8; depth++) {
		const { message, code, cause } = current as {
			message?: unknown;
			code?: unknown;
			cause?: unknown;
		};
		parts.push(String(code ?? ""), String(message ?? ""));
		current = cause;
	}
	return parts.join(" ");
}

/** Limite de chamadas simultâneas ou por minuto: esperar resolve. */
export function isRateLimitError(error: unknown): boolean {
	return /too many requests|rate.?limit|\b429\b/i.test(traceOf(error));
}

/** Conta sem saldo: nenhuma nova tentativa vai funcionar. */
export function isBalanceError(message: string): boolean {
	return /insufficient balance|insufficient_quota|\b402\b/i.test(message);
}

/** `true` quando a conexão nem chegou ao provider: repetir não gasta tokens. */
export function isConnectionError(error: unknown): boolean {
	const trace = traceOf(error);
	return CERTIFICATE.test(trace) || CONNECTION.test(trace);
}

/**
 * Como resolver uma recusa de certificado; `undefined` para outros erros.
 *
 * Antivírus que inspeciona HTTPS assina a conexão com uma raiz que só existe na loja
 * do sistema, e o Bun só a consulta com esta variável definida antes de iniciar.
 */
export function certificateHint(message: string): string | undefined {
	return CERTIFICATE.test(message)
		? "a conexão é inspecionada por antivírus ou proxy: defina `NODE_USE_SYSTEM_CA=1` no ambiente"
		: undefined;
}

/** Teto do detalhe persistido (uma linha do `ai-usage.json`). */
const DETAIL_LIMIT = 600;

/** Campos diagnósticos que o AI SDK anexa ao erro (varia por versão). */
type DiagnosticSource = {
	message?: unknown;
	text?: unknown;
	issues?: unknown;
	finishReason?: unknown;
	cause?: unknown;
};

/** Achata espaços/quebras para caber em uma linha do artefato. */
function flatten(value: string): string {
	return value.replace(/\s+/g, " ").trim();
}

/** Issues do Zod no formato `campo: mensagem`. */
function formatIssues(raw: unknown): string {
	if (!Array.isArray(raw)) return "";
	const parts: string[] = [];
	for (const item of raw.slice(0, 8)) {
		const issue = (item ?? {}) as { path?: unknown; message?: unknown };
		const path = Array.isArray(issue.path) ? issue.path.join(".") : "";
		const message = typeof issue.message === "string" ? issue.message : "";
		if (path === "" && message === "") continue;
		parts.push(path === "" ? message : `${path}: ${message}`);
	}
	return parts.join("; ");
}

/**
 * Detalhe seguro de uma falha de IA: causa encadeada, issues do schema e
 * trecho da resposta bruta — nunca prompt nem chave.
 *
 * A mensagem raiz fica de fora: ela já é persistida em `error`, e repetir
 * polui o resumo do CLI. Sem nada além dela, devolve `undefined`.
 */
export function errorDetail(error: unknown, limit = DETAIL_LIMIT): string | undefined {
	const root = flatten(errorMessage(error));
	const parts: string[] = [];
	// A resposta bruta pode ocupar o detalhe inteiro; ela vai por último para
	// não esconder o motivo real (issues do schema, finishReason).
	const responses: string[] = [];
	const seen = new Set<unknown>();
	let current: unknown = error;
	for (let depth = 0; current !== undefined && current !== null && depth < 8; depth++) {
		if (typeof current === "string") {
			const text = flatten(current);
			if (text !== "" && text !== root) parts.push(text);
			break;
		}
		if (seen.has(current)) break;
		seen.add(current);
		const source = current as DiagnosticSource;
		if (typeof source.message === "string") {
			const message = flatten(source.message);
			if (message !== "" && message !== root) parts.push(message);
		}
		const issues = formatIssues(source.issues);
		if (issues !== "") parts.push(`issues: ${issues}`);
		if (typeof source.finishReason === "string" && source.finishReason !== "") {
			parts.push(`finishReason: ${flatten(source.finishReason)}`);
		}
		if (typeof source.text === "string") {
			const text = flatten(source.text);
			if (text !== "") responses.push(`resposta: ${text}`);
		}
		current = source.cause;
	}
	const unique = [...new Set([...parts, ...responses].filter((part) => part !== ""))];
	if (unique.length === 0) return undefined;
	const detail = unique.join(" | ");
	return detail.length > limit ? `${detail.slice(0, limit)}…` : detail;
}
