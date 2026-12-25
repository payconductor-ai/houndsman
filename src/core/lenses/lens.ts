/**
 * Lentes: perguntas de fluxo que qualquer watchdog pode receber.
 *
 * Um revisor geral lia a PR inteira com todas as perguntas ao mesmo tempo. Quase tudo
 * que ele achava vinha de poucas perguntas repetidas; aqui cada uma é um pré-prompt
 * curto, ligado pelos sinais do diff e entregue ao watchdog mais próximo do código.
 */

/** O que o seletor sabe de um arquivo alterado. */
export type LensEvidence = {
	file: string;
	/** Linhas adicionadas. */
	added: readonly string[];
	/** Linhas removidas. */
	removed: readonly string[];
	/** Nomes das funções criadas ou alteradas. */
	functions: readonly string[];
	/** Um enum do arquivo mudou de membros. */
	changedEnum: boolean;
	/** Um contrato do arquivo mudou e há usos dele no repositório. */
	changedContract: boolean;
	/** Pontos calculados da árvore sintática, por lente. */
	points?: Readonly<Record<string, number>>;
};

export type Lens = {
	id: string;
	name: string;
	/** Pergunta que o revisor responde. */
	question: string;
	/** Como investigar, em passos curtos. */
	steps: readonly string[];
	/** Prova exigida para reportar. */
	proof: string;
	/** O que parece o problema, mas não é achado. */
	notFinding: string;
	/** Watchdog que combina com a pergunta (id, nome ou descrição). */
	affinity?: RegExp;
	/** Força do sinal no arquivo; 0 não liga a lente. */
	signal: (evidence: LensEvidence) => number;
};

/** Quantas linhas casam com o padrão. */
function hits(lines: readonly string[], pattern: RegExp): number {
	return lines.reduce((total, line) => total + (pattern.test(line) ? 1 : 0), 0);
}

const isSql = (file: string): boolean => /\.sql$/i.test(file);
const SIBLING =
	/create|renew|cancel|retry|webhook|activate|confirm|expire|refund|resume|complete|process|send|persist|sync|handle|update|complement/i;
/** Ramo que depende do estado: caminho novo dentro de uma função que já existia. */
const STATUS_BRANCH = /\bif\s*\([^)]*\b\w*status\b\s*[!=]==/i;
const STATUS_WRITE = /\bstatus["']?\s*[:=](?!=)|\bset\s+status\b|\bstatus\s*=\s*'/i;

/** Marcador que acompanha o estado: motivo, pendência, situação anterior. */
const STATE_FLAG = /\b(?:needs|is|has)[A-Z]\w*\s*:\s*(?:true|false)|\b\w*Reason\s*:/;

/** Proteção: validação, erro, condição de saída. */
const GUARD =
	/\bif\s*\(|\bthrow\b|\braise\b|\bcatch\b|\bexcept\b|\breturn\s*;|valid|assert|\bwhere\b/i;
/** Conversão, posição fixa, fatia ou data: onde o valor de borda quebra. */
const EDGE =
	/\bparse(?:Int|Float)\(|\bNumber\(|JSON\.parse|\[0\]|\.at\(-?\d|\.slice\(|\.split\(|new Date\(|\b(?:start|end)Of\w*\(|timezone|\boffset\b/i;

/** Lentes que valem em qualquer projeto. */
export const BUILTIN_LENSES: readonly Lens[] = [
	{
		id: "caminho-irmao",
		affinity: /flows?\b|fluxo|integra|payment|pagament|architect|arquitet/i,
		name: "Caminhos irmãos",
		question:
			"O caminho novo ou alterado faz tudo o que os caminhos parecidos já fazem?",
		steps: [
			"Irmão é todo caminho que chega ao mesmo resultado: outro ramo da mesma função, outra função que chama a mesma dependência, a versão em lote, a repetição, o tratamento de erro.",
			"Escolha uma entrada e siga-a pelos dois caminhos até o fim. Compare validação, campos gravados, evento, chamada externa, valor devolvido e limpeza no erro.",
			"Chegar à mesma função ou ao mesmo retorno não prova igualdade: confira o que cada lado fez antes.",
		],
		proof: "a linha do irmão que faz o passo e o resultado errado de não fazê-lo aqui",
		notFinding: "diferença exigida pelo caso e declarada em tipo ou comentário",
		signal: ({ functions, added, file, points }) =>
			functions.filter((name) => SIBLING.test(name)).length * 2 +
			(points?.["caminho-irmao"] ?? 0) * 3 +
			hits(added, STATUS_BRANCH) * 2 +
			(isSql(file) ? 2 : 0) +
			(added.length > 60 && functions.length > 1 ? 1 : 0),
	},
	{
		id: "transicao-de-estado",
		affinity: /flows?\b|fluxo|payment|pagament|queue|fila/i,
		name: "Transição de estado",
		question:
			"Toda mudança de estado confere o estado de origem e trata o caso de nenhuma linha afetada?",
		steps: [
			"Para cada gravação de estado, veja o filtro de origem e quem mais grava o mesmo campo.",
			"Procure estado final que volta atrás por repetição, evento fora de ordem ou script.",
		],
		proof: "a gravação, um estado de origem possível e o estado errado que resulta",
		notFinding:
			"filtro que já restringe a origem ou repetição que mantém o mesmo estado",
		signal: ({ added }) => hits(added, STATUS_WRITE) * 2 + hits(added, STATE_FLAG),
	},
	{
		id: "estado-derivado",
		affinity: /flows?\b|fluxo|payment|pagament|architect|arquitet/i,
		name: "Dono do estado",
		question:
			"O valor calculado a partir de outros é gravado só por quem é dono dele, com todos os efeitos?",
		steps: [
			"Descubra quem calcula e grava o campo no resto do código.",
			"Compare os efeitos do dono (evento, aviso, cache, sincronização) com os desta gravação direta.",
		],
		proof: "o dono do campo e o efeito que deixa de acontecer",
		notFinding: "gravação dentro do próprio dono ou de campo que não é derivado",
		signal: ({ added }) => {
			const status = hits(added, STATUS_WRITE);
			return status > 0
				? status + hits(added, /\.update\(|\bupdate\s+\w+/i) * 2
				: 0;
		},
	},
	{
		id: "valor-novo",
		affinity: /contract|contrato|database|schema|report|relat/i,
		name: "Valor novo e consumidores",
		question:
			"Todo valor, campo ou motivo novo é produzido, lido e contabilizado onde precisa?",
		steps: [
			"Para cada membro de enum, coluna ou campo novo, busque quem grava, quem lê e quem filtra.",
			"Confira `switch`, mapas, listagens, relatórios e o que cai em caso padrão silencioso.",
		],
		proof: "o consumidor que não trata o valor e o resultado errado, ou o campo que ninguém usa",
		notFinding:
			"caso padrão que faz parte da regra; etapa que o autor declarou para depois",
		signal: ({ changedEnum, added }) =>
			(changedEnum ? 4 : 0) +
			hits(
				added,
				/\w+:\s*(?:varchar|text|integer|bigint|boolean|timestamp|decimal|numeric|jsonb?|\w*Enum)\(/,
			) *
				2 +
			hits(
				added,
				/\b(?:notInArray|inArray|ne|eq)\([^)]*\b[A-Z]\w+\.[A-Z]|\breason\b|Record<[A-Z]/,
			),
	},
	{
		id: "capacidade",
		affinity: /api|contract|contrato|integra|front/i,
		name: "Capacidade declarada",
		question:
			"O que o código declara oferecer existe e funciona em todos os lados do contrato?",
		steps: [
			"Confira rota, método, evento, opção de configuração e campo de formulário: declaração, implementação e uso.",
			"Em refatoração, compare a lista antiga com a nova e procure o que sumiu.",
		],
		proof: "a declaração e o lado que não a cumpre, ou o item removido que ainda é usado",
		notFinding: "remoção declarada pelo autor sem uso restante",
		signal: ({ added, removed }) =>
			hits(
				[...added, ...removed],
				/\b(?:features?|capabilit\w+|supports?\w*|sections?|questions?|methods|webhooks?|events?)\b\s*[:=(]/i,
			),
	},
	{
		id: "concorrencia",
		affinity: /database|repositor|queue|fila|flows?\b|fluxo/i,
		name: "Concorrência",
		question:
			"O que acontece se dois processos executarem este trecho ao mesmo tempo?",
		steps: [
			"Ache leitura seguida de gravação e veja se trava, condição na gravação ou índice único cobre o intervalo.",
			"No caminho que perde a disputa, confira se ele termina com o mesmo resultado do que venceu.",
		],
		proof: "a leitura ou gravação sem trava, as duas execuções e o estado final errado",
		notFinding:
			"trava tomada antes por quem chama, ou gravação condicionada ao estado lido",
		signal: ({ added }) =>
			hits(
				added,
				/transaction\(|for\(\s*["']update|\block\w*\b|onConflict|unique ?violation|lease|FOR UPDATE|SKIP LOCKED/i,
			) * 2,
	},
	{
		id: "repeticao",
		affinity: /queue|fila|job|webhook|integra|flows?\b|fluxo/i,
		name: "Repetição",
		question: "Se este caminho rodar duas vezes, o que dobra e o que se perde?",
		steps: [
			"Considere nova tentativa, clique duplo, evento reentregue, fila e tarefa agendada.",
			"Separe o que é estável entre tentativas (identificador, valor) do que é recalculado ou sobrescrito.",
		],
		proof: "a segunda execução e o que ela duplica, sobrescreve ou apaga",
		notFinding: "operação com chave estável que mantém o mesmo resultado",
		signal: ({ added, file }) =>
			hits(
				added,
				/\bretr(?:y|ies|yable)|attempt|idempoten|reenvi|webhook|\bqueue\b|\bcron\b/i,
			) + (/retry|queue|job|webhook|cron/i.test(file) ? 2 : 0),
	},
	{
		id: "falha-parcial",
		affinity: /flows?\b|fluxo|integra|queue|fila|payment|pagament/i,
		name: "Falha no meio do caminho",
		question:
			"Se uma etapa falhar no meio, o que já foi gravado ou enviado continua coerente?",
		steps: [
			"Para cada chamada externa ou gravação, siga o erro até quem o trata.",
			"Procure valor apagado por resposta incompleta (`?? null`), erro engolido e resultado sem o identificador da tentativa.",
		],
		proof: "a etapa que falha, o que ficou gravado antes e o estado errado que sobra",
		notFinding: "erro que desfaz tudo na mesma transação",
		signal: ({ added }) =>
			hits(
				added,
				/\bcatch\b|\bthrow\b|\?\?\s*null|allSettled|rollback|\.catch\(|isError|hasFailed/i,
			),
	},
	{
		id: "contrato",
		affinity: /database|schema|repositor|banco/i,
		name: "Contrato de dados",
		question: "Quem já grava ou lê este dado continua funcionando com a regra nova?",
		steps: [
			"Percorra cada uso listado em *Contratos alterados*, inclusive seeds, scripts e rotinas de carga.",
			"Confira se a regra compara o valor como o código o grava: maiúsculas, espaços, nulos, dados antigos.",
		],
		proof: "o uso que passa a falhar, ou dois valores que a regra trata errado",
		notFinding: "uso que já respeita a regra nova",
		signal: ({ changedContract, added }) =>
			(changedContract ? 10 : 0) +
			hits(
				added,
				/\bunique(?:Index|Key)?\s*\(|CREATE UNIQUE|\.notNull\(\)|NOT NULL/i,
			) *
				2,
	},
	{
		id: "correcao-de-dados",
		affinity: /database|schema|repositor|banco/i,
		name: "Correção de dados",
		question:
			"O script seleciona exatamente o conjunto que o sistema grava e pode rodar duas vezes?",
		steps: [
			"Compare o filtro do script com a regra usada em execução, condição por condição.",
			"Veja se ele regride estado, perde informação ao unir registros ou alcança outro cliente.",
		],
		proof: "um registro que o script altera errado ou deixa de fora",
		notFinding: "conjunto já restrito por uma tabela de candidatos",
		signal: ({ file, added }) =>
			isSql(file) || /backfill|migrat/i.test(file)
				? 6 + hits(added, /\b(?:update|delete|insert)\b/i)
				: 0,
	},
	{
		id: "contexto-de-execucao",
		affinity: /integra|security|segur|auth|credencia/i,
		name: "Credencial e contexto",
		question:
			"A conta, a credencial e o identificador são os mesmos do começo ao fim da cadeia?",
		steps: [
			"Siga credencial, conta, organização e usuário de quem chama até a última operação.",
			"Procure valor padrão silencioso, estado guardado entre requisições e identificador de outra entidade.",
		],
		proof: "o ponto em que o valor troca e a operação feita na conta ou entidade errada",
		notFinding:
			"filtro só por id único quando a linha já foi lida com o dono conferido",
		signal: ({ added }) =>
			hits(
				added,
				/\b(?:access)?token\b|secret|credential|api_?key|\b(?:account|tenant|organi[sz]ation|workspace|user|owner|external)_?id\b/i,
			),
	},
	{
		id: "valores",
		affinity: /payment|pagament|billing|financ|flows?\b|fluxo|report|relat/i,
		name: "Valores e cálculo",
		question: "O valor usado na decisão é o mesmo que é enviado, exibido e gravado?",
		steps: [
			"Siga o valor do cálculo ao uso e à gravação: unidade, moeda, arredondamento, bruto ou líquido, parte já consumida.",
			"Refaça a conta com um caso parcial e com um valor no limite.",
		],
		proof: "um exemplo numérico com o valor esperado e o obtido",
		notFinding: "arredondamento já definido em um só lugar",
		signal: ({ added }) =>
			hits(
				added,
				/\b\w*(?:amount|price|total|\bfee|cost|percent|balance|quantity|rate|discount)\w*\b.*[-+*/<>(]/i,
			),
	},
	{
		id: "comportamento-removido",
		affinity: /architect|arquitet|flows?\b|fluxo|api/i,
		name: "Comportamento removido",
		question:
			"O que o código antigo fazia continua sendo feito, ou deixou de ser preciso?",
		steps: [
			"Para cada validação, chamada, filtro ou tratamento de erro removido, ache quem assumiu.",
			"Mudou de lugar: confira se roda nos mesmos casos e na mesma ordem.",
		],
		proof: "a linha removida, o caso que ela cobria e o resultado errado agora",
		notFinding: "remoção pedida pela mudança ou caso que não pode mais acontecer",
		signal: ({ points, removed }) => {
			const gone = points?.["comportamento-removido"] ?? 0;
			return gone * 3 + Math.floor(hits(removed, GUARD) / 2);
		},
	},
	{
		id: "bordas",
		affinity: /api|contract|contrato|front|architect|arquitet/i,
		name: "Valores de borda",
		question:
			"O trecho funciona com vazio, nulo, zero, o último item e o limite exato?",
		steps: [
			"Escolha os valores que o tipo permite e o autor não previu: lista vazia, zero, texto em branco, data na virada do dia ou em outro fuso.",
			"Siga cada um até o fim; confira se zero ou vazio é tratado como ausente.",
		],
		proof: "o valor de entrada possível e o resultado errado",
		notFinding: "valor que o tipo ou a validação de entrada já impede",
		signal: ({ added }) => Math.min(3, hits(added, EDGE)),
	},
];
