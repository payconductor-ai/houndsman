/**
 * Verificação independente dos achados (funções puras).
 *
 * Entre o `hunt` e o `--finalize`, uma sessão nova tenta **refutar** cada achado.
 * O resultado vira `verification.json`; aqui ficam o formato, a conferência das
 * provas e a aplicação dos vereditos. A regra central: um achado só sai da
 * triagem com prova conferida no código (ou no texto do autor da PR). Sem prova,
 * o veredito vira `incerto` e o achado permanece.
 */

import { hashKey, normalizeLine } from "./finding-anchor";
import { normalizeFindingPath } from "./finding-identity";
import type { Finding, WatchdogReport } from "./report-builder";
import { isAt, quotesLimit, type RequirementItem } from "./requirements";
import {
	type FindingVerification,
	isInconclusive,
	isVerdict,
	REMOVAL_VERDICTS,
	type Verdict,
} from "./verdicts";

/** Trecho que sustenta um veredito. */
export type VerificationProof = {
	/** `arquivo:linha` ou `PR` (texto do autor). */
	at: string;
	/** Citação literal do trecho. */
	quote: string;
};

/** De onde o problema parte: quem chama o código e com quais valores. */
export type VerificationTrigger = VerificationProof & { values: string };

/** Veredito de um achado bruto. */
export type VerificationEntry = {
	/** Identidade do achado bruto (`verificationKey`). */
	key: string;
	file: string;
	line?: number;
	rule: string;
	message: string;
	watchdogId: string;
	verdict: Verdict;
	reason: string;
	proof: VerificationProof[];
	/** Chamador conferido que leva ao problema (só em `confirmado`). */
	trigger?: VerificationTrigger;
	/** Chave do achado que descreve a mesma causa raiz. */
	duplicateOf?: string;
	/** Veredito original quando a prova não foi confirmada. */
	downgradedFrom?: Verdict;
	/** O que faltou para aceitar o veredito original. */
	missing?: string;
	/** As duas sessões responderam e discordaram sobre retirar o achado. */
	disputed?: boolean;
	/** Limite do documento de requisitos que descreve este problema. */
	declaredLimit?: string;
	/** A sessão não respondeu este item. */
	unanswered?: boolean;
};

/** Custo e volume da etapa. */
export type VerificationTotals = {
	findings: number;
	groups: number;
	failedGroups: number;
	costUsd: number;
	durationMs: number;
	numTurns: number;
	/** Motivo que interrompeu a verificação inteira (conta sem saldo). */
	halted?: string;
	/** Consumo por etapa (agrupar, analisar, contestar). */
	passes?: Record<string, VerificationPass>;
};

/** Consumo de uma etapa da verificação. */
export type VerificationPass = {
	sessions: number;
	costUsd: number;
	numTurns: number;
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens: number;
};

/** Artefato `verification.json`. */
export type VerificationFile = {
	version: 1;
	model: string;
	at: string;
	entries: VerificationEntry[];
	totals: VerificationTotals;
};

/** Achado retirado (ou unido) pela verificação. */
export type VerificationRemoval = {
	watchdogId: string;
	finding: Finding;
	/** `verificador:<veredito>` ou `mesma-causa`. */
	reason: string;
	detail: string;
	mergedInto?: string;
};

/** Identidade de um achado bruto dentro do ciclo. */
export function verificationKey(finding: Finding): string {
	return hashKey(
		[
			normalizeFindingPath(finding.file),
			finding.line ?? "",
			finding.rule.trim(),
			finding.message.trim(),
		].join("|"),
	);
}

/** Índice por chave (vazio quando a etapa não rodou). */
export function verificationIndex(
	file: VerificationFile | null,
): ReadonlyMap<string, VerificationEntry> {
	return new Map((file?.entries ?? []).map((entry) => [entry.key, entry]));
}

/** Leitura tolerante do artefato. */
export function parseVerificationFile(raw: unknown): VerificationFile | null {
	if (typeof raw !== "object" || raw === null) return null;
	const file = raw as VerificationFile;
	return file.version === 1 && Array.isArray(file.entries) && file.totals ? file : null;
}

/** Veredito bruto devolvido pelo modelo para um item (`v1`, `v2`…). */
export type RawVerdict = {
	id: string;
	verdict: Verdict;
	reason: string;
	proof: VerificationProof[];
	trigger?: VerificationTrigger;
	/** Leitura ou gravação feita sem trava (achado de concorrência). */
	unlocked?: VerificationProof;
	/** Id do limite declarado que descreve o problema (`r7`). */
	limit?: string;
	duplicateOf?: string;
	/** O problema nasceu nesta PR? */
	origin?: FindingOrigin;
};

/** `novo` ou `ampliado` nesta PR, ou `ja-existia` antes dela. */
export type FindingOrigin = "novo" | "ampliado" | "ja-existia";

const ORIGINS: readonly string[] = ["novo", "ampliado", "ja-existia"];

function proofOf(value: unknown): VerificationProof | null {
	if (typeof value !== "object" || value === null) return null;
	const at = textOf((value as Record<string, unknown>).at);
	const quote = textOf((value as Record<string, unknown>).quote);
	return at && quote ? { at, quote } : null;
}

function triggerOf(value: unknown): VerificationTrigger | null {
	const proof = proofOf(value);
	if (!proof) return null;
	const values = textOf((value as Record<string, unknown>).values);
	return values ? { ...proof, values } : null;
}

function textOf(value: unknown): string {
	return typeof value === "string" ? value.trim() : "";
}

/** Extrai os vereditos do JSON do modelo; item malformado é ignorado. */
export function parseVerdicts(raw: unknown): RawVerdict[] | null {
	if (typeof raw !== "object" || raw === null) return null;
	const list = (raw as Record<string, unknown>).verdicts;
	if (!Array.isArray(list)) return null;
	return list.flatMap((item): RawVerdict[] => {
		if (typeof item !== "object" || item === null) return [];
		const record = item as Record<string, unknown>;
		const id = textOf(record.id);
		const plain = (value: unknown): string =>
			textOf(value)
				.normalize("NFD")
				.replace(/[\u0300-\u036f]/g, "")
				.toLowerCase();
		const verdict = plain(record.verdict);
		const origin = plain(record.origin);
		if (!id || !isVerdict(verdict)) return [];
		const proof = (Array.isArray(record.proof) ? record.proof : []).flatMap(
			(entry): VerificationProof[] => {
				const proof = proofOf(entry);
				return proof ? [proof] : [];
			},
		);
		const duplicateOf = textOf(record.duplicateOf);
		const trigger = triggerOf(record.trigger);
		const unlocked = proofOf(record.unlocked);
		const limit = textOf(record.limit);
		return [
			{
				id,
				verdict,
				reason: textOf(record.reason),
				proof,
				...(trigger ? { trigger } : {}),
				...(unlocked ? { unlocked } : {}),
				...(limit ? { limit } : {}),
				...(duplicateOf ? { duplicateOf } : {}),
				...(ORIGINS.includes(origin) ? { origin: origin as FindingOrigin } : {}),
			},
		];
	});
}

/** Distância tolerada entre a linha citada e o trecho encontrado. */
const PROOF_WINDOW = 25;

/** Citação curta demais não identifica um trecho (`}` casa com tudo). */
const MIN_QUOTE = 8;

/** Fontes consultadas para conferir uma prova. */
export type ProofSources = {
	/** Leitor na raiz da revisão; `null` quando o arquivo não existe. */
	readFile: (file: string) => string | null;
	/** Título e descrição da PR, quando houver. */
	authorText?: string;
	/** Itens do documento de requisitos. */
	requirements?: readonly RequirementItem[];
};

/**
 * `true` quando a prova existe de fato: a citação aparece perto da linha
 * informada, ou no texto do autor quando `at` é `PR`.
 */
export function proofHolds(proof: VerificationProof, sources: ProofSources): boolean {
	const quoted = proof.quote
		.split(/\r?\n/)
		.map(normalizeLine)
		.filter((line) => line.length >= MIN_QUOTE);
	if (quoted.length === 0) return false;
	if (/^pr$/i.test(proof.at)) {
		const text = normalizeLine(sources.authorText ?? "");
		return quoted.every((line) => text.includes(line));
	}
	const match = proof.at.match(/^(.+?):(\d+)(?:\s*[-–]\s*\d+)?$/);
	if (!match?.[1] || !match[2]) return false;
	const content = sources.readFile(normalizeFindingPath(match[1]));
	if (content === null) return false;
	const lines = content.split(/\r?\n/);
	const line = Number(match[2]);
	if (line < 1 || line > lines.length) return false;
	const nearby = normalizeLine(
		lines.slice(Math.max(0, line - 1 - PROOF_WINDOW), line + PROOF_WINDOW).join(" "),
	);
	// Uma linha literal basta: o modelo costuma abreviar o miolo do trecho.
	return quoted.some((item) => nearby.includes(item));
}

/** Afirmações sobre o código: o texto do autor não basta como prova. */
const CODE_PROOF: ReadonlySet<Verdict> = new Set<Verdict>([
	"refutado",
	"sem-impacto",
	"pre-existente",
]);

const RACE =
	/\bcorridas?\b|concorr[eê]n|simult[aâ]ne|em paralelo|race condition|\bint(?:er)?calad/i;

/** `true` quando o defeito alegado depende de duas execuções ao mesmo tempo. */
export function isRaceClaim(
	finding: Pick<Finding, "rule" | "message" | "scenario">,
): boolean {
	return RACE.test([finding.rule, finding.message, finding.scenario ?? ""].join("\n"));
}

const ROW_LOCK =
	/\.for\(\s*["'`](?:no key )?update["'`]|\bfor update\b|advisory_x?act_?lock/i;

/** Linhas do arquivo em que uma trava de linha é tomada. */
export function lockLines(content: string): number[] {
	return content
		.split(/\r?\n/)
		.flatMap((line, index) => (ROW_LOCK.test(line) ? [index + 1] : []));
}

/** Linhas à frente em que a trava ainda pertence à mesma consulta. */
const STATEMENT_LINES = 8;

/** Chamada a uma função que trava (`lock(tx, id)`, `withLock(…)`). */
const LOCK_CALL = /\b(?:lock|\w+Lock)\w*\(/;

const METHOD_HEAD =
	/^\s*(?:\)|(?!(?:await|return|if|for|while|switch|catch)\b)(?:(?:public|private|protected|static|async|override)\s+)*[\w$#]+\s*(?:<[^>]*>)?\()/;

/** Índice da linha em que começa a função que contém `index`. */
function functionStart(lines: readonly string[], index: number): number {
	for (let at = index - 1; at >= 0; at--) {
		const line = lines[at] ?? "";
		if (!/\{\s*$/.test(line)) continue;
		const isTopLevel = /^\S/.test(line);
		const isMethod = /^(?:\t| {2,4})\S/.test(line) && METHOD_HEAD.test(line);
		if (isTopLevel || isMethod) return at;
	}
	return 0;
}

/**
 * `true` quando o acesso citado como "sem trava" é a consulta que trava ou vem
 * depois dela na mesma função. O estado lido **antes** da trava continua valendo.
 */
function runsLocked(proof: VerificationProof, sources: ProofSources): boolean {
	const match = proof.at.match(/^(.+?):(\d+)/);
	if (!match?.[1]) return false;
	const lines = (sources.readFile(normalizeFindingPath(match[1])) ?? "").split(/\r?\n/);
	const start = Number(match[2]) - 1;
	for (const line of lines.slice(start, start + STATEMENT_LINES)) {
		if (ROW_LOCK.test(line)) return true;
		if (/[;{]\s*$/.test(line)) break;
	}
	return lines
		.slice(functionStart(lines, start), start)
		.some((line) => ROW_LOCK.test(line) || LOCK_CALL.test(line));
}

/** O que falta para aceitar um `confirmado`; `null` quando está provado. */
function missingForConfirmation(
	raw: RawVerdict,
	finding: Finding,
	sources: ProofSources,
): string | null {
	if (!raw.origin) return "não disse se o problema nasceu nesta PR";
	const isRace = isRaceClaim(finding);
	// Regra do projeto é convenção: descumpri-la já é o defeito, sem gatilho. Quem
	// alega corrida ou bloqueia a PR afirma um comportamento e precisa mostrá-lo.
	if (finding.ruleId && !isRace && finding.severity !== "blocking") return null;
	const { trigger, unlocked } = raw;
	if (!trigger || /^pr$/i.test(trigger.at) || !proofHolds(trigger, sources)) {
		return "não mostrou quem chama o código com os valores que causam o problema";
	}
	if (!isRace) return null;
	if (!unlocked || /^pr$/i.test(unlocked.at) || !proofHolds(unlocked, sources)) {
		return "não mostrou a leitura ou gravação feita sem trava";
	}
	return runsLocked(unlocked, sources)
		? "o acesso citado como sem trava roda com a linha travada"
		: null;
}

/** `true` quando a prova pode sustentar o veredito. */
function supports(
	proof: VerificationProof,
	verdict: Verdict,
	finding: Finding,
	items: readonly RequirementItem[],
): boolean {
	const isPr = /^pr$/i.test(proof.at);
	if (CODE_PROOF.has(verdict) && isPr) return false;
	// Conhecer o defeito não o corrige: o limite declarado não retira o achado.
	if (REMOVAL_VERDICTS.has(verdict) && quotesLimit(proof, items)) return false;
	// O documento diz o que deveria acontecer; o que acontece está no código.
	const isDocument = items.some(
		(item) =>
			isAt(proof.at, item.file) && normalizeFindingPath(finding.file) !== item.file,
	);
	return !isDocument || (!CODE_PROOF.has(verdict) && verdict !== "confirmado");
}

/** Por que nenhuma citação sustentou o veredito. */
function rejectedProof(
	valid: readonly VerificationProof[],
	items: readonly RequirementItem[],
): string {
	if (valid.length === 0) return "a citação não foi encontrada no código";
	return valid.some((proof) => quotesLimit(proof, items))
		? "um limite declarado pelo autor não derruba o achado"
		: "citou só o que o autor escreveu, sem mostrar o código";
}

/**
 * Aceita ou rebaixa um veredito conforme a prova.
 *
 * `planejado` e `intencional` podem se apoiar no texto do autor; `refutado`,
 * `sem-impacto` e `pre-existente` são afirmações sobre o código e exigem `arquivo:linha`.
 * `confirmado` exige também o gatilho (e o acesso sem trava, em concorrência).
 * Limite declarado no documento de requisitos nunca sustenta uma retirada.
 */
export function settleVerdict(
	answer: RawVerdict,
	sources: ProofSources,
	finding: Finding,
): Pick<
	VerificationEntry,
	"verdict" | "reason" | "proof" | "trigger" | "downgradedFrom" | "missing"
> {
	// Defeito verdadeiro que a PR não criou nem ampliou não é desta revisão.
	const raw: RawVerdict =
		answer.verdict === "confirmado" && answer.origin === "ja-existia"
			? { ...answer, verdict: "pre-existente" }
			: answer;
	const valid = raw.proof.filter((proof) => proofHolds(proof, sources));
	const items = sources.requirements ?? [];
	const usable = valid.filter((proof) => supports(proof, raw.verdict, finding, items));
	if (raw.verdict === "incerto") {
		return { verdict: raw.verdict, reason: raw.reason, proof: valid };
	}
	const missing =
		usable.length === 0
			? rejectedProof(valid, items)
			: raw.verdict === "confirmado"
				? missingForConfirmation(raw, finding, sources)
				: null;
	if (missing === null) {
		return {
			verdict: raw.verdict,
			reason: raw.reason,
			proof: valid,
			...(raw.verdict === "confirmado" && raw.trigger
				? { trigger: raw.trigger }
				: {}),
		};
	}
	return {
		verdict: "incerto",
		reason: raw.reason,
		proof: valid,
		downgradedFrom: raw.verdict,
		missing,
	};
}

/** Resumo da verificação que acompanha o achado. */
export function verificationOf(entry: VerificationEntry): FindingVerification {
	const reason = [
		entry.reason,
		entry.trigger
			? `**Gatilho:** \`${entry.trigger.at}\` — ${entry.trigger.values}`
			: "",
		entry.declaredLimit
			? `**Limite declarado pelo autor:** \`${entry.declaredLimit}\`.`
			: "",
		entry.missing ? `**Sem prova completa:** ${entry.missing}.` : "",
	]
		.filter(Boolean)
		.join("\n\n");
	return {
		verdict: entry.verdict,
		...(reason ? { reason } : {}),
		...(entry.disputed ? { disputed: true } : {}),
		...(entry.unanswered ? { unanswered: true } : {}),
		...(entry.declaredLimit ? { declaredLimit: entry.declaredLimit } : {}),
		...(entry.proof.length > 0
			? { proof: entry.proof.map((proof) => proof.at) }
			: {}),
	};
}

/** Posição legível (`arquivo:linha`). */
function placeOf(entry: Pick<VerificationEntry, "file" | "line">): string {
	return entry.line === undefined ? entry.file : `${entry.file}:${entry.line}`;
}

/** Segue `duplicateOf` até a raiz; ciclo ou alvo desconhecido devolve `null`. */
function rootOf(
	entry: VerificationEntry,
	index: ReadonlyMap<string, VerificationEntry>,
): VerificationEntry | null {
	const seen = new Set<string>([entry.key]);
	let current = entry;
	while (current.duplicateOf) {
		const next = index.get(current.duplicateOf);
		if (!next || seen.has(next.key)) return null;
		seen.add(next.key);
		current = next;
	}
	return current === entry ? null : current;
}

/**
 * Aplica os vereditos: retira o que foi refutado com prova, une os achados de
 * mesma causa raiz e marca os demais com o resultado.
 *
 * Um duplicado só é unido quando o representante permanece na triagem: se ele
 * caiu, o duplicado responde pelo próprio veredito.
 */
export function applyVerification(
	reports: readonly WatchdogReport[],
	file: VerificationFile | null,
): { reports: WatchdogReport[]; removed: VerificationRemoval[] } {
	const index = verificationIndex(file);
	if (index.size === 0) return { reports: [...reports], removed: [] };
	const present = new Set(
		reports.flatMap((report) => report.findings.map(verificationKey)),
	);
	const survives = (entry: VerificationEntry): boolean =>
		present.has(entry.key) && !REMOVAL_VERDICTS.has(entry.verdict);

	// Os locais unidos seguem citados no representante: a correção precisa de todos.
	const alsoAt = new Map<string, string[]>();
	const mergedInto = new Map<string, VerificationEntry>();
	for (const entry of index.values()) {
		if (!survives(entry)) continue;
		const root = rootOf(entry, index);
		if (!root || !survives(root)) continue;
		// Unir a um achado não provado tiraria este da triagem principal.
		if (isInconclusive(root) && !isInconclusive(entry)) continue;
		mergedInto.set(entry.key, root);
		const places = alsoAt.get(root.key) ?? [];
		const place = placeOf(entry);
		if (place !== placeOf(root) && !places.includes(place)) places.push(place);
		alsoAt.set(root.key, places);
	}

	const removed: VerificationRemoval[] = [];
	const kept = reports.map((report) => ({
		...report,
		findings: report.findings.flatMap((finding): Finding[] => {
			const key = verificationKey(finding);
			const entry = index.get(key);
			if (!entry) return [finding];
			if (REMOVAL_VERDICTS.has(entry.verdict)) {
				const proof = entry.proof.map((item) => item.at).join(", ");
				removed.push({
					watchdogId: report.watchdogId,
					finding,
					reason: `verificador:${entry.verdict}`,
					detail: proof ? `${entry.reason} (prova: ${proof})` : entry.reason,
				});
				return [];
			}
			const root = mergedInto.get(key);
			if (root) {
				removed.push({
					watchdogId: report.watchdogId,
					finding,
					reason: "mesma-causa",
					detail: `mesma causa raiz de ${placeOf(root)}`,
					mergedInto: `${root.rule} (${root.file})`,
				});
				return [];
			}
			const places = alsoAt.get(key) ?? [];
			return [
				{
					...finding,
					...(places.length > 0
						? {
								action: `${finding.action} Mesma causa em: ${places.join(", ")}.`,
							}
						: {}),
					// Confirmar com prova é a segunda passada independente que o gate de
					// `blocking` exige.
					corroborated: entry.verdict === "confirmado" ? true : undefined,
					verification: verificationOf(entry),
				},
			];
		}),
	}));
	return { reports: kept, removed };
}

/** Resumo em uma linha para o log do finalize. */
export function verificationMessage(
	file: VerificationFile | null,
	removed: readonly VerificationRemoval[],
): string | undefined {
	if (!file) return undefined;
	const counts = new Map<string, number>();
	for (const item of removed)
		counts.set(item.reason, (counts.get(item.reason) ?? 0) + 1);
	const parts = [...counts.entries()].map(
		([reason, count]) => `${count} ${reason.replace("verificador:", "")}`,
	);
	return (
		`Verificação: ${file.totals.findings} achado(s) em ${file.totals.groups} grupo(s) — ` +
		`${removed.length === 0 ? "nenhum retirado" : `retirados ou unidos: ${parts.join(", ")}`}.`
	);
}
