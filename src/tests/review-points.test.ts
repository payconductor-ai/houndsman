import { afterAll, describe, expect, test } from "bun:test";
import { AstParser } from "../core/ast/parser";
import { buildReviewPoints } from "../core/lenses/review-points";

const parser = new AstParser();
afterAll(() => parser.dispose());

/** Pontos de um arquivo em que tudo o que não estava em `before` é novo. */
async function pointsOf(code: string, before = "") {
	const [facts, flow, old] = [
		await parser.parseSource("typescript", code),
		await parser.parseFlow("typescript", code),
		await parser.parseFlow("typescript", before),
	];
	if (!facts || !flow || !old) throw new Error("grammar indisponível");
	const functions = facts.symbols.filter(({ kind }) => kind === "function");
	return buildReviewPoints([
		{
			file: "a.ts",
			flow,
			functions,
			addedLines: new Set(code.split("\n").map((_, index) => index + 1)),
			before: before
				? new Map(functions.map(({ name }) => [name, old.effects]))
				: new Map(),
		},
	]);
}

describe("pontos calculados da árvore sintática", () => {
	test("mostra o que só um dos ramos parecidos faz", async () => {
		const [point, ...rest] = await pointsOf(`
async function publish(post) {
	if (post.draft) {
		await posts.save(post);
		await search.index(post);
	} else {
		await posts.save(post);
	}
}`);
		expect(rest).toEqual([]);
		expect(point?.lens).toBe("caminho-irmao");
		expect(point?.text).toContain("só aqui `search.index` (linha 5)");
	});

	test("saída antecipada compara com o que vem depois", async () => {
		const points = await pointsOf(`
async function send(mail) {
	if (mail.urgent) {
		await queue.push(mail);
		return audit.record(mail);
	}
	await queue.push(mail);
}`);
		expect(points[0]?.text).toContain("audit.record");
	});

	test("guarda, ramos iguais e casos sem nada em comum não viram ponto", async () => {
		expect(
			await pointsOf(`
async function run(job) {
	if (!job) throw new Error("vazio");
	if (job.fast) await jobs.start(job);
	else await jobs.start(job);
	if (job.done) return jobs.finish(job);
	await jobs.lock(job);
	await jobs.finish(job);
	if (job.a) await alpha.go();
	else await beta.stop();
}`),
		).toEqual([]);
	});

	test("chamada removida vira ponto; movida para outra função, não", async () => {
		const before =
			"async function close(a) {\n\tawait cache.clear(a);\n\tawait files.drop(a);\n}";
		const removed = await pointsOf(
			"async function close(a) {\n\tawait files.drop(a);\n}",
			before,
		);
		expect(removed.map(({ lens }) => lens)).toEqual(["comportamento-removido"]);
		expect(removed[0]?.text).toContain("cache.clear");
		const handled = await pointsOf(
			"async function close(a) {\n\tawait cache.clear(a).catch(ignore);\n\tawait files.drop(a);\n}",
			before,
		);
		expect(handled).toEqual([]);
		const moved = await pointsOf(
			"async function close(a) {\n\tawait files.drop(a);\n\tawait finish(a);\n}\nasync function finish(a) {\n\tawait cache.clear(a);\n}",
			before,
		);
		expect(moved.filter(({ text }) => text.includes("`close`"))).toEqual([]);
	});
});
