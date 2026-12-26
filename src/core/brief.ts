/**
 * Renderização do brief de um watchdog (biblioteca) — `defaultRenderBrief`.
 *
 * O procedimento (`PROCEDURE`) é compartilhado por todos os watchdogs; o que é
 * específico do domínio vive nas regras do watchdog (`rules`).
 */

import type { AstDelta } from "./ast/types";
import { GENERAL_WATCHDOG_ID } from "./builtins";
import {
	type BusinessSummary,
	renderBusinessLines,
	renderFactsSection,
} from "./business-summary";
import { formatRanges, formatSymbols } from "./changed-scope";
import { renderContractContext } from "./contract-context";
import type { FlowContext } from "./flow-context";
import { renderLensSection, renderLinksSection } from "./lenses/lens-plan";
import { type RequirementItem, renderRequirementsSection } from "./requirements";
import {
	type Rule,
	SEVERITY_EMOJI,
	severityRank,
	type WatchdogChunkInfo,
	type WatchdogDefinition,
	type WatchdogRenderArgs,
	type WatchdogRenderCandidate,
	type WatchdogRenderContext,
} from "./types";

/**
 * Procedimento de revisão — compartilhado por todos os watchdogs.
 *
 * O eixo é intenção → escopo → rastreio → prova: as regras continuam sendo o
 * piso, mas a revisão começa entendendo o que a mudança deve entregar.
 */
export const PROCEDURE: readonly string[] = [
	"1. **RECONSTRUCT** — leia o recorte do *Modelo de intenção (negócio)* e diga para si mesmo o que a mudança DEVE entregar (fluxos, invariantes, contratos). Liste as **decisões declaradas** (com arquivos) e as **hipóteses do código**: consequência de decisão comprovada não é achado; decisão sem arquivos e hipótese sem prova não suprimem nada. Sem modelo, derive do contexto da PR.",
	"2. **SCOPE** — os *Trechos alterados (diff)* já estão no brief: **não releia o arquivo inteiro** para vê-los. Trecho com o marcador `… [trecho truncado]` pode ser aberto, uma vez, para o restante.",
	"3. **TRACE** — siga cada símbolo alterado até seus chamadores, adapters e tipos compartilhados **dentro do seu domínio** (use os importadores do AST), **dentro do orçamento de exploração** (seção acima). Priorize os arquivos de maior churn.",
	"4. **GREP** — use as regras críticas/anti-padrões como heurística para localizar violações nas faixas alteradas, **dentro do orçamento**. Pare quando tiver a prova: repetir busca não aumenta certeza.",
	"5. **PROVE** — para cada suspeita, descreva gatilho → comportamento observado → invariante/regra violada. Sem prova, não é achado; fora de regra do projeto, sem gatilho (quem chama e com quais valores) e sem impacto observável também não. Se a sua conclusão for “sem impacto” ou “nenhuma ação”, ou se o mesmo resultado errado já acontecia antes desta PR, não reporte. Trecho com o marcador de truncamento só sustenta achado depois de abrir o arquivo para ver o restante. Afirmação de ausência (“não existe X”) exige a busca/trecho que a comprova; “o filtro nunca casa” exige o valor gravado no caminho de criação.",
	'6. **CONCLUDE** — grave o JSON no caminho de output. `reviewedFiles` é um subconjunto de `## Arquivos do seu domínio` ∪ `## Arquivos para passar os olhos` (só o que você revisou; **não** liste chamadores/importadores nem arquivos de outros domínios) e o que ficou de fora entra em `skipped` ("budget", "truncated" ou "fora do fluxo"); **acima de ~20% do escopo** o harness sinaliza cobertura frágil e pede uma passada de reconsideração. Máximo de 20 achados: priorize severidade e **uma entrada por (arquivo, regra)** — a mesma regra violada em vários trechos do mesmo arquivo é UM achado (`line` = primeira ocorrência; as demais vão na `message`). `line` dentro das faixas alteradas. Sem achados → `"findings": []` (arquivo obrigatório). Não escreva markdown livre.',
];

/**
 * Orçamento de exploração por brief.
 *
 * O diff já cobre o essencial; o resto é para chamador/contexto de um símbolo
 * citado. Sem teto, o subagente entrava em loop de leitura e cada brief levava
 * minutos — o `general` era o pior caso (PR inteira).
 *
 * O teto mínimo é o piso, não o valor fixo: um domínio com 37 arquivos não se
 * revisa com 10 leituras (o `general` pulava 12 de 37 e perdia o rastreio de
 * contrato). O tamanho do domínio define quantas leituras o brief concede.
 */
const EXPLORATION_BUDGET = {
	general: { reads: 24, searches: 24, maxReads: 40, filesPerRead: 1 },
	domain: { reads: 6, searches: 6, maxReads: 14, filesPerRead: 2 },
	/** Domínio com lentes: segue chamadores e caminhos parecidos, não só o diff. */
	lenses: { reads: 14, searches: 14, maxReads: 24, filesPerRead: 2 },
} as const;

/** Teto de leituras para o domínio (cresce com o nº de arquivos, até o máximo). */
function readsFor(
	budget: (typeof EXPLORATION_BUDGET)[keyof typeof EXPLORATION_BUDGET],
	files: number,
): number {
	const needed = Math.ceil(files / budget.filesPerRead);
	return Math.min(budget.maxReads, Math.max(budget.reads, needed));
}

/** Seção com o teto de leituras/buscas do brief (visível para o modelo). */
function explorationSection(args: WatchdogRenderArgs): string[] {
	// Grupo do `general` continua sendo revisão de fluxo: mesmo orçamento.
	const isGeneralLike = args.watchdogId === GENERAL_WATCHDOG_ID || Boolean(args.chunk);
	const budget = isGeneralLike
		? EXPLORATION_BUDGET.general
		: args.lenses?.length
			? EXPLORATION_BUDGET.lenses
			: EXPLORATION_BUDGET.domain;
	const reads = readsFor(budget, args.files.length);
	return [
		"## Orçamento de exploração",
		"",
		`> O diff já está no brief. Limite **neste brief**: ${reads} leitura(s) de arquivo`,
		`> e ${budget.searches} busca(s) (grep).`,
		"> Use-o para seguir chamadores, chamados e proteções dos símbolos alterados.",
		"> Sem prova depois disso, **não é achado**: descarte a suspeita.",
		"",
	];
}

/** Limites do contexto injetado em cada brief (o resumo final é maior). */
const BRIEF_CONTEXT_LIMITS = {
	objective: 400,
	motivation: 480,
	changeSummaryItem: 240,
	changeSummaryItems: 6,
	declaredItem: 280,
} as const;

/** Bloco de contexto da PR, injetado no brief de cada watchdog. */
export function renderBriefContext(context: WatchdogRenderContext): string[] {
	const lines = ["## Contexto da PR", ""];
	if (context.objective) {
		lines.push(
			`**Objetivo:** ${shorten(context.objective, BRIEF_CONTEXT_LIMITS.objective)}`,
		);
	}
	if (context.motivation) {
		lines.push(
			`**Motivação:** ${shorten(context.motivation, BRIEF_CONTEXT_LIMITS.motivation)}`,
		);
	}
	const changeSummary = (context.changeSummary ?? []).slice(
		0,
		BRIEF_CONTEXT_LIMITS.changeSummaryItems,
	);
	if (changeSummary.length > 0) {
		lines.push("", "**Resumo das alterações:**", "");
		for (const item of changeSummary) {
			lines.push(`- ${shorten(item, BRIEF_CONTEXT_LIMITS.changeSummaryItem)}`);
		}
	}
	const declared: [string, string[] | undefined][] = [
		["Fica para depois (ainda sem uso nesta PR)", context.planned],
		["Riscos que o autor já conhece", context.risks],
		["Limites e decisões do autor", context.limits],
	];
	for (const [title, items] of declared) {
		if (!items || items.length === 0) continue;
		lines.push("", `**${title}:**`, "");
		for (const item of items) {
			lines.push(`- ${shorten(item, BRIEF_CONTEXT_LIMITS.declaredItem)}`);
		}
	}
	if (declared.some(([, items]) => items && items.length > 0)) {
		lines.push(
			"",
			"> Só é achado o que falha **com o código desta PR**, e não o que depende de uma etapa",
			"> futura. A declaração do autor não encobre um problema que já acontece hoje.",
		);
	}
	lines.push("");
	return lines;
}

/** Seção de candidatos pré-analisados (Jev) — o watchdog confirma ou refuta. */
export function renderBriefCandidates(
	candidates: readonly WatchdogRenderCandidate[],
): string[] {
	const lines = [
		"## Candidatos pré-analisados (Jev) — confirme ou refute",
		"",
		"> Indícios automáticos com confiança calibrada. **NÃO** são achados:",
		"> confirme (virando finding, com a `rule` abaixo) ou ignore se for falso positivo.",
		"",
	];
	for (const candidate of candidates) {
		lines.push(
			`- [ ] \`${candidate.file}\` · **${candidate.severity}** · confiança ${candidate.confidence.toFixed(2)}`,
			`  Regra: ${candidate.rule}`,
		);
	}
	lines.push("");
	return lines;
}

/**
 * Escopo do diff — as únicas faixas que podem virar finding.
 *
 * Sem ele, o watchdog tende a revisar o arquivo inteiro e reportar problemas
 * pré-existentes (fora do que a PR alterou).
 */
function changedScopeSection(args: WatchdogRenderArgs): string[] {
	const scope = args.changedScope;
	if (!scope) return [];
	const files = args.files.filter((file) => scope[file]);
	if (files.length === 0) return [];
	const lines: string[] = [
		"## Escopo do diff (símbolos alterados)",
		"",
		"> **Regra de escopo:** um finding só é válido quando a `line` está nas faixas",
		"> abaixo. Código fora delas é contexto — use para entender o impacto, nunca",
		"> como achado. Se a mudança quebra código não alterado, ancore o finding na",
		"> linha alterada que causou o problema.",
		"",
	];
	let rendered = 0;
	for (const file of files) {
		const entry = scope[file];
		if (!entry) continue;
		if (entry.ranges.length === 0) {
			lines.push(
				`- \`${file}\` — sem linhas alteradas (renomeado/binário): não reportar`,
			);
			rendered++;
			if (rendered >= 40) break;
			continue;
		}
		const fallback = entry.source === "hunks" ? " _(faixas do diff)_" : "";
		lines.push(`- \`${file}\` — linhas ${formatRanges(entry.ranges)}${fallback}`);
		const symbols = formatSymbols(entry.symbols);
		if (symbols) lines.push(`  símbolos: ${symbols}`);
		rendered++;
		if (rendered >= 40) break;
	}
	if (files.length > rendered) {
		lines.push(`- … +${files.length - rendered} arquivo(s)`);
	}
	lines.push("");
	return lines;
}

/** Linha de lista em code-span: `- \`valor\``. */
function codeItem(value: string): string {
	return `- \`${value}\``;
}

/**
 * Linha de regra com número e emoji de severidade (o número é a identidade no
 * checklist). O `id` entre colchetes é o valor de `ruleId` no JSON do finding.
 */
function ruleItem(rule: Rule, index: number): string {
	const id = rule.id ? ` [\`${rule.id}\`]` : "";
	return `- ${index}. ${SEVERITY_EMOJI[rule.severity]} **${rule.severity}** —${id} ${rule.text}`;
}

/**
 * Contrato de severidade do output — a severidade é derivada, não escolhida.
 *
 * Finding de regra carrega a severidade declarada em `Rule.severity`; emergente
 * carrega `impactClass`, mapeado em `core/severity.ts`. Isso impede o mesmo
 * código de sair `blocking` numa review e `attention` na seguinte.
 */
export const SEVERITY_GUIDE: readonly string[] = [
	"- **Finding de regra:** informe `ruleId` (o identificador entre colchetes da regra) e copie `rule` do brief. A severidade é a **declarada na regra** — outro valor é ignorado e corrigido pelo motor.",
	"- **Finding emergente** (`Lógica:`/`Domínio:`): preencha `impactClass` — `flow-break` (fluxo/capacidade não honrada), `contract-drift` (contrato/estado divergente), `degradation` (borda/erro frágil) ou `cosmetic`.",
	"- `blocking` fora de regra continua exigindo `scenario` + `evidence`; sem os dois, o motor rebaixa para `attention`.",
];

/** Seção opcional (`## <título>` + itens) — vazia se não houver itens. */
function optionalList(title: string, items: readonly string[] | undefined): string[] {
	if (!items || items.length === 0) return [];
	return [`## ${title}`, "", ...items.map((item) => `- ${item}`), ""];
}

/** Lista de arquivos do domínio com status (e churn, quando disponível). */
function fileItems(args: WatchdogRenderArgs): string[] {
	return args.files.map((file) => {
		const status = args.statuses[file]?.status ?? "modified";
		const churn = args.churn?.[file];
		const delta = churn ? `, +${churn.additions}/−${churn.deletions}` : "";
		return `- \`${file}\` (${status}${delta})`;
	});
}

/**
 * Arquivos do domínio fora do recorte (orçamento ou fluxo): o watchdog NÃO
 * deve lê-los, mas precisa registrá-los em `skipped` — cobertura honesta.
 */
function overflowSection(args: WatchdogRenderArgs): string[] {
	const overflow = args.overflow ?? [];
	if (overflow.length === 0) return [];
	return [
		"## Fora do recorte (NÃO revisar)",
		"",
		`> ${overflow.length} arquivo(s) do escopo ficaram fora do recorte`,
		"> (orçamento ou prioridade de fluxo). Não os leia: registre-os em `skipped`",
		"> com o motivo (`budget` ou `fora do fluxo`) para que a cobertura fique honesta.",
		"",
		...overflow.map(codeItem),
		"",
	];
}

/**
 * Tier "passar os olhos": arquivos sem patch, com churn e símbolos alterados.
 *
 * Existe para a cobertura não ter buraco silencioso: o watchdog percorre o
 * índice e declara cada arquivo como olhado ou pulado, em vez de fingir que o
 * recorte era o domínio inteiro.
 */
function skimSection(args: WatchdogRenderArgs): string[] {
	const skim = args.skim ?? [];
	if (skim.length === 0) return [];
	const lines: string[] = [
		`## Arquivos para passar os olhos (${skim.length})`,
		"",
		"> O patch completo deles não cabe no brief. Percorra o índice, abra só o que o",
		"> orçamento permitir e **declare cada um**: `reviewedFiles` (olhada rápida) ou",
		"> `skipped` (motivo). Arquivo não declarado conta como lacuna de cobertura;",
		"> `skipped` acima de 20% do escopo é sinalizado como cobertura frágil.",
		"",
	];
	for (const entry of skim) {
		const additions = entry.additions ?? 0;
		const deletions = entry.deletions ?? 0;
		const churn = additions + deletions > 0 ? ` +${additions}/−${deletions}` : "";
		const symbols =
			entry.symbols && entry.symbols.length > 0
				? ` — ${entry.symbols.slice(0, 6).join(", ")}`
				: "";
		lines.push(`- \`${entry.file}\`${churn}${symbols}`);
	}
	lines.push("");
	return lines;
}

/** Seção do grupo (`general.N`) — recorte explícito do que este brief revisa. */
function chunkSection(chunk: WatchdogChunkInfo): string[] {
	const lines: string[] = [
		`## Grupo ${chunk.index} de ${chunk.total} (\`${chunk.id}\`)`,
		"",
		"> Seus achados devem estar ancorados nos arquivos deste grupo. Para **provar ou",
		"> descartar** uma suspeita, leia qualquer arquivo do repositório, inclusive de outro",
		"> grupo: a proteção costuma estar no chamador.",
		"",
	];
	if (chunk.boundary && chunk.boundary.length > 0) {
		lines.push(
			"**Fronteira:** arquivos de outros grupos ligados a estes por import. Siga o fluxo",
			"até eles; achado que nasce neles é do grupo dono.",
			"",
			...chunk.boundary.map(codeItem),
			"",
		);
	}
	return lines;
}

/** Seção de deletados (breaking change) — só p/ watchdogs com `breakingChange`. */
function deletedSection(args: WatchdogRenderArgs, def: WatchdogDefinition): string[] {
	if (!def.breakingChange || args.deleted.length === 0) return [];
	return [
		"## Deletados — checar breaking change",
		"",
		...args.deleted.map(codeItem),
		"",
	];
}

/** Escapa um valor para uso em code-span (evita quebrar o markdown). */
function inlineCode(value: string): string {
	return `\`${value.replace(/`/g, "'")}\``;
}

/** Trunca um texto longo (assinatura) para o brief. */
function shorten(value: string, max = 120): string {
	const normalized = value.replace(/\s+/g, " ").trim();
	return normalized.length > max ? `${normalized.slice(0, max - 1)}…` : normalized;
}

/** Linhas de um delta estrutural (compactas e determinísticas). */
function deltaLines(delta: AstDelta): string[] {
	const lines: string[] = [];
	for (const symbol of delta.addedSymbols.slice(0, 4)) {
		lines.push(`+ ${inlineCode(symbol.name)} (${symbol.kind})`);
	}
	for (const symbol of delta.removedSymbols.slice(0, 4)) {
		lines.push(`− ${inlineCode(symbol.name)} (${symbol.kind})`);
	}
	for (const symbol of delta.modifiedSymbols.slice(0, 4)) {
		lines.push(`~ ${inlineCode(symbol.name)} (${symbol.kind})`);
	}
	for (const change of delta.changedSignatures.slice(0, 3)) {
		lines.push(
			`assinatura ${inlineCode(change.name)}: ${inlineCode(shorten(change.before) || "—")} → ${inlineCode(shorten(change.after) || "—")}`,
		);
	}
	if (delta.addedImports.length > 0) {
		lines.push(
			`imports + ${delta.addedImports.slice(0, 4).map(inlineCode).join(", ")}`,
		);
	}
	if (delta.removedImports.length > 0) {
		lines.push(
			`imports − ${delta.removedImports.slice(0, 4).map(inlineCode).join(", ")}`,
		);
	}
	return lines;
}

/** Rótulo curto da fonte do modelo de intenção. */
const BUSINESS_SOURCE_LABEL: Record<BusinessSummary["source"], string> = {
	ai: "IA",
	reviewer: "revisor de fluxo",
	deterministic: "determinístico",
};

/**
 * Recorte do modelo de intenção: só fluxos que tocam os arquivos do watchdog.
 *
 * O modelo é global; injetá-lo inteiro em cada brief fazia o subagente
 * perseguir fluxos de outros domínios (mais leituras e buscas sem achado).
 */
function scopeBusinessToFiles(
	business: BusinessSummary,
	files: readonly string[],
): BusinessSummary {
	if (files.length === 0) return business;
	// O modelo vem da IA e pode usar `./`, `\` ou caminho absoluto: normaliza
	// antes de comparar para não perder um fluxo do próprio domínio.
	const normalize = (value: string): string =>
		value.replace(/\\/g, "/").replace(/^\.\//, "");
	const own = new Set(files.map(normalize));
	const flows = business.flows.filter(
		(flow) =>
			!flow.files ||
			flow.files.length === 0 ||
			flow.files.some((file) => own.has(normalize(file))),
	);
	// Decisões seguem o mesmo recorte: decisão sem `files` vale para o modelo todo.
	const decisions = (business.decisions ?? []).filter(
		(decision) =>
			!decision.files ||
			decision.files.length === 0 ||
			decision.files.some((file) => own.has(normalize(file))),
	);
	if (
		flows.length === business.flows.length &&
		decisions.length === (business.decisions?.length ?? 0)
	) {
		return business;
	}
	return { ...business, flows, decisions };
}

/**
 * Modelo de intenção da PR — o contrato esperado antes de julgar o código.
 *
 * Injetado em todos os briefs; o revisor `general` recebe o modelo completo, os
 * watchdogs de domínio recebem só o recorte dos seus arquivos.
 */
function businessSection(args: WatchdogRenderArgs): string[] {
	const business = args.business;
	if (!business) return [];
	const isGeneral = args.watchdogId === GENERAL_WATCHDOG_ID;
	const scoped = isGeneral
		? business
		: { ...scopeBusinessToFiles(business, args.files), openQuestions: [] };
	const omitted = business.flows.length - scoped.flows.length;
	const omittedDecisions =
		(business.decisions?.length ?? 0) - (scoped.decisions?.length ?? 0);
	// O caminho canônico só interessa a quem reconstrói o modelo (`general`):
	// nos demais, citá-lo induzia uma leitura extra do JSON completo.
	const canonical =
		args.businessSummaryPath && isGeneral
			? ` · \`${args.businessSummaryPath}\` (versão canônica no staging)`
			: "";
	const lines = [
		"## Modelo de intenção (negócio)",
		"",
		`> Fonte: ${BUSINESS_SOURCE_LABEL[business.source]}${canonical}. Use para saber o que a mudança **deve** entregar; não é achado.`,
		"> Achado que for consequência direta de uma **decisão declarada** (com arquivos) não é",
		"> achado: no máximo vira `action`/`openQuestions`. Decisão **sem arquivos** é contexto do",
		"> autor e não cobre achado pontual. **Hipótese do código** (sem prova) também não suprime:",
		"> se o comportamento parecer intencional mas não houver prova, reporte como `action`",
		"",
	];
	if (!isGeneral) {
		lines.push(
			"> Recorte do seu domínio: fluxos/arquivos de outros domínios pertencem a outros watchdogs — não os investigue.",
			...(omitted > 0
				? [`> ${omitted} fluxo(s) fora do seu domínio foram omitidos.`]
				: []),
			...(omittedDecisions > 0
				? [
						`> ${omittedDecisions} decisão(ões) fora do seu domínio foram omitidas.`,
					]
				: []),
			"",
		);
	}
	const rendered = renderBusinessLines(
		scoped,
		isGeneral
			? {
					flows: 12,
					invariants: 12,
					contracts: 12,
					states: 8,
					decisions: 8,
					nonGoals: 8,
				}
			: {
					flows: 3,
					invariants: 6,
					contracts: 2,
					states: 2,
					decisions: 4,
					nonGoals: 4,
				},
	);
	while (rendered[0] === "") rendered.shift();
	lines.push(...rendered, "");
	return lines;
}

/** Trechos alterados (diff) — todos os watchdogs recebem o patch do seu domínio. */
function snippetsSection(args: WatchdogRenderArgs): string[] {
	const snippets = args.snippets ?? [];
	if (snippets.length === 0) return [];
	const lines = [
		"## Trechos alterados (diff)",
		"",
		"> Trechos já extraídos do diff (`-U2`, linhas alteradas com contexto local). Eles bastam",
		"> para achar violações: **não abra os arquivos apenas para reler o que já",
		"> está aqui**. Use o arquivo só para contexto adjacente ou chamadores.",
		"",
	];
	for (const item of snippets) {
		lines.push(
			`### \`${item.file}\``,
			"",
			"```diff",
			item.snippet.trimEnd(),
			"```",
			"",
		);
	}
	return lines;
}

/** Funções alteradas inteiras e quem as chama (revisor de fluxo). */
function flowSection(flow: FlowContext | undefined): string[] {
	if (!flow || (flow.functions.length === 0 && flow.omitted.length === 0)) return [];
	const lines = [
		"## Funções alteradas (inteiras) e quem as chama",
		"",
		"> Os números são as linhas do arquivo atual. Antes de reportar, confira aqui se o",
		"> lock, a validação ou o fim do laço já tratam o caso, e suba aos chamadores.",
		"",
	];
	for (const item of flow.functions) {
		lines.push(
			`### \`${item.name}\` — \`${item.file}:${item.startLine}-${item.endLine}\``,
			"",
			"```ts",
			...item.code
				.split("\n")
				.map((line, index) => `${item.startLine + index}: ${line}`),
			"```",
			"",
		);
		if (item.callers.length > 0) {
			lines.push(
				"Usada em:",
				"",
				...item.callers.map((caller) => `- ${caller}`),
				"",
			);
		}
	}
	if (flow.omitted.length > 0) {
		lines.push(
			"**Não couberam no brief; abra-as no arquivo:**",
			"",
			...flow.omitted.map(codeItem),
			"",
		);
	}
	return lines;
}

/** Linha de verificação (string legada ou objeto ancorado). */
function checkItem(
	item:
		| string
		| { statement: string; file?: string; symbol?: string; invariant?: string },
): string {
	if (typeof item === "string") return `- ${item}`;
	const anchor = [item.file, item.symbol].filter(Boolean).join(" · ");
	const invariant = item.invariant ? ` (invariante: ${item.invariant})` : "";
	return `- ${item.statement}${anchor ? ` — \`${anchor}\`` : ""}${invariant}`;
}

/**
 * Plano de revisão sugerido por IA — complementa (nunca substitui) as regras.
 */
function aiPlanSection(args: WatchdogRenderArgs): string[] {
	const plan = args.aiPlan;
	if (!plan) return [];
	// Itens que o schema degradou em vazio (campo inválido) não viram bullet.
	const focus = (plan.focus ?? []).filter((item) => item.trim() !== "");
	const questions = (plan.questions ?? []).filter((item) => item.trim() !== "");
	const risks = (plan.risks ?? []).filter((item) => item.trim() !== "");
	const logic = (plan.logic ?? []).filter((item) => item.statement.trim() !== "");
	const domain = (plan.domain ?? []).filter((item) => item.statement.trim() !== "");
	if (
		focus.length === 0 &&
		questions.length === 0 &&
		risks.length === 0 &&
		logic.length === 0 &&
		domain.length === 0
	) {
		return [];
	}
	const lines = [
		"## Plano de revisão (IA) — sugestão",
		"",
		"> Sugestão automática para orientar a leitura. **Não** substitui as regras",
		"> do watchdog nem dispensa confirmar cada violação no código.",
		"",
	];
	if (focus.length > 0) {
		lines.push("**Foco de leitura:**", "");
		for (const item of focus.slice(0, 5)) lines.push(`- ${item}`);
		lines.push("");
	}
	if (questions.length > 0) {
		lines.push("**Perguntas de verificação:**", "");
		for (const item of questions.slice(0, 3)) lines.push(`- ${item}`);
		lines.push("");
	}
	if (risks.length > 0) {
		lines.push("**Riscos prováveis:**", "");
		for (const item of risks.slice(0, 3)) lines.push(`- ${item}`);
		lines.push("");
	}
	if (logic.length > 0) {
		lines.push("**Consistência lógica:**", "");
		for (const item of logic.slice(0, 4)) lines.push(checkItem(item));
		lines.push("");
	}
	if (domain.length > 0) {
		lines.push("**Domínio de negócio:**", "");
		for (const item of domain.slice(0, 4)) lines.push(checkItem(item));
		lines.push("");
	}
	return lines;
}

/**
 * Micro-alterações iguais em muitos arquivos: mostra o padrão dominante e os
 * outliers em vez de N diffs de uma linha.
 */
function propagationSection(args: WatchdogRenderArgs): string[] {
	const cluster = args.propagation;
	if (!cluster || cluster.files.length === 0) return [];
	const sample = cluster.files.slice(0, 5).map(inlineCode).join(", ");
	const rest = cluster.files.length > 5 ? ` (+${cluster.files.length - 5})` : "";
	const lines = [
		"## Propagação mecânica",
		"",
		`> ${cluster.files.length} arquivo(s) com a mesma micro-alteração (≤3 linhas).`,
		"> Revise o padrão e os outliers; **não abra** os demais — registre-os em",
		"> `skipped` com o motivo `propagação mecânica`.",
		"",
		"```diff",
		...cluster.lines.map((line) => `+${line}`),
		"```",
		"",
		`Arquivos: ${sample}${rest}`,
		"",
	];
	if (cluster.outliers.length > 0) {
		lines.push("**Outliers (revisar):**", "");
		for (const outlier of cluster.outliers) {
			lines.push(
				`- ${inlineCode(outlier.file)}: \`${shorten(outlier.lines.join(" ⏎ "), 160)}\``,
			);
		}
		lines.push("");
	}
	return lines;
}

/** Contratos alterados cujos importadores não aparecem no diff. */
function propagationGapSection(args: WatchdogRenderArgs): string[] {
	const gaps = args.propagationGaps ?? [];
	if (gaps.length === 0) return [];
	const lines = [
		"## Possível propagação incompleta",
		"",
		"> Contratos alterados cujos importadores **não** aparecem no diff. Confirme",
		"> se cada um precisa acompanhar a mudança antes de concluir.",
		"",
	];
	for (const gap of gaps) {
		lines.push(
			`- ${inlineCode(gap.file)} → ${gap.importers.map(inlineCode).join(", ")}`,
		);
	}
	lines.push("");
	return lines;
}

/**
 * Estrutura/delta dos arquivos do watchdog (AST). É um mapa para orientar a
 * leitura — o watchdog confirma no código e não trata como achado.
 */
function astSection(args: WatchdogRenderArgs): string[] {
	const entries = args.ast ?? [];
	if (entries.length === 0) return [];
	const lines: string[] = [
		"## Estrutura (AST)",
		"",
		"> Delta estrutural dos arquivos do seu domínio. Use como mapa para",
		"> priorizar a leitura; **não** é achado por si só.",
		"",
	];
	let rendered = 0;
	for (const entry of entries) {
		const parts = deltaLines(entry.delta);
		if (entry.importers && entry.importers.length > 0) {
			parts.push(
				`impacto: ${entry.importers.slice(0, 5).map(inlineCode).join(", ")}` +
					(entry.importers.length > 5
						? ` (+${entry.importers.length - 5})`
						: ""),
			);
		}
		if (parts.length === 0) continue;
		lines.push(
			`### ${inlineCode(entry.file)}`,
			"",
			...parts.map((part) => `- ${part}`),
			"",
		);
		rendered++;
		if (rendered >= 12) break;
	}
	if (rendered === 0) return [];
	return lines;
}

/**
 * Render padrão do brief de um watchdog (ordem estável).
 * `def` é a definição do próprio watchdog (evita ciclo com o registry).
 */
export function defaultRenderBrief(
	args: WatchdogRenderArgs,
	def: WatchdogDefinition,
): string[] {
	const lines: string[] = [
		`# Brief — ${def.name} (\`${def.id}\`)`,
		"",
		`**Branch:** ${args.branch}`,
		...(args.worktree ? [`**Worktree:** \`${args.worktree}\``] : []),
		`**Output obrigatório:** \`${args.outputPath}\``,
		`**Schema do output:** \`${args.outputFormatPath}\``,
		"",
	];

	if (def.description) lines.push("## Objetivo", "", def.description, "");
	if (args.chunk) lines.push(...chunkSection(args.chunk));
	lines.push("## Escopo do domínio", "", def.scope, "");

	lines.push(...changedScopeSection(args));

	if (args.context) lines.push(...renderBriefContext(args.context));

	lines.push(...businessSection(args));
	lines.push(...renderRequirementsSection(args.requirements));
	lines.push(...snippetsSection(args));
	lines.push(...flowSection(args.flow));
	lines.push(...renderContractContext(args.contracts ?? []));
	lines.push(...renderLinksSection(args.domainLinks));
	lines.push(...propagationSection(args));
	lines.push(...propagationGapSection(args));
	lines.push(...aiPlanSection(args));
	lines.push(...astSection(args));
	lines.push(...optionalList("Prioridade de leitura", def.reviewFocus));
	lines.push(...renderFactsSection(def.facts));
	lines.push(
		"## Regras (por severidade)",
		"",
		...[...def.rules]
			.sort((a, b) => severityRank(a.severity) - severityRank(b.severity))
			.map((rule, index) => ruleItem(rule, index + 1)),
		"",
	);
	lines.push(
		...renderLensSection(
			args.lenses,
			// O revisor de fronteiras já recebe essas regras como suas.
			args.watchdogId === GENERAL_WATCHDOG_ID ? undefined : args.projectFlow,
			args.points,
		),
	);
	lines.push("## Como declarar a severidade", "", ...SEVERITY_GUIDE, "");
	if (args.primaryDocs?.length) {
		lines.push(
			"## Docs do domínio (ler antes do código)",
			"",
			"> Abra todos de uma vez, antes de qualquer outra leitura. Eles trazem regras, decisões e",
			"> limitações aceitas, e **não contam** no orçamento de exploração.",
			"> Se o doc divergir do código, vale o código: a divergência sozinha não é achado.",
			"",
			...args.primaryDocs.map(codeItem),
			"",
		);
	}
	if (args.docs.length > 0 || !args.primaryDocs?.length) {
		lines.push(
			"## Docs de contexto (carregar sob demanda)",
			"",
			...args.docs.map(codeItem),
			"",
		);
	}
	lines.push(
		`## Arquivos do seu domínio (${args.files.length})`,
		"",
		...fileItems(args),
		"",
	);

	lines.push(...skimSection(args));
	lines.push(...overflowSection(args));

	if (args.candidates && args.candidates.length > 0) {
		lines.push(...renderBriefCandidates(args.candidates));
	}

	lines.push(...deletedSection(args, def));
	lines.push(...optionalList("Não carregar", def.exclude));
	lines.push(...explorationSection(args));
	lines.push("## Procedimento", "", ...PROCEDURE);

	return lines;
}

/**
 * Renderiza o brief via hook custom (`def.renderBrief`) ou o padrão.
 * Passa a própria definição para que o hook possa reutilizar o render padrão.
 */
export function renderBrief(def: WatchdogDefinition, args: WatchdogRenderArgs): string {
	const render = def.renderBrief ?? defaultRenderBrief;
	return render(args, def).join("\n");
}

/** Grupo já revisado, listado no brief de reconciliação. */
export type ReconcileChunk = {
	id: string;
	index: number;
	files: readonly string[];
	/** Arquivos do índice "passar os olhos" (sem patch) do grupo. */
	skim: number;
	/** Caminho do relatório JSON gravado pelo grupo. */
	reportPath: string;
	/** Fluxos do modelo de intenção cobertos pelo grupo. */
	flows?: readonly string[];
};

export type ReconcileBriefArgs = {
	branch: string;
	outputPath: string;
	outputFormatPath: string;
	worktree?: string;
	chunks: readonly ReconcileChunk[];
	business?: BusinessSummary | null;
	/** Itens do documento de requisitos. */
	requirements?: readonly RequirementItem[];
	/** Arquivos deletados: breaking change é cross-grupo por definição. */
	deleted?: readonly string[];
	/** O que o autor declarou sobre a PR. */
	context?: WatchdogRenderContext | null;
	/** Ligações de import entre grupos. */
	boundaries?: readonly string[];
};

/**
 * Brief da revisão entre grupos do `general` (PRs fatiadas).
 *
 * Segue no código os fluxos que atravessam grupos. Ler só os relatórios não
 * bastava: um relatório registra o que o grupo achou, não o contrato que ele
 * mudou, e o defeito entre grupos é justamente o que nenhum deles viu.
 */
export function renderReconcileBrief(args: ReconcileBriefArgs): string[] {
	const lines: string[] = [
		"# Brief — Reconciliação do general: fluxos entre grupos (`general`)",
		"",
		`**Branch:** ${args.branch}`,
		...(args.worktree ? [`**Worktree:** \`${args.worktree}\``] : []),
		`**Output obrigatório:** \`${args.outputPath}\``,
		`**Schema do output:** \`${args.outputFormatPath}\``,
		"",
		"## Papel",
		"",
		"Os grupos abaixo já revisaram seus arquivos isoladamente. Você segue, **no código**,",
		"os fluxos que saem de um grupo e entram em outro, e procura o que quebra na passagem.",
		"",
		"## Grupos revisados",
		"",
	];
	for (const chunk of args.chunks) {
		const flows =
			chunk.flows && chunk.flows.length > 0
				? ` — fluxos: ${chunk.flows.join(", ")}`
				: "";
		const skim = chunk.skim > 0 ? ` +${chunk.skim} no índice` : "";
		lines.push(
			`- \`${chunk.id}\` (${chunk.files.length} arquivo(s)${skim}) — relatório: \`${chunk.reportPath}\`${flows}`,
		);
	}
	lines.push(
		"",
		"## O que procurar (cross-grupo)",
		"",
		"- Capacidade/contrato criado num grupo e não honrado no consumidor de outro.",
		"- Valor novo de enum/union sem os `switch`/mapas/validações do outro grupo.",
		"- Estado/transição novo que quebra a máquina de estados de outro grupo.",
		"- Backfill/script de um grupo com predicado divergente do runtime de outro.",
		"- Credencial/conta/contexto que muda de grupo para grupo.",
		"",
		"## Procedimento",
		"",
		"1. Leia os relatórios dos grupos para não repetir achado já listado.",
		"2. Para cada ligação entre grupos e cada fluxo do modelo de intenção, abra os dois lados",
		"   no código: o que um produz é o que o outro espera? (valor, estado, unidade, nulo, ordem)",
		"3. Percorra o caminho feliz, a falha no meio e a repetição, do começo ao fim do fluxo.",
		"4. Reporte **apenas** o que depende dos dois lados, com a linha em que falha.",
		"5. `reviewedFiles: []` e `skipped: []` — a cobertura vem dos grupos.",
		'6. Sem nada entre grupos → `"findings": []`.',
		"",
		"> Limite: **12 leituras e 10 buscas**. Comece pelas ligações que carregam dinheiro, estado",
		"> ou permissão. Os grupos já revisaram cada lado: não refaça a revisão deles.",
		"",
	);

	if (args.boundaries && args.boundaries.length > 0) {
		lines.push(
			"## Ligações entre grupos (quem importa → de onde)",
			"",
			...args.boundaries.map((item) => `- ${item}`),
			"",
		);
	}
	if (args.context) lines.push(...renderBriefContext(args.context));
	const business = args.business
		? renderBusinessLines(args.business, {
				flows: 12,
				invariants: 12,
				contracts: 12,
				states: 8,
				decisions: 8,
				nonGoals: 8,
			})
		: [];
	if (business.length > 0) {
		lines.push("## Modelo de intenção (negócio)", "", ...business, "");
	}
	lines.push(...renderRequirementsSection(args.requirements));
	const deleted = args.deleted ?? [];
	if (deleted.length > 0) {
		lines.push(
			"## Deletados (breaking change entre grupos)",
			"",
			"> Confirme que nenhum consumidor dos grupos ainda referencia estes arquivos.",
			"",
			...deleted.map(codeItem),
			"",
		);
	}
	return lines;
}
