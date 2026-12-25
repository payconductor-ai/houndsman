/**
 * Adjudicação determinística — escopo do diff + existência da linha/evidência.
 *
 * Congela a regra que separa achado de ruído no `--finalize`: linha fora das
 * faixas alteradas, linha além do fim do arquivo e evidência que não está no
 * conteúdo são descartados; arquivo ilegível e escopo ausente são fail-open.
 */

import { describe, expect, test } from "bun:test";
import {
	type AdjudicationOptions,
	adjudicateReports,
	adjudicationCoercions,
	adjudicationMessage,
	evidenceCorroborated,
	evidenceWarningMessage,
	propagationMessage,
	speculativeActions,
	speculativeMessage,
} from "../core/adjudication";
import type { ChangedScope } from "../core/changed-scope";
import type { Finding, WatchdogReport } from "../core/report-builder";

const SCOPE: ChangedScope = {
	"src/a.ts": {
		ranges: [{ start: 10, end: 12 }],
		symbols: [],
		source: "hunks",
	},
};

/** Conteúdo com 12 linhas (1-based) para os testes de linha/evidência. */
const CONTENT = Array.from({ length: 12 }, (_, index) => `linha ${index + 1}`).join("\n");

function finding(overrides: Partial<Finding> = {}): Finding {
	return {
		rule: "Evitar: retorno cru",
		severity: "attention",
		file: "src/a.ts",
		message: "mensagem",
		action: "corrigir",
		...overrides,
	};
}

function report(findings: Finding[], watchdogId = "api"): WatchdogReport {
	return { watchdogId, reviewedFiles: [], skipped: [], findings };
}

function options(overrides: Partial<AdjudicationOptions> = {}): AdjudicationOptions {
	return {
		scope: SCOPE,
		readFile: (file) => (file === "src/a.ts" ? CONTENT : null),
		...overrides,
	};
}

describe("adjudicateReports — sanidade do finding", () => {
	test("descarta veredito positivo publicado como finding", () => {
		const result = adjudicateReports(
			[
				report([
					finding({
						line: 11,
						message: "Regra verificada como ok — não há violação aqui.",
					}),
				]),
			],
			options(),
		);
		expect(result.reports[0]?.findings).toEqual([]);
		expect(result.rejected[0]?.reason).toBe("veredito-positivo");
	});

	test("descarta ausência sem evidência e mantém com prova", () => {
		const semProva = finding({
			line: 11,
			message: "Não existe script de backfill para charges Scheduled.",
		});
		const comProva = finding({
			line: 11,
			message: "Não existe script de backfill para charges Scheduled.",
			evidence: "linha 11",
		});
		const result = adjudicateReports([report([semProva, comProva])], options());
		expect(result.rejected.map((item) => item.reason)).toEqual([
			"ausencia-sem-prova",
		]);
		expect(result.reports[0]?.findings).toEqual([comProva]);
	});

	test("descarta 'filtro nunca casa' sem evidência do valor gravado", () => {
		const result = adjudicateReports(
			[
				report([
					finding({
						line: 11,
						message:
							"O filtro em orders nunca casa porque o pedido não fica Scheduled.",
					}),
				]),
			],
			options(),
		);
		expect(result.rejected[0]?.reason).toBe("filtro-sem-prova");
	});

	test("'o valor nunca é gravado' exige o caminho de escrita, não o default", () => {
		const content = [
			"linha 1",
			"linha 2",
			"linha 3",
			"linha 4",
			"linha 5",
			"linha 6",
			"linha 7",
			"linha 8",
			"linha 9",
			"linha 10",
			"insert into orders (status) values ('Scheduled');",
			"linha 12",
		].join("\n");
		const claim =
			"orders nunca recebe ChargeStatus.Scheduled — o default do schema é Pending.";
		const semProva = finding({ line: 11, message: claim });
		const soDefault = finding({ line: 11, message: claim, evidence: "linha 11" });
		const comProva = finding({
			line: 11,
			message: claim,
			evidence: "insert into orders",
		});
		const result = adjudicateReports([report([semProva, soDefault, comProva])], {
			...options(),
			readFile: () => content,
		});
		expect(result.rejected.map((item) => item.reason)).toEqual([
			"ausencia-sem-prova",
			"ausencia-sem-prova",
		]);
		expect(result.reports[0]?.findings).toEqual([comProva]);
	});

	test("'array vazio deriva X' exige o trecho da ordem das regras", () => {
		const claim =
			"Com array vazio, every() retorna true e a order sem charges vira Scheduled.";
		const semProva = finding({ line: 11, message: claim });
		const comProva = finding({ line: 11, message: claim, evidence: "linha 11" });
		const result = adjudicateReports([report([semProva, comProva])], options());
		expect(result.rejected.map((item) => item.reason)).toEqual([
			"premissa-sem-prova",
		]);
		expect(result.reports[0]?.findings).toEqual([comProva]);
	});
});

describe("adjudicateReports — fatos do projeto e ausência estrutural", () => {
	const generatedFacts = [
		"Migrations são geradas automaticamente no CI; não existem arquivos de migration versionados.",
	];
	const absence = finding({
		line: 11,
		message: "Falta arquivo de migration para o novo valor do enum.",
		evidence: "linha 11",
	});

	test("descarta ausência estrutural que contraria fato de geração externa", () => {
		const result = adjudicateReports(
			[report([absence])],
			options({ factsFor: () => generatedFacts }),
		);
		expect(result.rejected).toEqual([
			expect.objectContaining({ reason: "ausencia-contraria-fato" }),
		]);
		expect(result.rejected[0]?.detail).toContain("Migrations são geradas");
		expect(result.reports[0]?.findings).toEqual([]);
	});

	test("mantém quando o achado cita a convenção/fato explicitamente", () => {
		const kept = finding({
			line: 11,
			message: "Falta arquivo de migration gerada no CI para o novo valor do enum.",
			evidence: "linha 11",
		});
		const result = adjudicateReports(
			[report([kept])],
			options({ factsFor: () => generatedFacts }),
		);
		expect(result.rejected).toEqual([]);
		expect(result.reports[0]?.findings).toEqual([kept]);
	});

	test("fato sem geração externa não bloqueia ausência real", () => {
		const result = adjudicateReports(
			[report([absence])],
			options({
				factsFor: () => ["As migrations são versionadas no repositório."],
			}),
		);
		expect(result.rejected).toEqual([]);
		expect(result.reports[0]?.findings).toEqual([absence]);
	});

	test("fatos são por watchdog e não vazam para outro domínio", () => {
		const result = adjudicateReports(
			[report([absence], "outro")],
			options({ factsFor: (id) => (id === "api" ? generatedFacts : []) }),
		);
		expect(result.rejected).toEqual([]);
		expect(result.reports[0]?.findings).toEqual([absence]);
	});

	test("sem fatos, ausência com evidência continua passando", () => {
		const result = adjudicateReports([report([absence])], options());
		expect(result.rejected).toEqual([]);
	});

	test("mensagem de adjudicação rotula o novo motivo", () => {
		const result = adjudicateReports(
			[report([absence])],
			options({ factsFor: () => generatedFacts }),
		);
		expect(adjudicationMessage(result)).toContain(
			"1 de ausência contrária a fato do projeto",
		);
	});
});

describe("adjudicateReports — escopo", () => {
	test("linha fora das faixas alteradas é descartada", () => {
		const result = adjudicateReports([report([finding({ line: 2 })])], options());

		expect(result.reports[0]?.findings).toEqual([]);
		expect(result.rejected).toEqual([
			{
				watchdogId: "api",
				file: "src/a.ts",
				rule: "Evitar: retorno cru",
				line: 2,
				reason: "fora-do-escopo",
				detail: "linha fora das faixas alteradas",
			},
		]);
	});

	test("linha dentro das faixas é mantida", () => {
		const kept = finding({ line: 11 });

		const result = adjudicateReports([report([kept])], options());

		expect(result.rejected).toEqual([]);
		expect(result.reports[0]?.findings).toEqual([kept]);
	});

	test("arquivo fora do diff é descartado (com e sem linha)", () => {
		const result = adjudicateReports(
			[
				report([
					finding({ file: "src/b.ts", line: 1 }),
					finding({ file: "src/b.ts", rule: "sem linha" }),
				]),
			],
			options(),
		);

		expect(result.reports[0]?.findings).toEqual([]);
		expect(result.rejected.map((item) => item.reason)).toEqual([
			"fora-do-escopo",
			"fora-do-escopo",
		]);
		expect(result.rejected.map((item) => item.detail)).toEqual([
			"arquivo fora do diff",
			"arquivo fora do diff",
		]);
	});

	test("arquivo deletado é isento do gate de escopo", () => {
		const kept = finding({ file: "src/old.ts", line: 40 });

		const result = adjudicateReports(
			[report([kept])],
			options({ deleted: ["src/old.ts"] }),
		);

		expect(result.rejected).toEqual([]);
		expect(result.reports[0]?.findings).toEqual([kept]);
	});

	test("achado de arquivo (sem linha) sobrevive a faixas vazias", () => {
		const kept = finding({ file: "src/renamed.ts" });

		const result = adjudicateReports(
			[report([kept])],
			options({
				scope: {
					"src/renamed.ts": { ranges: [], symbols: [], source: "hunks" },
				},
			}),
		);

		expect(result.rejected).toEqual([]);
		expect(result.reports[0]?.findings).toEqual([kept]);
	});

	test("faixas vazias (renomeado/binário) descartam achado com linha", () => {
		const result = adjudicateReports(
			[report([finding({ file: "src/renamed.ts", line: 3 })])],
			options({
				scope: {
					"src/renamed.ts": { ranges: [], symbols: [], source: "hunks" },
				},
			}),
		);

		expect(result.rejected[0]?.reason).toBe("fora-do-escopo");
	});
});

describe("adjudicateReports — evidência e linha", () => {
	test("linha além do fim do arquivo é descartada", () => {
		const result = adjudicateReports(
			[report([finding({ line: 99, evidence: "linha 99" })])],
			options(),
		);

		expect(result.rejected).toEqual([
			{
				watchdogId: "api",
				file: "src/a.ts",
				rule: "Evitar: retorno cru",
				line: 99,
				reason: "linha-inexistente",
				detail: "linha 99 além do fim do arquivo (12 linha(s))",
			},
		]);
	});

	test("evidência não localizada marca o achado em vez de descartá-lo", () => {
		const kept = finding({ line: 11, evidence: "const valor = await buscar()" });
		const result = adjudicateReports([report([kept])], options());

		expect(result.rejected).toEqual([]);
		expect(result.unverified).toEqual([
			{
				watchdogId: "api",
				file: "src/a.ts",
				rule: "Evitar: retorno cru",
				line: 11,
				reason: "evidencia-nao-confirmada",
				detail: "trecho citado não localizado em src/a.ts",
			},
		]);
		expect(result.reports[0]?.findings[0]?.evidenceUnverified).toBe(true);
	});

	test("evidência presente mantém o achado, mesmo com espaços diferentes", () => {
		const kept = finding({ line: 11, evidence: "  linha    11 " });

		const result = adjudicateReports([report([kept])], options());

		expect(result.rejected).toEqual([]);
		expect(result.unverified).toEqual([]);
		expect(result.reports[0]?.findings).toEqual([kept]);
	});

	test("evidência citada de forma aproximada ainda corrobora", () => {
		// Modelo cita duas linhas e só uma existe no arquivo (a outra foi reescrita).
		const kept = finding({ line: 11, evidence: "linha 11\nconst extra = 1" });

		const result = adjudicateReports([report([kept])], options());

		expect(result.unverified).toEqual([]);
		expect(result.reports[0]?.findings).toEqual([kept]);
	});

	test("evidência curta não é checada", () => {
		const kept = finding({ line: 11, evidence: "xx" });

		const result = adjudicateReports([report([kept])], options());

		expect(result.rejected).toEqual([]);
	});

	test("arquivo ilegível é fail-open", () => {
		const kept = finding({ line: 11, evidence: "nada a ver com o conteúdo" });

		const result = adjudicateReports(
			[report([kept])],
			options({ readFile: () => null }),
		);

		expect(result.rejected).toEqual([]);
		expect(result.unverified).toEqual([]);
		expect(result.reports[0]?.findings).toEqual([kept]);
	});

	test("leitor que lança é tratado como ilegível", () => {
		const kept = finding({ line: 11, evidence: "nada a ver com o conteúdo" });

		const result = adjudicateReports(
			[report([kept])],
			options({
				readFile: () => {
					throw new Error("EACCES");
				},
			}),
		);

		expect(result.rejected).toEqual([]);
		expect(result.unverified).toEqual([]);
	});

	test("evidência não confirmada não isenta o achado do escopo", () => {
		const result = adjudicateReports(
			[report([finding({ line: 2, evidence: "const valor = await buscar()" })])],
			options(),
		);

		expect(result.rejected[0]?.reason).toBe("fora-do-escopo");
	});
});

describe("adjudicateReports — gates", () => {
	test("checkScope: false mantém achado fora das faixas", () => {
		const kept = finding({ line: 2 });

		const result = adjudicateReports(
			[report([kept])],
			options({ checkScope: false }),
		);

		expect(result.rejected).toEqual([]);
		expect(result.reports[0]?.findings).toEqual([kept]);
	});

	test("checkEvidence: false mantém evidência que não existe no arquivo", () => {
		const kept = finding({ line: 11, evidence: "const valor = await buscar()" });

		const result = adjudicateReports(
			[report([kept])],
			options({ checkEvidence: false }),
		);

		expect(result.rejected).toEqual([]);
	});
});

describe("adjudicateReports — invariantes", () => {
	test("não muta relatórios nem findings de entrada", () => {
		const discarded = finding({ line: 2 });
		const kept = finding({ line: 11 });
		const input = report([discarded, kept]);

		const result = adjudicateReports([input], options());

		expect(input.findings).toEqual([discarded, kept]);
		expect(result.reports[0]?.findings).toEqual([kept]);
		expect(result.reports[0]).not.toBe(input);
	});

	test("relatório sem findings permanece no array", () => {
		const result = adjudicateReports(
			[report([finding({ line: 2 })]), report([], "logic")],
			options(),
		);

		expect(result.reports.map((item) => item.watchdogId)).toEqual(["api", "logic"]);
		expect(result.reports[0]?.findings).toEqual([]);
	});

	test("preserva a ordem dos relatórios e dos achados mantidos", () => {
		const first = finding({ line: 10, rule: "primeiro" });
		const second = finding({ line: 12, rule: "segundo" });

		const result = adjudicateReports(
			[report([finding({ line: 1 }), first, second]), report([first], "logic")],
			options(),
		);

		expect(result.reports[0]?.findings).toEqual([first, second]);
		expect(result.rejected.map((item) => item.line)).toEqual([1]);
	});
});

describe("evidenceCorroborated", () => {
	const content = "if (charges.every(isScheduled)) {\n\treturn Scheduled;\n}";

	test("trecho literal corrobora", () => {
		expect(evidenceCorroborated(content, "charges.every(isScheduled)")).toBe(true);
	});

	test("linha citada isolada corrobora", () => {
		expect(evidenceCorroborated(content, "return Scheduled;")).toBe(true);
	});

	test("citações por arquivo e linhas de diff corroboram, nome solto não", () => {
		expect(
			evidenceCorroborated(
				content,
				"schema.ts: `+ outraCoisa(inexistente)`; a.ts:1: `+ if (charges.every(isScheduled)) {`",
			),
		).toBe(true);
		expect(
			evidenceCorroborated(content, "`inventadoNoTexto(x, y)` em `isScheduled`"),
		).toBe(false);
	});

	test("identificador inventado não corrobora", () => {
		expect(evidenceCorroborated(content, "charges.some(isCanceled)")).toBe(false);
	});
});

describe("adjudicateReports — propagação", () => {
	const SCOPE_WITHOUT_CONSUMER: ChangedScope = {
		"src/a.ts": { ranges: [{ start: 10, end: 12 }], symbols: [], source: "hunks" },
	};
	const consumerContent = Array.from(
		{ length: 12 },
		(_, index) => `linha ${index + 1}`,
	).join("\n");
	const readConsumer = (file: string) =>
		file === "src/consumer.ts" ? consumerContent : CONTENT;

	test("arquivo fora do diff com evidência corroborada é mantido (consumidor)", () => {
		const kept = finding({
			file: "src/consumer.ts",
			line: 11,
			basis: "rule",
			evidence: "linha 11",
		});
		const result = adjudicateReports([report([kept])], {
			scope: SCOPE_WITHOUT_CONSUMER,
			readFile: readConsumer,
		});

		expect(result.rejected).toEqual([]);
		expect(result.propagations).toEqual([
			{ watchdogId: "api", file: "src/consumer.ts", line: 11, rule: kept.rule },
		]);
		expect(propagationMessage(result.propagations)).toContain("fora do diff");
	});

	test("arquivo fora do diff sem evidência continua descartado", () => {
		const result = adjudicateReports(
			[report([finding({ file: "src/consumer.ts", line: 11, basis: "rule" })])],
			{ scope: SCOPE_WITHOUT_CONSUMER, readFile: readConsumer },
		);

		expect(result.rejected.map((item) => item.reason)).toEqual(["fora-do-escopo"]);
		expect(result.propagations).toEqual([]);
	});
});

describe("adjudicateReports — anti-achado e inconclusivo", () => {
	test("veredito sem defeito apontado é descartado (texto real do cli10)", () => {
		const veredito = finding({
			line: 11,
			severity: "nit",
			message:
				"O filtro ne(charges.status, ChargeStatus.Scheduled) usa constante tipada do enum em coluna enum/pg e é aplicado no banco (where + groupBy), dado do tipo correto; a exclusão não muda a forma da agregação.",
			action: "Nada a corrigir.",
		});

		const result = adjudicateReports([report([veredito])], options());

		expect(result.rejected).toEqual([
			{
				watchdogId: "api",
				file: "src/a.ts",
				rule: veredito.rule,
				line: 11,
				reason: "veredito-positivo",
				detail: "texto afirma que o código está correto e não aponta defeito",
			},
		]);
	});

	test("descarta o que declara não ter impacto, sem levar impacto real junto", () => {
		const reasonOf = (over: Partial<Finding>) =>
			adjudicateReports([report([finding({ line: 11, ...over })])], {
				...options(),
				isConfirmed: () => true,
			}).rejected[0]?.reason;
		expect(reasonOf({ impact: "Sem impacto funcional." })).toBe(
			"sem-impacto-declarado",
		);
		expect(reasonOf({ action: "Nenhuma ação obrigatória." })).toBe(
			"sem-impacto-declarado",
		);
		expect(reasonOf({ impact: "Erro 500. Sem perda de dados." })).toBeUndefined();
		expect(
			reasonOf({ impact: "Sem impacto hoje; falha com dois envios." }),
		).toBeUndefined();
	});

	test("evidência de linha removida é conferida na base", () => {
		const removed = finding({
			line: 11,
			evidence: "const antiga = calcular(total);",
		});
		const run = (readBase?: () => string) =>
			adjudicateReports([report([removed])], { ...options(), readBase }).unverified;
		expect(run()).toHaveLength(1);
		expect(run(() => "const antiga = calcular(total);")).toHaveLength(0);
	});

	test("mesmo veredito com um defeito no texto é mantido", () => {
		const kept = finding({
			line: 11,
			message:
				"O filtro usa constante tipada e está correto no `where`, mas o `groupBy` perde a ordem canônica e a agregação diverge.",
		});

		const result = adjudicateReports([report([kept])], options());

		expect(result.rejected).toEqual([]);
		expect(result.reports[0]?.findings).toEqual([kept]);
	});

	test("achado que confessa não ter verificado é descartado", () => {
		const inconclusivo = finding({
			line: 11,
			severity: "suggestion",
			message:
				"`ChargeStatus.Scheduled` foi adicionado ao enum e o client já oferece o filtro, mas nenhuma outra camada de UI de pedidos foi verificada nesta revisão.",
		});

		const result = adjudicateReports([report([inconclusivo])], options());

		expect(result.rejected.map((item) => item.reason)).toEqual(["inconclusivo"]);
	});
});

describe("speculativeActions", () => {
	test("detecta ação que publica a dúvida e ignora correção objetiva", () => {
		const speculative = finding({
			action: "Reverificar se a ordem das regras cobre [Scheduled, Canceled].",
		});
		const objective = finding({
			action: "Cancelar também as charges `Generating` no ramo de cancelamento.",
		});

		const result = speculativeActions([report([speculative, objective])]);

		expect(result).toEqual([
			{
				watchdogId: "api",
				file: "src/a.ts",
				rule: speculative.rule,
			},
		]);
		expect(speculativeMessage(result)).toContain("1 achado(s)");
		expect(speculativeMessage([])).toBeUndefined();
	});
});

describe("adjudicationMessage", () => {
	test("resume os descartes por motivo", () => {
		const result = adjudicateReports(
			[
				report([
					finding({ line: 2 }),
					finding({ file: "src/b.ts", line: 1 }),
					finding({ line: 11, evidence: "const valor = await buscar()" }),
				]),
			],
			options(),
		);

		// Evidência não confirmada não descarta: só o escopo gera descarte aqui.
		expect(adjudicationMessage(result)).toBe(
			"Adjudicação: 2 achado(s) descartado(s) — 2 fora do escopo.",
		);
		expect(evidenceWarningMessage(result)).toBe(
			"Evidência: 1 achado(s) mantido(s) com o trecho citado não localizado no arquivo — confira antes de corrigir (detalhe em manifest.json).",
		);
	});

	test("sem descartes devolve undefined", () => {
		const result = adjudicateReports([report([finding({ line: 11 })])], options());

		expect(adjudicationMessage(result)).toBeUndefined();
		expect(evidenceWarningMessage(result)).toBeUndefined();
	});
});

describe("adjudicationCoercions", () => {
	test("mapeia cada rejeição no registro do manifesto", () => {
		const result = adjudicateReports(
			[report([finding({ line: 2 }), finding({ line: 99, evidence: "linha 99" })])],
			options(),
		);

		expect(adjudicationCoercions(result.rejected)).toEqual([
			{
				file: "src/a.ts",
				field: "adjudication",
				reason: "fora-do-escopo: linha fora das faixas alteradas",
			},
			{
				file: "src/a.ts",
				field: "adjudication",
				reason: "linha-inexistente: linha 99 além do fim do arquivo (12 linha(s))",
			},
		]);
	});
});
