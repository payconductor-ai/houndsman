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

/** Vereditos que retiram o achado da triagem (sempre com prova conferida). */
export const REMOVAL_VERDICTS: ReadonlySet<Verdict> = new Set<Verdict>([
	"refutado",
	"sem-impacto",
	"planejado",
	"pre-existente",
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
	/** O autor já declara este problema como limite (`arquivo:linha` do documento). */
	declaredLimit?: string;
};

/** `true` quando o achado espera na lista "Sem acordo" (ninguém decidiu ainda). */
export function isDisputed(finding: {
	verification?: FindingVerification;
	decision?: string;
}): boolean {
	return (
		finding.verification?.disputed === true &&
		(finding.decision ?? "pending") === "pending"
	);
}
