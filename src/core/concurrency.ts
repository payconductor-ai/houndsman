/**
 * Pool de concorrência mínimo (biblioteca).
 *
 * Mantém no máximo `limit` promessas ativas e preserva a ordem dos resultados.
 * Não trata erros: o chamador decide se cada item falha isoladamente.
 */

/** Limita quantas execuções de `fn` rodam juntas, em ordem de chegada. */
export function limited<A extends unknown[], R>(
	limit: number,
	fn: (...args: A) => Promise<R>,
): (...args: A) => Promise<R> {
	let running = 0;
	const queue: (() => void)[] = [];
	return async (...args) => {
		if (running >= Math.max(1, limit)) {
			// Quem termina passa a vaga adiante, sem liberar a contagem.
			await new Promise<void>((resolve) => queue.push(resolve));
		} else {
			running++;
		}
		try {
			return await fn(...args);
		} finally {
			const next = queue.shift();
			if (next) next();
			else running--;
		}
	};
}

/** Executa `mapper` para cada item com concorrência limitada. */
export async function mapPool<T, R>(
	items: readonly T[],
	limit: number,
	mapper: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
	const results = new Array<R>(items.length);
	if (items.length === 0) return results;

	let next = 0;
	const workers = Array.from(
		{ length: Math.max(1, Math.min(limit, items.length)) },
		async () => {
			while (true) {
				const index = next++;
				if (index >= items.length) return;
				results[index] = await mapper(items[index], index);
			}
		},
	);
	await Promise.all(workers);
	return results;
}
