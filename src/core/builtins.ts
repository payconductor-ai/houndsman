/**
 * Watchdogs embutidos do motor.
 *
 * Diferente dos watchdogs do consumidor, estes existem por padrão e não podem
 * ser desligados: são parte do fluxo de revisão. As perguntas de fluxo ficam nos
 * domínios, pelas lentes (`lenses/`); o `general` cuida do que sobra entre eles.
 */

import { defineWatchdog, type WatchdogDefinition } from "./types";

/** Id reservado do revisor de lógica/domínio. */
export const GENERAL_WATCHDOG_ID = "general";

/**
 * Revisor de fronteiras: ligações entre domínios, arquivos sem dono e lentes sem vaga.
 * Não roda quando nada disso existe na PR.
 *
 * As regras são o **piso**; findings fora delas usam `Lógica:`/`Domínio:`
 * (`allowEmergentFindings`). Severidade `blocking` só é aceita com cenário +
 * evidência (normalizado no `report-builder`).
 */
export const generalWatchdog: WatchdogDefinition = defineWatchdog({
	id: GENERAL_WATCHDOG_ID,
	name: "Fronteiras entre domínios",
	description:
		"Confere o que nenhum watchdog de domínio vê sozinho: a passagem de um domínio para outro, os arquivos sem dono e as lentes sem vaga.",
	scope: "Só os arquivos listados neste brief; o resto da PR já tem revisor de domínio",
	classify: [],
	fallback: false,
	allowEmergentFindings: true,
	// Deletados não têm conteúdo para ler: entram como breaking change no brief.
	breakingChange: true,
	reviewFocus: [
		"Comece pelas *Ligações entre domínios*: o que um lado passou a exigir, devolver ou gravar é o que o outro espera?",
		"Depois responda às lentes e revise os arquivos sem dono.",
		"Não repita a revisão interna de um domínio: achado que cabe inteiro em um deles é de outro revisor.",
		"Só reporte falha com gatilho concreto, comportamento observado e regra violada.",
	],
	rules: [
		{
			severity: "attention",
			text: "Promover: todo fluxo alterado tem caminho completo (criação, renovação, cancelamento) e o caminho de erro chega a um estado tratado.",
		},
		{
			severity: "attention",
			text: "Promover: toda capacidade declarada (feature, método, evento, webhook) existe e é honrada em todos os lados do contrato.",
		},
		{
			severity: "attention",
			text: "Promover: a credencial, conta e contexto de execução são os mesmos em toda a cadeia alterada (autenticação, token, split, subconta).",
		},
		{
			severity: "attention",
			text: "Promover: transições de estado e efeitos colaterais do domínio são explícitos, ordenados e idempotentes.",
		},
		{
			severity: "suggestion",
			text: "Promover: o identificador persistido corresponde à entidade que o contrato espera (cobrança, autorização, pedido, assinatura).",
		},
	],
	contextFiles: [],
});

/** Watchdogs embutidos, por id. */
export const BUILTIN_WATCHDOGS: Readonly<Record<string, WatchdogDefinition>> = {
	[GENERAL_WATCHDOG_ID]: generalWatchdog,
};

/** Definição embutida de um id (ou null). */
export function builtinWatchdog(id: string): WatchdogDefinition | null {
	return BUILTIN_WATCHDOGS[id] ?? null;
}

/**
 * Mescla a definição do consumidor com o piso embutido do `general`.
 *
 * O consumidor soma regras, lembretes e docs. O papel é do motor: uma descrição antiga
 * de "revisar a PR inteira" traria de volta a revisão repetida dos domínios.
 */
export function mergeGeneralWatchdog(
	configured: WatchdogDefinition | undefined,
): WatchdogDefinition {
	if (!configured || configured.id !== GENERAL_WATCHDOG_ID) return generalWatchdog;
	const rules = [...configured.rules];
	for (const rule of generalWatchdog.rules) {
		if (!rules.some((item) => item.text === rule.text)) rules.push(rule);
	}
	return {
		...generalWatchdog,
		reviewFocus: [
			...(configured.reviewFocus ?? []),
			...(generalWatchdog.reviewFocus ?? []),
		],
		exclude: configured.exclude,
		contextFiles: configured.contextFiles,
		rules,
		allowEmergentFindings: true,
		fallback: false,
	};
}
