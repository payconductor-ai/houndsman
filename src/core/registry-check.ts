/**
 * Validações de consistência do motor de revisão (biblioteca).
 *
 * Usado pelo subcomando `check` (`cli/index.ts`). Tudo é **inferido** do
 * `HoundsmanConfig` — não há caminhos de arquivo do projeto na config.
 */

import { BUILTIN_WATCHDOGS, GENERAL_WATCHDOG_ID } from "./builtins";
import type { HoundsmanConfig } from "./config";
import { env } from "./env";
import { JevQuestionFactory } from "./jev";
import { renderReviewResume } from "./renderers/resume-renderer";
import { sanitizeBranch } from "./report-builder";
import { hasExplicitPolarity } from "./rule-text";
import { normalizeRuleText } from "./severity";
import type { Severity, WatchdogMeta } from "./types";

/** Formato do `Rule.id`: kebab-case (sem acento, sem espaço). */
const RULE_ID_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** `id` da definição bate com a chave; `description` não vazio. */
function checkDefinitions(config: HoundsmanConfig, problems: string[]): void {
	for (const id of config.watchdogIds) {
		const def = config.watchdogs[id];
		if (!def) {
			problems.push(`Watchdog '${id}' sem definição em watchdogs`);
			continue;
		}
		if (def.id !== id) {
			problems.push(`watchdogs['${id}'].id = '${def.id}' (esperado '${id}')`);
		}
		if (!def.description.trim()) {
			problems.push(`Watchdog '${id}' sem 'description'`);
		}
	}
}

/**
 * Todo watchdog precisa declarar ao menos um arquivo em `classify` (fallback isento).
 *
 * O `general` é isento: o motor o injeta com **todos** os arquivos alterados, então
 * a classificação por domínio não se aplica.
 */
function checkClassification(config: HoundsmanConfig, problems: string[]): void {
	for (const id of config.watchdogIds) {
		const def = config.watchdogs[id];
		if (!def) continue;
		if (def.fallback) continue;
		if (id === GENERAL_WATCHDOG_ID) continue;
		if (!def.classify || def.classify.length === 0) {
			problems.push(`Watchdog '${id}' não declara nenhum padrão em 'classify'`);
		}
	}
}

/** Fallback: no máximo um; `classify` é ignorado; precisa de regras. */
function checkFallbacks(config: HoundsmanConfig, warnings: string[]): void {
	const fallbacks = config.watchdogIds.filter(
		(id) => config.watchdogs[id]?.fallback === true,
	);
	if (fallbacks.length > 1) {
		warnings.push(
			`Mais de um watchdog fallback (${fallbacks.join(", ")}); o primeiro declarado vence.`,
		);
	}
	for (const id of fallbacks) {
		const def = config.watchdogs[id];
		if (!def) continue;
		if (def.classify && def.classify.length > 0) {
			warnings.push(`watchdogs['${id}'] é fallback — 'classify' é ignorado.`);
		}
		if (def.rules.length === 0) {
			warnings.push(`Watchdog fallback '${id}' não declara nenhuma regra.`);
		}
	}
}

/** O id `general` é reservado: o motor sempre injeta o revisor de fluxo. */
function checkReservedIds(config: HoundsmanConfig, warnings: string[]): void {
	if (config.watchdogIds.includes(GENERAL_WATCHDOG_ID)) {
		warnings.push(
			`watchdogs['${GENERAL_WATCHDOG_ID}'] usa um id reservado — os metadados são mesclados ao piso de lógica do motor.`,
		);
	}
}

/** Ids embutidos (reservados) — injetados pelo motor, sem arquivo na camada. */
const BUILTIN_WATCHDOG_IDS = new Set<string>(Object.keys(BUILTIN_WATCHDOGS));

/** `foo.ts` → `foo`; `null` para `index.ts` e para quem não é watchdog. */
function watchdogIdFromFile(name: string): string | null {
	const base = name.split(/[\\/]/).pop() ?? "";
	if (!base.endsWith(".ts")) return null;
	const id = base.slice(0, -".ts".length);
	if (!id || id === "index") return null;
	return id;
}

/**
 * Drift entre a camada de arquivos e o registry: watchdog declarado em
 * `.houndsman/watchdogs/foo.ts` sem id correspondente (config morta) e id
 * registrado sem arquivo correspondente.
 *
 * A leitura do diretório é injetada (`listFiles`) para manter a função pura e
 * testável; `checkRegistry` só roda esta checagem quando o callback existe.
 */
export function checkWatchdogFiles(
	config: HoundsmanConfig,
	listFiles: () => readonly string[],
): string[] {
	const warnings: string[] = [];
	let files: readonly string[];
	try {
		files = listFiles();
	} catch {
		return warnings;
	}
	const registered = new Set<string>(config.watchdogIds);
	const fromFiles = new Set<string>();
	for (const name of files) {
		const id = watchdogIdFromFile(name);
		if (!id) continue;
		fromFiles.add(id);
		if (registered.has(id)) continue;
		warnings.push(
			`watchdog '${id}' declarado em arquivo mas ausente de WATCHDOG_DEFINITIONS (config morta)`,
		);
	}
	for (const id of config.watchdogIds) {
		if (fromFiles.has(id) || BUILTIN_WATCHDOG_IDS.has(id)) continue;
		warnings.push(
			`watchdog '${id}' registrado sem arquivo em .houndsman/watchdogs/${id}.ts`,
		);
	}
	return warnings;
}

/** Findings emergentes exigem ao menos uma regra de lógica/domínio como piso. */
function checkEmergent(config: HoundsmanConfig, warnings: string[]): void {
	for (const id of config.watchdogIds) {
		const def = config.watchdogs[id];
		if (!def?.allowEmergentFindings) continue;
		const hasGeneric = def.rules.some((rule) =>
			/l[oó]gica|dom[ií]nio/i.test(rule.text),
		);
		if (!hasGeneric) {
			warnings.push(
				`watchdogs['${id}'].allowEmergentFindings sem regra de lógica/domínio — o piso fica implícito.`,
			);
		}
	}
}

/**
 * Prioridades por caminho: RegExp, valores finitos (`bonus` ≥ 0, teto > 0) e ao
 * menos um efeito — uma regra sem `bonus` nem `maxRiskFromChurn` é inócua.
 */
function checkPriorities(config: HoundsmanConfig, problems: string[]): void {
	for (const [index, rule] of (config.priorities ?? []).entries()) {
		if (!(rule.pattern instanceof RegExp)) {
			problems.push(`priorities[${index}].pattern precisa ser uma RegExp`);
		}
		if (
			rule.bonus !== undefined &&
			(!Number.isFinite(rule.bonus) || rule.bonus < 0)
		) {
			problems.push(`priorities[${index}].bonus precisa ser número ≥ 0`);
		}
		if (
			rule.maxRiskFromChurn !== undefined &&
			(!Number.isFinite(rule.maxRiskFromChurn) || rule.maxRiskFromChurn <= 0)
		) {
			problems.push(`priorities[${index}].maxRiskFromChurn precisa ser número > 0`);
		}
		if (rule.bonus === undefined && rule.maxRiskFromChurn === undefined) {
			problems.push(
				`priorities[${index}] não tem bonus nem maxRiskFromChurn (regra inócua)`,
			);
		}
	}
}

/** Smoke test dos helpers críticos de renderização. */
function checkRendering(problems: string[]): void {
	if (sanitizeBranch("feature/x") !== "feature-x") {
		problems.push("sanitizeBranch não está normalizando branches");
	}
	const base = { branch: "main", date: "2026-01-01" } as const;
	const empty = renderReviewResume({
		...base,
		classification: { files: {}, watchdogs: {} },
		findings: [],
	});
	if (!empty.includes("✅ Aprovado")) {
		problems.push("renderReviewResume não marcou status aprovado sem achados");
	}
	const withContext = renderReviewResume({
		...base,
		classification: { files: {}, watchdogs: {} },
		findings: [],
		context: {
			available: true,
			objective: "Entregar X",
			changeSummary: ["Faz A"],
		},
	});
	if (!withContext.includes("Entregar X")) {
		problems.push("renderReviewResume não incluiu o contexto da PR");
	}
}

/** Valida as specs Jev da config e conta as perguntas derivadas. */
function checkJevSpecs(config: HoundsmanConfig, problems: string[]): number {
	const factory = new JevQuestionFactory(
		config.watchdogs as Record<string, WatchdogMeta>,
	);
	let generated = 0;
	const keys = new Set<string>();

	for (const id of config.watchdogIds) {
		const def = config.watchdogs[id];
		if (!def) continue;
		def.rules.forEach((rule, index) => {
			const key = `${id}::rule-${index}`;
			if (!rule.text.trim()) {
				problems.push(`Regra sem texto em ${id} (rule-${index})`);
			}
			const spec = factory.specOf(rule);
			if (!spec) return;
			const question = factory.fromSpec(rule.text, spec);
			if (!question) {
				problems.push(`Spec Jev inválida em ${id} (rule-${index}): ${rule.text}`);
				return;
			}
			generated++;
			if (keys.has(key)) problems.push(`Chave Jev duplicada: ${key}`);
			keys.add(key);
			if (!question.instructions.trim()) {
				problems.push(`Pergunta Jev sem instrução: ${key}`);
			}
		});
	}

	// Jev é opcional (falha-aberto): não ter perguntas não é erro de configuração.
	return generated;
}

/**
 * Aviso **não bloqueante** para regra sem polaridade explícita: o texto deve
 * começar com `Promover:` (DEVE acontecer) ou `Evitar:`/`Não`/`Nunca` (NÃO DEVE).
 */
function checkRulePolarity(config: HoundsmanConfig, warnings: string[]): void {
	for (const id of config.watchdogIds) {
		const def = config.watchdogs[id];
		if (!def) continue;
		def.rules.forEach((rule, index) => {
			const text = rule.text.trim();
			if (!text || hasExplicitPolarity(text)) return;
			warnings.push(
				`Regra sem polaridade explícita em ${id} (rule-${index}): ${rule.text}`,
			);
		});
	}
}

/**
 * `id` das regras: identidade estável (`kebab-case`, única por watchdog).
 *
 * Ausente vira **aviso** (config antiga continua válida e o casamento por texto
 * segue); formato inválido ou duplicata é **erro** de configuração — a
 * identidade de triagem e o `compare` dependem dela.
 */
function checkRuleIds(
	config: HoundsmanConfig,
	problems: string[],
	warnings: string[],
): void {
	const seenAcross = new Map<string, string[]>();
	for (const id of config.watchdogIds) {
		const def = config.watchdogs[id];
		if (!def) continue;
		const seen = new Set<string>();
		def.rules.forEach((rule, index) => {
			const ruleId = rule.id?.trim();
			if (!ruleId) {
				warnings.push(`Regra sem 'id' em ${id} (rule-${index}): ${rule.text}`);
				return;
			}
			if (!RULE_ID_PATTERN.test(ruleId)) {
				problems.push(
					`id inválido em ${id} (rule-${index}): '${ruleId}' (esperado kebab-case)`,
				);
			}
			if (seen.has(ruleId)) {
				problems.push(`id duplicado em ${id} (rule-${index}): '${ruleId}'`);
			}
			seen.add(ruleId);
			const owners = seenAcross.get(ruleId) ?? [];
			owners.push(id);
			seenAcross.set(ruleId, owners);
		});
	}
	for (const [ruleId, owners] of seenAcross) {
		if (owners.length < 2) continue;
		warnings.push(
			`id de regra '${ruleId}' repetido entre watchdogs (${owners.join(", ")}) — o motor casa pela mais grave.`,
		);
	}
}

/**
 * Aviso para regra repetida (texto normalizado) no mesmo watchdog — a regra deve
 * existir uma única vez em `rules` (§ Convenções de escrita, item 10).
 */
function checkRuleDuplication(config: HoundsmanConfig, warnings: string[]): void {
	for (const id of config.watchdogIds) {
		const def = config.watchdogs[id];
		if (!def) continue;
		const seen = new Set<string>();
		def.rules.forEach((rule, index) => {
			const key = normalizeRuleText(rule.text);
			if (!key) return;
			if (seen.has(key)) {
				warnings.push(`Regra duplicada em ${id} (rule-${index}): ${rule.text}`);
				return;
			}
			seen.add(key);
		});
	}
}

/**
 * Aviso quando o mesmo texto de regra aparece em watchdogs diferentes com
 * severidades diferentes: a ancoragem usaria a mais grave e o resultado
 * dependeria de qual watchdog reportou.
 */
function checkRuleSeverityConflicts(config: HoundsmanConfig, warnings: string[]): void {
	const byText = new Map<string, { id: string; severity: Severity }[]>();
	for (const id of config.watchdogIds) {
		const def = config.watchdogs[id];
		if (!def) continue;
		for (const rule of def.rules) {
			const key = normalizeRuleText(rule.text);
			if (!key) continue;
			const entries = byText.get(key) ?? [];
			entries.push({ id, severity: rule.severity });
			byText.set(key, entries);
		}
	}
	for (const entries of byText.values()) {
		if (entries.length < 2) continue;
		const severities = new Set(entries.map((entry) => entry.severity));
		if (severities.size < 2) continue;
		const detail = entries.map((entry) => `${entry.id}=${entry.severity}`).join(", ");
		warnings.push(`Regra com severidades divergentes entre watchdogs: ${detail}.`);
	}
}

/** Campos de metadados que NÃO devem conter texto de regra. */
const RULE_BEARING_FIELDS = ["reviewFocus", "contextFiles", "exclude"] as const;

/**
 * Aviso quando `reviewFocus`/`contextFiles`/`exclude` recebem texto de regra
 * (prefixo de polaridade) — a regra vive só em `rules`; duplicá-la nesses campos
 * deixa o brief do subagente redundante.
 */
function checkMetadataPrecision(config: HoundsmanConfig, warnings: string[]): void {
	for (const id of config.watchdogIds) {
		const def = config.watchdogs[id];
		if (!def) continue;
		for (const field of RULE_BEARING_FIELDS) {
			const items = def[field];
			if (!items) continue;
			items.forEach((item, index) => {
				if (!hasExplicitPolarity(item)) return;
				warnings.push(
					`Texto de regra em ${id}.${field}[${index}] — a regra vive só em 'rules': ${item}`,
				);
			});
		}
	}
}

/** Aviso para orçamento/concorrência inválidos — o motor cai no default. */
function checkBudgets(config: HoundsmanConfig, warnings: string[]): void {
	const maxFiles = config.budgets?.maxFilesPerBrief;
	if (maxFiles !== undefined && maxFiles <= 0) {
		warnings.push(
			`budgets.maxFilesPerBrief = ${maxFiles} — não-positivo; usando o default.`,
		);
	}
	const jev = config.concurrency?.jev;
	if (jev !== undefined && jev <= 0) {
		warnings.push(`concurrency.jev = ${jev} — não-positivo; usando o default.`);
	}
}

/** Valida a configuração do AST (a disponibilidade das grammars é checada no doctor). */
function checkAstConfig(
	config: HoundsmanConfig,
	problems: string[],
	warnings: string[],
): void {
	const ast = config.ast;
	if (!ast) return;

	if (ast.maxFileBytes !== undefined && ast.maxFileBytes <= 0) {
		warnings.push(
			`ast.maxFileBytes = ${ast.maxFileBytes} — não-positivo; usando o default.`,
		);
	}
	if (ast.maxImpactFiles !== undefined && ast.maxImpactFiles < 0) {
		warnings.push(
			`ast.maxImpactFiles = ${ast.maxImpactFiles} — negativo; impacto será desabilitado.`,
		);
	}
	const valid = new Set(["typescript", "tsx", "javascript"]);
	for (const [extension, language] of Object.entries(ast.languages ?? {})) {
		if (!valid.has(language)) {
			problems.push(
				`ast.languages['${extension}'] = '${language}' (esperado typescript|tsx|javascript)`,
			);
		}
	}
	for (const [alias, target] of Object.entries(ast.aliases ?? {})) {
		if (!alias.trim() || !target.trim()) {
			warnings.push(`ast.aliases['${alias}'] vazio — alias ignorado.`);
		}
	}
}

/** Valida a configuração de IA (sem exigir chave — fail-open). */
function checkAiConfig(
	config: HoundsmanConfig,
	problems: string[],
	warnings: string[],
): void {
	const ai = config.ai;
	if (!ai) return;

	const validProviders = new Set(["deepseek", "openai", "anthropic"]);
	if (ai.provider !== undefined && !validProviders.has(ai.provider)) {
		problems.push(
			`ai.provider = '${ai.provider}' (esperado deepseek|openai|anthropic)`,
		);
	}
	if (ai.enabled !== false && ai.model !== undefined && !ai.model.trim()) {
		warnings.push("ai.model vazio — usando o default.");
	}
	for (const key of ["concurrency", "timeoutMs"] as const) {
		const value = ai[key];
		if (value !== undefined && value <= 0) {
			warnings.push(`ai.${key} = ${value} — não-positivo; usando o default.`);
		}
	}
	if (ai.maxCallsPerReview !== undefined && ai.maxCallsPerReview <= 0) {
		warnings.push(
			`ai.maxCallsPerReview = ${ai.maxCallsPerReview} — não-positivo; usando o default.`,
		);
	}
	if (ai.maxTokensPerReview !== undefined && ai.maxTokensPerReview < 0) {
		warnings.push(
			`ai.maxTokensPerReview = ${ai.maxTokensPerReview} — negativo; sem teto.`,
		);
	}
	for (const id of Object.keys(ai.watchdogs ?? {})) {
		if (!config.watchdogIds.includes(id)) {
			warnings.push(`ai.watchdogs['${id}'] não corresponde a nenhum watchdog.`);
		}
	}

	const provider = ai.provider ?? "deepseek";
	if (validProviders.has(provider) && ai.enabled !== false) {
		const credential =
			provider === "deepseek"
				? env.deepSeekApiKey
				: provider === "openai"
					? env.openAiApiKey
					: env.anthropicApiKey;
		if (!credential) {
			warnings.push(
				`ai.provider '${provider}' sem credencial — features de IA ficam fail-open.`,
			);
		}
	}
}

/** Opções de validação que dependem de I/O (injetadas pelo chamador). */
export type RegistryCheckOptions = {
	/** Nomes de arquivo em `.houndsman/watchdogs/` — habilita a checagem de drift. */
	listWatchdogFiles?: () => readonly string[];
};

export function checkRegistry(
	config: HoundsmanConfig,
	options: RegistryCheckOptions = {},
): {
	problems: string[];
	warnings: string[];
	jevQuestions: number;
} {
	const problems: string[] = [];
	const warnings: string[] = [];

	checkDefinitions(config, problems);
	checkClassification(config, problems);
	checkFallbacks(config, warnings);
	checkReservedIds(config, warnings);
	if (options.listWatchdogFiles) {
		warnings.push(...checkWatchdogFiles(config, options.listWatchdogFiles));
	}
	checkEmergent(config, warnings);
	checkRendering(problems);
	checkRulePolarity(config, warnings);
	checkRuleIds(config, problems, warnings);
	checkRuleDuplication(config, warnings);
	checkRuleSeverityConflicts(config, warnings);
	checkMetadataPrecision(config, warnings);
	checkBudgets(config, warnings);
	checkPriorities(config, problems);
	checkAstConfig(config, problems, warnings);
	checkAiConfig(config, problems, warnings);
	const jevQuestions = checkJevSpecs(config, problems);

	return { problems, warnings, jevQuestions };
}
