/**
 * API pública do `houndsman`.
 *
 * O consumidor importa daqui para definir a configuração do projeto
 * (`houndsman.config.ts`): watchdogs, tipos e helpers de autoria.
 */

export type {
	AiResult,
	AiUsage,
	ModelProvider,
	ModelRequest,
	ModelResponse,
} from "./core/ai";
export {
	AiBriefEnricher,
	AiClassifier,
	AiClient,
	AiContextSummarizer,
	AiPreAnalyzer,
	AiUsageBudget,
	AiUsageRecorder,
	AiVerifier,
	ModelFactory,
} from "./core/ai";
export { ArgParser } from "./core/arg-parser";
export { assetPath, OUTPUT_FORMAT_FILE } from "./core/assets";
export {
	changedAnchorLines,
	changedAnchors,
	changedNewLines,
	computeDelta,
	emptyDelta,
	parseHunks,
} from "./core/ast/diff";
export { buildImpact, resolveImport } from "./core/ast/impact";
export { AstParser, languageForPath } from "./core/ast/parser";
export { AstService } from "./core/ast/service";
export type {
	AstAnalysis,
	AstDelta,
	AstEntry,
	AstExport,
	AstFacts,
	AstFileBrief,
	AstImpact,
	AstImport,
	AstLanguage,
	AstSymbol,
	AstSymbolKind,
} from "./core/ast/types";
export { defaultRenderBrief, PROCEDURE, renderBrief } from "./core/brief";
export {
	BUILTIN_WATCHDOGS,
	builtinWatchdog,
	GENERAL_WATCHDOG_ID,
	generalWatchdog,
	mergeGeneralWatchdog,
} from "./core/builtins";
export {
	BUSINESS_SUMMARY_SCHEMA,
	type BusinessBriefInput,
	type BusinessContract,
	type BusinessFlow,
	type BusinessInput,
	type BusinessState,
	type BusinessSummary,
	type BusinessSummarySource,
	buildBusinessBrief,
	buildBusinessPromptPayload,
	buildBusinessSummary,
	parseBusinessSummary,
	renderBusinessLines,
	summarizeBusiness,
} from "./core/business-summary";
export type {
	BuildChangedScopeInput,
	ChangedScope,
	ChangedScopeSource,
	ChangedSymbol,
	FileChangedScope,
	LineRange,
	ScopeEntry,
} from "./core/changed-scope";
export {
	buildChangedScope,
	formatRanges,
	formatSymbols,
	isLineInScope,
	mergeRanges,
	summarizeScope,
} from "./core/changed-scope";
export type { ArtifactsCommandResult } from "./core/commands/artifacts";
export { runArtifactsCommand, runResumeCommand } from "./core/commands/artifacts";
export type {
	FindingsCommandResult,
	FindingsContextOptions,
} from "./core/commands/findings";
export { runFindingsCommand, runVerifyCommand } from "./core/commands/findings";
export { ProjectScaffolder } from "./core/commands/scaffold";
export type { StatusFindings, StatusResult } from "./core/commands/status";
export { pingStatus, readStatus } from "./core/commands/status";
export type {
	AiProviderKind,
	AiProviderOptions,
	HoundsmanAi,
	HoundsmanAiFeatures,
	HoundsmanAst,
	HoundsmanBudgets,
	HoundsmanConcurrency,
	HoundsmanConfig,
	HoundsmanConfigInput,
	HoundsmanHunt,
	HoundsmanPriority,
	HoundsmanStorage,
} from "./core/config";
export {
	DEFAULT_ALWAYS_INCLUDE_DOCS,
	DEFAULT_AST_MAX_FILE_BYTES,
	DEFAULT_AST_MAX_IMPACT_FILES,
	DEFAULT_HUNT_CONCURRENCY,
	DEFAULT_HUNT_RETRIES,
	DEFAULT_HUNT_TIMEOUT_MS,
	DEFAULT_JEV_CONCURRENCY,
	DEFAULT_MAKI_VERSION,
	DEFAULT_MAX_FILES_PER_BRIEF,
	defineHoundsmanConfig,
	resolveJevConcurrency,
	resolveMaxFilesPerBrief,
} from "./core/config";
export type { LoadedConfig } from "./core/config-loader";
export {
	CONFIG_FILE_CANDIDATES,
	loadConfig,
	resolveConfigPath,
} from "./core/config-loader";
export {
	collectChurn,
	collectDiff,
	type DiffSource,
	parseDiffIndex,
	parseNumstat,
} from "./core/diff-source";
export { DocDiscoverer } from "./core/doc-discoverer";
export { Classification } from "./core/domain/classification";
export { Diff } from "./core/domain/diff";
export { Watchdog } from "./core/domain/watchdog";
export { buildCarryover, mergeCarryover } from "./core/engine/carryover";
export { HoundsmanEngine } from "./core/engine/houndsman-engine";
export { ReviewScopeResolver } from "./core/engine/review-scope";
export { ReviewSession } from "./core/engine/review-session";
export type {
	ResolvedWorkspace,
	WorkspaceRequest,
} from "./core/engine/review-workspace";
export {
	mainRootOf,
	resolveReviewWorkspace,
} from "./core/engine/review-workspace";
export type { HoundsmanEnv } from "./core/env";
export { ENV_NAMES, env, readEnv } from "./core/env";
export {
	churnOf,
	classifyEntries,
	classifyRange,
	isExcludedPath,
	matchWatchdogs,
	parseEntries,
	selectByBudget,
	sortByRisk,
} from "./core/file-classifier";
export type {
	AnchorLocation,
	FindingAnchor,
	ReanchorStatus,
} from "./core/finding-anchor";
export {
	buildAnchor,
	fingerprintOf,
	hashKey,
	locateAnchor,
	normalizeLine,
	reanchor,
} from "./core/finding-anchor";
export type {
	BuildStateOptions,
	FileReader,
	FindingDecision,
	FindingExecState,
	FindingHistoryEntry,
	FindingIdResolution,
	FindingState,
	FindingsFilter,
	FindingsStateFile,
	FindingsSummary,
	FindingUpdate,
	SyncResult,
} from "./core/findings-state";
export {
	applyFindingUpdate,
	buildStateFromFindings,
	compareFindings,
	emptyState,
	FINDING_DECISIONS,
	FINDING_EXEC_STATES,
	FINDINGS_STATE_VERSION,
	Finding,
	FindingsRepository,
	FindingsState,
	FindingsStateStore,
	fileReader,
	filterFindings,
	newFindingId,
	reorder,
	resolveFindingId,
	summarize,
	syncState,
} from "./core/findings-state";
export type { GitResult, GitRunner } from "./core/git-runner";
export type {
	BusinessDecision,
	CheckCoverage,
	CheckVerdict,
	HuntEvent,
	HuntReport,
	HuntRunnerOptions,
	HuntTotals,
	HuntWatchdogResult,
	InstallMakiOptions,
	InstallMakiResult,
	MakiBinary,
	MakiBinarySource,
	MakiInstallManifest,
	MakiModel,
	MakiProcessRunner,
	MakiRunMetrics,
	MakiRunRequest,
	MakiRunResult,
	MakiUsage,
	ReviewCheck,
	ReviewRule,
	RuleCheck,
} from "./core/hunt";
export {
	briefRules,
	businessScore,
	chooseBusinessSummary,
	expectedReviewItems,
	extractJsonObject,
	HuntRunner,
	houndsmanKeyEnvFor,
	installMaki,
	MAKI_API_KEY_ENV,
	MAKI_DISALLOWED_TOOLS,
	MAKI_REVIEW_SYSTEM_PROMPT,
	makiArgs,
	makiCurrentFile,
	makiInstallDir,
	makiSourceLabel,
	makiToolsRoot,
	mapPool,
	mergeFindings,
	mergeRuleChecks,
	metricsFrom,
	missingReviewItems,
	missingRuleChecks,
	parseMakiOutput,
	parseReviewChecks,
	parseRuleChecks,
	probeMakiVersion,
	readMakiInstall,
	renderChecklistSuffix,
	renderHuntPrompt,
	renderResumeSuffix,
	renderRetrySuffix,
	requireMakiBinary,
	requireMakiModel,
	resolveMakiBinary,
	resolveMakiModel,
	SpawnMakiRunner,
	summarizeChecks,
	summarizeRuleChecks,
	uninstallMaki,
	withInferredRule,
} from "./core/hunt";
export {
	CORE_DIR,
	CORE_SKILL_DIR,
	displayPath,
	OUTPUT_FORMAT_PATH,
	PROJECT_DIR,
	relFromRoot,
} from "./core/paths";
export { ProjectConfig } from "./core/project-config";
export { checkRegistry } from "./core/registry-check";
export { BriefRenderer } from "./core/renderers/brief-renderer";
export { ManifestWriter } from "./core/renderers/manifest-writer";
export { RESUME_MAX_CHARS, renderReviewResume } from "./core/renderers/resume-renderer";
export type { Clock } from "./core/services/clock";
export { systemClock } from "./core/services/clock";
export { FileClassifier } from "./core/services/file-classifier";
export { FixBatchBuilder } from "./core/services/fix-batch-builder";
export type { GhResult, GhRunner } from "./core/services/gh-client";
export { GhClient } from "./core/services/gh-client";
export { GitRepository } from "./core/services/git-repository";
export type {
	PrRefs,
	PrResolveResult,
	PullRequestInfo,
} from "./core/services/pr-resolver";
export { PrResolver } from "./core/services/pr-resolver";
export { ProjectFiles } from "./core/services/project-files";
export { Verifier } from "./core/services/verifier";
export type {
	EnsureWorktreeInput,
	EnsureWorktreeResult,
	RemoveWorktreeResult,
	WorktreeEntry,
	WorktreeManagerOptions,
} from "./core/services/worktree-manager";
export {
	branchSlug,
	parseWorktreeList,
	repoSlug,
	WorktreeManager,
} from "./core/services/worktree-manager";
export {
	createMemoryStorage,
	createStorage,
} from "./core/storage/factory";
export { FileStorageProvider } from "./core/storage/file/file-storage";
export {
	buildRepoIdentity,
	normalizeRemote,
	resolveRepoIdentity,
} from "./core/storage/repo-identity";
export { SQLiteStorageProvider } from "./core/storage/sqlite/sqlite-storage";
export type {
	ArtifactKind,
	ArtifactRecord,
	CreateReviewInput,
	RepoIdentity,
	ReviewPatch,
	ReviewRecord,
	ReviewStatus,
	StorageProvider,
	WriteArtifactInput,
} from "./core/storage/types";
export { ReviewWorkArea } from "./core/storage/work-area";
export type {
	ChurnMap,
	ClassifyRule,
	FileChurn,
	FileStatus,
	FileStatusMap,
	Rule,
	Severity,
	WatchdogDefinition,
	WatchdogMeta,
	WatchdogRenderArgs,
	WatchdogRenderCandidate,
	WatchdogRenderContext,
} from "./core/types";
export {
	defineWatchdog,
	SEVERITY_EMOJI,
	SEVERITY_ORDER,
	severityRank,
} from "./core/types";
export { applyConfidence, applyJev, summarizeVerify, verifyLocal } from "./core/verify";
export {
	findWatchdog,
	getWatchdog,
	getWatchdogContext,
	WatchdogRegistry,
} from "./core/watchdog-registry";
export type { ServerOptions } from "./server";
export { createRequestHandler, HoundsmanServer, startServer } from "./server";
export type {
	DeleteRunResult,
	RunDetail,
	RunListItem,
} from "./server/run-repository";
export { RunRepository } from "./server/run-repository";
