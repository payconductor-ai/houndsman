/**
 * Teto de custo de uma revisão.
 *
 * O teto é dividido antes de gastar. A preparação já entra como gasta; a
 * verificação e a revisão entre grupos têm verba separada; cada brief recebe a sua
 * parte do resto. Toda sessão roda com uma verba máxima e a sobra volta para o
 * saldo, de onde saem a retomada dos grupos interrompidos e as etapas extras.
 */

import type { MakiProcessRunner } from "./maki-runner";

/** Teto máximo por revisão, em dólares, para qualquer tamanho de PR. */
export const DEFAULT_MAX_COST_USD = 0.6;

/** O teto cresce com a PR: parte fixa + valor por linha alterada, até o máximo. */
const LIMIT_BASE_USD = 0.25;
const LIMIT_PER_LINE_USD = 0.0002;

/** Abaixo disto uma sessão não lê o próprio prompt e ainda responde. */
export const MIN_SESSION_USD = 0.006;

/** Verba de uma sessão que não pediu valor. */
const SESSION_USD = 0.03;

/**
 * Folga máxima sobre a estimativa de um brief quando há saldo. Com 1,5, sessões eram
 * interrompidas em poucos turnos enquanto metade do teto da revisão sobrava.
 */
const MAX_SLACK = 3;

/**
 * Parte do teto separada para a verificação. É pequena de propósito: achado que o revisor não
 * teve verba para encontrar ninguém verifica, e a sobra da busca também vai para ela.
 */
const VERIFY_SHARE = 0.18;

export const VERIFY_BUDGET = "verificação";

/** Teto da revisão conforme o tamanho da PR (`0` = sem teto). */
export function costLimitFor(
	changedLines: number | undefined,
	maxUsd: number = DEFAULT_MAX_COST_USD,
): number {
	if (maxUsd <= 0) return 0;
	if (changedLines === undefined) return maxUsd;
	const limit = LIMIT_BASE_USD + LIMIT_PER_LINE_USD * changedLines;
	return Number(Math.min(maxUsd, limit).toFixed(4));
}

/** Quanto a leitura de um brief costuma custar (medido em revisões reais). */
export function estimateBriefUsd(input: {
	flow: boolean;
	files: number;
	briefChars: number;
	/** Lentes do brief: cada uma pede seguir chamadores e caminhos parecidos. */
	lenses?: number;
}): number {
	const prompt = (input.briefChars / 4) * 0.000_000_15;
	return input.flow
		? 0.02 + prompt + 0.0014 * Math.min(input.files, 25)
		: 0.005 + prompt + 0.0009 * input.files + 0.003 * (input.lenses ?? 0);
}

/** Registro gravado no `hunt-report.json`. */
export type CostCapReport = {
	/** Ausente quando o teto está desligado. */
	limitUsd?: number;
	/** Preparação + busca + verificação. */
	spentUsd: number;
	/** Ausente quando o preço do modelo da preparação é desconhecido. */
	preparationUsd?: number;
	searchUsd: number;
	verificationUsd: number;
	/** Etapas que não rodaram (ou não terminaram) por causa do teto. */
	skipped: string[];
};

type Waiter = {
	stage: string;
	key: string;
	wantUsd: number;
	priority: number;
	resolve: (granted: boolean) => void;
};

export class CostCap {
	private readonly limit: number;
	private readonly preparation: number | undefined;
	private readonly spent = { search: 0, verification: 0 };
	private phase: keyof CostCap["spent"] = "search";
	/** Verba das sessões em andamento. */
	private held = 0;
	/** Verba prometida a quem ainda não começou. */
	private readonly reserved = new Map<string, number>();
	/** Reservas que só são usadas no fim: ninguém espera por elas. */
	private readonly aside = new Set<string>();
	private waiting: Waiter[] = [];
	private readonly skipped = new Set<string>();

	/** `0` (ou negativo) desliga o teto. */
	constructor(limitUsd: number, spent: { preparationUsd?: number } = {}) {
		this.limit = limitUsd > 0 ? limitUsd : Number.POSITIVE_INFINITY;
		this.preparation = spent.preparationUsd;
	}

	/** Runner que dá uma verba a cada sessão e soma o que ela gastou. */
	meter(runner: MakiProcessRunner): MakiProcessRunner {
		return {
			run: async (request) => {
				const phase = this.phase;
				const grant = this.take(request.costKey, request.maxCostUsd);
				try {
					const result = await runner.run(
						grant === undefined ? request : { ...request, maxCostUsd: grant },
					);
					this.spent[phase] += result.metrics.costUsd ?? 0;
					return result;
				} finally {
					this.held -= grant ?? 0;
					this.drain();
				}
			},
		};
	}

	/** Separa a verba da verificação antes de a busca começar. */
	reserveVerification(): void {
		this.setAside(VERIFY_BUDGET, this.limit * VERIFY_SHARE);
	}

	/** A busca terminou: a verificação usa a verba dela e o que sobrou. */
	startVerification(): void {
		this.reserved.delete(VERIFY_BUDGET);
		this.phase = "verification";
	}

	/** Separa uma verba que nenhuma outra etapa pode gastar. */
	setAside(key: string, usd: number): void {
		if (!Number.isFinite(this.limit)) return;
		this.reserved.set(key, usd);
		this.aside.add(key);
	}

	/** Divide o saldo entre os briefs, na proporção do que cada um costuma custar. */
	allocate(estimates: ReadonlyMap<string, number>): void {
		if (!Number.isFinite(this.limit)) return;
		const total = [...estimates.values()].reduce((sum, usd) => sum + usd, 0);
		if (total <= 0) return;
		const factor = Math.min(MAX_SLACK, Math.max(0, this.open()) / total);
		for (const [key, usd] of estimates) this.reserved.set(key, usd * factor);
	}

	/** Saldo que ninguém reservou nem está gastando. */
	open(): number {
		let free =
			this.limit -
			(this.preparation ?? 0) -
			this.spent.search -
			this.spent.verification -
			this.held;
		for (const usd of this.reserved.values()) free -= usd;
		return free;
	}

	/**
	 * Pede verba para uma etapa extra. Sem saldo, espera as sessões em andamento
	 * devolverem o que sobrou; `false` quando não há mais de onde vir. Quem recebe
	 * `true` precisa rodar uma sessão com a mesma `key`.
	 */
	acquire(request: {
		stage: string;
		key: string;
		wantUsd: number;
		/** Menor = atendido antes. */
		priority?: number;
	}): Promise<boolean> {
		if (!Number.isFinite(this.limit)) return Promise.resolve(true);
		const own = this.reserved.get(request.key) ?? 0;
		// Quem já tem verba reservada só a perde se o teto inteiro estourou.
		if (own > 0 && this.open() + own >= MIN_SESSION_USD) {
			return Promise.resolve(true);
		}
		return new Promise((resolve) => {
			this.waiting.push({
				...request,
				priority: request.priority ?? 1,
				resolve,
			});
			this.waiting.sort((a, b) => a.priority - b.priority);
			this.drain();
		});
	}

	/** `true` quando cabe mais uma sessão; senão registra o corte. */
	allows(stage: string): boolean {
		if (this.open() >= MIN_SESSION_USD) return true;
		this.skipped.add(stage);
		return false;
	}

	/** Verba de cada uma das próximas `sessions`, usando só `share` do saldo. */
	slice(sessions: number, share = 1): number | undefined {
		if (!Number.isFinite(this.limit)) return undefined;
		return Math.max(MIN_SESSION_USD, (this.open() * share) / Math.max(1, sessions));
	}

	report(): CostCapReport {
		const usd = (value: number): number => Number(value.toFixed(6));
		const { search, verification } = this.spent;
		return {
			...(Number.isFinite(this.limit) ? { limitUsd: this.limit } : {}),
			spentUsd: usd((this.preparation ?? 0) + search + verification),
			...(this.preparation === undefined
				? {}
				: { preparationUsd: usd(this.preparation) }),
			searchUsd: usd(search),
			verificationUsd: usd(verification),
			skipped: [...this.skipped],
		};
	}

	/** Verba de uma sessão que vai começar. */
	private take(key: string | undefined, wantUsd?: number): number | undefined {
		if (!Number.isFinite(this.limit)) return undefined;
		const own = key === undefined ? undefined : this.reserved.get(key);
		if (key !== undefined) this.reserved.delete(key);
		const grant = Math.max(
			MIN_SESSION_USD,
			own ?? Math.min(wantUsd ?? SESSION_USD, this.open()),
		);
		this.held += grant;
		return grant;
	}

	private drain(): void {
		const pending: Waiter[] = [];
		for (const waiter of this.waiting) {
			const free = this.open();
			if (free < MIN_SESSION_USD) {
				pending.push(waiter);
				continue;
			}
			this.reserved.set(waiter.key, Math.min(waiter.wantUsd, free));
			waiter.resolve(true);
		}
		this.waiting = pending;
		const coming =
			this.held > MIN_SESSION_USD / 1000 ||
			[...this.reserved.keys()].some((key) => !this.aside.has(key));
		if (coming) return;
		for (const waiter of pending) {
			this.skipped.add(waiter.stage);
			waiter.resolve(false);
		}
		this.waiting = [];
	}
}

type ReportShape = {
	costCap?: Partial<CostCapReport>;
	watchdogs?: { continuation?: { pending?: number } }[];
} | null;

/**
 * Custo da revisão em uma linha. Quando quem revisou foi um agente, só a preparação
 * passa pelo houndsman: o gasto do agente fica declarado como não medido.
 */
export function costSummary(
	huntReport: unknown,
	preparationUsd: number | undefined,
): string {
	const usd = (value: number): string => `US$ ${value.toFixed(3)}`;
	const cap = (huntReport as ReportShape)?.costCap;
	const preparation = cap?.preparationUsd ?? preparationUsd;
	const prepared = `preparação ${preparation === undefined ? "sem preço conhecido" : usd(preparation)}`;
	if (!cap) return `${prepared}; revisão feita por agente, custo não medido`;
	return (
		`${usd(cap.spentUsd ?? 0)} (${prepared}, busca ${usd(cap.searchUsd ?? 0)}, ` +
		`verificação ${usd(cap.verificationUsd ?? 0)})`
	);
}

/** Aviso do resumo; `null` quando nada foi cortado. */
export function costCapNote(huntReport: unknown): string | null {
	const report = huntReport as ReportShape;
	const cap = report?.costCap;
	const unread = (report?.watchdogs ?? []).reduce(
		(sum, item) => sum + (item.continuation?.pending ?? 0),
		0,
	);
	const parts: string[] = [];
	if (cap && Array.isArray(cap.skipped) && cap.skipped.length > 0) {
		parts.push(
			`Teto de custo atingido ($${(cap.limitUsd ?? 0).toFixed(2)}). ` +
				`Não rodou por completo: ${cap.skipped.join(", ")}.`,
		);
	}
	if (unread > 0) {
		parts.push(
			`${unread} arquivo(s) ficaram sem leitura completa mesmo depois da retomada.`,
		);
	}
	if (parts.length === 0) return null;
	return `${parts.join(" ")} Para ir até o fim, use \`--max-cost <usd>\`.`;
}
