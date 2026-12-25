import { describe, expect, test } from "bun:test";
import {
	expectedLensAnswers,
	mergeLensAnswers,
	parseLensAnswers,
	pendingLensAnswers,
} from "../core/hunt/lens-answers";
import { renderHuntPrompt } from "../core/hunt/maki-prompt";

const BRIEF = [
	"## Contratos alterados e quem depende deles",
	"",
	"### `users` (`src/schema.ts`) ganhou uma restrição de unicidade",
	"",
	"- `src/seed.ts:12` — **não alterado nesta PR** — `db.insert(users)`",
	"",
	"## Lentes desta revisão",
	"",
	"### Lente 1: Contrato de dados",
	"### Lente 2: Concorrência",
].join("\n");
const answer = (lens: number, at: string, verdict = "ok") => ({
	lens,
	at,
	verdict,
	why: "motivo",
});
const pendingOf = (lenses: object[], findings: { file: string; line: number }[] = []) =>
	pendingLensAnswers(
		expectedLensAnswers(BRIEF),
		parseLensAnswers({ lenses }),
		findings,
	);

describe("respostas das lentes", () => {
	test("espera cada lente e cada uso de contrato do brief", () => {
		const expected = expectedLensAnswers(BRIEF);
		expect(expected.lenses.map(({ lens }) => lens)).toEqual(["1", "2"]);
		expect(expected.uses).toEqual(["src/seed.ts:12"]);
		expect(expectedLensAnswers("## Outro")).toEqual({
			lenses: [],
			points: [],
			uses: [],
		});
	});

	test("silêncio fica pendente; resposta com local encerra", () => {
		expect(pendingOf([])).toHaveLength(3);
		expect(pendingOf([answer(1, ""), answer(2, "src/a.ts:3")])).toHaveLength(2);
		expect(pendingOf([answer(1, "src/seed.ts:12"), answer(2, "src/a.ts:3")])).toEqual(
			[],
		);
	});

	test("defeito precisa apontar o próprio achado; outro no mesmo arquivo não serve", () => {
		const lensesOf = (finding?: string) => [
			{ ...answer(1, "src/seed.ts:12", "defeito"), finding },
			answer(2, "src/a.ts:3"),
		];
		const findings = [{ file: "src/seed.ts", line: 40 }];
		expect(pendingOf(lensesOf(), findings)[0]).toContain("sem achado");
		expect(pendingOf(lensesOf("src/seed.ts:12"), findings)).toHaveLength(1);
		expect(
			pendingOf(lensesOf("src/schema.ts:7"), [{ file: "src/schema.ts", line: 7 }]),
		).toEqual([]);
	});

	test("cada ponto calculado pede resposta própria, em linha que existe", () => {
		const expected = expectedLensAnswers(
			"### Lente 1: Irmãos\n\n- **Pontos:**\n  - **P1** `a.ts:9` ramos\n  - **P2** `a.ts:30` ramos\n",
		);
		expect(expected.points.map(({ id }) => id)).toEqual(["P1", "P2"]);
		const pendingFor = (at: string) =>
			pendingLensAnswers(
				expected,
				parseLensAnswers({
					lenses: [
						answer(1, "a.ts:9"),
						{ ...answer(0, "a.ts:9"), lens: "P1" },
						{ ...answer(0, at), lens: "P2" },
					],
				}),
				[],
				(_file, line = 0) => line <= 50,
			);
		expect(pendingFor("a.ts:99")).toHaveLength(1);
		expect(pendingFor("a.ts:30")).toEqual([]);
	});

	test("a retomada substitui a resposta do mesmo local", () => {
		const [first] = parseLensAnswers({ lenses: [answer(1, "a.ts:1", "defeito")] });
		const [second] = parseLensAnswers({ lenses: [answer(1, "a.ts:1")] });
		if (!first || !second) throw new Error("sem resposta");
		expect(mergeLensAnswers([first], [second])).toEqual([second]);
	});

	test("o esquema só pede lentes quando o brief as tem", () => {
		const promptOf = (brief: string) =>
			renderHuntPrompt({ projectName: "P", watchdogId: "a", brief });
		expect(promptOf(BRIEF)).toContain('"lenses"');
		expect(promptOf("## Outro")).not.toContain('"lenses"');
	});
});
