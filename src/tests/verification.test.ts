/** Verificação independente: prova conferida, aplicação dos vereditos e sessões. */

import { describe, expect, test } from "bun:test";
import { adjudicateReports } from "../core/adjudication";
import { similarDismissals } from "../core/dismissal-memory";
import {
	FindingVerifier,
	type FindingVerifierOptions,
	groupByFile,
	parseGroups,
} from "../core/hunt/finding-verifier";
import type { MakiProcessRunner } from "../core/hunt/maki-runner";
import type { VerifyItem } from "../core/hunt/verify-prompt";
import type { Finding, WatchdogReport } from "../core/report-builder";
import { isUnproven, REMOVAL_VERDICTS } from "../core/verdicts";
import {
	applyVerification,
	parseVerdicts,
	proofHolds,
	settleVerdict,
	type VerificationEntry,
	type VerificationFile,
	verificationKey,
} from "../core/verification";

const SOURCE = [
	"export async function pay(id: string) {",
	"	await db.transaction(async (tx) => {",
	'		const row = await tx.select().from(orders).for("update");',
	"		if (row.status === 'paid') return;",
	"		await charge(row);",
	"	});",
	"}",
].join("\n");

const readFile = (file: string): string | null => (file === "src/pay.ts" ? SOURCE : null);

function finding(message: string, over: Partial<Finding> = {}): Finding {
	return {
		rule: "Lógica: corrida",
		severity: "attention",
		file: "src/pay.ts",
		line: 5,
		message,
		action: "Travar a linha.",
		...over,
	};
}

function report(...findings: Finding[]): WatchdogReport {
	return { watchdogId: "general", reviewedFiles: [], skipped: [], findings };
}

function entry(item: Finding, over: Partial<VerificationEntry>): VerificationEntry {
	return {
		key: verificationKey(item),
		file: item.file,
		line: item.line,
		rule: item.rule,
		message: item.message,
		watchdogId: "general",
		verdict: "confirmado",
		reason: "motivo",
		proof: [{ at: "src/pay.ts:3", quote: "for update" }],
		...over,
	};
}

function fileOf(...entries: VerificationEntry[]): VerificationFile {
	return {
		version: 1,
		model: "m",
		at: "2026-01-01T00:00:00.000Z",
		entries,
		totals: {
			findings: entries.length,
			groups: 1,
			failedGroups: 0,
			costUsd: 0,
			durationMs: 0,
			numTurns: 0,
		},
	};
}

describe("verificação — prova", () => {
	const lock = 'const row = await tx.select().from(orders).for("update");';

	test("aceita a citação literal perto da linha", () => {
		expect(proofHolds({ at: "src/pay.ts:3", quote: lock }, { readFile })).toBe(true);
	});

	test("recusa citação inventada, arquivo ou linha inexistentes e trecho curto", () => {
		for (const proof of [
			{ at: "src/pay.ts:3", quote: "await redis.lock(id)" },
			{ at: "src/nada.ts:3", quote: lock },
			{ at: "src/pay.ts:900", quote: lock },
			{ at: "src/pay.ts", quote: lock },
			{ at: "src/pay.ts:7", quote: "}" },
		]) {
			expect(proofHolds(proof, { readFile })).toBe(false);
		}
	});

	test("retirada sem prova vira incerto; texto do autor não refuta código", () => {
		const authorText = "O reenvio entra na etapa 3 do plano.";
		const quote = "O reenvio entra na etapa 3 do plano.";
		const raw = { id: "v1", reason: "r", proof: [{ at: "PR", quote }] };
		const sources = { readFile, authorText };
		expect(
			settleVerdict({ ...raw, verdict: "planejado" }, sources, finding("a"))
				.verdict,
		).toBe("planejado");
		for (const verdict of ["refutado", "sem-impacto", "pre-existente"] as const) {
			const settled = settleVerdict({ ...raw, verdict }, sources, finding("a"));
			expect(settled.verdict).toBe("incerto");
			expect(settled.downgradedFrom).toBe(verdict);
		}
	});

	const proof = [{ at: "src/pay.ts:5", quote: "await charge(row);" }];
	const trigger = {
		at: "src/pay.ts:1",
		quote: "export async function pay(id: string) {",
		values: "id de um pedido em aberto",
	};
	const confirm = (item: Finding, over: object = {}) =>
		settleVerdict(
			{
				id: "v1",
				verdict: "confirmado",
				reason: "r",
				origin: "novo",
				proof,
				...over,
			},
			{ readFile },
			item,
		);
	const plain = finding("a", { rule: "Lógica: valor errado" });

	test("confirmado exige o chamador com os valores; regra do projeto dispensa", () => {
		expect(confirm(plain, { trigger }).verdict).toBe("confirmado");
		const without = confirm(plain);
		expect(without.verdict).toBe("incerto");
		expect(without.missing).toContain("quem chama");
		const invented = { ...trigger, quote: "await reprocessarTudo(id)" };
		expect(confirm(plain, { trigger: invented }).verdict).toBe("incerto");
		expect(confirm({ ...plain, ruleId: "avoid-x" }).verdict).toBe("confirmado");
	});

	test("confirmado diz se nasceu na PR; o que já existia vira pré-existente", () => {
		expect(confirm(plain, { trigger, origin: undefined }).missing).toContain(
			"nasceu nesta PR",
		);
		expect(confirm(plain, { trigger, origin: "ampliado" }).verdict).toBe(
			"confirmado",
		);
		expect(confirm(plain, { trigger, origin: "ja-existia" }).verdict).toBe(
			"pre-existente",
		);
	});

	test("concorrência exige um acesso que não seja a própria trava", () => {
		const race = finding("a");
		expect(confirm(race, { trigger }).missing).toContain("sem trava");
		expect(
			confirm(race, { trigger, unlocked: { at: "src/pay.ts:3", quote: lock } })
				.missing,
		).toContain("linha travada");
		// Linha 5 vem depois da trava da linha 3, na mesma função.
		expect(confirm(race, { trigger, unlocked: proof[0] }).missing).toContain(
			"linha travada",
		);
		expect(confirm({ ...race, ruleId: "must-x" }).verdict).toBe("incerto");
	});

	test("concorrência: o estado lido antes da trava continua sendo prova", () => {
		const source = [
			"class Pedido {",
			"	static async confirmar(id: string) {",
			"		const pedido = await Pedido.ler(id);",
			"		await db.transaction(async (tx) => {",
			"			await Pedido.lock(tx, id);",
			"			await tx.update(pedidos).set(pedido);",
			"		});",
			"	}",
			"	static async outra(tx: Tx) {",
			"		await tx.update(pedidos).set({ pago: true });",
			"	}",
			"}",
		].join("\n");
		const at = (line: number, quote: string) => ({ at: `src/s.ts:${line}`, quote });
		const settle = (unlocked: { at: string; quote: string }) =>
			settleVerdict(
				{
					id: "v1",
					verdict: "confirmado",
					reason: "r",
					origin: "novo",
					proof: [unlocked],
					trigger: { ...unlocked, values: "dois pedidos" },
					unlocked,
				},
				{ readFile: () => source },
				finding("a"),
			).verdict;
		expect(settle(at(3, "const pedido = await Pedido.ler(id);"))).toBe("confirmado");
		expect(settle(at(6, "await tx.update(pedidos).set(pedido);"))).toBe("incerto");
		expect(settle(at(10, "await tx.update(pedidos).set({ pago: true });"))).toBe(
			"confirmado",
		);
	});

	test("lê vereditos com acento e ignora itens malformados", () => {
		const parsed = parseVerdicts({
			verdicts: [
				{ id: "v1", verdict: "Pré-existente", reason: "r", proof: [] },
				{ id: "v2", verdict: "talvez" },
				null,
			],
		});
		expect(parsed?.map((item) => item.verdict)).toEqual(["pre-existente"]);
		expect(parseVerdicts({ outra: [] })).toBeNull();
	});
});

describe("verificação — aplicação", () => {
	test("retira o refutado, mantém o incerto e corrobora o confirmado", () => {
		const a = finding("a");
		const b = finding("b");
		const c = finding("c");
		const result = applyVerification(
			[report(a, b, c)],
			fileOf(
				entry(a, { verdict: "refutado" }),
				entry(b, { verdict: "incerto", proof: [] }),
				entry(c, { verdict: "confirmado" }),
			),
		);
		const kept = result.reports[0]?.findings ?? [];
		expect(kept.map((item) => [item.message, item.corroborated])).toEqual([
			["b", undefined],
			["c", true],
		]);
		expect(result.removed[0]?.reason).toBe("verificador:refutado");
		expect(result.removed[0]?.detail).toContain("src/pay.ts:3");
	});

	test("achado que se sustentou não some dentro de um sem acordo", () => {
		const a = finding("a");
		const b = finding("b", { line: 9 });
		const result = applyVerification(
			[report(a, b)],
			fileOf(
				entry(a, { verdict: "incerto", proof: [], disputed: true }),
				entry(b, { duplicateOf: verificationKey(a) }),
			),
		);
		const kept = result.reports[0]?.findings ?? [];
		expect(kept.map((item) => item.verification?.disputed)).toEqual([
			true,
			undefined,
		]);
		const waiting = kept[0] as Finding;
		expect(isUnproven({ ...waiting, decision: "pending" })).toBe(true);
		expect(isUnproven({ ...waiting, decision: "execute" })).toBe(false);
	});

	test("duplicado se une ao representante e o local continua citado", () => {
		const a = finding("a");
		const b = finding("b", { line: 9 });
		const result = applyVerification(
			[report(a, b)],
			fileOf(entry(a, {}), entry(b, { duplicateOf: verificationKey(a) })),
		);
		expect(result.reports[0]?.findings).toHaveLength(1);
		expect(result.reports[0]?.findings[0]?.action).toContain("src/pay.ts:9");
		expect(result.removed[0]?.reason).toBe("mesma-causa");
	});

	test("duplicado sobrevive quando o representante cai, e ciclo não apaga os dois", () => {
		const a = finding("a");
		const b = finding("b");
		const fallen = applyVerification(
			[report(a, b)],
			fileOf(
				entry(a, { verdict: "refutado" }),
				entry(b, { duplicateOf: verificationKey(a) }),
			),
		);
		expect(fallen.reports[0]?.findings.map((item) => item.message)).toEqual(["b"]);
		const cycle = applyVerification(
			[report(a, b)],
			fileOf(
				entry(a, { duplicateOf: verificationKey(b) }),
				entry(b, { duplicateOf: verificationKey(a) }),
			),
		);
		expect(cycle.reports[0]?.findings).toHaveLength(2);
	});

	test("sem arquivo de verificação nada muda", () => {
		const reports = [report(finding("a"))];
		expect(applyVerification(reports, null)).toEqual({ reports, removed: [] });
	});

	test("confirmado vence o escopo, mas não a linha inexistente", () => {
		const outside = finding("fora do diff");
		const invented = finding("linha inventada", { line: 900 });
		const options = { scope: {}, readFile };
		expect(
			adjudicateReports([report(outside)], options).reports[0]?.findings,
		).toHaveLength(0);
		const confirmed = adjudicateReports([report(outside, invented)], {
			...options,
			isConfirmed: () => true,
		});
		expect(confirmed.reports[0]?.findings.map((item) => item.message)).toEqual([
			"fora do diff",
		]);
	});
});

const items = (count: number): VerifyItem[] =>
	Array.from({ length: count }, (_, index) => ({
		id: `v${index + 1}`,
		watchdogId: "general",
		finding: finding(`achado ${index + 1}`),
	}));

describe("verificação — agrupamento", () => {
	test("id esquecido ou repetido não perde nem duplica achado", () => {
		const groups = parseGroups({ groups: [["v1", "v1", "vX"], ["v1"]] }, items(3));
		expect(groups?.map((group) => group.map((item) => item.id))).toEqual([
			["v1"],
			["v2"],
			["v3"],
		]);
		expect(parseGroups({ grupos: [] }, items(1))).toBeNull();
	});

	test("respeita o teto por sessão", () => {
		expect(groupByFile(items(7)).map((group) => group.length)).toEqual([5, 2]);
		expect(groupByFile(items(3), 2).map((group) => group.length)).toEqual([2, 1]);
	});
});

/** Runner falso: responde conforme o prompt. */
function runnerOf(answer: (prompt: string) => string | null): MakiProcessRunner {
	return {
		run: async ({ prompt }) => {
			const text = answer(prompt);
			const metrics = { durationMs: 1, costUsd: 0.01, numTurns: 1 };
			return text === null
				? { ok: false, error: "caiu", metrics }
				: { ok: true, text, metrics };
		},
	} as MakiProcessRunner;
}

function verifier(runner: MakiProcessRunner, secondPass = true): FindingVerifier {
	return new FindingVerifier({ ...options(runner), secondPass });
}

function options(runner: MakiProcessRunner): FindingVerifierOptions {
	return {
		runner,
		root: ".",
		model: "m",
		apiKeyEnv: "X",
		apiKey: "x",
		concurrency: 2,
		timeoutMs: 1000,
		retries: 0,
		context: { projectName: "p" },
		scope: {},
		readFile,
		diffOf: () => "",
	};
}

const answer = (verdict: string, quote = "await charge(row);"): string =>
	JSON.stringify({
		verdicts: [
			{
				id: "v1",
				verdict,
				reason: "r",
				origin: "novo",
				proof: [{ at: "src/pay.ts:5", quote }],
				trigger: { at: "src/pay.ts:5", quote, values: "pedido em aberto" },
				unlocked: {
					at: "src/pay.ts:1",
					quote: "export async function pay(id: string) {",
				},
			},
		],
	});

describe("verificação — sessões", () => {
	test("falha da sessão mantém o achado como incerto", async () => {
		const file = await verifier(runnerOf(() => null)).run([report(finding("a"))]);
		expect(file.entries[0]?.verdict).toBe("incerto");
		// Primeira sessão e contestação: as duas falharam e as duas são avisadas.
		expect(file.totals.failedGroups).toBe(2);
	});

	test("contestação que falha não deixa a primeira retirar sozinha", async () => {
		const runner = runnerOf((prompt) =>
			prompt.includes("## Segunda análise") ? null : answer("refutado"),
		);
		const file = await verifier(runner).run([report(finding("a"))]);
		expect(file.entries[0]?.verdict).toBe("incerto");
		// Sessão que caiu não é discordância: o achado continua na triagem.
		expect(file.entries[0]?.disputed).toBe(false);
		expect(file.totals.failedGroups).toBe(1);
	});

	const votes = (first: string, second: string) =>
		runnerOf((prompt) => (prompt.includes("## Segunda análise") ? second : first));
	const outcome = async (first: string, second: string) => {
		const file = await verifier(votes(first, second)).run([
			report(finding("a", { severity: "blocking" })),
		]);
		expect(file.totals.costUsd).toBeCloseTo(0.02);
		return file.entries[0]?.verdict;
	};
	const keep = answer("confirmado");
	const drop = answer("refutado");

	test("só sai o que as duas sessões retiraram", async () => {
		expect(await outcome(drop, answer("sem-impacto"))).toBe("refutado");
		expect(await outcome(keep, keep)).toBe("confirmado");
		expect(await outcome(keep, drop)).toBe("incerto");
		expect(await outcome(drop, keep)).toBe("incerto");
	});

	test("a segunda sessão fecha o que a primeira deixou incerto, menos a retirada", async () => {
		expect(await outcome(answer("incerto"), keep)).toBe("confirmado");
		expect(await outcome(answer("incerto"), drop)).toBe("incerto");
	});

	test("voto de retirada com citação inventada não conta", async () => {
		const invented = answer("refutado", "trecho que não existe");
		expect(await outcome(drop, invented)).toBe("incerto");
		expect(await outcome(keep, invented)).toBe("confirmado");
	});

	test("a divergência leva os dois argumentos para a triagem", async () => {
		const file = await verifier(votes(keep, drop)).run([
			report(finding("a", { severity: "blocking" })),
		]);
		expect(file.entries[0]?.disputed).toBe(true);
		expect(file.entries[0]?.reason).toContain("confirmado. r");
		expect(file.entries[0]?.reason).toContain("refutado. r");
	});

	test("confirmado que não bloqueia dispensa a segunda sessão", async () => {
		const file = await verifier(votes(keep, drop)).run([report(finding("a"))]);
		expect(file.entries[0]?.verdict).toBe("confirmado");
		expect(file.totals.costUsd).toBeCloseTo(0.01);
	});

	test("incerto sem a segunda sessão continua na lista principal", async () => {
		const runner = runnerOf((prompt) =>
			prompt.includes("## Segunda análise") ? null : answer("incerto"),
		);
		const file = await verifier(runner).run([report(finding("a"))]);
		expect(file.entries[0]?.unanswered).toBe(true);
		expect(
			isUnproven({ verification: { verdict: "incerto", unanswered: true } }),
		).toBe(false);
		expect(isUnproven({ verification: { verdict: "incerto" } })).toBe(true);
	});

	const withDirect = (direct: MakiProcessRunner, runner: MakiProcessRunner) =>
		new FindingVerifier({
			...options(runner),
			direct,
			dossierOf: async () => "### código",
		}).run([report(finding("a"))]);

	test("com dossiê a primeira análise é uma chamada sem ferramentas", async () => {
		const prompts: string[] = [];
		const file = await withDirect(
			runnerOf((prompt) => {
				prompts.push(prompt);
				return keep;
			}),
			runnerOf(() => {
				throw new Error("não deveria abrir sessão");
			}),
		);
		expect(file.entries[0]?.verdict).toBe("confirmado");
		expect(prompts[0]).toContain("não tem ferramentas");
		expect(prompts[0]).toContain("### código");
		expect(file.totals.passes?.["analisar (sem ferramentas)"]?.sessions).toBe(1);
	});

	test("chamada direta que falha cai para a sessão com ferramentas", async () => {
		const file = await withDirect(
			runnerOf(() => null),
			runnerOf(() => keep),
		);
		expect(file.entries[0]?.verdict).toBe("confirmado");
		expect(file.totals.passes?.analisar?.sessions).toBe(1);
	});

	test("retirada da chamada direta precisa de uma segunda análise que concorde", async () => {
		const session = runnerOf(() => {
			throw new Error("não deveria abrir sessão");
		});
		const agreed = await withDirect(
			runnerOf(() => drop),
			session,
		);
		expect(agreed.entries[0]?.verdict).toBe("refutado");
		expect(
			agreed.totals.passes?.["contestar retirados (sem ferramentas)"],
		).toBeDefined();
		const split = await withDirect(votes(drop, keep), session);
		expect(split.entries[0]?.disputed).toBe(true);
	});

	test("conta sem saldo interrompe tudo, sem repetir nem abrir sessão", async () => {
		let calls = 0;
		const broke = {
			run: async () => {
				calls++;
				return {
					ok: false,
					error: "Insufficient Balance (request_id: x)",
					metrics: { durationMs: 1 },
				};
			},
		} as unknown as MakiProcessRunner;
		const file = await withDirect(broke, broke);
		expect(calls).toBe(1);
		expect(file.totals.halted).toContain("sem saldo");
		expect(file.entries[0]?.unanswered).toBe(true);
	});

	test("dúvida da chamada direta vai para a sessão com ferramentas", async () => {
		const file = await withDirect(
			runnerOf(() => answer("incerto")),
			runnerOf(() => keep),
		);
		expect(file.entries[0]?.verdict).toBe("confirmado");
		expect(file.totals.passes?.["contestar mantidos"]?.sessions).toBe(1);
	});

	test("sem a segunda análise vale a primeira", async () => {
		const file = await verifier(votes(drop, keep), false).run([report(finding("a"))]);
		expect(file.entries[0]?.verdict).toBe("refutado");
	});
});

test("memória de descartes traz só o assunto parecido", () => {
	const base = { branch: "b", at: "2026-01-01", file: "src/pay.ts", comment: "falso" };
	const memory = [
		{
			...base,
			message:
				"Cobrança duplicada quando o webhook repete o pagamento do mesmo provider sem conferir o status",
		},
		{ ...base, message: "Nome da variável fora do padrão" },
	];
	const found = similarDismissals(
		finding(
			"O webhook do provider repete o pagamento sem conferir o status e gera cobrança duplicada",
		),
		memory,
	);
	expect(found.map((item) => item.message)).toEqual([memory[0]?.message as string]);
});

test("pré-existente não some: espera em A conferir até alguém decidir", () => {
	const verification = { verdict: "pre-existente" as const };
	expect(REMOVAL_VERDICTS.has("pre-existente")).toBe(false);
	expect(isUnproven({ verification })).toBe(true);
	expect(isUnproven({ verification, decision: "execute" })).toBe(false);
});
