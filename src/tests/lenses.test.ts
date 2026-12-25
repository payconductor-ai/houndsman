import { describe, expect, test } from "bun:test";
import type { AstImpact } from "../core/ast/types";
import { BUILTIN_LENSES, type Lens, type LensEvidence } from "../core/lenses/lens";
import { scoreLenses } from "../core/lenses/lens-jev";
import {
	buildLensEvidence,
	mergeLenses,
	planLenses,
	renderLensSection,
} from "../core/lenses/lens-plan";
import { MAX_LENSES, selectLenses } from "../core/lenses/lens-selector";

function changed(file: string, added: string[], extra: Partial<LensEvidence> = {}) {
	return {
		file,
		added,
		removed: [],
		functions: [],
		changedEnum: false,
		changedContract: false,
		...extra,
	};
}

const owner = (files: string[], about = "", lenses?: readonly string[] | false) => ({
	files,
	about,
	lenses,
});
const always = (id: string, weight = 1): Lens => ({
	...(BUILTIN_LENSES[0] as Lens),
	id,
	name: id,
	affinity: undefined,
	signal: () => weight,
});
const idsOf = (lenses: readonly { lens: Lens }[] | undefined) =>
	(lenses ?? []).map(({ lens }) => lens.id);

describe("seletor de lentes", () => {
	test("o sinal do diff liga a lente e teste não conta", () => {
		const plan = selectLenses({
			evidence: [
				changed("src/order.ts", [
					"await db.update(orders).set({ status: next })",
				]),
				changed("src/order.test.ts", ["await lock(order)"]),
			],
			watchdogs: { orders: owner(["src/order.ts", "src/order.test.ts"]) },
			lenses: BUILTIN_LENSES,
		});
		expect(idsOf(plan.byWatchdog.get("orders"))).toContain("transicao-de-estado");
		expect(idsOf(plan.byWatchdog.get("orders"))).not.toContain("concorrencia");
	});

	test("cada lente tem um só dono por arquivo, o de maior afinidade", () => {
		const lens = { ...always("dados"), affinity: /database/i };
		const plan = selectLenses({
			evidence: [changed("a.ts", ["x"])],
			watchdogs: {
				api: owner(["a.ts"]),
				database: owner(["a.ts", "b.ts"]),
				"performance-tests": owner(["a.ts"]),
			},
			lenses: [lens],
		});
		expect([...plan.byWatchdog.keys()]).toEqual(["database"]);
	});

	test("lente pedida pelo projeto vence a afinidade e `false` não recebe", () => {
		const evidence = [changed("a.ts", ["x"])];
		const lens = { ...always("dados"), affinity: /database/i };
		const pick = (watchdogs: Record<string, ReturnType<typeof owner>>) => [
			...selectLenses({ evidence, watchdogs, lenses: [lens] }).byWatchdog.keys(),
		];
		expect(
			pick({ api: owner(["a.ts"], "", ["dados"]), database: owner(["a.ts"]) }),
		).toEqual(["api"]);
		expect(
			pick({ api: owner(["a.ts"]), database: owner(["a.ts"], "", false) }),
		).toEqual(["api"]);
	});

	test("domínio de testes e desempenho só recebe lente a pedido", () => {
		const evidence = [changed("a.ts", ["x"])];
		const lenses = [always("dados")];
		const only = (own: ReturnType<typeof owner>) =>
			selectLenses({ evidence, watchdogs: { "performance-tests": own }, lenses });
		expect(idsOf(only(owner(["a.ts"])).boundary)).toEqual(["dados"]);
		expect(only(owner(["a.ts"], "", ["dados"])).boundary).toEqual([]);
	});

	test("lentes acima do limite vão para as fronteiras", () => {
		const lenses = [1, 2, 3, 4, 5].map((n) => always(`l${n}`, 10 - n));
		const plan = selectLenses({
			evidence: [changed("a.ts", ["x"])],
			watchdogs: { api: owner(["a.ts"]) },
			lenses,
		});
		expect(plan.byWatchdog.get("api")).toHaveLength(MAX_LENSES);
		expect(idsOf(plan.boundary)).toEqual(["l5"]);
	});

	test("Jev só acrescenta: nota baixa não desliga o sinal", () => {
		const plan = selectLenses({
			evidence: [changed("a.ts", ["x"])],
			watchdogs: { api: owner(["a.ts"]) },
			lenses: [always("ligada"), always("nota-alta", 0), always("nota-baixa", 0)],
			scores: new Map([
				[
					"a.ts",
					new Map([
						["ligada", 0],
						["nota-alta", 0.9],
						["nota-baixa", 0.3],
					]),
				],
			]),
		});
		expect(plan.byWatchdog.get("api")?.map((item) => item.source)).toEqual([
			"sinal",
			"jev",
		]);
	});
});

describe("plano de lentes", () => {
	test("PR de um domínio só não aciona o revisor de fronteiras", () => {
		const plan = planLenses({
			evidence: [changed("a.ts", ["x"])],
			watchdogs: { api: owner(["a.ts"]) },
			lenses: [],
		});
		expect(plan.boundaryFiles).toEqual([]);
	});

	test("arquivo sem dono e ligação entre domínios vão para as fronteiras", () => {
		const impact = { importers: { "b.ts": ["a.ts"] } } as unknown as AstImpact;
		const plan = planLenses({
			evidence: ["a.ts", "b.ts", "solto.ts"].map((file) => changed(file, ["x"])),
			watchdogs: { api: owner(["a.ts"]), dados: owner(["b.ts"]) },
			lenses: [],
			impact,
		});
		expect(plan.boundaryFiles).toEqual(["solto.ts", "a.ts", "b.ts"]);
		expect(plan.links).toEqual(["`a.ts` (api) → `b.ts` (dados)"]);
	});

	test("sem sinal nenhum, a função alterada recebe as perguntas básicas", () => {
		const plan = planLenses({
			evidence: [changed("a.ts", ["const x = 1;"], { functions: ["soma"] })],
			watchdogs: { api: owner(["a.ts"]) },
			lenses: BUILTIN_LENSES,
		});
		expect(idsOf(plan.byWatchdog.get("api")).sort()).toEqual([
			"caminho-irmao",
			"falha-parcial",
		]);
	});

	test("evidência separa linhas do diff e ignora o cabeçalho", () => {
		const diff = "--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-antes\n+depois";
		const [item] = buildLensEvidence({ files: ["a.ts"], diffOf: () => diff });
		expect(item?.added).toEqual(["depois"]);
		expect(item?.removed).toEqual(["antes"]);
	});

	test("lente do projeto substitui a do motor pelo id", () => {
		const own = { ...always("contrato"), name: "Minha" };
		const merged = mergeLenses([own]).filter((lens) => lens.id === "contrato");
		expect(merged).toEqual([own]);
	});

	test("a seção leva a pergunta, a prova e as regras do projeto", () => {
		const lens = BUILTIN_LENSES[0] as Lens;
		const section = renderLensSection(
			[{ lens, files: ["a.ts"], weight: 1, source: "sinal" }],
			{ rules: [{ id: "r1", severity: "attention", text: "regra" }], notes: [] },
		).join("\n");
		expect(section).toContain(lens.question);
		expect(section).toContain(lens.proof);
		expect(section).toContain("[`r1`]");
		expect(renderLensSection([])).toEqual([]);
	});
});

test("Jev recebe só as lentes sem sinal e uma falha não derruba o plano", async () => {
	const asked: string[][] = [];
	const scores = await scoreLenses({
		client: {
			evaluate: async (request) => {
				asked.push(Object.keys(request.questions));
				if (request.state.includes("b.ts")) throw new Error("fora do ar");
				return { model: "m", answers: { fraca: { type: "noul", noul: 0.8 } } };
			},
		},
		evidence: [changed("a.ts", ["x", "y"]), changed("b.ts", ["x"])],
		lenses: [always("ligada"), always("fraca", 0)],
		concurrency: 1,
	});
	expect(asked).toEqual([["fraca"], ["fraca"]]);
	expect(scores.get("a.ts")?.get("fraca")).toBe(0.8);
	expect(scores.get("b.ts")?.size).toBe(0);
});
