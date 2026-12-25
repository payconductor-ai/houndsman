/**
 * Monta o plano de lentes da PR: evidências do diff, dono de cada pergunta e o que
 * sobra para o revisor de fronteiras.
 */

import type { AstAnalysis, AstImpact } from "../ast/types";
import { TEST_FILE } from "../engine/chunk-affinity";
import { BUILTIN_LENSES, type Lens, type LensEvidence } from "./lens";
import {
	type AssignedLens,
	type LensOwner,
	type LensPlan,
	type LensScores,
	selectLenses,
} from "./lens-selector";
import type { ReviewPoint } from "./review-points";

/** Arquivos com dono que o revisor de fronteiras ainda recebe com patch. */
const MAX_BOUNDARY_FILES = 12;
const MAX_LINKS = 20;

/** Lentes do motor com as do projeto; mesmo id, vale a do projeto. */
export function mergeLenses(project: readonly Lens[] = []): readonly Lens[] {
	const own = new Set(project.map((lens) => lens.id));
	return [...BUILTIN_LENSES.filter((lens) => !own.has(lens.id)), ...project];
}

function countPoints(
	points: readonly ReviewPoint[],
	file: string,
): Record<string, number> {
	const count: Record<string, number> = {};
	for (const point of points) {
		if (point.file === file) count[point.lens] = (count[point.lens] ?? 0) + 1;
	}
	return count;
}

/** O que mudou em cada arquivo, no formato que os sinais das lentes leem. */
export function buildLensEvidence(input: {
	files: readonly string[];
	diffOf: (file: string) => string;
	analyses?: ReadonlyMap<string, AstAnalysis>;
	/** Arquivos cujo contrato mudou e tem usos no repositório. */
	contractFiles?: ReadonlySet<string>;
	points?: readonly ReviewPoint[];
}): LensEvidence[] {
	return input.files.map((file) => {
		const rows = input.diffOf(file).split(/\r?\n/);
		const delta = input.analyses?.get(file)?.delta;
		const symbols = delta ? [...delta.addedSymbols, ...delta.modifiedSymbols] : [];
		const pick = (mark: string): string[] =>
			rows
				.filter((row) => row.startsWith(mark) && !row.startsWith(mark.repeat(3)))
				.map((row) => row.slice(1));
		return {
			file,
			added: pick("+"),
			removed: pick("-"),
			functions: symbols
				.filter(
					(symbol) => symbol.kind === "function" || symbol.kind === "method",
				)
				.map((symbol) => symbol.name),
			changedEnum: symbols.some((symbol) => symbol.kind === "enum"),
			changedContract: input.contractFiles?.has(file) ?? false,
			points: countPoints(input.points ?? [], file),
		};
	});
}

/** Sem sinal nenhum, a mudança de função mais longa ainda recebe as perguntas básicas. */
function withMinimum(
	plan: LensPlan,
	input: Parameters<typeof selectLenses>[0],
): LensPlan {
	if (plan.byWatchdog.size > 0 || plan.boundary.length > 0) return plan;
	const target = [...input.evidence]
		.filter((item) => item.functions.length > 0 && !TEST_FILE.test(item.file))
		.sort((a, b) => b.added.length - a.added.length)[0];
	if (!target) return plan;
	const basic = new Set(["caminho-irmao", "falha-parcial"]);
	return selectLenses({
		...input,
		evidence: [target],
		lenses: input.lenses
			.filter((lens) => basic.has(lens.id))
			.map((lens) => ({ ...lens, signal: () => 1 })),
	});
}

/** Domínio principal de cada arquivo: o mais específico que o cobre. */
function primaryDomain(
	watchdogs: Readonly<Record<string, LensOwner>>,
): ReadonlyMap<string, string> {
	const primary = new Map<string, string>();
	const bySize = Object.entries(watchdogs).sort(
		([a, x], [b, y]) => x.files.length - y.files.length || a.localeCompare(b),
	);
	for (const [id, owner] of bySize) {
		for (const file of owner.files) if (!primary.has(file)) primary.set(file, id);
	}
	return primary;
}

/** Ligações de import entre arquivos alterados que nenhum domínio vê juntos. */
export function domainLinks(
	watchdogs: Readonly<Record<string, LensOwner>>,
	impact: AstImpact | undefined,
): { from: string; to: string; text: string }[] {
	const primary = primaryDomain(watchdogs);
	const together = (a: string, b: string): boolean =>
		Object.values(watchdogs).some(
			({ files }) => files.includes(a) && files.includes(b),
		);
	return Object.entries(impact?.importers ?? {})
		.filter(([file]) => primary.has(file) && !TEST_FILE.test(file))
		.sort(([a, x], [b, y]) => y.length - x.length || a.localeCompare(b))
		.flatMap(([to, importers]) =>
			importers
				.filter(
					(from) =>
						primary.has(from) && !TEST_FILE.test(from) && !together(from, to),
				)
				.map((from) => ({
					from,
					to,
					text: `\`${from}\` (${primary.get(from)}) → \`${to}\` (${primary.get(to)})`,
				})),
		)
		.slice(0, MAX_LINKS);
}

export type ReviewLenses = LensPlan & {
	/** Arquivos do revisor de fronteiras; vazio, ele não roda. */
	boundaryFiles: readonly string[];
	/** Ligações entre domínios, prontas para o brief. */
	links: readonly string[];
};

/** Plano completo: lentes por watchdog e o trabalho do revisor de fronteiras. */
export function planLenses(input: {
	evidence: readonly LensEvidence[];
	watchdogs: Readonly<Record<string, LensOwner>>;
	lenses: readonly Lens[];
	scores?: LensScores;
	impact?: AstImpact;
	/** Há arquivos deletados: alguém confere quem ainda os usa. */
	hasDeleted?: boolean;
}): ReviewLenses {
	const plan = withMinimum(selectLenses(input), input);
	const owned = new Set(Object.values(input.watchdogs).flatMap(({ files }) => files));
	const orphans = input.evidence
		.map(({ file }) => file)
		.filter((file) => !owned.has(file));
	const links = domainLinks(input.watchdogs, input.impact);
	const shared = new Set([
		...plan.boundary.flatMap(({ files }) => files),
		...links.flatMap(({ from, to }) => [from, to]),
	]);
	for (const file of orphans) shared.delete(file);
	const boundaryFiles = [...orphans, ...[...shared].slice(0, MAX_BOUNDARY_FILES)];
	if (boundaryFiles.length === 0 && input.hasDeleted) {
		const largest = [...input.evidence].sort(
			(a, b) =>
				b.added.length + b.removed.length - (a.added.length + a.removed.length),
		)[0];
		if (largest) boundaryFiles.push(largest.file);
	}
	return { ...plan, boundaryFiles, links: links.map(({ text }) => text) };
}

/** Regras e lembretes de fluxo do projeto, que valem para qualquer lente. */
export type ProjectFlow = {
	rules: readonly { id?: string; severity: string; text: string }[];
	notes: readonly string[];
};

const MAX_LISTED_FILES = 8;
/** Pontos por lente: mais do que isto vira lista de conferência. */
const MAX_POINTS = 5;

/** Seção do brief; vazia quando o watchdog não recebeu lentes. */
export function renderLensSection(
	lenses: readonly AssignedLens[] | undefined,
	project?: ProjectFlow,
	points: readonly ReviewPoint[] = [],
): string[] {
	if (!lenses || lenses.length === 0) return [];
	const lines = [
		"## Lentes desta revisão",
		"",
		"> Além das regras do domínio, você é o **único** responsável por estas perguntas nos",
		"> arquivos citados. Responda cada uma lendo a função inteira, quem a chama e os",
		"> caminhos parecidos, mesmo fora do seu domínio e fora do diff.",
		'> Achado de lente usa `rule: "Lógica: <nome da lente> — <defeito>"`, `basis: "logic"`,',
		"> `impactClass`, `scenario` e `evidence`. Lente sem defeito provado não gera achado.",
		"",
	];
	let shownPoints = 0;
	for (const [index, { lens, files }] of lenses.entries()) {
		const own = points
			.filter((point) => point.lens === lens.id && files.includes(point.file))
			.slice(0, MAX_POINTS);
		const shown = files.slice(0, MAX_LISTED_FILES).map((file) => `\`${file}\``);
		const rest = files.length - shown.length;
		lines.push(
			`### Lente ${index + 1}: ${lens.name}`,
			"",
			`**${lens.question}**`,
			"",
			...lens.steps.map((step) => `- ${step}`),
			`- **Prova:** ${lens.proof}.`,
			`- **Não é achado:** ${lens.notFinding}.`,
			`- **Onde:** ${shown.join(", ")}${rest > 0 ? ` (+${rest})` : ""}`,
			...(own.length > 0
				? ["- **Pontos calculados do código** (responda cada um pelo id):"]
				: []),
			...own.map(
				({ file, line, text }) =>
					`  - **P${++shownPoints}** \`${file}:${line}\` ${text}`,
			),
			"",
		);
	}
	if (project && project.rules.length + project.notes.length > 0) {
		lines.push(
			"**Regras de fluxo do projeto** (se o achado for uma delas, copie o texto em `rule` e informe `ruleId`):",
			"",
			...project.rules.map(
				(rule) =>
					`- **${rule.severity}** —${rule.id ? ` [\`${rule.id}\`]` : ""} ${rule.text}`,
			),
			...project.notes.map((note) => `- ${note}`),
			"",
		);
	}
	return lines;
}

/** Ligações entre domínios (revisor de fronteiras). */
export function renderLinksSection(links: readonly string[] | undefined): string[] {
	if (!links || links.length === 0) return [];
	return [
		"## Ligações entre domínios",
		"",
		"> Quem importa → o que foi importado. Os dois lados mudaram e nenhum outro revisor os",
		"> vê juntos: confira se o que um lado passou a exigir ou devolver é o que o outro espera.",
		"",
		...links.map((link) => `- ${link}`),
		"",
	];
}

/** Resumo do plano para o usuário; `null` quando nenhuma lente foi ligada. */
export function lensPlanMessage(plan: ReviewLenses): string | null {
	const parts = [
		...[...plan.byWatchdog].map(
			([id, lenses]) => `${id} (${lenses.map(({ lens }) => lens.name).join(", ")})`,
		),
		...(plan.boundary.length > 0
			? [`fronteiras (${plan.boundary.map(({ lens }) => lens.name).join(", ")})`]
			: []),
	];
	return parts.length > 0 ? `Lentes: ${parts.join("; ")}.` : null;
}

/** Escolha gravada em `lenses.json`, com o motivo de cada lente. */
export function serializeLensPlan(plan: ReviewLenses): object {
	const entries = (lenses: readonly AssignedLens[]): object[] =>
		lenses.map(({ lens, files, weight, source }) => ({
			id: lens.id,
			source,
			weight,
			files,
		}));
	return {
		watchdogs: Object.fromEntries(
			[...plan.byWatchdog].map(([id, lenses]) => [id, entries(lenses)]),
		),
		boundary: {
			lenses: entries(plan.boundary),
			files: plan.boundaryFiles,
			links: plan.links,
		},
	};
}
