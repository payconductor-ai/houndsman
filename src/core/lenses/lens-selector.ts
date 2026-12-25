/**
 * Escolhe as lentes de uma PR e o dono de cada uma (funções puras).
 *
 * Um dono por lente e arquivo: dois revisores com a mesma pergunta no mesmo código só
 * repetem o achado e encarecem a verificação.
 */

import { TEST_FILE } from "../engine/chunk-affinity";
import type { Lens, LensEvidence } from "./lens";

/** Lente ligada para um watchdog, com os arquivos em que o sinal apareceu. */
export type AssignedLens = {
	lens: Lens;
	files: string[];
	/** Soma dos sinais; ordena o que fica quando há lentes demais. */
	weight: number;
	/** O que ligou a lente. */
	source: "sinal" | "jev";
};

export type LensPlan = {
	byWatchdog: ReadonlyMap<string, readonly AssignedLens[]>;
	/** Lentes sem dono com vaga: vão para o revisor de fronteiras. */
	boundary: readonly AssignedLens[];
};

/** Mais perguntas do que isto diluem a atenção do revisor. */
export const MAX_LENSES = 4;
/** O revisor de fronteiras recebe a sobra, que é menor e mais variada. */
const MAX_BOUNDARY_LENSES = 6;

/** Pontuação do JEV por arquivo e lente (0–1). */
export type LensScores = ReadonlyMap<string, ReadonlyMap<string, number>>;

/** O JEV só acrescenta: não desliga lente ligada por sinal. */
export const JEV_LENS_THRESHOLD = 0.75;

/** O Jev diz sim com facilidade: ficam só as sugestões mais fortes do arquivo. */
const MAX_JEV_LENSES_PER_FILE = 2;

type Hit = { lens: Lens; file: string; weight: number; source: "sinal" | "jev" };

function hitsOf(
	evidence: readonly LensEvidence[],
	lenses: readonly Lens[],
	scores: LensScores | undefined,
): Hit[] {
	// Teste cita estado, valor e repetição o tempo todo, sem ser o fluxo.
	const files = evidence.filter((item) => !TEST_FILE.test(item.file));
	return files.flatMap((item) => {
		const signals: Hit[] = [];
		const suggested: Hit[] = [];
		for (const lens of lenses) {
			const weight = lens.signal(item);
			const score = scores?.get(item.file)?.get(lens.id) ?? 0;
			if (weight > 0) {
				signals.push({ lens, file: item.file, weight, source: "sinal" });
			} else if (score >= JEV_LENS_THRESHOLD) {
				suggested.push({ lens, file: item.file, weight: score, source: "jev" });
			}
		}
		suggested.sort((a, b) => b.weight - a.weight);
		return [...signals, ...suggested.slice(0, MAX_JEV_LENSES_PER_FILE)];
	});
}

/** Domínio que pode receber lentes. */
export type LensOwner = {
	files: readonly string[];
	/** Nome, descrição e escopo, para casar com a afinidade da lente. */
	about: string;
	/** Lentes pedidas pelo projeto; `false` não recebe nenhuma. */
	lenses?: readonly string[] | false;
};

/**
 * Domínio de qualidade transversal: olha todo arquivo, mas não é dono do fluxo. Com
 * lentes, ele deixava de achar o que é das suas próprias regras; só recebe a pedido.
 */
const SUPPORT = /perform|test|style|lint/i;

/** Quanto menor, melhor o dono: pedido pelo projeto, afinidade, demais. */
function fitOf(id: string, owner: LensOwner, lens: Lens): number {
	if (owner.lenses !== false && owner.lenses?.includes(lens.id)) return 0;
	return lens.affinity?.test(`${id.replace(/-/g, " ")} ${owner.about}`) ? 1 : 2;
}

/** Watchdogs do arquivo para a lente, do mais indicado ao menos; empate fica com o específico. */
export function ownersOf(
	file: string,
	lens: Lens,
	watchdogs: Readonly<Record<string, LensOwner>>,
): string[] {
	return Object.entries(watchdogs)
		.filter(
			([id, owner]) =>
				owner.lenses !== false &&
				owner.files.includes(file) &&
				(!SUPPORT.test(id) || owner.lenses?.includes(lens.id)),
		)
		.sort(
			([a, x], [b, y]) =>
				fitOf(a, x, lens) - fitOf(b, y, lens) ||
				x.files.length - y.files.length ||
				a.localeCompare(b),
		)
		.map(([id]) => id);
}

function add(list: AssignedLens[], hit: Hit): void {
	const known = list.find((item) => item.lens.id === hit.lens.id);
	if (!known) {
		list.push({
			lens: hit.lens,
			files: [hit.file],
			weight: hit.weight,
			source: hit.source,
		});
		return;
	}
	known.files.push(hit.file);
	known.weight += hit.weight;
	if (hit.source === "sinal") known.source = "sinal";
}

export function selectLenses(input: {
	evidence: readonly LensEvidence[];
	/** Arquivos por watchdog de domínio (sem o revisor de fronteiras). */
	watchdogs: Readonly<Record<string, LensOwner>>;
	lenses: readonly Lens[];
	scores?: LensScores;
}): LensPlan {
	const byWatchdog = new Map<string, AssignedLens[]>();
	const boundary: AssignedLens[] = [];
	// Do sinal mais forte ao mais fraco: a vaga fica com quem tem mais evidência.
	// Sugestão do Jev só ocupa a vaga que os sinais deixaram.
	const hits = hitsOf(input.evidence, input.lenses, input.scores).sort(
		(a, b) =>
			Number(a.source === "jev") - Number(b.source === "jev") ||
			b.weight - a.weight ||
			a.file.localeCompare(b.file) ||
			a.lens.id.localeCompare(b.lens.id),
	);
	for (const hit of hits) {
		const owner = ownersOf(hit.file, hit.lens, input.watchdogs).find((id) => {
			const held = byWatchdog.get(id) ?? [];
			return (
				held.length < MAX_LENSES ||
				held.some((item) => item.lens.id === hit.lens.id)
			);
		});
		if (!owner) {
			if (hit.source === "sinal") add(boundary, hit);
			continue;
		}
		const held = byWatchdog.get(owner) ?? [];
		add(held, hit);
		byWatchdog.set(owner, held);
	}
	return {
		byWatchdog,
		boundary: boundary
			.sort((a, b) => b.weight - a.weight)
			.slice(0, MAX_BOUNDARY_LENSES),
	};
}
