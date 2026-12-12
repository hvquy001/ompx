import { type } from "@oh-my-pi/omptype";
import type { AgentTool, AgentToolContext, AgentToolResult, AgentToolUpdateCallback } from "@oh-my-pi/pi-agent-core";
import { toolCommandNames } from "../exec/tool-command-host";
import { prompt } from "@oh-my-pi/pi-utils";

import searchToolBm25Description from "../prompts/tools/search-tool-bm25.md" with { type: "text" };
import {
	buildDiscoverableToolSearchIndex,
	type DiscoverableTool,
	type DiscoverableToolSearchIndex,
	filterBySource,
	formatDiscoverableToolServerSummary,
	resolveEffectiveToolDiscoveryMode,
	searchDiscoverableTools,
	summarizeDiscoverableTools,
} from "../tool-discovery/tool-index";
import type { ToolSession } from ".";
import { ToolError } from "./tool-errors";

const DEFAULT_LIMIT = 8;

const searchToolBm25Schema = type({
	query: type("string").describe("tool search query"),
	"limit?": type("number>0").describe("max matches"),
});

type SearchToolBm25Params = typeof searchToolBm25Schema.infer;

export interface SearchToolBm25Match {
	name: string;
	label: string;
	description: string;
	server_name?: string;
	mcp_tool_name?: string;
	schema_keys: string[];
	score: number;
}

export interface SearchToolBm25Details {
	query: string;
	limit: number;
	total_tools: number;
	activated_tools: string[];
	active_selected_tools: string[];
	tools: SearchToolBm25Match[];
}

function formatMatch(tool: DiscoverableTool, score: number): SearchToolBm25Match {
	return {
		name: tool.name,
		label: tool.label,
		description: tool.summary,
		server_name: tool.serverName,
		mcp_tool_name: tool.mcpToolName,
		schema_keys: tool.schemaKeys,
		score: Number(score.toFixed(6)),
	};
}

function buildSearchToolBm25Content(details: SearchToolBm25Details, mountedCommands: string[]): string {
	return JSON.stringify({
		query: details.query,
		activated_tools: details.activated_tools,
		// Activated tools mounted as tool commands run through `bash`, not as native
		// calls. Naming them here keeps them usable before the next user
		// prompt delivers the mount notice (the system prompt stays unchanged).
		...(mountedCommands.length > 0 && { mounted_commands: mountedCommands }),
		match_count: details.tools.length,
		total_tools: details.total_tools,
	});
}

/** Get discoverable tools for description rendering. Falls back to empty array on error. */
function getDiscoverableToolsForDescription(session: ToolSession): DiscoverableTool[] {
	try {
		return session.getDiscoverableTools?.() ?? [];
	} catch {
		return [];
	}
}

function getDiscoverableToolSearchIndexForExecution(session: ToolSession): DiscoverableToolSearchIndex {
	try {
		const cached = session.getDiscoverableToolSearchIndex?.();
		if (cached) return cached;
	} catch {}
	return buildDiscoverableToolSearchIndex(getDiscoverableToolsForDescription(session));
}

/** Resolve the effective selected tool names (generic or legacy MCP). */
function getSelectedToolNames(session: ToolSession): string[] {
	if (session.getSelectedDiscoveredToolNames) {
		return session.getSelectedDiscoveredToolNames();
	}
	return session.getSelectedMCPToolNames?.() ?? [];
}

/** Activate tools (generic or legacy MCP fallback). */
async function activateTools(session: ToolSession, toolNames: string[]): Promise<string[]> {
	if (session.activateDiscoveredTools) {
		return session.activateDiscoveredTools(toolNames);
	}
	if (session.activateDiscoveredMCPTools) {
		return session.activateDiscoveredMCPTools(toolNames);
	}
	return [];
}

type DiscoveryExecutionSession = ToolSession & {
	_supportsDiscoveryExecution: true;
};

function supportsToolDiscoveryExecution(session: ToolSession): session is DiscoveryExecutionSession {
	// Supports generic discovery
	if (
		typeof session.isToolDiscoveryEnabled === "function" &&
		typeof session.getSelectedDiscoveredToolNames === "function" &&
		typeof session.activateDiscoveredTools === "function"
	) {
		return true;
	}
	// Supports legacy MCP discovery
	if (
		typeof session.isMCPDiscoveryEnabled === "function" &&
		typeof session.getSelectedMCPToolNames === "function" &&
		typeof session.activateDiscoveredMCPTools === "function"
	) {
		return true;
	}
	return false;
}

function isDiscoveryEnabled(session: ToolSession): boolean {
	if (typeof session.isToolDiscoveryEnabled === "function") {
		return session.isToolDiscoveryEnabled();
	}
	return session.isMCPDiscoveryEnabled?.() ?? false;
}

export function renderSearchToolBm25Description(discoverableTools: DiscoverableTool[] = []): string {
	const summary = summarizeDiscoverableTools(discoverableTools);
	const builtinToolNames = filterBySource(discoverableTools, "builtin")
		.map(t => t.name)
		.sort();
	return prompt.render(searchToolBm25Description, {
		discoverableToolCount: summary.toolCount,
		discoverableMCPServerSummaries: summary.servers.map(formatDiscoverableToolServerSummary),
		hasDiscoverableMCPServers: summary.servers.length > 0,
		discoverableBuiltinToolNames: builtinToolNames,
		hasDiscoverableBuiltinTools: builtinToolNames.length > 0,
	});
}

function isStringArray(value: unknown): value is string[] {
	return Array.isArray(value) && value.every(item => typeof item === "string");
}

function isSearchToolBm25Match(value: unknown): value is SearchToolBm25Match {
	if (typeof value !== "object" || value === null) return false;
	const match = value as Partial<SearchToolBm25Match>;
	return (
		typeof match.name === "string" &&
		typeof match.label === "string" &&
		typeof match.description === "string" &&
		(match.server_name === undefined || typeof match.server_name === "string") &&
		(match.mcp_tool_name === undefined || typeof match.mcp_tool_name === "string") &&
		isStringArray(match.schema_keys) &&
		typeof match.score === "number"
	);
}

export function isSearchToolBm25Details(value: unknown): value is SearchToolBm25Details {
	if (typeof value !== "object" || value === null) return false;
	const details = value as Partial<SearchToolBm25Details>;
	return (
		typeof details.query === "string" &&
		typeof details.limit === "number" &&
		typeof details.total_tools === "number" &&
		isStringArray(details.activated_tools) &&
		isStringArray(details.active_selected_tools) &&
		Array.isArray(details.tools) &&
		details.tools.every(isSearchToolBm25Match)
	);
}

/**
 * SearchToolsTool — wire name `search_tool_bm25` (preserved for persisted session back-compat).
 *
 * When tools.discoveryMode === "all", this covers both MCP tools and built-in discoverable tools.
 * When tools.discoveryMode === "mcp-only" or mcp.discoveryMode === true, only MCP tools are searched.
 */
export class SearchToolBm25Tool implements AgentTool<typeof searchToolBm25Schema, SearchToolBm25Details> {
	readonly name = "search_tool_bm25";
	readonly approval = "read" as const;
	readonly label = "SearchTools";
	readonly loadMode = "essential";
	get description(): string {
		return renderSearchToolBm25Description(getDiscoverableToolsForDescription(this.session));
	}
	readonly parameters = searchToolBm25Schema;
	readonly strict = true;

	constructor(private readonly session: ToolSession) {}

	static createIf(session: ToolSession): SearchToolBm25Tool | null {
		const mode = resolveEffectiveToolDiscoveryMode(session.settings, {
			contextWindow: session.getActiveModelContextWindow?.(),
		});
		if (mode === "off") return null;
		return supportsToolDiscoveryExecution(session) ? new SearchToolBm25Tool(session) : null;
	}

	async execute(
		_toolCallId: string,
		params: SearchToolBm25Params,
		_signal?: AbortSignal,
		_onUpdate?: AgentToolUpdateCallback<SearchToolBm25Details>,
		_context?: AgentToolContext,
	): Promise<AgentToolResult<SearchToolBm25Details>> {
		if (!supportsToolDiscoveryExecution(this.session)) {
			throw new ToolError("Tool discovery is unavailable in this session.");
		}
		if (!isDiscoveryEnabled(this.session)) {
			throw new ToolError(
				"Tool discovery is disabled. Enable tools.discoveryMode or mcp.discoveryMode to use search_tool_bm25.",
			);
		}

		const query = params.query.trim();
		if (query.length === 0) {
			throw new ToolError("Query is required and must not be empty.");
		}
		const limit = params.limit ?? DEFAULT_LIMIT;
		if (!Number.isInteger(limit) || limit <= 0) {
			throw new ToolError("Limit must be a positive integer.");
		}

		const searchIndex = getDiscoverableToolSearchIndexForExecution(this.session);
		const selectedToolNames = new Set(getSelectedToolNames(this.session));
		let ranked: Array<{ tool: DiscoverableTool; score: number }> = [];
		try {
			ranked = searchDiscoverableTools(searchIndex, query, searchIndex.documents.length)
				.filter(result => !selectedToolNames.has(result.tool.name))
				.slice(0, limit);
		} catch (error) {
			if (error instanceof Error) {
				throw new ToolError(error.message);
			}
			throw error;
		}
		const activated =
			ranked.length > 0
				? await activateTools(
						this.session,
						ranked.map(result => result.tool.name),
					)
				: [];

		const details: SearchToolBm25Details = {
			query,
			limit,
			total_tools: searchIndex.documents.length,
			activated_tools: activated,
			active_selected_tools: getSelectedToolNames(this.session),
			tools: ranked.map(result => formatMatch(result.tool, result.score)),
		};

		const mountedCommands = new Set(toolCommandNames(this.session));
		const mountedNames = activated.filter(name => mountedCommands.has(name));
		return {
			content: [{ type: "text", text: buildSearchToolBm25Content(details, mountedNames) }],
			details,
		};
	}
}
