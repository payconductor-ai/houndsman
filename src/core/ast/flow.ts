/**
 * O que cada ramo de uma função faz, lido da árvore sintática.
 *
 * O revisor compara ramos de memória e conclui que são iguais. A lista do que só um
 * deles faz sai daqui, sem IA e sem depender dos nomes do projeto.
 */

import type { Node } from "web-tree-sitter";

/** Chamada feita pelo efeito: aguardada, devolvida ou sem uso do resultado. */
export type FlowEffect = {
	/** `pedidos.atualizar` ou `atualizar`. */
	name: string;
	line: number;
};

export type FlowBranch = {
	startLine: number;
	endLine: number;
	effects: FlowEffect[];
};

/** Dois caminhos alternativos da mesma decisão. */
export type FlowFork = {
	line: number;
	branches: [FlowBranch, FlowBranch];
	/** O primeiro ramo encerra a função e o segundo é o que vem depois. */
	isEarlyExit: boolean;
};

export type FlowFacts = { effects: FlowEffect[]; forks: FlowFork[] };

const EFFECT_PARENTS = new Set([
	"await_expression",
	"expression_statement",
	"return_statement",
]);
const PROMISE_STEPS = new Set(["then", "catch", "finally"]);
/** Lista em memória: não muda nada fora da função. Aguardada, é fila ou serviço. */
const LOCAL = /\.(?:push|unshift|pop|shift|sort|reverse|forEach|map)$/;
const DIAGNOSTIC = /^(?:console|log|logger|debug)\b|\.(?:log|debug|info|warn|trace)$/i;

/** Primeira chamada de uma cadeia: em `a.b(x).c().d()`, `a.b(x)`. */
function chainRoot(call: Node): Node {
	let root = call;
	for (;;) {
		const callee = root.childForFieldName("function");
		const target = callee?.childForFieldName("object");
		if (target?.type !== "call_expression") return root;
		root = target;
	}
}

/** Nome do passo logo depois da primeira chamada: em `a.b().catch()`, `catch`. */
function stepAfter(call: Node, root: Node): string | undefined {
	let step = call;
	for (;;) {
		const callee = step.childForFieldName("function");
		const target = callee?.childForFieldName("object");
		if (!target || target.id === root.id) {
			return callee?.childForFieldName("property")?.text;
		}
		step = target;
	}
}

function effectName(call: Node): string | null {
	const root = chainRoot(call);
	const callee = root.childForFieldName("function");
	if (!callee) return null;
	if (callee.type === "identifier") return callee.text;
	const method = callee.childForFieldName("property")?.text;
	if (!method || PROMISE_STEPS.has(method)) return null;
	const object = callee.childForFieldName("object");
	const owner =
		object?.type === "identifier"
			? object.text
			: (object?.childForFieldName("property")?.text ??
				object?.childForFieldName("constructor")?.text);
	// Em cadeia (`db.update(tabela).set()`), o primeiro argumento diz o alvo.
	const isBuilder =
		root.id !== call.id && !PROMISE_STEPS.has(stepAfter(call, root) ?? "");
	const target = !isBuilder
		? undefined
		: root.childForFieldName("arguments")?.namedChildren[0];
	const suffix = target?.type === "identifier" ? `(${target.text})` : "";
	return `${owner ? `${owner}.` : ""}${method}${suffix}`;
}

const isLocal = (call: Node, name: string): boolean =>
	call.parent?.type !== "await_expression" && LOCAL.test(name);

/** Item de `Promise.all([a(), b()])`. */
function isGrouped(call: Node): boolean {
	const list = call.parent;
	const outer = list?.type === "array" ? list.parent?.parent : null;
	return outer?.childForFieldName("function")?.text.startsWith("Promise.") ?? false;
}

function effectsIn(nodes: readonly Node[]): FlowEffect[] {
	const found: FlowEffect[] = [];
	const visit = (node: Node): void => {
		if (
			node.type === "call_expression" &&
			(EFFECT_PARENTS.has(node.parent?.type ?? "") || isGrouped(node))
		) {
			const name = effectName(node);
			if (
				name &&
				!DIAGNOSTIC.test(name) &&
				!name.startsWith("Promise.") &&
				!isLocal(node, name)
			) {
				found.push({ name, line: node.startPosition.row + 1 });
			}
		}
		for (const child of node.namedChildren) if (child) visit(child);
	};
	for (const node of nodes) visit(node);
	return found;
}

function branchOf(nodes: readonly Node[]): FlowBranch | null {
	const [first, last] = [nodes[0], nodes.at(-1)];
	if (!first || !last) return null;
	return {
		startLine: first.startPosition.row + 1,
		endLine: last.endPosition.row + 1,
		effects: effectsIn(nodes),
	};
}

const isExit = (node: Node | null | undefined): boolean =>
	node?.type === "return_statement" || node?.type === "throw_statement";

/** O outro lado: `else` ou, quando o `if` encerra a função, o que vem depois dele. */
function alternativeOf(node: Node, consequence: Node): Node[] {
	const alternative = node.childForFieldName("alternative");
	if (alternative) return [alternative];
	const leaves = isExit(consequence) || isExit(consequence.namedChildren.at(-1));
	if (!leaves) return [];
	const rest: Node[] = [];
	for (let next = node.nextNamedSibling; next; next = next.nextNamedSibling) {
		rest.push(next);
	}
	return rest;
}

export function extractFlow(root: Node): FlowFacts {
	const forks: FlowFork[] = [];
	const visit = (node: Node): void => {
		if (node.type === "if_statement" || node.type === "ternary_expression") {
			const consequence = node.childForFieldName("consequence");
			const left = consequence && branchOf([consequence]);
			const right = consequence && branchOf(alternativeOf(node, consequence));
			if (left && right) {
				forks.push({
					line: node.startPosition.row + 1,
					branches: [left, right],
					isEarlyExit: !node.childForFieldName("alternative"),
				});
			}
		}
		for (const child of node.namedChildren) if (child) visit(child);
	};
	visit(root);
	return { effects: effectsIn([root]), forks };
}
