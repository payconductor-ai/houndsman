/** Versão do pacote instalado (lida do `package.json`, sem carregar a config). */

import pkg from "../../package.json";

export const VERSION: string = pkg.version;
