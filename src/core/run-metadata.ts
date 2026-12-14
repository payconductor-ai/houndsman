/**
 * Metadados de execução (puro) — identidade comparável de uma run.
 *
 * Duas runs só são comparáveis quando revisam o mesmo commit com a mesma
 * configuração de regras, o mesmo brief/prompt, o mesmo modelo e o mesmo modelo
 * de intenção. Sem esses hashes, um delta de `compare` pode ser do motor ou da
 * config, não da variante avaliada.
 */

import pkg from "../../package.json";
import type { BusinessSummary } from "./business-summary";
import type { HoundsmanConfig } from "./config";
import { hashKey } from "./finding-anchor";
import { briefRules, expectedReviewItems } from "./hunt/review-checks";

/** Versão do pacote do motor (lida do `package.json` embarcado). */
export const CORE_VERSION: string = pkg.version;

/** Temperatura default das chamadas estruturadas da IA. */
export const DEFAULT_STRUCTURED_TEMPERATURE = 0;

/** Impressão digital da execução gravada no `manifest.json`. */
export type RunMetadata = {
	version: 1;
	coreVersion: string;
	/** Hash dos watchdogs/regras/severidades e config que afeta o brief. */
	configHash: string;
	/** Hash dos briefs renderizados (prompt/escopo/regras entregues). */
	briefsHash?: string;
	/** Hash do plano de IA dos briefs (`ai-briefs.json`), separado do prompt base. */
	aiPlanHash?: string;
	/** Hash do modelo de intenção efetivo (`business-summary.json`). */
	businessHash?: string;
	/** Hash da lista esperada de checklist/regras (denominador estável). */
	expectedHash?: string;
	/** Hash dos parâmetros de amostragem/config da IA. */
	aiParamsHash?: string;
	model?: string;
};

/** Campo divergente entre duas runs. */
export type RunDivergenceField =
	| "commit"
	| "core"
	| "config"
	| "briefs"
	| "aiPlan"
	| "intent"
	| "checklist"
	| "model"
	| "params";

/** Divergência que impede comparar A/B com segurança. */
export type RunDivergence = {
	field: RunDivergenceField;
	/** Nome do campo/hash no manifesto (ex.: `briefsHash`, `aiPlanHash`). */
	key: string;
	label: string;
	a?: string;
	b?: string;
};

/** Identidade mínima comparável de uma run. */
export type RunIdentity = {
	headSha?: string;
	model?: string;
	metadata?: RunMetadata | null;
};

/** JSON canônico (chaves ordenadas, regex/function serializáveis). */
function canonicalize(value: unknown): unknown {
	if (typeof value === "function") return "[function]";
	if (value === null || typeof value !== "object") {
		if (typeof value === "number" && !Number.isFinite(value)) return String(value);
		return value;
	}
	if (value instanceof RegExp) {
		return { __regex: value.source, flags: value.flags };
	}
	if (Array.isArray(value)) return value.map(canonicalize);
	const entries = Object.entries(value as Record<string, unknown>)
		.filter(([, item]) => item !== undefined)
		.sort(([left], [right]) => left.localeCompare(right))
		.map(([key, item]) => [key, canonicalize(item)]);
	return Object.fromEntries(entries);
}

/** Serialização estável para hashing (não depende da ordem das chaves). */
export function stableStringify(value: unknown): string {
	return JSON.stringify(canonicalize(value));
}

/** Hash da configuração que afeta regras, classificação e recorte. */
export function configHashOf(config: HoundsmanConfig): string {
	const watchdogs = Object.fromEntries(
		Object.entries(config.watchdogs)
			.sort(([left], [right]) => left.localeCompare(right))
			.map(([id, definition]) => {
				const { renderBrief: _render, ...rest } = definition as unknown as Record<
					string,
					unknown
				>;
				return [id, rest];
			}),
	);
	return hashKey(
		stableStringify({
			projectName: config.projectName,
			watchdogs,
			priorities: config.priorities,
			facts: config.facts,
			exclusions: config.exclusions,
			docMappings: config.docMappings,
			alwaysIncludeDocs: config.alwaysIncludeDocs,
			budgets: config.budgets,
			adjudication: config.adjudication,
		}),
	);
}

/** Hash dos parâmetros de amostragem e opções de provider da IA. */
export function aiParamsHashOf(config: HoundsmanConfig): string {
	return hashKey(
		stableStringify({
			provider: config.ai?.provider ?? null,
			temperature: DEFAULT_STRUCTURED_TEMPERATURE,
			providerOptions: config.ai?.providerOptions ?? null,
			features: config.ai?.features ?? null,
			watchdogs: config.ai?.watchdogs ?? null,
		}),
	);
}

/** Remove a seção de plano de IA do brief (o prompt determinístico é a base). */
export function stripAiPlanSection(content: string): string {
	const lines = content.split(/\r?\n/);
	const start = lines.findIndex((line) => /^##\s+Plano de revisão \(IA\)/i.test(line));
	if (start < 0) return content;
	let end = start + 1;
	while (end < lines.length && !/^##\s+/.test(lines[end] ?? "")) end++;
	return [...lines.slice(0, start), ...lines.slice(end)].join("\n");
}

/**
 * Normaliza o brief para hash: sem plano de IA e sem caminho absoluto do
 * staging (muda por review/variante e não altera o prompt lógico).
 */
function normalizeBriefForHash(content: string): string {
	return stripAiPlanSection(content).replace(
		/`(?:[A-Za-z]:[\\/]|\/)[^`\r\n]*[\\/]work[\\/][^`\r\n]*`/g,
		"`<staging>`",
	);
}

/** Hash dos briefs determinísticos (sem o plano de IA), ordem estável. */
export function briefsHashOf(briefs: Readonly<Record<string, string>>): string {
	return hashKey(
		stableStringify(
			Object.keys(briefs)
				.sort()
				.map((id) => [id, hashKey(normalizeBriefForHash(briefs[id] ?? ""))]),
		),
	);
}

/** Hash canônico dos planos de brief por watchdog. */
export function aiPlanHashOf(plans: unknown): string {
	return hashKey(stableStringify(plans));
}

/** Hash do modelo de intenção efetivo. */
export function businessHashOf(business: BusinessSummary): string {
	return hashKey(stableStringify(business));
}

/** Hash da lista esperada de itens/regras do checklist (por brief). */
export function expectedChecklistHash(
	briefs: Readonly<Record<string, string>>,
	business: BusinessSummary | null | undefined,
): string {
	const entries = Object.keys(briefs)
		.sort()
		.map((id) => {
			const brief = briefs[id] ?? "";
			return {
				id,
				items: expectedReviewItems(brief, business, id),
				rules: briefRules(brief).map(
					(rule) => `${rule.id}:${rule.severity}:${rule.text}`,
				),
			};
		});
	return hashKey(stableStringify(entries));
}

/** Monta os metadados; campos ausentes herdam do manifesto anterior. */
export function buildRunMetadata(input: {
	config: HoundsmanConfig;
	briefs?: Readonly<Record<string, string>>;
	aiPlanHash?: string;
	business?: BusinessSummary | null;
	model?: string;
	previous?: RunMetadata | null;
}): RunMetadata {
	const previous = input.previous ?? null;
	const hasBriefs = Boolean(input.briefs && Object.keys(input.briefs).length > 0);
	const briefsHash = hasBriefs
		? briefsHashOf(input.briefs ?? {})
		: previous?.briefsHash;
	const businessHash = input.business
		? businessHashOf(input.business)
		: previous?.businessHash;
	const expectedHash =
		hasBriefs && input.business
			? expectedChecklistHash(input.briefs ?? {}, input.business)
			: previous?.expectedHash;
	const model = input.model?.trim() || previous?.model;
	return {
		version: 1,
		coreVersion: CORE_VERSION,
		configHash: configHashOf(input.config),
		...(briefsHash ? { briefsHash } : {}),
		...(input.aiPlanHash ? { aiPlanHash: input.aiPlanHash } : {}),
		...(businessHash ? { businessHash } : {}),
		...(expectedHash ? { expectedHash } : {}),
		aiParamsHash: aiParamsHashOf(input.config),
		...(model ? { model } : {}),
	};
}

/**
 * Divergências que tornam A/B uma comparação não controlada.
 *
 * Só acusa quando os dois lados têm o dado: runs antigas sem metadados ficam
 * com o comportamento anterior (aviso de commit apenas).
 */
export function runDivergences(a: RunIdentity, b: RunIdentity): RunDivergence[] {
	const divergences: RunDivergence[] = [];
	const push = (
		field: RunDivergenceField,
		key: string,
		label: string,
		left: string | undefined,
		right: string | undefined,
	): void => {
		if (!left || !right || left === right) return;
		divergences.push({ field, key, label, a: left, b: right });
	};
	if (
		a.headSha &&
		b.headSha &&
		a.headSha.slice(0, 7).toLowerCase() !== b.headSha.slice(0, 7).toLowerCase()
	) {
		push("commit", "commit", "commit revisado", a.headSha, b.headSha);
	}
	push(
		"model",
		"model",
		"modelo",
		a.model ?? a.metadata?.model,
		b.model ?? b.metadata?.model,
	);
	const ma = a.metadata;
	const mb = b.metadata;
	if (ma && mb) {
		push("core", "coreVersion", "versão do core", ma.coreVersion, mb.coreVersion);
		push("config", "configHash", "config/regras", ma.configHash, mb.configHash);
		push(
			"briefs",
			"briefsHash",
			"brief determinístico",
			ma.briefsHash,
			mb.briefsHash,
		);
		if (ma.aiPlanHash !== mb.aiPlanHash && (ma.aiPlanHash || mb.aiPlanHash)) {
			divergences.push({
				field: "aiPlan",
				key: "aiPlanHash",
				label: "plano de IA",
				a: ma.aiPlanHash ?? "(sem plano)",
				b: mb.aiPlanHash ?? "(sem plano)",
			});
		}
		push(
			"intent",
			"businessHash",
			"modelo de intenção",
			ma.businessHash,
			mb.businessHash,
		);
		push(
			"checklist",
			"expectedHash",
			"checklist esperado",
			ma.expectedHash,
			mb.expectedHash,
		);
		push(
			"params",
			"aiParamsHash",
			"parâmetros de IA",
			ma.aiParamsHash,
			mb.aiParamsHash,
		);
	}
	return divergences;
}
