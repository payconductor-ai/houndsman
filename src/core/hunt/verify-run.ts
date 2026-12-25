/**
 * Etapa de verificação de uma revisão: monta o contexto, executa o verificador
 * sobre os relatórios do staging e grava `verification.json`.
 */

import { adjudicateReports, isPointless } from "../adjudication";
import { AstParser } from "../ast/parser";
import { GENERAL_WATCHDOG_ID } from "../builtins";
import type { HoundsmanConfig } from "../config";
import { collectDismissals } from "../dismissal-memory";
import type { ReviewContext } from "../engine/review-context";
import { RunArtifacts } from "../engine/run-artifacts";
import { authorTextOf } from "../pr-context";
import { ProjectConfig } from "../project-config";
import type { Finding } from "../report-builder";
import { SOURCE_PATHSPECS } from "../services/git-repository";
import type { VerificationFile } from "../verification";
import { findWatchdog } from "../watchdog-registry";
import type { CostCap } from "./cost-cap";
import { buildDossier, type CodeMatch, unchangedQuotes } from "./dossier";
import {
	FindingVerifier,
	type FindingVerifierOptions,
	type VerifyEvent,
} from "./finding-verifier";

export type VerifyRunOptions = Pick<
	FindingVerifierOptions,
	| "runner"
	| "direct"
	| "model"
	| "apiKeyEnv"
	| "apiKey"
	| "concurrency"
	| "timeoutMs"
	| "retries"
> & {
	base: string;
	head: string;
	/** Consulta os descartes anteriores do repositório (default: sim). */
	memory?: boolean;
	/** Teto de custo compartilhado com a busca. */
	costCap?: CostCap;
	onEvent?: (event: VerifyEvent) => void;
};

const SIGNAL: Record<string, string> = {
	"fora-do-escopo": "a linha citada não foi alterada nesta PR",
	"ausencia-sem-prova": "afirma uma ausência sem mostrar a busca que a comprova",
	"ausencia-contraria-fato": "contradiz um fato verificado do projeto",
	"filtro-sem-prova": "afirma que um filtro nunca casa sem mostrar o valor gravado",
	"premissa-sem-prova": "parte de uma premissa que o próprio texto não prova",
	"veredito-positivo": "o texto parece dizer que está tudo certo",
	inconclusivo: "o próprio texto pede confirmação",
	"evidencia-nao-confirmada": "o trecho citado não foi encontrado no arquivo",
	"linha-inexistente": "a linha citada não existe no arquivo",
};

/** Verifica os achados do staging; `null` quando não há o que verificar. */
export async function verifyStagedFindings(
	ctx: ReviewContext,
	config: HoundsmanConfig,
	options: VerifyRunOptions,
): Promise<VerificationFile | null> {
	const artifacts = new RunArtifacts(ctx.storage, ctx.review, ctx.work);
	const classification = artifacts.classification();
	const ids = [
		...Object.keys(classification.watchdogs),
		...artifacts
			.manifestWatchdogs()
			.flatMap((watchdog) => watchdog.chunks.map((chunk) => chunk.id)),
	];
	const readFile = ctx.files.cachedReader();
	// O finalize descarta estes de qualquer jeito: verificá-los só gastaria.
	const reports = ctx.work.readFindings(ids).reports.map((report) => ({
		...report,
		findings: report.findings.filter((finding) => !isPointless(finding, readFile)),
	}));
	if (!reports.some((report) => report.findings.length > 0)) return null;

	const project = new ProjectConfig(config);
	const readBase = ctx.git.baseReader(options.base, options.head);
	const scope = classification.changedScope ?? {};
	const factsFor = (watchdogId: string): readonly string[] =>
		findWatchdog(
			config,
			watchdogId.startsWith(`${GENERAL_WATCHDOG_ID}.`)
				? GENERAL_WATCHDOG_ID
				: watchdogId,
		)?.facts ?? [];
	// As heurísticas da adjudicação entram como suspeitas, não como sentença.
	const flagsOf = (watchdogId: string, finding: Finding): string[] => {
		const result = adjudicateReports(
			[{ watchdogId, reviewedFiles: [], skipped: [], findings: [finding] }],
			{
				scope,
				deleted: classification.deleted,
				readFile,
				readBase,
				factsFor,
			},
		);
		const known = unchangedQuotes(finding, { readFile, readBase });
		return [
			...[...result.rejected, ...result.unverified].map(
				(item) => SIGNAL[item.reason] ?? item.reason,
			),
			...(known.length > 0
				? [
						`linhas citadas que já existiam iguais antes da PR: ${known
							.slice(0, 3)
							.map((line) => `\`${line.slice(0, 120)}\``)
							.join(", ")}`,
					]
				: []),
		];
	};
	const parser = new AstParser();
	const headSha = ctx.git.resolveSha(options.head);
	const search = (names: readonly string[]): readonly CodeMatch[] =>
		ctx.git.searchWords(headSha, names, SOURCE_PATHSPECS);
	const severityOf = (watchdogId: string, finding: Finding): string =>
		(finding.ruleId &&
			findWatchdog(config, watchdogId.replace(/\.\d+$/, ""))?.rules.find(
				(rule) => rule.id === finding.ruleId,
			)?.severity) ||
		finding.severity;
	const diff = ctx.git.collectDiff(options.base, options.head, {
		maxPerFileChars: Number.POSITIVE_INFINITY,
	});
	const documents = Object.keys(classification.files).filter((file) =>
		/\.mdx?$/i.test(file),
	);
	const verifier = new FindingVerifier({
		runner: options.runner,
		root: ctx.root,
		model: options.model,
		apiKeyEnv: options.apiKeyEnv,
		apiKey: options.apiKey,
		concurrency: options.concurrency,
		timeoutMs: options.timeoutMs,
		retries: options.retries,
		context: {
			projectName: config.projectName,
			authorText: authorTextOf(
				ctx.work.readContextRaw() ??
					ctx.storage.readArtifact(ctx.review.id, "context.json")?.content ??
					null,
			),
			documents,
			facts: project.facts,
		},
		scope,
		readFile,
		requirements: artifacts.requirements()?.items,
		diffOf: (file) => diff.byFile.get(file) ?? "",
		memory:
			options.memory === false
				? []
				: collectDismissals(ctx.storage, ctx.review.repoKey),
		flagsOf,
		direct: options.direct,
		dossierOf: (findings) =>
			buildDossier(findings, {
				readFile,
				readBase,
				parse: (file, content) => parser.parseFile(file, content),
				search,
			}),
		isBlocking: (watchdogId, finding) =>
			severityOf(watchdogId, finding) === "blocking",
		costCap: options.costCap,
		onEvent: options.onEvent,
	});
	options.costCap?.startVerification();
	const file = await verifier.run(reports);
	ctx.work.writeVerification(file);
	return file;
}
