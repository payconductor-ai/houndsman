/**
 * Opções de uma run (flags do CLI já resolvidas).
 *
 * Fica fora do `orchestrator` para as pipelines importarem o tipo sem ciclo.
 */

export type ReviewOptions = {
	base: string;
	head: string;
	branch?: string;
	/**
	 * Rótulo da variante A/B. Cada variante vira uma run própria
	 * (`repoKey`, `branch`, `variant`) — permite comparar sem apagar a anterior.
	 */
	variant?: string;
	finalize: boolean;
	failOnBlocking: boolean;
	clean: boolean;
	noJev: boolean;
	/** Desativa a análise estrutural (AST) nesta run. */
	noAst: boolean;
	/** Força review completo (ignora o modo incremental). */
	full: boolean;
	/**
	 * Permite re-executar uma variante já finalizada (aceita substituir o
	 * resultado anterior). Sem isso, `--full` numa run concluída é recusado.
	 */
	force: boolean;
	/** Desativa as features de IA do fluxo normal. */
	noAi: boolean;
	/** Desativa só o enriquecimento de briefs por IA (mantém o resumo de intenção). */
	noAiBriefs: boolean;
	/** Ignora o intent congelado do commit e reconstrói o modelo de intenção. */
	refreshIntent: boolean;
	/** Ignora os planos de brief em cache e regenera via IA. */
	refreshAiPlans: boolean;
	/** PR de origem (resolvida via `--pr`). */
	pr?: number;
	/** Worktree informado via flag (`--worktree`). */
	worktree?: string;
	/** Worktree resolvido (absoluto; ausente = clone principal). */
	worktreePath?: string;
};

/** Valores default das opções (o CLI sobrepõe com as flags). */
export function defaultOptions(): ReviewOptions {
	return {
		base: "main",
		head: "HEAD",
		finalize: false,
		failOnBlocking: false,
		clean: false,
		noJev: false,
		noAst: false,
		full: false,
		force: false,
		noAi: false,
		noAiBriefs: false,
		refreshIntent: false,
		refreshAiPlans: false,
	};
}
