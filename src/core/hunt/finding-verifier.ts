/**
 * Verificação independente dos achados no harness local.
 *
 * Agrupa os achados brutos por causa raiz provável e abre uma sessão nova por
 * grupo, com o código e o contexto do autor, para tentar refutar cada um. Toda
 * falha é aberta: grupo sem resposta mantém os achados como `incerto`.
 */

import { isBalanceError } from "../ai/errors";
import type { ChangedScope } from "../changed-scope";
import { formatRanges } from "../changed-scope";
import { type Dismissal, similarDismissals } from "../dismissal-memory";
import { normalizeFindingPath } from "../finding-identity";
import type { Finding, WatchdogReport } from "../report-builder";
import {
	type RequirementItem,
	relatedRequirements,
	requirementPlace,
} from "../requirements";
import { systemClock } from "../services/clock";
import { SEVERITY_ORDER } from "../types";
import { REMOVAL_VERDICTS } from "../verdicts";
import {
	isRaceClaim,
	lockLines,
	parseVerdicts,
	type RawVerdict,
	settleVerdict,
	type VerificationEntry,
	type VerificationFile,
	type VerificationPass,
	verificationKey,
} from "../verification";
import { type CostCap, VERIFY_BUDGET } from "./cost-cap";
import {
	extractJsonObject,
	type MakiProcessRunner,
	type MakiRunMetrics,
	makiTurnBudget,
} from "./maki-runner";
import { mapPool } from "./pool";
import {
	renderGroupingPrompt,
	renderVerifyPrompt,
	renderVerifyRetry,
	type VerifyContext,
	type VerifyItem,
	type VerifyMode,
} from "./verify-prompt";

/** Máximo de achados por sessão: acima disso a atenção se dilui. */
export const VERIFY_MAX_GROUP = 5;

/** Ao contestar, achados do mesmo arquivo dividem a leitura do código. */
const SECOND_MAX_GROUP = 4;
/** Turnos da sessão que já recebe o código reunido: só falta achar o que não coube. */
const DOSSIER_TURNS = 14;
/** Na chamada sem ferramentas, grupo grande alonga o raciocínio até cortar a resposta. */
const DIRECT_MAX_GROUP = 3;

/** Teto do argumento de uma sessão repassado à próxima. */
const MAX_ARGUMENT_CHARS = 1_500;

/** Verba máxima de uma sessão: as medições ficam entre US$ 0,003 e US$ 0,012. */
const MAX_SESSION_USD = 0.02;

/** Parte do saldo usada na primeira análise; o resto paga a contestação. */
const FIRST_PASS_SHARE = 0.55;

/** Abaixo disto o agrupamento não compensa uma chamada. */
const MIN_TO_GROUP = 3;

const DIFF_CHARS_PER_FILE = 14_000;
const DIFF_CHARS_TOTAL = 42_000;

/** Progresso (o CLI loga). */
export type VerifyEvent =
	| { type: "grouped"; findings: number; groups: number }
	| {
			type: "group";
			index: number;
			total: number;
			status: "done" | "failed";
			error?: string;
	  };

export type FindingVerifierOptions = {
	runner: MakiProcessRunner;
	root: string;
	model: string;
	apiKeyEnv: string;
	apiKey: string;
	concurrency: number;
	timeoutMs: number;
	retries: number;
	context: VerifyContext;
	scope: ChangedScope;
	/** Leitor na raiz da revisão. */
	readFile: (file: string) => string | null;
	/** Diff de um arquivo contra a base (vazio quando fora da PR). */
	diffOf: (file: string) => string;
	/** Itens do documento de requisitos da PR. */
	requirements?: readonly RequirementItem[];
	/** Descartes anteriores do repositório. */
	memory?: readonly Dismissal[];
	/** Sinais determinísticos sobre o achado (escopo, ausência sem prova…). */
	flagsOf?: (watchdogId: string, finding: Finding) => readonly string[];
	/** Chamada sem ferramentas; com `dossierOf`, faz a primeira análise. */
	direct?: MakiProcessRunner;
	/** Código que decide os achados de um grupo. */
	dossierOf?: (findings: readonly Finding[]) => Promise<string>;
	/** Achado que bloqueia a PR (default: pela severidade). */
	isBlocking?: (watchdogId: string, finding: Finding) => boolean;
	/** Contesta a primeira conclusão em uma sessão nova (default: sim). */
	secondPass?: boolean;
	/** Teto de custo da revisão: sem saldo, o achado segue para a triagem. */
	costCap?: CostCap;
	onEvent?: (event: VerifyEvent) => void;
};

/** Grupos por arquivo, usados quando o agrupamento por IA não está disponível. */
export function groupByFile(
	items: readonly VerifyItem[],
	max = VERIFY_MAX_GROUP,
): VerifyItem[][] {
	const byFile = new Map<string, VerifyItem[]>();
	for (const item of items) {
		const file = normalizeFindingPath(item.finding.file);
		const list = byFile.get(file);
		if (list) list.push(item);
		else byFile.set(file, [item]);
	}
	return [...byFile.values()].flatMap((group) => splitGroup(group, max));
}

/** Divide um grupo acima do teto, preservando a ordem. */
function splitGroup(
	group: readonly VerifyItem[],
	max = VERIFY_MAX_GROUP,
): VerifyItem[][] {
	const parts: VerifyItem[][] = [];
	for (let start = 0; start < group.length; start += max) {
		parts.push(group.slice(start, start + max));
	}
	return parts;
}

/** Converte `{ groups }` em grupos válidos; id esquecido vira grupo próprio. */
export function parseGroups(
	raw: unknown,
	items: readonly VerifyItem[],
	max = VERIFY_MAX_GROUP,
): VerifyItem[][] | null {
	if (typeof raw !== "object" || raw === null) return null;
	const groups = (raw as Record<string, unknown>).groups;
	if (!Array.isArray(groups)) return null;
	const pending = new Map(items.map((item) => [item.id, item]));
	const result: VerifyItem[][] = [];
	for (const group of groups) {
		if (!Array.isArray(group)) continue;
		const members: VerifyItem[] = [];
		for (const id of group) {
			const item = typeof id === "string" ? pending.get(id.trim()) : undefined;
			if (!item) continue;
			pending.delete(item.id);
			members.push(item);
		}
		if (members.length > 0) result.push(...splitGroup(members, max));
	}
	for (const item of pending.values()) result.push([item]);
	return result;
}

/** Junta os achados do mesmo problema antes de verificar. */
const GROUPING = "agrupar";

/** Nome da etapa no relatório de custo. */
const PASS_NAME: Record<VerifyMode, string> = {
	first: "analisar",
	attack: "contestar mantidos",
	defend: "contestar retirados",
};

/** Achados de uma sessão e o papel dela. */
type VerifyBatch = { items: readonly VerifyItem[]; mode: VerifyMode };

function batchesOf(items: readonly VerifyItem[], mode: VerifyMode): VerifyBatch[] {
	return groupByFile(items, SECOND_MAX_GROUP).map((group) => ({ items: group, mode }));
}

/** Posição do achado mais grave da sessão. */
function severityRank(batch: VerifyBatch): number {
	return Math.min(
		...batch.items.map((item) => SEVERITY_ORDER.indexOf(item.finding.severity)),
	);
}

/** Tira o achado da lista principal: antes disso, outra sessão contesta. */
function isRemoval(entry: VerificationEntry): boolean {
	return entry.verdict === "pre-existente" || REMOVAL_VERDICTS.has(entry.verdict);
}

/** O que a sessão concluiu, para a próxima contestar. */
function argumentOf(entry: VerificationEntry): string {
	const proof = entry.proof.map((item) => `\`${item.at}\``).join(", ");
	const reason = entry.reason.replace(/\s+/g, " ").slice(0, MAX_ARGUMENT_CHARS);
	const missing = entry.missing ? ` Faltou prova: ${entry.missing}.` : "";
	return `${entry.verdict}. ${reason}${proof ? ` (citou ${proof})` : ""}${missing}`;
}

/**
 * Resultado das duas sessões: só sai o que as duas retiraram com prova.
 *
 * Divergência não tem desempate. Nas medições, o grupo contestado tinha tanto
 * defeito real quanto o confirmado, e uma terceira sessão descartava os dois. Ele
 * vai para a lista "A conferir", com os dois argumentos.
 */
export function settleVotes(
	first: VerificationEntry,
	second: VerificationEntry | undefined,
): VerificationEntry {
	if (!second) return first;
	const removals = [first, second].filter(isRemoval);
	if (removals.length === 2) return first;
	const link = first.duplicateOf ? { duplicateOf: first.duplicateOf } : {};
	if (removals.length === 0) {
		if (first.verdict !== "incerto") return first;
		// A dúvida era para a segunda sessão resolver; sem ela, falta verificar.
		if (second.unanswered) return { ...first, unanswered: true };
		return { ...second, ...link };
	}
	return {
		...first,
		verdict: "incerto",
		downgradedFrom: undefined,
		missing: undefined,
		trigger: undefined,
		// Sessão que caiu não é opinião contrária: o achado segue na triagem.
		disputed: !first.unanswered && !second.unanswered,
		...(first.unanswered || second.unanswered ? { unanswered: true } : {}),
		reason: `Sem acordo entre as sessões. ${argumentOf(first)} | ${argumentOf(second)}`,
		proof: [],
	};
}

/** Executa a verificação de todos os achados de uma rodada. */
export class FindingVerifier {
	private readonly options: FindingVerifierOptions;
	private costUsd = 0;
	private numTurns = 0;
	private failedGroups = 0;
	/** Motivo que impede qualquer nova chamada (conta sem saldo). */
	private halted?: string;
	private readonly passes: Record<string, VerificationPass> = {};
	private readonly dossiers = new Map<string, Promise<string>>();

	constructor(options: FindingVerifierOptions) {
		this.options = options;
	}

	async run(reports: readonly WatchdogReport[]): Promise<VerificationFile> {
		const started = Date.now();
		const items = this.itemsOf(reports);
		const groups = await this.group(items);
		this.emit({ type: "grouped", findings: items.length, groups: groups.length });
		const first = await this.verifyAll(
			groups.map((group) => ({ items: group, mode: "first" })),
		);
		const entries = new Map(first.map((entry) => [entry.key, entry]));
		if (this.options.secondPass !== false) await this.reconsider(items, entries);
		return {
			version: 1,
			model: this.options.model,
			at: systemClock(),
			entries: [...entries.values()],
			totals: {
				findings: items.length,
				groups: groups.length,
				failedGroups: this.failedGroups,
				...(this.halted ? { halted: this.halted } : {}),
				costUsd: this.costUsd,
				durationMs: Date.now() - started,
				numTurns: this.numTurns,
				passes: this.passes,
			},
		};
	}

	/**
	 * Nenhum achado sai da triagem pelo voto de uma sessão só: uma segunda sessão nova
	 * contesta toda retirada. Do que foi mantido, ela só revê o que ainda está em
	 * aberto e o que bloqueia a PR: nos demais, o voto dela não mudaria a lista.
	 */
	private async reconsider(
		items: readonly VerifyItem[],
		entries: Map<string, VerificationEntry>,
	): Promise<void> {
		const kept: VerifyItem[] = [];
		const removed: VerifyItem[] = [];
		for (const item of items) {
			const entry = entries.get(verificationKey(item.finding));
			if (!entry) continue;
			const isBlocking =
				this.options.isBlocking?.(item.watchdogId, item.finding) ??
				item.finding.severity === "blocking";
			if (entry.verdict === "confirmado" && !isBlocking) continue;
			const list = isRemoval(entry) ? removed : kept;
			list.push({ ...item, previous: argumentOf(entry) });
		}
		const answers = await this.verifyAll([
			...batchesOf(removed, "defend"),
			...batchesOf(kept, "attack"),
		]);
		for (const second of answers) {
			const first = entries.get(second.key);
			if (!first) continue;
			const declaredLimit = first.declaredLimit ?? second.declaredLimit;
			entries.set(second.key, {
				...settleVotes(first, second),
				...(declaredLimit ? { declaredLimit } : {}),
			});
		}
	}

	private async verifyAll(
		batches: readonly VerifyBatch[],
	): Promise<VerificationEntry[]> {
		let finished = 0;
		let waiting = batches.length;
		const { costCap } = this.options;
		// Se o saldo acabar no meio, que falte para os achados mais leves.
		const ordered = [...batches].sort((a, b) => severityRank(a) - severityRank(b));
		const settled = await mapPool(
			ordered,
			this.options.concurrency,
			async ({ items, mode }) => {
				const stage =
					mode === "first" ? VERIFY_BUDGET : "contestação dos vereditos";
				const budget = costCap?.slice(
					waiting--,
					mode === "first" ? FIRST_PASS_SHARE : 1,
				);
				if (this.halted) {
					return this.entriesOf(items, [], { ok: false, error: this.halted });
				}
				if (costCap?.allows(stage) === false) {
					return this.entriesOf(items, [], {
						ok: false,
						error: "o teto de custo da revisão foi atingido.",
					});
				}
				const outcome = await this.verifyGroup(
					items,
					mode,
					Math.min(MAX_SESSION_USD, budget ?? MAX_SESSION_USD),
				);
				finished++;
				if (!outcome.ok) this.failedGroups++;
				this.emit({
					type: "group",
					index: finished,
					total: batches.length,
					status: outcome.ok ? "done" : "failed",
					...(outcome.ok ? {} : { error: outcome.error }),
				});
				return this.entriesOf(items, outcome.ok ? outcome.verdicts : [], outcome);
			},
		);
		return settled.flat();
	}

	/** Achados brutos numerados, sem repetição literal. */
	private itemsOf(reports: readonly WatchdogReport[]): VerifyItem[] {
		const seen = new Set<string>();
		const items: VerifyItem[] = [];
		for (const report of reports) {
			for (const finding of report.findings) {
				const key = verificationKey(finding);
				if (seen.has(key)) continue;
				seen.add(key);
				items.push({
					id: `v${items.length + 1}`,
					watchdogId: report.watchdogId,
					finding,
					flags: [
						...(this.options.flagsOf?.(report.watchdogId, finding) ?? []),
						...this.lockFlags(finding),
					],
					dismissals: similarDismissals(finding, this.options.memory ?? []),
					requirements: relatedRequirements(
						finding,
						this.options.requirements ?? [],
					),
				});
			}
		}
		return items;
	}

	/** Achado de concorrência: aponta as travas que o arquivo já toma. */
	private lockFlags(finding: Finding): string[] {
		if (!isRaceClaim(finding)) return [];
		const file = normalizeFindingPath(finding.file);
		const lines = lockLines(this.options.readFile(file) ?? "");
		const known =
			lines.length > 0
				? `O arquivo trava a linha em ${lines.map((line) => `\`${file}:${line}\``).join(", ")}: veja se o caminho passa por ali.`
				: "O arquivo citado não trava a linha: procure a trava nos chamadores.";
		return [
			`achado de concorrência; \`unlocked\` é obrigatório para confirmar. ${known}`,
		];
	}

	private async group(items: VerifyItem[]): Promise<VerifyItem[][]> {
		if (items.length < MIN_TO_GROUP) return items.map((item) => [item]);
		const result = await this.ask(
			GROUPING,
			this.options.direct ?? this.options.runner,
			renderGroupingPrompt(items),
			makiTurnBudget("resume"),
		);
		const raw = result.ok ? extractJsonObject(result.text) : null;
		const max =
			this.options.direct && this.options.dossierOf
				? DIRECT_MAX_GROUP
				: VERIFY_MAX_GROUP;
		return parseGroups(raw, items, max) ?? groupByFile(items, max);
	}

	/**
	 * Com o dossiê em mãos, a primeira análise e a contestação das retiradas são chamadas
	 * sem ferramentas; se uma falhar, o grupo segue para uma sessão normal. O que ficou em
	 * aberto ou bloqueia a PR vai sempre para a sessão, que pode buscar o que faltou.
	 */
	private async verifyGroup(
		group: readonly VerifyItem[],
		mode: VerifyMode,
		maxCostUsd: number,
	): Promise<{ ok: true; verdicts: RawVerdict[] } | { ok: false; error: string }> {
		const dossier = await this.dossierFor(group);
		const { direct, runner } = this.options;
		if (mode !== "attack" && direct && dossier) {
			const outcome = await this.askGroup(group, mode, maxCostUsd, dossier, direct);
			if (outcome.ok || this.halted) return outcome;
		}
		return this.askGroup(group, mode, maxCostUsd, dossier, runner);
	}

	/** Dossiê do grupo; sem ele a sessão procura o código sozinha. */
	private dossierFor(group: readonly VerifyItem[]): Promise<string> {
		const { dossierOf } = this.options;
		if (!dossierOf) return Promise.resolve("");
		const key = group.map((item) => item.id).join();
		const known = this.dossiers.get(key);
		if (known) return known;
		const dossier = dossierOf(group.map((item) => item.finding)).catch(() => "");
		this.dossiers.set(key, dossier);
		return dossier;
	}

	private async askGroup(
		group: readonly VerifyItem[],
		mode: VerifyMode,
		maxCostUsd: number,
		dossier: string,
		runner: MakiProcessRunner,
	): Promise<{ ok: true; verdicts: RawVerdict[] } | { ok: false; error: string }> {
		const files = [
			...new Set(group.map((item) => normalizeFindingPath(item.finding.file))),
		];
		const prompt = renderVerifyPrompt({
			context: this.options.context,
			items: group,
			ranges: files.map((file) => {
				const ranges = this.options.scope[file]?.ranges ?? [];
				return ranges.length > 0
					? `- \`${file}\` — linhas ${formatRanges(ranges)}`
					: `- \`${file}\` — sem linhas alteradas nesta PR`;
			}),
			diff: this.diffFor(files),
			mode,
			dossier,
			tools: runner !== this.options.direct,
		});
		const maxTurns = dossier
			? DOSSIER_TURNS
			: makiTurnBudget("verify", { files: group.length });
		let error = "";
		// A chamada direta não insiste: quem falha nela segue para a sessão com ferramentas.
		const retries = runner === this.options.direct ? 0 : this.options.retries;
		for (let attempt = 0; attempt <= retries; attempt++) {
			const result = await this.ask(
				PASS_NAME[mode],
				runner,
				attempt === 0 ? prompt : `${prompt}\n${renderVerifyRetry(error)}`,
				maxTurns,
				maxCostUsd,
			);
			if (!result.ok) {
				error = result.error;
				if (isBalanceError(error)) {
					this.halted = "a conta do provedor de IA está sem saldo.";
					return { ok: false, error: this.halted };
				}
				// Estourou o limite de turnos: repetir custaria o mesmo.
				if (result.exhausted) break;
				continue;
			}
			const verdicts = parseVerdicts(extractJsonObject(result.text));
			if (verdicts && verdicts.length > 0) return { ok: true, verdicts };
			error = "a resposta não contém `verdicts` no formato pedido.";
		}
		return { ok: false, error };
	}

	/** Casa os vereditos com os achados; item sem resposta fica `incerto`. */
	private entriesOf(
		group: readonly VerifyItem[],
		verdicts: readonly RawVerdict[],
		outcome: { ok: true } | { ok: false; error: string },
	): VerificationEntry[] {
		const byId = new Map(verdicts.map((verdict) => [verdict.id, verdict]));
		const keyOf = new Map(
			group.map((item) => [item.id, verificationKey(item.finding)]),
		);
		return group.map((item) => {
			const raw = byId.get(item.id);
			const target = raw?.duplicateOf ? keyOf.get(raw.duplicateOf) : undefined;
			const key = keyOf.get(item.id) as string;
			const limit = item.requirements?.find(
				(entry) => entry.kind === "limit" && entry.id === raw?.limit,
			);
			return {
				key,
				file: normalizeFindingPath(item.finding.file),
				line: item.finding.line,
				rule: item.finding.rule,
				message: item.finding.message,
				watchdogId: item.watchdogId,
				...(raw
					? settleVerdict(
							raw,
							{
								readFile: this.options.readFile,
								authorText: this.options.context.authorText,
								requirements: this.options.requirements,
							},
							item.finding,
						)
					: {
							verdict: "incerto" as const,
							unanswered: true,
							reason: outcome.ok
								? "o verificador não respondeu este item."
								: `não verificado: ${outcome.error}`,
							proof: [],
						}),
				...(limit ? { declaredLimit: requirementPlace(limit) } : {}),
				...(target && target !== key ? { duplicateOf: target } : {}),
			};
		});
	}

	private diffFor(files: readonly string[]): string {
		const parts: string[] = [];
		let room = DIFF_CHARS_TOTAL;
		for (const file of files) {
			const diff = this.options.diffOf(file);
			if (!diff || room <= 0) continue;
			const limit = Math.min(DIFF_CHARS_PER_FILE, room);
			const text =
				diff.length > limit
					? `${diff.slice(0, limit)}\n… [diff cortado: abra o arquivo]`
					: diff;
			room -= text.length;
			parts.push(text.trimEnd());
		}
		return parts.join("\n");
	}

	private async ask(
		pass: string,
		runner: MakiProcessRunner,
		prompt: string,
		maxTurns: number,
		maxCostUsd?: number,
	): Promise<
		{ ok: true; text: string } | { ok: false; error: string; exhausted: boolean }
	> {
		const { options } = this;
		const result = await runner.run({
			prompt,
			cwd: options.root,
			model: options.model,
			apiKeyEnv: options.apiKeyEnv,
			apiKey: options.apiKey,
			timeoutMs: options.timeoutMs,
			maxTurns,
			maxCostUsd,
			isSimple: pass === GROUPING,
		});
		this.track(
			runner === options.direct ? `${pass} (sem ferramentas)` : pass,
			result.metrics,
		);
		return result.ok
			? { ok: true, text: result.text }
			: {
					ok: false,
					error: result.error,
					exhausted: result.metrics.budgetExceeded === true,
				};
	}

	private track(pass: string, metrics: MakiRunMetrics): void {
		this.costUsd += metrics.costUsd ?? 0;
		this.numTurns += metrics.numTurns ?? 0;
		this.passes[pass] ??= {
			sessions: 0,
			costUsd: 0,
			numTurns: 0,
			inputTokens: 0,
			outputTokens: 0,
			cacheReadTokens: 0,
		};
		const total = this.passes[pass];
		total.sessions++;
		total.costUsd += metrics.costUsd ?? 0;
		total.numTurns += metrics.numTurns ?? 0;
		total.inputTokens += metrics.usage?.inputTokens ?? 0;
		total.outputTokens += metrics.usage?.outputTokens ?? 0;
		total.cacheReadTokens += metrics.usage?.cacheReadInputTokens ?? 0;
	}

	private emit(event: VerifyEvent): void {
		try {
			this.options.onEvent?.(event);
		} catch {
			// Progresso nunca derruba a verificação.
		}
	}
}
