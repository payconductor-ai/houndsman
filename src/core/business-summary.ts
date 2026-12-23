/**
 * Modelo de intenção da PR (`business-summary.json`).
 *
 * Descreve o que a mudança **promete** entregar — fluxos, invariantes, contratos
 * e estados — antes de qualquer watchdog julgar o código. É insumo obrigatório
 * do revisor `general`: sem ele a revisão volta a caçar só violações de regra.
 *
 * Produtores, em ordem de precedência:
 *   1. `ai`            — `AiBusinessSummarizer` no prepare (quando há chave).
 *   2. `reviewer`      — subagente (skill) ou pré-passe maki (`houndsman hunt`).
 *   3. `deterministic` — fallback montado a partir de AST/churn/contexto.
 */

import type { AstAnalysis, AstImpact, AstSymbolKind } from "./ast/types";
import { GENERAL_WATCHDOG_ID } from "./builtins";
import type { ChangedScope } from "./changed-scope";
import type { ClassificationResult } from "./file-classifier";
import {
	type RequirementCandidate,
	type RequirementItem,
	renderRequirementsSection,
	requirementPlace,
} from "./requirements";

/** Fluxo de negócio tocado pela mudança. */
export type BusinessFlow = {
	name: string;
	/** O que dispara o fluxo (endpoint, evento, job, ação do usuário). */
	trigger?: string;
	/** Comportamento esperado ao final do fluxo. */
	expected?: string;
	/** Arquivos envolvidos (para o revisor rastrear). */
	files?: string[];
};

/** Contrato/paridade entre lados (provider × orquestrador, adapter × tipo). */
export type BusinessContract = {
	name: string;
	/** Lados que precisam concordar (ex.: `provider`, `order-processor`). */
	sides?: string[];
	/** O que precisa ser verdadeiro em todos os lados. */
	expectation?: string;
};

/** Estados e transições relevantes do domínio. */
export type BusinessState = {
	name: string;
	transitions?: string[];
};

/**
 * Como a decisão foi comprovada — define se ela pode suprimir achado.
 *
 * - `declared`: o autor/descrição da PR declara a escolha.
 * - `verified`: um artefato do diff comprova (migration, schema, config).
 * - `inferred`: leitura do código sugeriu o trade-off; é hipótese, não suprime.
 */
export type DecisionProvenance = "declared" | "verified" | "inferred";

/** Decisão/trade-off que o código assume deliberadamente (não é achado). */
export type BusinessDecision = {
	/** Decisão/trade-off que o código assume deliberadamente. */
	text: string;
	/** Por que foi escolhido (quando o diff/descrição deixar claro). */
	rationale?: string;
	/** Arquivos em que a decisão vale (para recortar por domínio). */
	files?: string[];
	/** Origem da decisão; ausente conta como `declared` (chamador explícito). */
	provenance?: DecisionProvenance;
	/** Prova da decisão `verified` (arquivo:linha, migration, config). */
	evidence?: string;
};

/** Fonte do modelo de intenção. */
export type BusinessSummarySource = "ai" | "reviewer" | "deterministic";

/** Modelo de intenção de uma revisão. */
export type BusinessSummary = {
	source: BusinessSummarySource;
	/** Commit coberto — permite saber a que revisão o modelo se refere. */
	headSha?: string;
	/** O que a PR promete entregar (1 parágrafo curto). */
	intent?: string;
	flows: BusinessFlow[];
	invariants: string[];
	contracts: BusinessContract[];
	states: BusinessState[];
	/** O que a PR explicitamente não se propõe a fazer. */
	nonGoals?: string[];
	/** Decisões/trade-offs deliberados — consequência delas não é achado. */
	decisions?: BusinessDecision[];
	/** Pontos que o revisor deve confirmar com o autor. */
	openQuestions?: string[];
};

/** Entrada do builder determinístico (não lê disco). */
export type BusinessInput = {
	classification: Pick<ClassificationResult, "files" | "churn" | "watchdogs">;
	/** Domínios ativos (id + nome legível). */
	domains?: readonly { id: string; name: string }[];
	ast?: ReadonlyMap<string, AstAnalysis>;
	impact?: AstImpact;
	changedScope?: ChangedScope;
	headSha?: string;
	/** Fatos verificados do projeto — o modelo não pode contradizê-los. */
	facts?: readonly string[];
	/** Itens do documento de requisitos: as regras viram invariantes. */
	requirements?: readonly RequirementItem[];
	context?: {
		objective?: string;
		motivation?: string;
		changeSummary?: string[];
	} | null;
	/** Patch por arquivo (`diff.byFile`) — usado no payload da IA. */
	snippets?: ReadonlyMap<string, string>;
};

const MAX_FLOWS = 12;
const MAX_INVARIANTS = 12;
const MAX_CONTRACTS = 12;
const MAX_STATES = 8;
const MAX_DECISIONS = 8;
const MAX_FILES_PER_FLOW = 20;
const MAX_SYMBOLS_PER_FLOW = 6;
const MAX_PROMPT_FILES = 40;
const MAX_SNIPPET_CHARS = 1_200;

/**
 * Seção de fatos do projeto — usada no brief de intenção e no de cada watchdog.
 * `[]` quando não há fatos (a seção nunca é renderizada vazia).
 */
export function renderFactsSection(facts: readonly string[] | undefined): string[] {
	const items = (facts ?? [])
		.map((fact) => fact.trim())
		.filter((fact) => fact.length > 0);
	if (items.length === 0) return [];
	return [
		"## Fatos do projeto",
		"",
		"> Fatos verificados do projeto. **Não** reporte achado que contrarie um fato;",
		"> se o fato parecer errado, registre a dúvida no campo `action` do finding mais próximo.",
		"",
		...items.map((item) => `- ${item}`),
		"",
	];
}

/** Corta o texto em `max` caracteres, sinalizando com reticências. */
function truncate(value: string, max: number): string {
	const text = value.trim().replace(/\s+/g, " ");
	return text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`;
}

/** `true` para símbolos que representam contratos. */
function isContract(kind: AstSymbolKind): boolean {
	return kind === "interface" || kind === "type" || kind === "enum";
}

/** Símbolos alterados de um arquivo (adicionados/alterados), sem duplicatas. */
function changedSymbolNames(analysis: AstAnalysis | undefined): string[] {
	const delta = analysis?.delta;
	if (!delta) return [];
	const seen = new Set<string>();
	const names: string[] = [];
	for (const symbol of [...delta.addedSymbols, ...delta.modifiedSymbols]) {
		if (seen.has(symbol.name)) continue;
		seen.add(symbol.name);
		names.push(symbol.name);
	}
	return names;
}

/** Indica se o arquivo está entre os alterados com conteúdo revisável. */
function orderByChurn(
	files: readonly string[],
	churn: ClassificationResult["churn"],
): string[] {
	return [...files].sort((a, b) => {
		const ca = (churn[a]?.additions ?? 0) + (churn[a]?.deletions ?? 0);
		const cb = (churn[b]?.additions ?? 0) + (churn[b]?.deletions ?? 0);
		return cb - ca || a.localeCompare(b);
	});
}

/**
 * Monta o modelo determinístico: agrupa por domínio, lista símbolos alterados e
 * extrai contratos declarados. Nunca inventa invariantes nem fluxos de negócio
 * (isso exige leitura do diff — papel da IA/subagente).
 */
export function buildBusinessSummary(input: BusinessInput): BusinessSummary {
	const flowDomains = (input.domains ?? []).filter(
		(domain) => domain.id !== GENERAL_WATCHDOG_ID,
	);

	const flows: BusinessFlow[] = [];
	for (const domain of flowDomains) {
		const files = orderByChurn(
			input.classification.watchdogs[domain.id] ?? [],
			input.classification.churn,
		).slice(0, MAX_FILES_PER_FLOW);
		if (files.length === 0) continue;
		const symbols = new Set<string>();
		for (const file of files) {
			for (const name of changedSymbolNames(input.ast?.get(file))) {
				if (symbols.size >= MAX_SYMBOLS_PER_FLOW) break;
				symbols.add(name);
			}
		}
		flows.push({
			name: domain.name,
			files,
			expected:
				symbols.size > 0
					? `Símbolos alterados: ${[...symbols].join(", ")}`
					: undefined,
		});
		if (flows.length >= MAX_FLOWS) break;
	}

	const contracts: BusinessContract[] = [];
	const seenContracts = new Set<string>();
	if (input.ast) {
		for (const [file, analysis] of input.ast) {
			const added = analysis.delta?.addedSymbols ?? [];
			for (const symbol of added) {
				if (!isContract(symbol.kind)) continue;
				const key = `${symbol.name}|${file}`;
				if (seenContracts.has(key)) continue;
				seenContracts.add(key);
				contracts.push({
					name: symbol.name,
					sides: [file],
					expectation: `Declaração \`${symbol.kind}\` nova — verificar se todos os lados do contrato a honram.`,
				});
				if (contracts.length >= MAX_CONTRACTS) break;
			}
			if (contracts.length >= MAX_CONTRACTS) break;
		}
	}

	return {
		source: "deterministic",
		headSha: input.headSha,
		intent:
			input.context?.objective?.trim() ||
			input.context?.motivation?.trim() ||
			undefined,
		flows,
		invariants: [],
		contracts,
		states: [],
	};
}

/** Texto curto usado no brief e no manifesto. */
export function summarizeBusiness(business: BusinessSummary): {
	flows: number;
	invariants: number;
	contracts: number;
	states: number;
} {
	return {
		flows: business.flows.length,
		invariants: business.invariants.length,
		contracts: business.contracts.length,
		states: business.states.length,
	};
}

/**
 * Modelo degenerado: só `intent`, nenhum fluxo/contrato/invariante/estado.
 *
 * É a assinatura de uma resposta truncada logo no começo (ou de um modelo sem
 * nada a dizer). Nesse caso ele **não** substitui o determinístico — que ao
 * menos lista um fluxo por domínio com arquivos e símbolos.
 */
export function isDegenerateBusinessSummary(
	business: BusinessSummary | null | undefined,
): boolean {
	if (!business) return false;
	return (
		business.flows.length === 0 &&
		business.invariants.length === 0 &&
		business.contracts.length === 0 &&
		business.states.length === 0
	);
}

/** Payload compacto enviado ao modelo (nunca arquivos inteiros). */
export function buildBusinessPromptPayload(
	input: BusinessInput,
): Record<string, unknown> {
	const files = Object.entries(input.classification.files)
		.map(([path, file]) => {
			const churn = input.classification.churn[path];
			const scope = input.changedScope?.[path];
			return {
				path,
				status: file.status,
				additions: churn?.additions ?? 0,
				deletions: churn?.deletions ?? 0,
				symbols: changedSymbolNames(input.ast?.get(path)).slice(
					0,
					MAX_SYMBOLS_PER_FLOW,
				),
				ranges:
					scope?.ranges.map((range) =>
						range.start === range.end
							? `${range.start}`
							: `${range.start}-${range.end}`,
					) ?? [],
				importedBy: input.impact?.importers[path]?.slice(0, 8) ?? [],
				snippet: input.snippets
					? truncate(input.snippets.get(path) ?? "", MAX_SNIPPET_CHARS)
					: undefined,
			};
		})
		.sort(
			(a, b) =>
				b.additions + b.deletions - (a.additions + a.deletions) ||
				a.path.localeCompare(b.path),
		)
		.slice(0, MAX_PROMPT_FILES);

	return {
		headSha: input.headSha,
		context: input.context
			? {
					objective: input.context.objective,
					motivation: input.context.motivation,
					changeSummary: input.context.changeSummary,
				}
			: undefined,
		facts:
			input.facts && input.facts.length > 0
				? input.facts.map((fact) => fact.trim()).filter((fact) => fact.length > 0)
				: undefined,
		requirements:
			input.requirements && input.requirements.length > 0
				? input.requirements.map((item) => ({
						kind: item.kind,
						text: item.text,
						at: requirementPlace(item),
					}))
				: undefined,
		domains: (input.domains ?? []).map((domain) => domain.name),
		files,
		deterministic: {
			intent:
				input.context?.objective?.trim() ||
				input.context?.motivation?.trim() ||
				undefined,
			contracts: buildBusinessSummary(input).contracts,
		},
	};
}

/** Normaliza uma lista de strings com limite de tamanho/quantidade. */
function normalizeList(
	value: unknown,
	max: number,
	maxLength: number,
): string[] | undefined {
	if (!Array.isArray(value)) return undefined;
	const items = value
		.map((item) => (typeof item === "string" ? truncate(item, maxLength) : ""))
		.filter((item) => item.length > 0)
		.slice(0, max);
	return items.length > 0 ? items : undefined;
}

const DECISION_PROVENANCE_ALIASES: Record<string, DecisionProvenance> = {
	declared: "declared",
	declarada: "declared",
	author: "declared",
	statement: "declared",
	pr: "declared",
	verified: "verified",
	verificada: "verified",
	verificado: "verified",
	proof: "verified",
	evidence: "verified",
	inferred: "inferred",
	inferida: "inferred",
	inferido: "inferred",
	guess: "inferred",
	code: "inferred",
};

/** Prova declarada pelo modelo de intenção; ausente/desconhecida é `inferred`. */
function normalizeDecisionProvenance(value: unknown): DecisionProvenance {
	if (typeof value !== "string") return "inferred";
	const key = value.trim().toLowerCase();
	return DECISION_PROVENANCE_ALIASES[key] ?? "inferred";
}

/**
 * Valida/normaliza o `business-summary.json`. `null` quando não há conteúdo
 * útil (nem intenção, nem fluxo, nem contrato).
 */
export function parseBusinessSummary(
	raw: unknown,
	source: BusinessSummarySource = "deterministic",
	headSha?: string,
): BusinessSummary | null {
	if (typeof raw !== "object" || raw === null) return null;
	const obj = raw as Record<string, unknown>;

	const intent =
		typeof obj.intent === "string" && obj.intent.trim().length > 0
			? truncate(obj.intent, 800)
			: undefined;

	const flows: BusinessFlow[] = [];
	if (Array.isArray(obj.flows)) {
		for (const item of obj.flows) {
			if (typeof item !== "object" || item === null) continue;
			const entry = item as Record<string, unknown>;
			const name = typeof entry.name === "string" ? entry.name.trim() : "";
			if (!name) continue;
			flows.push({
				name: truncate(name, 120),
				trigger:
					typeof entry.trigger === "string"
						? truncate(entry.trigger, 240)
						: undefined,
				expected:
					typeof entry.expected === "string"
						? truncate(entry.expected, 400)
						: undefined,
				files: normalizeList(entry.files, MAX_FILES_PER_FLOW, 200),
			});
			if (flows.length >= MAX_FLOWS) break;
		}
	}

	const contracts: BusinessContract[] = [];
	if (Array.isArray(obj.contracts)) {
		for (const item of obj.contracts) {
			if (typeof item !== "object" || item === null) continue;
			const entry = item as Record<string, unknown>;
			const name = typeof entry.name === "string" ? entry.name.trim() : "";
			if (!name) continue;
			contracts.push({
				name: truncate(name, 120),
				sides: normalizeList(entry.sides, 8, 160),
				expectation:
					typeof entry.expectation === "string"
						? truncate(entry.expectation, 400)
						: undefined,
			});
			if (contracts.length >= MAX_CONTRACTS) break;
		}
	}

	const states: BusinessState[] = [];
	if (Array.isArray(obj.states)) {
		for (const item of obj.states) {
			if (typeof item !== "object" || item === null) continue;
			const entry = item as Record<string, unknown>;
			const name = typeof entry.name === "string" ? entry.name.trim() : "";
			if (!name) continue;
			states.push({
				name: truncate(name, 120),
				transitions: normalizeList(entry.transitions, 12, 200),
			});
			if (states.length >= MAX_STATES) break;
		}
	}

	const invariants = normalizeList(obj.invariants, MAX_INVARIANTS, 300) ?? [];
	const nonGoals = normalizeList(obj.nonGoals, 8, 240);

	const decisions: BusinessDecision[] = [];
	if (Array.isArray(obj.decisions)) {
		for (const item of obj.decisions) {
			if (typeof item !== "object" || item === null) continue;
			const entry = item as Record<string, unknown>;
			const text = typeof entry.text === "string" ? entry.text.trim() : "";
			if (!text) continue;
			const evidence =
				typeof entry.evidence === "string"
					? truncate(entry.evidence, 200)
					: typeof entry.proof === "string"
						? truncate(entry.proof, 200)
						: undefined;
			const provenance = normalizeDecisionProvenance(entry.provenance);
			const files = normalizeList(entry.files, MAX_FILES_PER_FLOW, 200);
			const normalizedText = text
				.normalize("NFD")
				.replace(/[\u0300-\u036f]/g, "")
				.toLowerCase();
			// Generalização sem lista ("todas as queries", "sempre foi assim") não
			// pode suprimir achado pontual: vira hipótese do código.
			const overbroad =
				(!files || files.length === 0) &&
				/\b(?:todas?|todos?|sempre|nunca|qualquer|nenhum[ao]?)\b/.test(
					normalizedText,
				);
			const decided =
				provenance === "verified" && !evidence ? "inferred" : provenance;
			decisions.push({
				text: truncate(text, 240),
				rationale:
					typeof entry.rationale === "string"
						? truncate(entry.rationale, 240)
						: undefined,
				files,
				provenance: overbroad ? "inferred" : decided,
				evidence,
			});
			if (decisions.length >= MAX_DECISIONS) break;
		}
	}

	const openQuestions = normalizeList(obj.openQuestions, 8, 300);

	if (
		!intent &&
		flows.length === 0 &&
		contracts.length === 0 &&
		invariants.length === 0
	) {
		return null;
	}

	const parsedHead =
		typeof obj.headSha === "string" && obj.headSha.trim().length > 0
			? obj.headSha.trim()
			: headSha;

	return {
		source:
			obj.source === "ai" ||
			obj.source === "reviewer" ||
			obj.source === "deterministic"
				? obj.source
				: source,
		headSha: parsedHead,
		intent,
		flows,
		invariants,
		contracts,
		states,
		nonGoals,
		decisions: decisions.length > 0 ? decisions : undefined,
		openQuestions,
	};
}

/** Linhas compactas do modelo de intenção (brief e resumo). */
export function renderBusinessLines(
	business: BusinessSummary,
	limits: {
		flows: number;
		invariants: number;
		contracts: number;
		states: number;
		decisions?: number;
		nonGoals?: number;
	} = { flows: 6, invariants: 6, contracts: 6, states: 4 },
): string[] {
	const lines: string[] = [];
	if (business.intent) lines.push(`**Intenção:** ${truncate(business.intent, 400)}`);
	if (business.nonGoals && business.nonGoals.length > 0) {
		lines.push("", "**Não é escopo:**");
		for (const item of business.nonGoals.slice(0, limits.nonGoals ?? 4)) {
			lines.push(`- ${truncate(item, 240)}`);
		}
	}
	const decisions = business.decisions ?? [];
	const declared = decisions.filter((item) => item.provenance !== "inferred");
	// Decisão sem `files` é contexto: vale como intenção da PR, não cobre achado
	// em arquivo específico ("todas as queries" já suprimiu achado real).
	const scoped = declared.filter((item) => (item.files?.length ?? 0) > 0);
	const global = declared.filter((item) => (item.files?.length ?? 0) === 0);
	const inferred = decisions.filter((item) => item.provenance === "inferred");
	if (scoped.length > 0) {
		lines.push("", "**Decisões declaradas (não são achados):**");
		for (const decision of scoped.slice(0, limits.decisions ?? 4)) {
			const rationale = decision.rationale
				? ` — ${truncate(decision.rationale, 200)}`
				: "";
			const proof =
				decision.provenance === "verified" && decision.evidence
					? ` (prova: ${truncate(decision.evidence, 160)})`
					: "";
			lines.push(`- ${truncate(decision.text, 240)}${rationale}${proof}`);
		}
	}
	if (global.length > 0) {
		lines.push("", "**Contexto do autor (não suprime achado pontual):**");
		for (const decision of global.slice(0, limits.decisions ?? 4)) {
			const rationale = decision.rationale
				? ` — ${truncate(decision.rationale, 200)}`
				: "";
			lines.push(`- ${truncate(decision.text, 240)}${rationale}`);
		}
	}
	if (inferred.length > 0) {
		lines.push("", "**Hipóteses do código (confirmar — não suprimem achado):**");
		for (const decision of inferred.slice(0, limits.decisions ?? 4)) {
			const rationale = decision.rationale
				? ` — ${truncate(decision.rationale, 200)}`
				: "";
			lines.push(
				`- ${truncate(decision.text, 240)}${rationale} (sem prova: trate como suspeita)`,
			);
		}
	}
	if (business.invariants.length > 0) {
		lines.push("", "**Invariantes:**");
		for (const item of business.invariants.slice(0, limits.invariants)) {
			lines.push(`- ${truncate(item, 240)}`);
		}
	}
	if (business.flows.length > 0) {
		lines.push("", `**Fluxos (${business.flows.length}):**`);
		for (const flow of business.flows.slice(0, limits.flows)) {
			const parts = [`- **${truncate(flow.name, 100)}**`];
			if (flow.trigger) parts.push(`disparo: ${truncate(flow.trigger, 160)}`);
			if (flow.expected) parts.push(`esperado: ${truncate(flow.expected, 240)}`);
			lines.push(parts.join(" — "));
			if (flow.files && flow.files.length > 0) {
				lines.push(`  arquivos: ${flow.files.slice(0, 6).join(", ")}`);
			}
		}
	}
	if (business.contracts.length > 0) {
		lines.push("", `**Contratos (${business.contracts.length}):**`);
		for (const contract of business.contracts.slice(0, limits.contracts)) {
			const sides = contract.sides?.slice(0, 4).join(" × ") ?? "";
			const expectation = contract.expectation
				? ` — ${truncate(contract.expectation, 240)}`
				: "";
			lines.push(
				`- **${truncate(contract.name, 100)}**${sides ? ` (${sides})` : ""}${expectation}`,
			);
		}
	}
	if (business.states.length > 0) {
		lines.push("", "**Estados:**");
		for (const state of business.states.slice(0, limits.states)) {
			const transitions = state.transitions?.slice(0, 6).join(" → ") ?? "";
			lines.push(
				`- ${truncate(state.name, 100)}${transitions ? `: ${truncate(transitions, 240)}` : ""}`,
			);
		}
	}
	if (business.openQuestions && business.openQuestions.length > 0) {
		lines.push("", "**Pontos a confirmar:**");
		for (const item of business.openQuestions.slice(0, 4)) {
			lines.push(`- ${truncate(item, 240)}`);
		}
	}
	return lines;
}

/**
 * Schema textual do output (repetido no brief e no harness maki).
 *
 * `decisions` registra escolhas deliberadas da PR — consequência direta delas
 * não é achado, no máximo `action`/`openQuestions`. Só `declared`/`verified`
 * suprimem; `inferred` é hipótese a confirmar.
 */
export const BUSINESS_SUMMARY_SCHEMA = `{
  "intent": "o que a PR promete entregar (1 parágrafo)",
  "flows": [
    { "name": "fluxo", "trigger": "o que dispara", "expected": "resultado esperado", "files": ["caminho/relativo.ts"] }
  ],
  "invariants": ["o que precisa ser verdadeiro sempre"],
  "contracts": [
    { "name": "contrato/capacidade", "sides": ["lado A", "lado B"], "expectation": "o que os lados precisam honrar" }
  ],
  "states": [{ "name": "estado", "transitions": ["A → B"] }],
  "nonGoals": ["fora do escopo"],
  "decisions": [{ "text": "trade-off deliberado (NÃO é achado)", "rationale": "por quê", "provenance": "declared|verified|inferred", "evidence": "arquivo:linha/migration/config que prova (obrigatório em verified)", "files": ["caminho/relativo.ts"] }],
  "openQuestions": ["o que precisa ser confirmado"]
}`;

export type BusinessBriefInput = {
	projectName: string;
	branch: string;
	headSha?: string;
	outputPath: string;
	/** Modelo determinístico já montado (ponto de partida). */
	business: BusinessSummary;
	/** Arquivos + escopo + churn para orientar a leitura. */
	files: readonly {
		path: string;
		status: string;
		ranges?: readonly { start: number; end: number }[];
		symbols?: readonly string[];
	}[];
	docs?: readonly string[];
	/** Fatos verificados do projeto — o modelo de intenção precisa respeitá-los. */
	facts?: readonly string[];
	/** Itens já extraídos do documento de requisitos. */
	requirements?: readonly RequirementItem[];
	/** Sem IA no prepare: candidatos que o próprio passo precisa avaliar. */
	requirementCandidates?: readonly RequirementCandidate[];
	context?: {
		objective?: string;
		motivation?: string;
		changeSummary?: string[];
	} | null;
};

const ORIGIN_LABEL: Record<RequirementCandidate["origin"], string> = {
	changed: "alterado na PR",
	description: "citado na descrição",
	context: "nome parecido com o assunto da PR",
};

/** Instruções para achar e usar o documento quando ninguém o leu ainda. */
function requirementCandidatesSection(
	candidates: readonly RequirementCandidate[] | undefined,
): string[] {
	if (!candidates || candidates.length === 0) return [];
	return [
		"## Possíveis documentos de requisitos",
		"",
		"> Abra os candidatos nesta ordem e use só o que disser o que o sistema **deve fazer**",
		"> depois desta mudança. Nome parecido não basta; se nenhum servir, siga sem documento.",
		"",
		...candidates.map((item) => `- \`${item.file}\` (${ORIGIN_LABEL[item.origin]})`),
		"",
		"- Cada regra conferível no código vira um item de `invariants`, com a condição exata e a",
		"  origem no fim: `(docs/spec.md:12)`.",
		"- O que o documento deixa fora da entrega vai para `nonGoals`.",
		"- Limitação conhecida ou risco aceito vai para `openQuestions`, **nunca** para `decisions`:",
		"  o limite declarado não pode esconder um defeito.",
		"",
	];
}

/**
 * Brief do passo de intenção. Executado por subagente (skill) ou por pré-passe
 * maki (`houndsman hunt`) — o output é o mesmo `BusinessSummary`.
 */
export function buildBusinessBrief(input: BusinessBriefInput): string {
	const lines: string[] = [
		`# Brief — Intenção da PR (\`business\`)`,
		"",
		`**Projeto:** ${input.projectName}`,
		`**Branch:** ${input.branch}`,
		...(input.headSha ? [`**Commit:** \`${input.headSha.slice(0, 7)}\``] : []),
		`**Output obrigatório:** \`${input.outputPath}\``,
		"",
		"## Papel",
		"",
		"Você reconstrói **o que esta PR promete entregar** antes de qualquer watchdog",
		"julgar o código. Leia o diff real (não só a descrição da PR) e produza um",
		"modelo de intenção verificável. **Não produza achados** — este passo não revisa.",
		"",
		"## Schema do output",
		"",
		"```json",
		BUSINESS_SUMMARY_SCHEMA,
		"```",
		"",
		"## Procedimento",
		"",
		"1. **INTENT** — em 1 parágrafo, o comportamento que a PR deve entregar.",
		"2. **FLOWS** — cada fluxo tocado (criação, renovação, cancelamento, webhook,",
		"   retry, transferência…) com disparo, resultado esperado e arquivos.",
		"3. **INVARIANTS** — o que precisa valer sempre (paridade de capacidade,",
		"   credencial/conta correta, idempotência, estado consistente).",
		"4. **CONTRACTS** — capacidades/interfaces e os lados que precisam concordar.",
		"5. **DECISIONS** — liste as decisões/trade-offs deliberados que o código assume",
		"   e que **NÃO** devem virar achado (ex.: fire-and-forget proposital, migration",
		"   gerada pelo CI, retry ausente por decisão). Cada item precisa de `provenance`:",
		"   `declared` (o autor/descrição declara), `verified` (artefato do diff comprova —",
		"   exija `evidence` com arquivo/linha, migration ou config) ou `inferred` (você",
		"   deduziu lendo o código). `inferred` **não** suprime achado: é hipótese a",
		"   confirmar. Sem prova, use `openQuestions`.",
		"6. **STATES** — estados e transições afetados.",
		"",
		"Use apenas o que estiver no diff, nos arquivos do escopo e no documento de requisitos. Se algo não estiver claro,",
		"registre em `openQuestions` em vez de inventar.",
		"",
	];

	lines.push(...renderFactsSection(input.facts));
	lines.push(...renderRequirementsSection(input.requirements));
	lines.push(...requirementCandidatesSection(input.requirementCandidates));

	if (input.context) {
		lines.push("## Contexto da PR", "");
		if (input.context.objective)
			lines.push(`**Objetivo:** ${input.context.objective}`);
		if (input.context.motivation)
			lines.push(`**Motivação:** ${input.context.motivation}`);
		for (const item of input.context.changeSummary ?? []) lines.push(`- ${item}`);
		lines.push("");
	}

	const starting = renderBusinessLines(input.business, {
		flows: 12,
		invariants: 12,
		contracts: 12,
		states: 8,
		decisions: 8,
		nonGoals: 8,
	});
	if (starting.length > 0) {
		lines.push(
			"## Modelo determinístico (ponto de partida)",
			"",
			"> Derivado de AST/churn/contexto. Confirme, corrija e complete com o diff real.",
			"",
			...starting,
			"",
		);
	}

	lines.push(`## Arquivos do escopo (${input.files.length})`, "");
	for (const file of input.files.slice(0, 60)) {
		const ranges =
			file.ranges && file.ranges.length > 0
				? ` — linhas ${file.ranges
						.map((range) =>
							range.start === range.end
								? `${range.start}`
								: `${range.start}-${range.end}`,
						)
						.join(", ")}`
				: "";
		lines.push(`- \`${file.path}\` (${file.status})${ranges}`);
		if (file.symbols && file.symbols.length > 0) {
			lines.push(`  símbolos: ${file.symbols.slice(0, 8).join(", ")}`);
		}
	}
	if (input.files.length > 60) lines.push(`- … +${input.files.length - 60}`);
	lines.push("");

	if (input.docs && input.docs.length > 0) {
		lines.push(
			"## Docs de contexto",
			"",
			...input.docs.map((doc) => `- \`${doc}\``),
			"",
		);
	}

	lines.push(
		"## Regra de escopo",
		"",
		"> Só considere o que o diff alterou. Código fora das faixas é contexto,",
		"> nunca um fluxo novo desta PR.",
		"",
		`Grave o JSON em \`${input.outputPath}\` com \`source: "reviewer"\`.`,
	);

	return `${lines.join("\n")}\n`;
}
