/**
 * Vocabulário compartilhado de vereditos e motivos de descarte (sem dependências).
 *
 * O verificador e a triagem humana usam as mesmas categorias: é o que permite
 * comparar no dashboard o que o motor retirou com o que as pessoas descartaram.
 */

/** Veredito do verificador sobre um achado. */
export const VERDICTS = [
	"confirmado",
	"refutado",
	"sem-impacto",
	"planejado",
	"pre-existente",
	"intencional",
	"incerto",
] as const;
export type Verdict = (typeof VERDICTS)[number];

/**
 * Vereditos que retiram o achado da triagem (sempre com prova conferida).
 *
 * `pre-existente` fica de fora: "já era assim" descreve a base, não absolve a PR, e nas
 * medições um em cada quatro desses achados tinha sido aceito por quem revisou.
 */
export const REMOVAL_VERDICTS: ReadonlySet<Verdict> = new Set<Verdict>([
	"refutado",
	"sem-impacto",
	"planejado",
	"intencional",
]);

/** Motivo estruturado de um achado ignorado na triagem. */
export const DISCARD_REASONS = [
	"refutado",
	"sem-impacto",
	"planejado",
	"pre-existente",
	"intencional",
	"duplicado",
	"outro",
] as const;
export type DiscardReason = (typeof DISCARD_REASONS)[number];

/** `true` quando o valor é um veredito conhecido. */
export function isVerdict(value: unknown): value is Verdict {
	return typeof value === "string" && (VERDICTS as readonly string[]).includes(value);
}

/** `true` quando o valor é um motivo de descarte conhecido. */
export function isDiscardReason(value: unknown): value is DiscardReason {
	return (
		typeof value === "string" &&
		(DISCARD_REASONS as readonly string[]).includes(value)
	);
}

/** Resultado da verificação gravado no achado que permaneceu na triagem. */
export type FindingVerification = {
	verdict: Verdict;
	/** Por que o verificador chegou ao veredito. */
	reason?: string;
	/** Localizações conferidas (`arquivo:linha`). */
	proof?: string[];
	/** Uma sessão manteve e a outra retirou: fica fora da triagem principal. */
	disputed?: boolean;
	/** Nenhuma sessão respondeu: não é uma dúvida, falta verificar. */
	unanswered?: boolean;
	/** O autor já declara este problema como limite (`arquivo:linha` do documento). */
	declaredLimit?: string;
};

/**
 * `true` quando o verificador analisou e a decisão é de quem revisa: as sessões
 * discordaram, nenhuma fechou o caso ou o defeito já existia. Achado que ficou sem
 * análise não entra aqui.
 */
export function isInconclusive(
	verification:
		| Pick<FindingVerification, "verdict" | "disputed" | "unanswered">
		| undefined,
): boolean {
	return (
		verification?.disputed === true ||
		verification?.verdict === "pre-existente" ||
		(verification?.verdict === "incerto" && !verification.unanswered)
	);
}

/** `true` quando o achado espera na lista "A conferir" (ninguém decidiu ainda). */
export function isUnproven(finding: {
	verification?: FindingVerification;
	decision?: string;
}): boolean {
	return (
		isInconclusive(finding.verification) &&
		(finding.decision ?? "pending") === "pending"
	);
}
