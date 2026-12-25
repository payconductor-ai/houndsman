/**
 * Configuração do maki usada só pelas sessões do houndsman.
 *
 * O maki não tem opção de linha de comando para o raciocínio, e sem ele o modelo
 * responde sem comparar. A pasta própria evita alterar a configuração pessoal do usuário.
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { houndsmanHome } from "../storage/paths";

/** Níveis do maki: off, minimal, low, medium, high, xhigh, max. */
export const MAKI_THINKING = "medium";

const CONTENT = `-- Gerado pelo houndsman: vale só para as revisões dele.
maki.setup({ always_thinking = "${MAKI_THINKING}" })
`;

/** Grava a configuração e devolve as variáveis que apontam o maki para ela. */
export function makiConfigEnv(home = houndsmanHome()): Record<string, string> {
	const root = join(home, "maki-config");
	const file = join(root, "maki", "init.lua");
	const isCurrent = (): boolean => {
		try {
			return readFileSync(file, "utf8") === CONTENT;
		} catch {
			return false;
		}
	};
	if (!isCurrent()) {
		mkdirSync(join(root, "maki"), { recursive: true });
		writeFileSync(file, CONTENT);
	}
	return process.platform === "win32" ? { APPDATA: root } : { XDG_CONFIG_HOME: root };
}
