/**
 * Serviço de classificação (biblioteca) — superfície OO sobre as funções puras.
 *
 * Mantém as funções exportadas (`classifyEntries`/`classifyRange`) para a API
 * pública e os testes; a classe devolve `Classification` (domínio).
 */

import type { AstFacts } from "../ast/types";
import type { HoundsmanConfig } from "../config";
import type { DiffSource } from "../diff-source";
import { Classification } from "../domain/classification";
import { classifyEntries, classifyRange, type parseEntries } from "../file-classifier";
import type { ChurnMap } from "../types";
import { ProjectFiles } from "./project-files";

/** Classificador de arquivos alterados por domínio de review. */
export class FileClassifier {
	private readonly config: HoundsmanConfig;
	private readonly files: ProjectFiles;

	/** `files` resolve o conteúdo das regras `classify: { type: "content" }`. */
	constructor(config: HoundsmanConfig, files: ProjectFiles = new ProjectFiles()) {
		this.config = config;
		this.files = files;
	}

	/** Classifica entradas já parseadas (`git diff --name-status`). */
	classify(
		entries: ReturnType<typeof parseEntries>,
		churn: ChurnMap = {},
		astFacts?: ReadonlyMap<string, AstFacts>,
	): Classification {
		return new Classification(
			classifyEntries(entries, this.config, churn, astFacts, this.files.reader()),
		);
	}

	/** Executa o diff e classifica os arquivos entre `base` e `head`. */
	classifyRange(
		base: string,
		head: string,
		diff?: DiffSource,
		astFacts?: ReadonlyMap<string, AstFacts>,
	): Classification {
		return new Classification(
			classifyRange(base, head, this.config, diff, astFacts, this.files.reader()),
		);
	}
}
