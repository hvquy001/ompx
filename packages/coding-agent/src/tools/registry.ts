import type { AgentOptions, AgentTelemetryConfig, AgentTool, AgentToolContext } from "@oh-my-pi/pi-agent-core";
import type { ThinkingLevel } from "@oh-my-pi/pi-agent-core/thinking";
import type { ToolConversationState } from "./tool-state";
import type { FetchImpl, ImageContent, Message, Model, ServiceTierByFamily, ToolChoice } from "@oh-my-pi/pi-ai";
import { logger } from "@oh-my-pi/pi-utils";
import type { AdvisorConsultResult } from "../advisor";
import type { NamedSecretEntry } from "../secrets/obfuscator";
import type { AsyncJobManagerApi } from "../async/job-manager";
import type { NotifyBatch } from "../async/notify";
import type { Rule } from "../capability/rule";
import type { EffectiveExtensionRoots } from "../capability/types";
import { CodeGraphExploreTool, CodeGraphIndexTool, CodeGraphInitTool } from "../codegraph/tools";
import type { EvalPreludeDefinition } from "../eval/preludes";
import type { PromptTemplate } from "../config/prompt-templates";
import type { Settings } from "../config/settings";
import type { DuoExecutionScope, DuoHandoffResult, DuoPhaseChangeResult, DuoStatus } from "../duo";
import { DuoChangePhaseTool, DuoEscalateTool, DuoHandoffTool } from "../duo";
import { EditTool } from "../edit";
import { checkPythonKernelAvailability } from "../eval/py/kernel";
import type { ToolPathWithSource } from "../extensibility/custom-tools";
import type {
	BeforeSubagentSpawnEvent,
	BeforeSubagentSpawnEventResult,
	PreparedExtension,
	TodoBackendChange,
} from "../extensibility/extensions/types";
import type { Skill, SkillRediscoveryHost } from "../extensibility/skills";
import type { GoalModeState, GoalRuntime } from "../goals";
import { CreateGoalTool, GetGoalTool, GoalTool, UpdateGoalTool } from "../goals/tools/goal-tool";
import type { HindsightSessionState } from "../hindsight/state";
import type { LocalProtocolOptions } from "../internal-urls";
import { KanbanTool } from "../kanban/tool";
import type { DaemonCompletionEvent } from "../daemon/protocol";
import { LspTool } from "../lsp/tool";
import type { MCPManagerApi, MCPToolScope } from "../mcp";
import { MEMORY_BACKEND_TOOL_NAMES } from "../memory-backend/tool-names";
import type { MnemopiSessionState } from "../mnemopi/state";
import type { OrchestratorModeState } from "../orchestrator-mode/state";
import type { PlanModeState } from "../plan-mode/state";
import { startPreviewServer } from "../product-preview";
import type { PreviewFeedback } from "../product-preview/types";
import type { CallContext, SpotlightSession } from "../spotlight/types";
import type { AgentLifecycleApi } from "../registry/agent-lifecycle";
import type { AgentRegistryApi } from "../registry/agent-registry";
import type { SecretVaultLike } from "../secrets/vault";
import type { AgentSessionHandle } from "../session/agent-session-handle";
import type { ArtifactManagerApi } from "../session/artifacts";
import type { PromptCacheEntry } from "../session/cache-warmer";
import type { AsyncNotifyEntry, AsyncNotifySource } from "../session/async-notify";
import type { ClientBridge } from "../session/client-bridge";
import type { CostGateApi } from "../session/cost-gate";
import type { CustomMessage } from "../session/transcript/messages";
import type { UsageStatistics } from "../session/session-entries";
import type { SessionManager } from "../session/session-manager";
import type { ShakeMode } from "../session/compaction";
import type { TimeBudgetSnapshot } from "../session/time-budget";
import type { ToolChoiceQueue } from "../session/tool-choice-queue";
import type { TurnSignalService, WorkPhase } from "../signals/index";
import { TaskTool } from "../task";
import type { MacOSSandboxRelaunchResult } from "../task/omp-command";
import type { PerCallModelAdvertisement } from "../task/model-approval";
import type { AgentOutputManager } from "../task/output-manager";
import type { PromptCacheFanout } from "../task/prompt-cache-fanout";
import { type AgentDefinition, canSpawnAtDepth } from "../task/types";
import { countToolsForAutoDiscovery } from "../tool-discovery/mode";
import {
	type DiscoverableTool,
	type DiscoverableToolSearchIndex,
	type DiscoverableToolSource,
	isMCPToolName,
	resolveEffectiveToolDiscoveryMode,
} from "../tool-discovery/tool-index";
import type { WorkPoolYieldItem } from "../task/workpool-yield";
import type { EventBus } from "../utils/event-bus";
import { WebSearchTool } from "../web/search";
import { WorkflowTool } from "../workflow";
import type { WorkspaceRoot } from "../workspace-roots";
import type { WorkspaceTree } from "../workspace-tree";
import { DSM_REFERENCES, type DsmReferenceOwner } from "../disasm/reference-owner";
import { AskTool } from "./ask";
import { AstEditTool } from "./ast-edit";
import { AstGrepTool } from "./ast-grep";
import { BashTool } from "./bash";
import { BrowserJevTool } from "./browser-jev-tool";
import { jevEndpoint } from "../jev/systemone";
import { NativeBrowserComputerTool } from "./browser-native-computer";
import { type BuiltinToolName, type HiddenToolName, normalizeToolName, normalizeToolNames } from "./builtin-names";
import { type CheckpointState, CheckpointTool, type CompletedRewindState, RewindTool } from "./checkpoint";
import { CompactTool } from "./compact";
import { ConsultTool } from "./consult";
import { ContextNotesTool, NewContextTool } from "./context-notes";
import { DebugTool } from "./debug";
import { EvalTool } from "./eval";
import { resolveEvalBackends } from "./eval-backends";
import { GithubTool } from "./gh";
import { GitlabTool } from "./gl";
import { GlobTool } from "./glob";
import { GrepTool } from "./grep";
import { isIrcEnabled } from "../irc/messaging";
import { FindTool, isFindEnabled } from "./jfind";
import { IrcTool } from "./irc";
import { JobTool } from "./job";
import { JevScoutTool } from "./jev-scout";
import { LearnTool } from "./learn";
import { LoopTool } from "./loop";
import { MacOSSandboxTool } from "./macos-sandbox";
import { ManageSkillTool } from "./manage-skill";
import { MemoryEditTool } from "./memory-edit";
import { MemoryRecallTool } from "./memory-recall";
import { MemoryReflectTool } from "./memory-reflect";
import { MemoryRetainTool } from "./memory-retain";
import { OrchestratorModeTool } from "./orchestrator-mode";
import { wrapToolWithMetaNotice } from "./output-meta";
import { createPresentTool } from "./present";
import { RateLearningTool } from "./rate-learning";
import { ReadTool } from "./read";
import { createReportToolIssueTool } from "./report-tool-issue";
import { type PlanProposalHandler, ResolveTool, specialToolCommands } from "./resolve";
import { reportFindingTool } from "./review";
import { SearchToolBm25Tool } from "./search-tool-bm25";
import { SecretsTool } from "./secrets";
import { SecurityScanTool } from "./security-scan";
import { ShakeTool } from "./shake";
import { SuperReviewTool } from "./super-review";
import { supportsExternalThinking, ThinkTool } from "./think";
import { TodoTool } from "./todo";
import { supportsVideoRead, VideoReadTool } from "./video-read";
import { WriteTool } from "./write";
import type * as VibeTools from "./vibe";
import { WaitTool } from "./wait";
import { isMountableAsToolCommand, resolveToolCommand, type ToolCommandState } from "./tool-commands";
import { YieldTool } from "./yield";
import { specialToolApplies } from "./special-tools";
import {
	cfgAskEnabled,
	cfgAstEditEnabled,
	cfgAstGrepEnabled,
	cfgCheckpointEnabled,
	cfgDebugEnabled,
	cfgFindEnabled,
	cfgGithubEnabled,
	cfgGitlabEnabled,
	cfgGlobEnabled,
	cfgGrepEnabled,
	cfgSecurityEnabled,
	cfgTodoEnabled,
	cfgToolsCommands,
	cfgToolsEssentialOverride,
	cfgWebSearchEnabled,
} from "./settings";
import { cfgAutolearnEnabled } from "../autolearn/settings";
import { cfgBashEnabled } from "../exec/settings";
import { cfgEditMode } from "../edit/settings";
import { cfgCompactionExperimentalContextManagement, cfgCompactionMethodOrder } from "../session/context-settings";
import { cfgPythonInterpreter } from "../eval/settings";
import { cfgExternalThinking } from "../session/settings";
import { cfgGoalEnabled } from "../goals/settings";
import { cfgLspEnabled } from "../lsp/settings";
import { cfgMcpNamespaceThreshold } from "../mcp/settings";
import { cfgMemoryBackend } from "../memory-backend/settings";
import { cfgTaskMaxRecursionDepth } from "../task/settings";
import { cfgLearningEnabled } from "../learning/settings";
import { cfgBrowserEnabled, cfgBrowserNativeComputerEnabled } from "./browser/settings";
import { cfgAdvisorConsult, cfgAdvisorEnabled } from "../advisor/settings";
import { cfgWorkflowEnabled } from "../workflow/settings";
import { cfgCodegraphEnabled } from "../codegraph/settings";
import type { RawSseDebugBuffer } from "../debug/raw-sse-buffer";
import type { StructuredSubagentSchemaMode } from "../task/task-details";
import type { TodoApplyOutcome, TodoPhase } from "./details/todo";

/** Tool type (AgentTool from pi-ai) */
export type Tool = AgentTool<any, any, any>;

export type ContextFileEntry = {
	path: string;
	content: string;
	depth?: number;
};

/** Image attachment handle exposed to tools for user-facing labels such as `Image #1`. */
export type ImageAttachmentEntry = {
	label: string;
	uri: string;
	image: ImageContent;
	/** Existing content-addressed file path containing the original image bytes. */
	sourcePath: string;
};

export type {
	DiscoverableTool,
	DiscoverableToolSearchIndex,
	DiscoverableToolSearchResult,
	DiscoverableToolSource,
} from "../tool-discovery/tool-index";

/** Scheduling result of an agent-initiated compaction request (the `compact` tool). */
export type ToolCompactionRequest =
	| { status: "scheduled" }
	| { status: "already-scheduled" }
	| { status: "unavailable"; detail: string };

/** Threshold check result for compaction considered while a tool is blocking. */
export type ToolWaitingCompactionCheck =
	| { status: "scheduled" }
	| { status: "already-scheduled" }
	| { status: "not-needed" }
	| { status: "unavailable"; detail: string };

/** Scheduling result of an agent-initiated shake request (the `shake` tool). */
export type ToolShakeRequest =
	| { status: "scheduled" }
	| { status: "already-scheduled" }
	| { status: "unavailable"; detail: string };

/**
 * A late LSP diagnostics result that arrived after the edit/write tool already
 * returned. Surfaced to the model and the transcript via
 * {@link ToolSession.queueDeferredDiagnostics}, batched through the session
 * yield queue like background-job results.
 */
export interface DeferredDiagnosticsEntry {
	/** Absolute path the diagnostics belong to (the renderer shortens it). */
	path: string;
	/** One-line severity summary, e.g. "2 errors". */
	summary: string;
	/** Formatted, ready-to-display diagnostic lines. */
	messages: string[];
	/** True when any message is error severity. */
	errored: boolean;
	/**
	 * Evaluated at injection time (in the dispatcher's stale check): drop the entry
	 * when a newer mutation to the same file has superseded it, so the model never
	 * sees diagnostics for stale content.
	 */
	isStale(): boolean;
}

/** Browser annotation submitted from the visible overlay while the agent is running or idle. */
export interface BrowserAnnotationEntry {
	tab: string;
	url: string;
	title?: string;
	text: string;
	screenshot: { data: string; mimeType: string };
	/** Durable copy of `screenshot` on disk, readable after the inline image leaves context. */
	screenshotPath?: string;
	timestamp: number;
}

/** Structural loop scheduler surface for the `loop` tool. Session `LoopManager`
 *  satisfies this without a tools↔session import cycle. */
export interface ToolLoopManager {
	schedule(options: { prompt: string; intervalMs: number; count: number }): { readonly id: string };
	cancelAll(): void;
	readonly activeCount: number;
}

/** A file write reported through {@link ToolSession.recordFileChange}. */
export interface FileChangeReport {
	/** Absolute path. */
	path: string;
	/** Reporting tool (`edit`, `write`, `ast_edit`, `lsp`, `task`, `bash`, `eval`). */
	tool: string;
	before: string | null;
	after: string | null;
	/** Agent whose work this is, when not the reporting session's own (isolated subagent merge-back). */
	agent?: { agent: string; parent?: string };
}

/** Session context for tool factories */
export interface ToolSession {
	/** Current working directory */
	cwd: string;
	/** Child checkout selected for this cwd at the last system-prompt build. Never starts discovery. */
	getActiveRepoRoot?: () => string | undefined;
	/** Agent-owned database references, released independently from other sessions. */
	[DSM_REFERENCES]?: DsmReferenceOwner;
	/** Cost gate of the session tree, forwarded to subagents. */
	costGate?: CostGateApi;
	/** Additional workspace directories beyond cwd (multi-root), forwarded to subagents. */
	additionalDirectories?: string[];
	/** Managed secret vault; injected as env into bash and listed (masked) by the secrets tool. */
	secretVault?: SecretVaultLike;
	/**
	 * Scrub every secret the session knows (secrets.yml, secret-shaped env,
	 * vault entries, vault key material, built-in credential patterns) out of
	 * text a tool sends to a third-party service on its own — the provider
	 * context is obfuscated by the SDK, a tool's own outbound call is not.
	 * Undefined when secrets are disabled or nothing is configured.
	 */
	redactOutboundText?: (text: string) => string;
	/** Whether UI is available */
	hasUI: boolean;
	/** Whether `ask` can reach a human. Defaults to `hasUI`. */
	canPromptUser?: boolean;
	/** Keep `ask` in a headless fork's roster; execution still requires UI. */
	advertiseHeadlessAsk?: boolean;
	/** Register the `vibe_*` tools in a `/tan` clone of a vibe-mode parent; every call fails. */
	advertiseVibeTools?: boolean;
	/** The user approves `cfg://` writes for this session (top-level TUI session only). */
	settingsApproval?: boolean;
	/**
	 * Replies render in omp's own transcript (the top-level interactive session, terminal or Tern);
	 * false for print, RPC, ACP, and subagent sessions. See `CreateAgentSessionOptions.tuiTranscript`.
	 */
	tuiTranscript?: boolean;
	/** Allow ordinary bash/eval calls to promote after their foreground window (default true). */
	timedPromotion?: boolean;
	/** Inherited from the root host, including in subagents. Omitted by headless embeddings. */
	readonly backgroundLifecycle?: "interactive" | "externalHost";
	/** An external host that waits for shell jobs with a finite `timeout` (`-p --wait-async`). */
	readonly waitShellJobs?: boolean;
	/** A subagent that cannot hand off must finish its anonymous jobs. */
	readonly strictJobScope?: boolean;
	/** Whether this session has begun disposal. */
	isDisposed?: () => boolean;
	/**
	 * Suppress the spawn specialization/coordination advisory appended to `task`
	 * results. Set by internal/programmatic callers (e.g. the commit agent's
	 * file-analysis fan-out) whose results are consumed by code — not by a model
	 * orchestrating further spawns — so the nudge would only be noise.
	 */
	suppressSpawnAdvisory?: boolean;
	/** Optional fetch implementation injected into the URL read pipeline (tests, proxies). Defaults to global fetch. */
	fetch?: FetchImpl;
	/** Provider credential resolver forwarded unchanged to restricted child sessions. */
	getApiKey?: AgentOptions["getApiKey"];
	/** Current session whose stored credential affinities should seed a child session. */
	getCredentialSourceSessionId?: () => string | undefined;
	/** Skip subprocess-kernel availability checks and warmup */
	skipPythonPreflight?: boolean;
	/** Pre-loaded context files (AGENTS.md, etc) */
	contextFiles?: ContextFileEntry[];
	/** No context files beyond `contextFiles`, not even for additional workspace roots (forwarded to subagents) */
	noContextFiles?: boolean;
	/** Pre-loaded workspace tree (forwarded to subagents to skip re-scanning) */
	workspaceTree?: WorkspaceTree;
	/** Tagged workspace roots (--be/--fe/--add-dir), forwarded to subagents. */
	workspaceRoots?: WorkspaceRoot[];
	/** Pre-loaded skills */
	skills?: readonly Skill[];
	/** Skill names an extension hid from the session's `<skills>` listing; subagents inherit them as hidden. */
	hiddenSkillNames?: ReadonlySet<string>;
	/**
	 * Frozen skill-URI hint visibility: snapshot taken at the last system-prompt
	 * rebuild. Tools with a provider-side `skill://` hint read this instead of
	 * the live `skillful` setting so the tool prefix stays byte-stable between
	 * rebuilds (mid-session `/skillful` toggles ride the prompt, not the prefix).
	 */
	skillHintVisible?: boolean;
	/**
	 * Frozen `find` availability for the `grep`/`glob`/`bash` hints: snapshot
	 * taken at the last system-prompt rebuild, so withdrawing `find` mid-session
	 * (a judge rejection under `find.enabled: auto`) leaves the tool prefix
	 * byte-stable. Undefined outside a managed session; tools then read
	 * {@link isToolActive}.
	 */
	findHintVisible?: boolean;
	/** Rediscover live session skills after a tool mutates their backing files. */
	refreshSkills?: () => Promise<void>;
	/** The session as the holder `skill://` rediscovers through when a skill's files are gone. */
	skillRediscoveryHost?: () => SkillRediscoveryHost;
	/** Pre-loaded prompt templates */
	promptTemplates?: PromptTemplate[];
	/** Pre-loaded rules (forwarded to subagents to skip re-discovery). */
	rules?: Rule[];
	/**
	 * This session's agent-scoped applicable rule set — rulebook + always-apply
	 * + triggered TTSR rules, already bucketed against this session's `agents`
	 * frontmatter. Distinct from {@link rules} (the full unfiltered discovery
	 * result forwarded to children): this is what `rule://` resolution needs so
	 * a subagent-only rule stays readable from inside that subagent, instead of
	 * only from the top-level session's process-global snapshot.
	 */
	activeRules?: readonly Rule[];
	/**
	 * Pre-discovered extension source paths. Forwarded to subagents so they
	 * skip the FS scan but still re-bind extensions to their own session-scoped
	 * `ExtensionAPI` (cwd, eventBus, runtime). Inline extension factories
	 * (`<inline-N>`) are NOT included — those are session-local.
	 */
	extensionPaths?: string[];
	/** Imported extension factories safe to rebind in child sessions. */
	preparedExtensions?: PreparedExtension[];
	/**
	 * Session-local extension roots for task-tool construction and post-startup
	 * sub-discovery: explicit SDK roots, discovery mode, and configured
	 * `extensions:`. A provider (not a stored value) so it is materialized live
	 * per discovery call — a runtime override or settings reload is reflected,
	 * never a construction-time snapshot. Keeps the task surface byte-identical
	 * to the scoped load. A standalone function, never a `this`-bound method:
	 * subagents forward it as is, and a parked subagent keeps it for revival
	 * after its parent is gone.
	 */
	effectiveExtensionRoots?: () => EffectiveExtensionRoots;
	/**
	 * Pre-discovered custom-tool source paths from `.omp/tools/`, `.claude/tools/`,
	 * plugins, etc. Forwarded to subagents so they skip the FS scan but still
	 * re-bind tools to their own session-scoped `CustomToolAPI`.
	 */
	customToolPaths?: ToolPathWithSource[];
	/** Whether LSP integrations are enabled */
	enableLsp?: boolean;
	/** Whether LSP is limited to navigation and diagnostics. */
	lspReadOnly?: boolean;
	/** Whether this invocation may expose IRC. `false` removes it even for subagents. */
	enableIrc?: boolean;
	/**
	 * Whether MCP capabilities may be forwarded to child sessions. `false`
	 * prohibits inherited-manager and process-global MCP fallback.
	 */
	enableMCP?: boolean;
	/** Whether an edit-capable tool is available in this session (controls hashline output) */
	hasEditTool?: boolean;
	/** Event bus for tool/extension communication */
	eventBus?: EventBus;
	/**
	 * Root-scoped bus for `task:subagent:*` observability frames. The root
	 * session creates it; every spawned subagent session inherits it, so RPC
	 * and HUD surfaces see spawns at any depth without crossing into another
	 * root session's traffic.
	 */
	subagentEventBus?: EventBus;
	/** Output schema for structured completion (subagents). */
	outputSchema?: unknown;
	/** Enforcement policy for {@link outputSchema}; defaults to legacy permissive behavior. */
	outputSchemaMode?: StructuredSubagentSchemaMode;
	/** Whether to include the yield tool by default */
	requireYieldTool?: boolean;
	/** Prewalk claims `todo` (its plan nudge + todo gate need it): offered whatever `todo.enabled` says,
	 *  including in yield-gated (subagent) registries. */
	prewalkOwnsTodo?: boolean;
	/**
	 * Constrain the active set to the caller's explicit built-in names (plus a
	 * required yield tool). Suppresses automatic tool-set expansion.
	 */
	restrictToolNames?: boolean;
	/** Restricted session that admits its bound extensions' tools; restricted task subagents inherit it. */
	allowRestrictedExtensionTools?: boolean;
	/** Task recursion depth (0 = top-level, 1 = first child, etc.) */
	taskDepth?: number;
	/** Active-work time budget snapshot; only the main session returns one. */
	getTimeBudgetSnapshot?: () => TimeBudgetSnapshot | null;
	/**
	 * This session is a `/tan` fork. Its wait guidance keeps waiting while the
	 * assignment is blocked on a job or service, instead of steering it away
	 * from back-to-back waits like a top-level session.
	 */
	tanFork?: boolean;
	/** This session belongs to an advisor: a subagent at the primary's depth, bound by subagent-only settings. */
	advisor?: boolean;
	/** Get this agent's eval executor session ID; keys its retained JS/Python/Ruby/Julia state. */
	getEvalSessionId?: () => string | null;
	/** Get session file */
	getSessionFile: () => string | null;
	/**
	 * Owning journal; full SDK managers also supply registered identity, the
	 * cost ledger (`appendModelUsage`) without changing advisor-local IDs, and
	 * the recap journal the archive's recaps view reads (`getRecapJournalPath`).
	 */
	sessionManager?: Pick<SessionManager, "appendCustomEntry" | "ensureOnDisk" | "flush" | "getBranch" | "getEntries"> &
		Partial<
			Pick<
				SessionManager,
				| "getSessionId"
				| "getLeafId"
				| "appendModelUsage"
				| "getArtifactsDir"
				| "getSessionStorageDirs"
				| "getStorage"
				| "branchNavigationRevision"
				| "getRecapJournalPath"
			>
		>;
	/**
	 * Session-owned raw SSE capture, shared with the `/debug` report. Optional:
	 * helper and standalone contexts without one simply forgo `/debug` capture.
	 */
	rawSseDebugBuffer?: RawSseDebugBuffer;
	/** Get eval kernel owner ID for session-scoped retained-kernel cleanup. */
	getEvalKernelOwnerId?: () => string | null;
	/** Current enabled eval prelude definitions. */
	getEvalPreludes?: () => readonly EvalPreludeDefinition[];
	/**
	 * Eval preludes frozen into the system prompt and eval description at the
	 * last base rebuild. Mid-session toggles ride a hidden notice instead of
	 * rewriting the provider cache prefix.
	 */
	getAdvertisedEvalPreludes?: () => readonly EvalPreludeDefinition[];
	/** Reject new eval work once session disposal has started. */
	assertEvalExecutionAllowed?: () => void;
	/** Track tool-owned eval work so session disposal can await/abort it like direct session eval runs. */
	trackEvalExecution?<T>(execution: Promise<T>, abortController: AbortController): Promise<T>;
	/** Get tool-state session ID (distinct from the owning session for advisors). */
	getSessionId?: () => string | null;
	/**
	 * Session id the Kanban runtime registers boards under (`AgentSession.sessionId`).
	 * Diverges from {@link getSessionId} whenever a provider session id is active,
	 * so board lookups MUST use this one.
	 */
	getKanbanSessionId?: () => string | null;
	/** Id of the main session a session's spawns join when it holds one other than its own (see `spawnRootSessionId`). */
	getRootSessionId?: () => string | undefined;
	/** Get Hindsight runtime state for this agent session. */
	getHindsightSessionState?: () => HindsightSessionState | undefined;
	/** Get Mnemopi runtime state for this agent session. */
	getMnemopiSessionState?: () => MnemopiSessionState | undefined;
	/** Agent identity used for IRC routing. Returns the registry id (e.g. "Main", "AuthLoader"). */
	getAgentId?: () => string | null;
	/**
	 * True when context is queued for this agent that the next loop boundary
	 * would inject: pending IRC asides, idle-flushable yield-queue entries
	 * (other jobs' async-results), or queued steering messages. Blocking waits
	 * (`job` poll) return early so the boundary can inject it instead of
	 * sitting blind.
	 */
	hasPendingAgentAsides?: () => boolean;
	/** Owning session identity for operations that change a live agent's state. */
	getAgentSession?: () => AgentSessionHandle | undefined;
	/** Parent cache identity for sibling sharing; the child stores it independently of its initial model, and each request consumes it only when its own model opts in. */
	getPromptCacheKey?: () => string | undefined;
	/** Lets subagents this session starts together write their shared prompt-cache head once (see `task/prompt-cache-fanout.ts`). */
	promptCacheFanout?: PromptCacheFanout;
	/** Prompt cache entry the session's latest main-loop request wrote, while still current (see `AgentSession.promptCacheEntry`). */
	getPromptCacheEntry?: () => PromptCacheEntry | undefined;
	/** Whether something besides the current turn starts this agent's next one (see `AgentSession.hasWakeAfterTurn`). */
	hasWakeAfterTurn?: () => boolean;
	/** Look up a registered tool by name (used by the eval js backend's tool bridge). */
	getToolByName?: (name: string) => AgentTool | undefined;
	/** Look up an enabled tool through the eval bridge's normal permission pipeline. */
	getToolForEvalBridge?: (name: string) => AgentTool | undefined;
	/** Current session context for eval-bridged tool execution. */
	getToolContext?: () => AgentToolContext | undefined;
	/** Tool names the eval description advertises as callable from cells; frozen with the cached prompt prefix. */
	getAdvertisedEvalToolNames?: () => readonly string[];
	/** Return whether a built-in tool is active in this turn's tool set. */
	isToolActive?: (name: string) => boolean;
	/** Update the active built-in tool predicate when a session changes tools mid-run. */
	setActiveToolNames?: (names: Iterable<string>) => void;
	/** Canonical map containing every registered tool exactly once. */
	toolRegistry?: Map<string, Tool>;
	/** Tool command presentation state backed by {@link toolRegistry}: which tools run as bash commands. */
	toolCommands?: ToolCommandState;
	/** Agent registry for IRC routing across live sessions. */
	agentRegistry?: AgentRegistryApi;
	/** Idle→parked→revive lifecycle owner; lets explicit cancellation stop a non-job-backed agent registration. Default: AgentLifecycleManager.global(). */
	agentLifecycle?: () => AgentLifecycleApi;
	/** The session directory (`<session>` beside `<session>.jsonl`); `local://` resolves under it. */
	getArtifactsDir?: () => string | null;
	/** Get the ArtifactManager backing this session (shared across parent + subagents). */
	getArtifactManager?: () => ArtifactManagerApi | null;
	/** Claim a spill id and file (`local://<id>.log`) for session-scoped truncated output. */
	allocateOutputArtifact?: () => Promise<{ id?: string; path?: string }>;
	/** Get session spawns */
	getSessionSpawns: () => string | null;
	/** Session-scoped agent definitions (user-tagged model pseudonyms) merged after discovered agents. */
	getSessionAgents?: () => readonly AgentDefinition[];
	/** Explicit grants passed into the child registry, never into its task prompt. */
	getNamedSecrets?: () => readonly NamedSecretEntry[];
	/** Parent's placeholder key location, when separate from the installation default. */
	secretKeyDir?: string;
	/**
	 * Session agents baked into the current base prompt surface. The task
	 * description lists these instead of the live set so tagging a model
	 * mid-session does not mutate the provider tool prefix; the delta rides a
	 * hidden notice. Absent when the embedder has no base-prompt surface.
	 */
	advertisedSessionAgents?: () => readonly AgentDefinition[];
	/**
	 * Per-call model roles baked into the current base prompt surface. The task
	 * and eval descriptions list these instead of live settings so another
	 * instance's role edit does not mutate the provider tool prefix; a real
	 * rebuild absorbs the delta. Absent when the embedder has no surface.
	 */
	advertisedPerCallModel?: () => PerCallModelAdvertisement | undefined;
	/** Get resolved model string if explicitly set for this session */
	getModelString?: () => string | undefined;
	/** Get the current session model context window, regardless of how it was chosen */
	getActiveModelContextWindow?: () => number | undefined;
	/** Get the current session model string, regardless of how it was chosen */
	getActiveModelString?: () => string | undefined;
	/**
	 * Replace configured secrets in `text` with this session's placeholders before
	 * the tool reports text outside the session.
	 */
	obfuscate?: (text: string) => string;
	/** Get the current session model object (provider/api capabilities), regardless of how it was chosen. */
	getActiveModel?: () => Model | undefined;
	/** The session's effective thinking level (the resolved level under `auto`); subagent spawns never exceed it. */
	getThinkingLevel?: () => ThinkingLevel | undefined;
	/** Get the session's live per-family service tiers (undefined = none). Source of truth for subagent `tier.subagent: inherit`. */
	getServiceTierByFamily?: () => ServiceTierByFamily | undefined;
	/**
	 * Fires `before_subagent_spawn` on this session's extensions before a child's
	 * model resolves. `signal` cancels awaiting handlers. Undefined when the
	 * session has no extension runner.
	 */
	emitBeforeSubagentSpawn?(
		event: BeforeSubagentSpawnEvent,
		signal?: AbortSignal,
	): Promise<BeforeSubagentSpawnEventResult | undefined>;
	/** Auth storage for passing to subagents (avoids re-discovery) */
	authStorage?: import("../session/auth-storage").AuthStorage;
	/** Model registry for passing to subagents (avoids re-discovery) */
	modelRegistry?: import("../config/model-registry").ModelRegistry;
	/** Agent output manager for unique agent:// IDs across task invocations */
	agentOutputManager?: AgentOutputManager;
	/** Manager of this session's root, shared only with that root's subagents. */
	asyncJobManager?: AsyncJobManagerApi;
	/** MCP manager visible to subagents without relying on the process-global singleton. */
	mcpManager?: MCPManagerApi;
	/** This session's view of {@link mcpManager}; subagents it spawns start from it. Unset for the owner. */
	mcpToolScope?: MCPToolScope;
	/** MCP servers this session is limited to (agent `mcp:`); absent = every server, empty = none. */
	mcpServers?: readonly string[];
	/** Brings this session's MCP tools up to its shared manager's current view; set for sessions following a manager they do not own (the owner is refreshed by the manager itself). */
	syncMCPTools?: () => Promise<void>;
	/** Local protocol root to propagate to nested subagents and eval-created agents. */
	localProtocolOptions?: LocalProtocolOptions;
	/** Settings instance for passing to subagents */
	settings: Settings;
	/** Plan mode state (if active) */
	getPlanModeState?: () => PlanModeState | undefined;
	/** Orchestrator mode state (if active) */
	getOrchestratorModeState?: () => OrchestratorModeState | undefined;
	/** Duo auto model switch status (if a duo controller exists). */
	getDuoStatus?: () => DuoStatus | undefined;
	/** Switch Safe orchestrator mode for the active agent session. */
	setOrchestratorModeState?: (
		state: OrchestratorModeState | undefined,
		options?: { persistModeChange?: boolean; restorePreviousTools?: boolean; reuseRestoreSnapshot?: boolean },
	) => void | Promise<void>;
	/** Path of the session's active plan reference (e.g. `local://<title>.md`); defaults to `local://PLAN.md`. */
	getPlanReferencePath?: () => string;
	/** Get a bounded parent conversation snapshot for delegated subagents. */
	getCompactContext?: () => string;
	/** Goal mode state (if active or paused) */
	getGoalModeState?: () => GoalModeState | undefined;
	/** Goal runtime for the active agent session. */
	getGoalRuntime?: () => GoalRuntime | undefined;
	/** Get cumulative session usage statistics (input/output tokens, cost). */
	getUsageStatistics?: () => UsageStatistics;
	/** Current per-turn token budget {total, spent, hard} for the eval `budget` helper. */
	getTurnBudget?: () => { total: number | null; spent: number; hard: boolean };
	/** Record output tokens consumed by an eval-spawned subagent toward the current turn budget. */
	recordEvalSubagentUsage?: (output: number) => void;
	/** Bridge to the connected client (e.g. ACP editor host). Tools should route fs/terminal/permission requests through this when available. */
	getClientBridge?: () => ClientBridge | undefined;
	/** Get cached todo phases for this session. */
	getTodoPhases?: () => TodoPhase[];
	/** Replace cached todo phases for this session. */
	setTodoPhases?: (phases: TodoPhase[]) => void;
	/** Append a durable custom branch entry for tool-owned session state. */
	appendCustomEntry?: (customType: string, data?: unknown) => string;
	/** Mark the session as blocked inside a subagent wait tool. */
	enterSubagentWait?: () => void;
	/** Release a prior subagent wait marker, flushing held steering at depth zero. */
	exitSubagentWait?: () => void;
	/** Whether MCP tool discovery is active for this session. */
	isMCPDiscoveryEnabled?: () => boolean;
	/** Get MCP tools activated by prior search_tool_bm25 calls. */
	getSelectedMCPToolNames?: () => string[];
	/** Merge MCP tool selections into the active session tool set. */
	activateDiscoveredMCPTools?: (toolNames: string[]) => Promise<string[]>;
	// ── Generic tool discovery (unified — covers built-in + MCP + extension) ──
	/** Whether any form of tool discovery is active (tools.discoveryMode !== "off" or mcp.discoveryMode). */
	isToolDiscoveryEnabled?: () => boolean;
	/** Get all hidden-but-discoverable tools for search_tool_bm25 prompts. */
	getDiscoverableTools?: (filter?: { source?: DiscoverableToolSource }) => DiscoverableTool[];
	/** Get the cached generic discoverable search index. */
	getDiscoverableToolSearchIndex?: () => DiscoverableToolSearchIndex;
	/** Get tool names activated by prior search_tool_bm25 calls (all sources). */
	getSelectedDiscoveredToolNames?: () => string[];
	/** Merge tool selections into the active session tool set. */
	activateDiscoveredTools?: (toolNames: string[]) => Promise<string[]>;
	/**
	 * Replace the todo list from outside the `todo` tool: update the cache and
	 * record it on the session branch. Direct `todo` calls persist via their
	 * toolResult entry; callers that produce none (the eval bridge, Cursor sync)
	 * use this so branch rehydration agrees with the in-memory list.
	 */
	commitTodoPhases?: (phases: TodoPhase[]) => void;
	/** Put a `todo` call's change to the selected backend, committing it when the backend accepts or when no backend decides. */
	applyTodoChange?: (
		change: TodoBackendChange,
		commit: () => void,
		signal?: AbortSignal,
	) => TodoApplyOutcome | Promise<TodoApplyOutcome>;
	/** Active workpool items whose incremental yields complete the current turn. */
	getWorkPoolYieldItems?: () => readonly WorkPoolYieldItem[];
	/** A workpool worker for the session's whole life, batch active or not; fixes its `yield` shape. */
	workPoolWorker?: boolean;
	/** The `i` intent the model wrote on a tool call of the current turn, by call ID. */
	getToolCallIntent?: (toolCallId: string) => string | undefined;
	/**
	 * What the agent is doing at a tool call, as the Spotlight experiment ranks output for it: the session's task,
	 * the call's intent, the turn's text before the call and the last bash commands, each cut to
	 * `CONTEXT_FIELD_CHARS`. `source` is the command/code/`read <path>` that produced the output.
	 */
	getCallContext?: (toolCallId: string, source: string) => CallContext;
	/**
	 * The model's context as it stands, converted as it is sent: the Spotlight experiment counts as already seen only
	 * the lines still in it (whatever a compaction, prune, clear or branch move took out does not count).
	 */
	getContextMessages?: () => readonly Message[];
	/** Records a call into an eval prelude, so the session can send that prelude's first-call guide. */
	noteEvalPreludeCall?: (name: string) => void;
	/** The Spotlight experiment's handle on this session; present only while `spotlight.experiment.enabled`. */
	spotlight?: SpotlightSession;
	/** Replace the active workpool item contract and refresh its provider-facing prompt. */
	setWorkPoolYieldItems?: (items: readonly WorkPoolYieldItem[]) => Promise<void>;
	/** The tool-choice queue used to force forthcoming tool invocations and carry invocation handlers. */
	getToolChoiceQueue?(): ToolChoiceQueue;
	/** Build a model-provider-specific ToolChoice that targets the named tool, or undefined if unsupported. */
	buildToolChoice?(toolName: string): ToolChoice | undefined;
	/** Steer a hidden custom message into the conversation (e.g. a preview reminder). */
	steer?(message: { customType: string; content: string; details?: unknown }): void;
	/** Peek the currently in-flight tool-choice queue directive's invocation handler. Used by
	 *  `resolve` and `reject` to reach the pending action. */
	peekQueueInvoker?(): ((input: unknown) => Promise<unknown> | unknown) | undefined;
	/** Peek the most-recently registered non-forcing pending preview invoker. `resolve` and
	 *  `reject` dispatch to it so a staged preview resolves
	 *  WITHOUT forcing tool_choice — the agent-loop's SoftToolRequirement lifecycle owns
	 *  reminder injection and escalation. */
	peekPendingInvoker?(): ((input: unknown) => Promise<unknown> | unknown) | undefined;
	/** Clear stale pending preview markers when a resolution dispatch cannot run them. */
	clearPendingInvokers?(): void;
	/** Peek the plan-proposal handler installed by plan mode. `propose` dispatches the
	 *  written plan title to it. */
	peekPlanProposalHandler?(): PlanProposalHandler | undefined;
	/** Register or clear the plan-proposal handler. Passing `null` clears it. */
	setPlanProposalHandler?(handler: PlanProposalHandler | null): void;
	/** Get active checkpoint state if any. */
	getCheckpointState?: () => CheckpointState | undefined;
	/** Set or clear active checkpoint state. */
	setCheckpointState?: (state: CheckpointState | null) => void;
	/** Get the most recent completed rewind, if this session just rewound a checkpoint. */
	getLastCompletedRewind?: () => CompletedRewindState | undefined;

	/**
	 * What this conversation accumulated through its tools (snapshots, conflict
	 * history, diagnostics already shown, repeat-read counts). Created on first
	 * use by {@link getToolConversationState}; a session copied from another MUST
	 * set its own so the two never share it.
	 */
	state?: ToolConversationState;

	/** Queue a hidden message to be injected at the next agent turn. */
	queueDeferredMessage?(message: CustomMessage): void;
	/** Request a compaction at the next turn boundary. Returns scheduling status. */
	requestCompaction?(reason: string, options?: { focus?: string }): ToolCompactionRequest;
	/** Check whether blocking waits should schedule compaction at the next turn boundary. */
	considerCompactionWhileWaiting?(reason: string, options?: { focus?: string }): ToolWaitingCompactionCheck;
	/** Request a context shake at the next turn boundary. Returns scheduling status. */
	requestShake?(mode: ShakeMode): ToolShakeRequest;
	/** Request the macOS sandbox supervisor to relaunch this session with extra sandbox allowlist roots. */
	requestMacOSSandboxRelaunch?(paths: string[]): MacOSSandboxRelaunchResult;
	/** Queue a daemon service completion for the owning session. */
	queueLaunchCompletion?(notification: DaemonCompletionEvent): Promise<void>;
	/**
	 * Opens the channel for the `notify` matches of a background job this session started: each batch
	 * sent through it reaches the session as a notice, delivered like the job's result. Absent where
	 * no session can take the notices; `bash` then refuses `notify`.
	 */
	openAsyncNotify?(job: AsyncNotifySource): (batch: NotifyBatch) => void;
	/**
	 * Queue one batch of `notify` matches from a supervised service this session owns (`entry.owner`),
	 * as it arrives from the daemon. Absent where no session can take the notices; `bash` then
	 * refuses `notify` on a service.
	 */
	queueServiceNotify?(entry: AsyncNotifyEntry): void;
	/** Register cleanup that runs when this session is disposed; returns a handle that removes the cleanup. */
	registerDisposeCallback?(callback: () => void): (() => void) | void;
	/** Register cleanup that runs when this ToolSession adopts a different session ID. */
	registerSessionChangeCallback?(callback: () => void): (() => void) | void;
	/** Queue late LSP diagnostics (arrived after an edit/write returned) to be shown
	 *  in the transcript and delivered to the model at the next yield, like background
	 *  job results. */
	queueDeferredDiagnostics?(entry: DeferredDiagnosticsEntry): void;
	/** Queue browser annotation feedback from the visible overlay; wakes idle agents like async job results. */
	queueBrowserAnnotation?(entry: BrowserAnnotationEntry): void;
	/** Queue product-preview side-ask/comment/answer feedback into the owner session. */
	queuePreviewFeedback?(feedback: PreviewFeedback): void;
	/** Bump and return the session-global mutation counter for `path`. Edit/write
	 *  tools call this on every file mutation so stale late-diagnostics can be dropped. */
	bumpFileMutationVersion?(path: string): number;
	/** Read the current session-global mutation counter for `path` (0 if never mutated). */
	getFileMutationVersion?(path: string): number;
	/**
	 * Journal a file write made by this agent's edit tools (full contents; `null` = file absent),
	 * so selective commits (`/commit`, the eval `commit` namespace) can attribute its lines.
	 * Never throws.
	 */
	recordFileChange?(change: FileChangeReport): void;
	/** Get the active OpenTelemetry config so subagent dispatch can forward
	 *  the parent's tracer/hooks with the subagent's own identity stamped. */
	getTelemetry?: () => AgentTelemetryConfig | undefined;
	/** Return image attachments visible to tools for resolving labels such as `Image #1`. */
	getImageAttachments?: () => ImageAttachmentEntry[];
	/**
	 * "Phone a friend": ask the always-watching advisor a question mid-turn and
	 * block until it settles. Always resolves with a discriminated
	 * `AdvisorConsultResult` carrying the per-prompt attempt history —
	 * `answered` on success, otherwise the precise failure cause. Used by the
	 * `consult` tool.
	 */
	consultAdvisor?: (question: string, signal?: AbortSignal) => Promise<AdvisorConsultResult>;
	/** Fire-and-forget consult; advisor answers later through its advice channel. */
	consultAdvisorAsync?: (question: string) => boolean;
	/** Whether an advisor runtime is currently live for this session. */
	isAdvisorActive?: () => boolean;
	/**
	 * Whether this session will run an advisor at all. Resolved, not raw:
	 * `advisor.enabled` defaults off for models that opt out (see
	 * `resolveAdvisorEnabled`), so the raw setting would leak a dead `consult`
	 * tool into those sessions.
	 */
	isAdvisorEnabled?: () => boolean;
	/** Handoff an approved duo planner/takeover turn back to the executor. */
	duoHandoffToExecutor?: (resolution: string, scope?: DuoExecutionScope) => Promise<DuoHandoffResult>;
	/** Session-scoped TypeSafe turn classifier; undefined when signals are disabled or have no key. */
	turnSignals?: TurnSignalService;
	/** Escalate an executor turn back to the duo planner. */
	duoEscalateToPlanner?: (reason: string) => Promise<"ok" | "unavailable">;
	/** Move the duo session into another work phase (`duo_change_phase`). */
	duoChangePhase?: (phase: WorkPhase, reason?: string) => Promise<DuoPhaseChangeResult>;
	/** Session-scoped loop scheduler for the `loop` tool. Iterations are delivered as
	 *  follow-up turns; all loops are cancelled on session dispose/reset. Undefined in
	 *  sessions that cannot host loops (e.g. secondary in-process sessions). */
	getLoopManager?: () => ToolLoopManager | undefined;
	/** Resolve a session-authorized client `video_id` to its local video file path for `video_read`. */
	resolveVideoAttachment?: (videoId: string) => string | undefined;
	/** Total inline media bytes already in conversation history toward the 512 MiB `video_read` request limit. */
	getVideoInlineMediaBytes?: () => number;
	/** Persist a durable session copy of an attached or read video/audio file under `local://`. */
	keepMediaFile?: (
		absolutePath: string,
		kind: "video" | "audio",
	) => Promise<{ url: string; filePath: string } | undefined>;
}

export type ToolFactory = (session: ToolSession) => Tool | null | Promise<Tool | null>;

export type BuiltinToolLoadMode = "essential" | "discoverable";

export const DUO_TOOL_NAMES = ["duo_handoff", "duo_escalate", "duo_change_phase"] as const;
export type DuoToolName = (typeof DUO_TOOL_NAMES)[number];
export function isDuoToolName(name: string): name is DuoToolName {
	return (DUO_TOOL_NAMES as readonly string[]).includes(name);
}

/** Default essential tool names when tools.essentialOverride is empty. */
export const DEFAULT_ESSENTIAL_TOOL_NAMES: readonly string[] = [
	"orchestrator_mode",
	"read",
	"bash",
	"wait",
	"edit",
	"write",
	"glob",
	// Search is used in nearly every coding turn; hiding it forces a discovery call
	// that changes the tool list mid-session and busts prefix prompt caches.
	"grep",
	"eval",
	"task",
	"todo",
	"secrets",
	"super_review",
	"codegraph_explore",
] as const;

/**
 * Resolve the active essential built-in tool names from settings.
 * Returns `tools.essentialOverride` if non-empty (filtered to known built-ins),
 * otherwise `DEFAULT_ESSENTIAL_TOOL_NAMES`.
 */
export function computeEssentialBuiltinNames(settings: Settings): string[] {
	const override = cfgToolsEssentialOverride.get(settings) ?? [];
	const cleaned = normalizeToolNames(override.map(name => name.trim()).filter(Boolean));
	if (cleaned.length > 0) {
		return cleaned.filter(name => name in BUILTIN_TOOLS);
	}
	return [...DEFAULT_ESSENTIAL_TOOL_NAMES];
}

/**
 * Filter the initial active tool set when `tools.discoveryMode === "all"`.
 *
 * Non-essential discoverable built-ins are hidden — the model rediscovers them
 * via `search_tool_bm25` and activates them on demand. A tool survives hiding
 * when it is essential, explicitly requested, restored from a prior selection,
 * or required by a forced tool_choice feature (`forceActive`). The last case is
 * load-bearing: a named tool_choice (e.g. the eager `todo` prelude) must
 * reference a tool present in the request, or the provider rejects it with 400.
 */
export function filterInitialToolsForDiscoveryAll(
	initialToolNames: string[],
	opts: {
		loadModeOf: (name: string) => BuiltinToolLoadMode | undefined;
		essentialNames: ReadonlySet<string>;
		explicitlyRequested: ReadonlySet<string>;
		restored: ReadonlySet<string>;
		forceActive: ReadonlySet<string>;
	},
): string[] {
	return initialToolNames.filter(name => {
		const loadMode = opts.loadModeOf(name);
		if (!loadMode) return true; // not a built-in — leave MCP/custom/extension to existing logic
		if (loadMode === "essential") return true;
		if (opts.essentialNames.has(name)) return true;
		if (opts.explicitlyRequested.has(name)) return true;
		if (opts.restored.has(name)) return true;
		if (opts.forceActive.has(name)) return true;
		return false;
	});
}

/**
 * Public callable factory map. External callers may invoke `BUILTIN_TOOLS.read(session)` or
 * `BUILTIN_TOOLS[name](session)` to construct a tool directly.
 */
export const BUILTIN_TOOLS: Record<BuiltinToolName | "rate_learning" | "sandbox", ToolFactory> = {
	orchestrator_mode: s => new OrchestratorModeTool(s),
	duo_handoff: s =>
		new DuoHandoffTool(async (resolution, scope) => {
			return (await s.duoHandoffToExecutor?.(resolution, scope)) ?? "no-controller";
		}, s.turnSignals),
	duo_escalate: s => new DuoEscalateTool(async reason => (await s.duoEscalateToPlanner?.(reason)) ?? "unavailable"),
	duo_change_phase: s =>
		new DuoChangePhaseTool(async (phase, reason) => (await s.duoChangePhase?.(phase, reason)) ?? "unavailable"),
	read: s => new ReadTool(s),
	security_scan: s => new SecurityScanTool(s),
	bash: s => new BashTool(s),
	edit: s => new EditTool(s),
	ast_grep: s => new AstGrepTool(s),
	ast_edit: s => new AstEditTool(s),
	ask: AskTool.createIf,
	debug: DebugTool.createIf,
	eval: s => new EvalTool(s),
	sandbox: s => new MacOSSandboxTool(s),
	github: GithubTool.createIf,
	gitlab: GitlabTool.createIf,
	glob: s => new GlobTool(s, { rootPathAlias: true }),
	grep: s => new GrepTool(s),
	find: s => new FindTool(s),
	lsp: LspTool.createIf,
	codegraph_init: s => new CodeGraphInitTool(s),
	codegraph_index: s => new CodeGraphIndexTool(s),
	codegraph_explore: s => new CodeGraphExploreTool(s),
	jev_scout: s => new JevScoutTool(s),
	kanban: KanbanTool.createIf,
	browser_use: s => new NativeBrowserComputerTool(s),
	browser_jev: s => new BrowserJevTool(s),
	checkpoint: CheckpointTool.createIf,
	rewind: RewindTool.createIf,
	compact: CompactTool.createIf,
	shake: ShakeTool.createIf,
	context_notes: ContextNotesTool.createIf,
	new_context: NewContextTool.createIf,
	task: s => TaskTool.create(s),
	wait: s => new WaitTool(s),
	workflow: s => WorkflowTool.create(s),
	job: s => new JobTool(s),
	loop: LoopTool.createIf,
	irc: IrcTool.createIf,
	todo: s => new TodoTool(s),
	secrets: SecretsTool.createIf,
	web_search: s => new WebSearchTool(s),
	search_tool_bm25: SearchToolBm25Tool.createIf,
	write: s => new WriteTool(s),
	memory_edit: MemoryEditTool.createIf,
	retain: MemoryRetainTool.createIf,
	recall: MemoryRecallTool.createIf,
	reflect: MemoryReflectTool.createIf,
	learn: LearnTool.createIf,
	rate_learning: RateLearningTool.createIf,
	manage_skill: ManageSkillTool.createIf,
	consult: s => new ConsultTool(s),
	super_review: s => new SuperReviewTool(s),
	// Session-receiving factory: enqueue preview feedback into the owner yieldQueue.
	present: s =>
		createPresentTool({
			startServer: startPreviewServer,
			deliverFeedback: s.queuePreviewFeedback ? feedback => s.queuePreviewFeedback?.(feedback) : undefined,
		}),
};

export const HIDDEN_TOOLS: Record<HiddenToolName, ToolFactory> = {
	think: () => new ThinkTool(),
	yield: s => new YieldTool(s),
	report_finding: () => reportFindingTool,
	report_tool_issue: s => createReportToolIssueTool(s),
	resolve: s => new ResolveTool(s),
	goal: s => new GoalTool(s),
	get_goal: s => new GetGoalTool(s),
	create_goal: s => new CreateGoalTool(s),
	update_goal: s => new UpdateGoalTool(s),
	video_read: s => new VideoReadTool(s),
};

export type ToolName = BuiltinToolName;

export const CODEX_GOAL_HIDDEN_TOOL_NAMES = ["get_goal", "create_goal", "update_goal"] as const;
export const GOAL_HIDDEN_TOOL_NAMES = ["goal", ...CODEX_GOAL_HIDDEN_TOOL_NAMES] as const;

export function isGoalHiddenToolName(name: string): boolean {
	return GOAL_HIDDEN_TOOL_NAMES.some(goalToolName => goalToolName === name);
}

function isCodexGoalHiddenToolName(name: string): boolean {
	return CODEX_GOAL_HIDDEN_TOOL_NAMES.some(goalToolName => goalToolName === name);
}

/**
 * Built-ins whose registration follows live settings through the session's built-in
 * reconcile. Memory-backend tools other than `learn` follow `memory.backend` through
 * the memory backend's own tool replacement instead.
 */
export const SETTINGS_GATED_BUILTIN_TOOL_NAMES: readonly BuiltinToolName[] = (
	Object.keys(BUILTIN_TOOLS) as BuiltinToolName[]
).filter(name => name === "learn" || !(MEMORY_BACKEND_TOOL_NAMES as readonly string[]).includes(name));

/** Built-in tool selection {@link createTools} constructs for a session under its current settings. */
export interface BuiltinToolPlan {
	/** Explicit request after auto-includes; undefined selects every allowed built-in. */
	readonly requestedTools: string[] | undefined;
	/** Built-in and hidden tool names to construct, in construction order. */
	readonly names: string[];
	/** Session restriction plus settings gate shared by construction and live reconcile. */
	isAllowed(name: string): boolean;
}

function canUseTaskTool(session: Pick<ToolSession, "settings" | "taskDepth">): boolean {
	return canSpawnAtDepth(cfgTaskMaxRecursionDepth.get(session.settings), session.taskDepth ?? 0);
}

/** Whether startup can begin the agent scan for the requested built-in task tool. */
export function isBuiltinTaskPlanned(
	session: Pick<ToolSession, "settings" | "taskDepth" | "restrictToolNames">,
	toolNames?: readonly string[],
): boolean {
	return (
		canUseTaskTool(session) &&
		(toolNames === undefined
			? session.restrictToolNames !== true
			: toolNames.some(name => normalizeToolName(name) === "task"))
	);
}

/**
 * Resolve which built-in tools `session` gets for `toolNames` under the current
 * settings. Shared by {@link createTools} and the live settings reconcile so both
 * honor explicit lists, `restrictToolNames`, and task depth identically.
 */
export function resolveBuiltinToolPlan(session: ToolSession, toolNames?: string[]): Promise<BuiltinToolPlan> {
	return buildBuiltinToolPlan(session, toolNames);
}

async function buildBuiltinToolPlan(
	session: ToolSession,
	toolNames?: string[],
	resolveAutoFind?: CreateToolsOptions["resolveAutoFind"],
): Promise<BuiltinToolPlan> {
	for (const name of toolNames ?? []) {
		if (name === "hub" || name === "launch") {
			logger.warn("Configured tool was removed; use wait, proc://, or agent:// instead", { name });
		}
	}
	const restrictToolNames = session.restrictToolNames === true;
	const includeYield = session.requireYieldTool === true;
	const enableLsp = session.enableLsp ?? true;
	const requestedTools = restrictToolNames
		? normalizeToolNames(toolNames ?? [])
		: toolNames
			? normalizeToolNames(toolNames)
			: undefined;
	const goalEnabled = cfgGoalEnabled.get(session.settings);
	const goalModeActive = !restrictToolNames && goalEnabled && session.getGoalModeState?.()?.enabled === true;
	const externalThinkingActive =
		cfgExternalThinking.get(session.settings) && supportsExternalThinking(session.getActiveModel?.());
	const videoReadActive = !restrictToolNames && supportsVideoRead(session.getActiveModel?.());
	if (goalModeActive && requestedTools) {
		for (const name of GOAL_HIDDEN_TOOL_NAMES) {
			if (!requestedTools.includes(name)) requestedTools.push(name);
		}
	}
	const backends = resolveEvalBackends(session);
	const allowPython = backends.python;
	const allowJs = backends.js;
	const skipEvalPreflight = session.skipPythonPreflight === true;
	// Eval tool is enabled if ANY backend is reachable. JS needs no preflight, so
	// we only probe Python when JS is disabled — otherwise allowEval is
	// already true and per-backend availability is checked at first invocation.
	let pythonAvailable = true;
	const evalRequested = requestedTools === undefined || requestedTools.includes("eval");
	if (!skipEvalPreflight && !allowJs && evalRequested) {
		if (allowPython) {
			const availability = await logger.time(
				"createTools:pythonCheck",
				checkPythonKernelAvailability,
				session.cwd,
				cfgPythonInterpreter.get(session.settings)?.trim() || undefined,
				{ settings: session.settings },
			);
			pythonAvailable = availability.ok;
			if (!availability.ok) {
				logger.warn("Python kernel unavailable and JS backend disabled", { reason: availability.reason });
			}
		}
	}

	const effectivePythonAllowed = allowPython && pythonAvailable;
	// Eval is exposed whenever any backend is reachable. A backend may be
	// unreachable, in which case eval dispatches exclusively to the others.
	const allowEval = effectivePythonAllowed || allowJs;

	// Checkpoint and rewind are a pair: listing one without the other strands
	// the agent (it can checkpoint but not rewind, or vice versa). Auto-include
	// the sister tool so a one-sided frontmatter `tools:` entry still works.
	// Unlike the AST/auto-learn convenience auto-includes below, this is a
	// safety pairing — it applies to restricted sessions too.
	if (requestedTools && cfgCheckpointEnabled.get(session.settings)) {
		if (requestedTools.includes("checkpoint") && !requestedTools.includes("rewind")) {
			requestedTools.push("rewind");
		} else if (requestedTools.includes("rewind") && !requestedTools.includes("checkpoint")) {
			requestedTools.push("checkpoint");
		}
	}
	// Auto-include AST counterparts when their text-based sibling is present.
	// Restricted callers own the active list and must not have it widened.
	if (requestedTools && !restrictToolNames) {
		if (
			cfgCompactionExperimentalContextManagement.get(session.settings) &&
			requestedTools.includes("read") &&
			requestedTools.includes("grep")
		) {
			if (!requestedTools.includes("context_notes")) requestedTools.push("context_notes");
			if (!requestedTools.includes("new_context")) requestedTools.push("new_context");
		}
		if (goalModeActive && !requestedTools.includes("goal")) {
			requestedTools.push("goal");
		}
		if (
			requestedTools.includes("grep") &&
			!requestedTools.includes("ast_grep") &&
			cfgAstGrepEnabled.get(session.settings)
		) {
			requestedTools.push("ast_grep");
		}
		if (
			requestedTools.includes("edit") &&
			!requestedTools.includes("ast_edit") &&
			cfgAstEditEnabled.get(session.settings)
		) {
			requestedTools.push("ast_edit");
		}
		if (["hindsight", "mnemopi"].includes(cfgMemoryBackend.get(session.settings))) {
			for (const name of ["recall", "retain", "reflect"]) {
				if (!requestedTools.includes(name)) requestedTools.push(name);
			}
		}
		if (cfgMemoryBackend.get(session.settings) === "mnemopi" && !requestedTools.includes("memory_edit")) {
			requestedTools.push("memory_edit");
		}
		if (externalThinkingActive && !requestedTools.includes("think")) {
			requestedTools.push("think");
		}
		// Auto-learn tools are gated by `autolearn.enabled` but, like the memory
		// tools above, must also be force-included into an explicit requestedTools
		// list so a restricted top-level session whose controller/guidance is
		// active still exposes the tools the nudge points at. Gated to top-level
		// (taskDepth 0): the controller only runs there, so a subagent's explicit
		// tool whitelist must never be silently widened with write-capable tools.
		if (cfgAutolearnEnabled.get(session.settings) && (session.taskDepth ?? 0) === 0) {
			if (!requestedTools.includes("manage_skill")) requestedTools.push("manage_skill");
			if (
				["hindsight", "mnemopi", "local"].includes(cfgMemoryBackend.get(session.settings)) &&
				!requestedTools.includes("learn")
			) {
				requestedTools.push("learn");
			}
		}
		if (cfgLearningEnabled.get(session.settings) && (session.taskDepth ?? 0) === 0) {
			if (!requestedTools.includes("rate_learning")) requestedTools.push("rate_learning");
		}
	}
	const effectiveDiscoveryMode = resolveEffectiveToolDiscoveryMode(
		session.settings,
		{ contextWindow: session.getActiveModelContextWindow?.() },
		countToolsForAutoDiscovery((requestedTools ?? Object.keys(BUILTIN_TOOLS)).filter(isMCPToolName)),
	);
	const discoveryActive = effectiveDiscoveryMode !== "off";
	const editDisabled = cfgEditMode.get(session.settings) === "none";
	const isToolAllowed = (name: string) => {
		// Never in the default set. Explicitly activatable while goal.enabled and
		// no goal record exists yet — /guided-goal enables it so the agent can
		// finish the interview with `goal create`, which turns goal mode on. Once
		// a goal record exists, only an enabled goal keeps the tool: a completed
		// (exiting) or paused goal must stop advertising it on the next rebuild.
		if (name === "goal") {
			if (!goalEnabled || restrictToolNames) return false;
			const goalState = session.getGoalModeState?.();
			return goalState === undefined || goalState.enabled === true || goalState.goal?.status === "dropped";
		}
		if (isCodexGoalHiddenToolName(name)) return goalEnabled;
		if (isDuoToolName(name)) {
			if (requestedTools?.includes(name)) return true;
			return !restrictToolNames;
		}
		if (name === "lsp") return enableLsp && cfgLspEnabled.get(session.settings);
		if (name === "codegraph_init" || name === "codegraph_index" || name === "codegraph_explore")
			return cfgCodegraphEnabled.get(session.settings);
		// Without an edit tool, bash is the remaining way to modify existing files.
		if (name === "edit") return !editDisabled;
		if (name === "bash") return editDisabled || cfgBashEnabled.get(session.settings);
		if (name === "eval") return allowEval;
		if (name === "debug") return cfgDebugEnabled.get(session.settings);
		if (name === "todo")
			return session.prewalkOwnsTodo === true || (!includeYield && cfgTodoEnabled.get(session.settings));
		if (name === "glob") return cfgGlobEnabled.get(session.settings);
		if (name === "grep") return cfgGrepEnabled.get(session.settings);
		if (name === "find") return isFindEnabled(session);
		if (name === "github") return cfgGithubEnabled.get(session.settings);
		if (name === "gitlab") return cfgGitlabEnabled.get(session.settings);
		if (name === "ast_grep") return cfgAstGrepEnabled.get(session.settings);
		if (name === "ast_edit") return cfgAstEditEnabled.get(session.settings);
		if (name === "web_search") return cfgWebSearchEnabled.get(session.settings);
		if (name === "security_scan") return cfgSecurityEnabled.get(session.settings);
		if (name === "search_tool_bm25") return discoveryActive;
		if (name === "think") return externalThinkingActive;
		if (name === "ask") return cfgAskEnabled.get(session.settings);
		if (name === "browser_use")
			return (
				cfgBrowserEnabled.get(session.settings) === true &&
				cfgBrowserNativeComputerEnabled.get(session.settings) === true
			);
		if (name === "browser_jev") return cfgBrowserEnabled.get(session.settings) === true && jevEndpoint() !== "";
		if (name === "jev_scout") return jevEndpoint() !== "";
		if (name === "context_notes" || name === "new_context")
			return cfgCompactionExperimentalContextManagement.get(session.settings);
		if (name === "checkpoint" || name === "rewind")
			return (
				cfgCheckpointEnabled.get(session.settings) &&
				((session.taskDepth ?? 0) === 0 || requestedTools !== undefined)
			);
		if (name === "compact") return cfgCompactionMethodOrder.get(session.settings).length > 0;
		if (name === "irc") return session.enableIrc === true && isIrcEnabled(session.settings, session.taskDepth ?? 0);
		if (name === "retain" || name === "recall" || name === "reflect") {
			return ["hindsight", "mnemopi"].includes(cfgMemoryBackend.get(session.settings));
		}
		if (name === "memory_edit") return cfgMemoryBackend.get(session.settings) === "mnemopi";
		if (name === "manage_skill")
			return (
				cfgAutolearnEnabled.get(session.settings) &&
				((session.taskDepth ?? 0) === 0 || requestedTools !== undefined)
			);
		if (name === "learn") {
			return (
				cfgAutolearnEnabled.get(session.settings) &&
				((session.taskDepth ?? 0) === 0 || requestedTools !== undefined) &&
				["hindsight", "mnemopi", "local"].includes(cfgMemoryBackend.get(session.settings))
			);
		}
		if (name === "rate_learning") {
			return cfgLearningEnabled.get(session.settings) && (session.taskDepth ?? 0) === 0;
		}
		if (name === "task") return canUseTaskTool(session);
		if (name === "workflow") {
			return cfgWorkflowEnabled.get(session.settings) === true && (session.taskDepth ?? 0) === 0;
		}
		if (name === "loop") {
			return (session.taskDepth ?? 0) === 0 && typeof session.getLoopManager === "function";
		}
		// Deliberate compound gate: `advisor.consult` defaults true, so gating on
		// it alone would drop a dead `consult` tool into every non-advisor session.
		// Mid-session advisor enablement gets the tool at the next session build;
		// the prompt block is `{{#has tools "consult"}}`-guarded so prompts follow.
		if (name === "consult") {
			const advisorOn = session.isAdvisorEnabled?.() ?? cfgAdvisorEnabled.get(session.settings) === true;
			return (
				(advisorOn || session.isAdvisorActive?.() === true) && cfgAdvisorConsult.get(session.settings) !== false
			);
		}
		return true;
	};
	if (includeYield && requestedTools && !requestedTools.includes("yield")) {
		requestedTools.push("yield");
	}

	const initialAutoFind =
		resolveAutoFind &&
		(requestedTools === undefined || requestedTools.includes("find")) &&
		cfgFindEnabled.get(session.settings) === "auto"
			? await resolveAutoFind()
			: undefined;
	// An initial probe never overrides the live predicate used by reconcile.
	const isAllowedForCreation =
		initialAutoFind === undefined || cfgFindEnabled.get(session.settings) !== "auto"
			? isToolAllowed
			: (name: string) => (name === "find" ? initialAutoFind : isToolAllowed(name));
	const names = requestedTools?.filter(
		name => (name in BUILTIN_TOOLS || name in HIDDEN_TOOLS) && isAllowedForCreation(name),
	) ?? [
		...Object.keys(BUILTIN_TOOLS).filter(isAllowedForCreation),
		...(externalThinkingActive ? ["think"] : []),
		...(includeYield ? ["yield"] : []),
		...(goalEnabled ? CODEX_GOAL_HIDDEN_TOOL_NAMES : []),
		...(goalModeActive ? ["goal"] : []),
		...(videoReadActive ? ["video_read"] : []),
	];
	if (requestedTools && videoReadActive && !names.includes("video_read")) {
		names.push("video_read");
	}
	return { requestedTools, names, isAllowed: isToolAllowed };
}

/** Allocates tool command presentation state over the session's canonical tool map. */
export function createToolCommandState(
	session: ToolSession,
	tools: Map<string, Tool>,
	builtInNames: Set<string>,
	mountedNames: Set<string> = new Set(),
): ToolCommandState {
	const state: ToolCommandState = {
		tools,
		mountedNames,
		builtInNames,
		isActive: name => session.isToolActive?.(name) === true,
		// Card rendering reads the same predicate as execution: mounted commands
		// plus active top-level tools.
		resolve: name => resolveToolCommand(state, name),
		mcpNamespaceThreshold: () =>
			session.restrictToolNames === true ? 0 : cfgMcpNamespaceThreshold.get(session.settings),
	};
	return state;
}

/** Options for initial built-in tool construction. */
export interface CreateToolsOptions {
	/** Resolve initial `find` in auto mode with the same eligibility as the live native-judge gate. */
	resolveAutoFind?: () => Promise<boolean>;
}

/**
 * Create tools from BUILTIN_TOOLS registry.
 */
export async function createTools(
	session: ToolSession,
	toolNames?: string[],
	options?: CreateToolsOptions,
): Promise<Tool[]> {
	const restrictToolNames = session.restrictToolNames === true;
	const { requestedTools, names } = await buildBuiltinToolPlan(session, toolNames, options?.resolveAutoFind);
	const allTools: Record<string, ToolFactory> = { ...BUILTIN_TOOLS, ...HIDDEN_TOOLS };
	const baseEntries = names.map(name => [name, allTools[name]] as const);

	const activeToolNames = new Set(names);
	if (session.setActiveToolNames) {
		session.setActiveToolNames(activeToolNames);
	} else {
		session.isToolActive = name => activeToolNames.has(name);
	}

	const baseResults = await Promise.all(
		baseEntries.map(async ([name, factory]) => {
			const tool = await logger.time(`createTools:${name}`, factory as ToolFactory, session);
			return tool ? wrapToolWithMetaNotice(tool) : null;
		}),
	);
	let tools = baseResults.filter((r): r is Tool => r !== null);
	const toolRegistry = session.toolRegistry ?? new Map<string, Tool>();
	session.toolRegistry = toolRegistry;
	const builtInNames = new Set(tools.map(tool => tool.name));
	for (const tool of tools) toolRegistry.set(tool.name, tool);
	// Same schemas as the parent's runtime-installed vibe tools, so the clone's
	// request keeps the parent's cached tool prefix.
	if (session.advertiseVibeTools) {
		// Lazy, like the vibe-mode activation in sdk.ts: only vibe sessions and their clones need it.
		const { createVibeTools } = require("./vibe") as typeof VibeTools;
		for (const tool of createVibeTools(session)) {
			const wrapped = wrapToolWithMetaNotice(tool);
			tools.push(wrapped);
			toolRegistry.set(wrapped.name, wrapped);
			builtInNames.add(wrapped.name);
		}
	}

	// Tool commands run inside the `bash` tool. Structured children must expose
	// only their host-provided names, so they never allocate command state that
	// later SDK assembly could populate. Explicitly requested built-ins keep
	// their top-level presentation.
	const toolCommandsEnabled =
		!restrictToolNames && cfgToolsCommands.get(session.settings) && tools.some(tool => tool.name === "bash");
	let presentedSpecialTool = false;
	if (toolCommandsEnabled) {
		const mountBuiltinTools = requestedTools === undefined;
		const mountedNames = new Set<string>();
		const kept: Tool[] = [];
		for (const tool of tools) {
			const mountable = mountBuiltinTools && isMountableAsToolCommand(tool) && tool.name in BUILTIN_TOOLS;
			if (mountable) mountedNames.add(tool.name);
			else kept.push(tool);
		}
		session.toolCommands = createToolCommandState(session, toolRegistry, builtInNames, mountedNames);
		tools = kept;
	}
	if (!restrictToolNames) {
		// Special tools stay registered so the session can present them top-level
		// whenever `bash` is off; while it is on they run as commands. They are
		// host-native, so they share the built-in provenance of the factory tools.
		const planModeEnabled = session.getPlanModeState?.()?.enabled === true;
		for (const special of specialToolCommands(session)) {
			const wrapped = wrapToolWithMetaNotice(special);
			toolRegistry.set(wrapped.name, wrapped);
			builtInNames.add(wrapped.name);
			if (toolCommandsEnabled || !specialToolApplies(wrapped.name, { tools, planModeEnabled })) continue;
			tools.push(wrapped);
			presentedSpecialTool = true;
		}
	}
	if (toolCommandsEnabled || presentedSpecialTool) {
		const finalActiveNames = new Set(tools.map(tool => tool.name));
		if (session.setActiveToolNames) session.setActiveToolNames(finalActiveNames);
		else session.isToolActive = name => finalActiveNames.has(name);
	}

	return tools;
}
