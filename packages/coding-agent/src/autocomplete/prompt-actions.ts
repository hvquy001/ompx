import type { Effort } from "@oh-my-pi/pi-catalog/effort";
import { untilAborted } from "@oh-my-pi/pi-utils/abortable";
import type { Keybinding } from "../config/keybindings/app-keybindings";
import type { KeybindingsManager } from "../config/keybindings/keybindings";
import {
	applyInternalUrlCompletion,
	getInternalUrlSuggestions,
	type InternalUrlCallerContext,
	isInternalUrlPrefix,
} from "../internal-urls/completion";
import { modelMentionSelector } from "../session/model-mention-syntax";
import { formatKeyHints } from "../ui/keys/hints";
import {
	type AutocompleteItem,
	type AutocompleteProvider,
	CombinedAutocompleteProvider,
	findLeadingSlashCommandStart,
	type ModelMentionCompletion,
	type SlashCommand,
	subsequenceMatch,
	subsequenceScore,
	type WorkspaceAutocompleteRoot,
} from "./autocomplete";
import { applyEmojiCompletion, getEmojiSuggestions, isEmojiPrefix, tryEmojiInlineReplace } from "./emoji";
import { getGithubRefContext, getGithubRefSuggestions } from "./github-ref";
import {
	applyModelMentionCompletion,
	getModelMentionSuggestions,
	isModelMentionPrefix,
	type ModelMentionCandidateSource,
} from "./model-mention";

import {
	extractSecretMentionPrefix,
	type MentionCategoryId,
	type MentionItem,
	type ModelsMentionHost,
	type SecretsMentionHost,
	UnifiedMentionEngine,
	type UnifiedMentionSnapshot,
} from "./mentions";
import { getPromptActionPrefix } from "./tokens";

interface PromptActionDefinition {
	id: string;
	label: string;
	description: string;
	keywords: string[];
	execute: (prefix: string) => void;
}

interface PromptActionAutocompleteItem extends AutocompleteItem {
	actionId: string;
	execute: (prefix: string) => void;
}

/** Host-supplied `$skill:` catalog entry. */
interface DollarMentionSkill {
	name: string;
	description: string;
	filePath: string;
	baseDir: string;
}

/** Host-supplied `$agent:` catalog entry. */
interface DollarMentionAgent {
	name: string;
	description: string;
}

interface DollarMentionAutocompleteOptions {
	skills: readonly DollarMentionSkill[];
	agents: readonly DollarMentionAgent[];
}

/** A slash command's argument at the caret: `/switch opu` → the `switch` command and `opu`. */
interface SlashArgument {
	command: SlashCommand;
	argument: string;
}

/** Whether `command` consumes argument text, which then stays out of prompt-text completion. */
function acceptsArguments(command: SlashCommand): boolean {
	return !("allowArgs" in command) || command.allowArgs !== false;
}

/**
 * The model selector a `/model`-style argument is being typed as (`/switch opu` → `opu`). `@` role
 * aliases stay with the command's own argument completions.
 */
function modelArgumentOf(slash: SlashArgument | undefined): string | undefined {
	if (!slash?.command.modelArgument || /\s/.test(slash.argument) || slash.argument.startsWith("@")) return undefined;
	return slash.argument;
}

/** The `^` mention a model argument is queried as (`opus` → `^opus`). */
function modelArgumentMention(argument: string): string {
	return argument.startsWith("^") ? argument : `^${argument}`;
}

/**
 * Present a `^` model snapshot as the completion of a slash command's model `argument`: rows insert
 * the bare selector, and no scope bar shows, whose scopes would rewrite the argument into an `@` token.
 */
function asModelArgument(snapshot: UnifiedMentionSnapshot, argument: string): UnifiedMentionSnapshot {
	return {
		...snapshot,
		prefix: argument,
		items: snapshot.items.map(item => ({ ...item, insertText: modelMentionSelector(item.insertText) })),
		mention: { ...snapshot.mention, prefix: argument, scopes: [], scope: undefined },
	};
}

interface PromptActionAutocompleteOptions {
	dollarMentions?: DollarMentionAutocompleteOptions;
	commands: SlashCommand[];
	basePath: string;
	/** Usage count per command name for frequency-ranked slash completions. */
	commandUsage?: (name: string) => number;
	/** Read the receiving session at lookup time, following focus and session replacement. */
	internalUrlCaller?: () => InternalUrlCallerContext;
	/** Session-scoped models available for `^` mentions. */
	modelMentions?: ModelMentionCandidateSource;
	/** Host powering the unified `@` / `^` / `#<N>` mention palette's models source. */
	mentionModels?: ModelsMentionHost;
	/** Metadata-only host for the `@s:` mention scope. */
	secrets?: SecretsMentionHost;
	/** Recently accessed workspace files to boost in unified `@` mention results. */
	recentFiles?: () => readonly string[];
	/** Pre-configured unified mention engine (overrides default construction). */
	unifiedMentions?: UnifiedMentionEngine;
	emojiAutocomplete?: () => boolean;
	keybindings: KeybindingsManager;
	workspaceRoots?: readonly WorkspaceAutocompleteRoot[];
	copyCurrentLine: () => void;
	copyPrompt: () => void;
	undo: (prefix: string) => void;
	moveCursorToMessageEnd: () => void;
	moveCursorToMessageStart: () => void;
	moveCursorToLineStart: () => void;
	moveCursorToLineEnd: () => void;
}

function isPromptActionItem(item: AutocompleteItem): item is PromptActionAutocompleteItem {
	return "actionId" in item && "execute" in item && typeof item.execute === "function";
}

function getDollarMentionPrefix(textBeforeCursor: string): string | null {
	const dollarIndex = textBeforeCursor.lastIndexOf("$");
	if (dollarIndex === -1) return null;
	if (dollarIndex > 0 && !/[\s([{<"'`]/.test(textBeforeCursor[dollarIndex - 1] ?? "")) return null;

	const query = textBeforeCursor.slice(dollarIndex + 1);
	if (query.startsWith("{") || /[\s]/.test(query)) {
		return null;
	}

	return textBeforeCursor.slice(dollarIndex);
}

function buildDollarMentionItems(
	prefix: string,
	options: DollarMentionAutocompleteOptions | undefined,
): AutocompleteItem[] {
	if (!options) return [];
	const query = prefix.slice(1).toLowerCase();
	const candidates: Array<AutocompleteItem & { score: number }> = [];

	for (const skill of options.skills) {
		const value = `$skill:${skill.name}`;
		const searchable = `skill ${skill.name} ${skill.description}`.toLowerCase();
		if (!subsequenceMatch(query, searchable)) continue;
		candidates.push({
			value,
			label: `skill:${skill.name}`,
			description: skill.description ? `Skill — ${skill.description}` : "Skill",
			score: subsequenceScore(query, searchable),
		});
	}

	for (const agent of options.agents) {
		const value = `$agent:${agent.name}`;
		const searchable = `agent ${agent.name} ${agent.description}`.toLowerCase();
		if (!subsequenceMatch(query, searchable)) continue;
		candidates.push({
			value,
			label: `agent:${agent.name}`,
			description: agent.description ? `Agent — ${agent.description}` : "Agent",
			score: subsequenceScore(query, searchable),
		});
	}

	return candidates.sort((a, b) => b.score - a.score).map(({ score: _score, ...item }) => item);
}

function applyGithubRefCompletion(
	lines: string[],
	cursorLine: number,
	cursorCol: number,
	item: AutocompleteItem,
	prefix: string,
): { lines: string[]; cursorLine: number; cursorCol: number } | null {
	if (!getGithubRefContext(prefix)) return null;
	const scheme: "pr" | "issue" | null = item.value.startsWith("pr://")
		? "pr"
		: item.value.startsWith("issue://")
			? "issue"
			: null;
	if (!scheme) return { lines, cursorLine, cursorCol };

	const currentLine = lines[cursorLine] || "";
	const liveContext = getGithubRefContext(currentLine.slice(0, cursorCol));
	if (!liveContext || (liveContext.qualifier && liveContext.qualifier !== scheme)) {
		return { lines, cursorLine, cursorCol };
	}

	return applyInternalUrlCompletion(
		lines,
		cursorLine,
		cursorCol,
		{ ...item, value: `${scheme}://${liveContext.number}` },
		liveContext.prefix,
	);
}

function isMentionItem(item: AutocompleteItem): item is MentionItem {
	return "category" in item && "insertText" in item && "pickerItem" in item;
}

export class PromptActionAutocompleteProvider implements AutocompleteProvider {
	#commands: SlashCommand[];
	#dollarMentions?: DollarMentionAutocompleteOptions;
	#baseProvider: CombinedAutocompleteProvider;
	#actions: PromptActionDefinition[];
	#internalUrlCaller: () => InternalUrlCallerContext;
	#modelMentions: ModelMentionCandidateSource | undefined;
	readonly #unifiedMentions: UnifiedMentionEngine | undefined;
	readonly #emojiAutocomplete: () => boolean;

	constructor(
		commands: SlashCommand[],
		basePath: string,
		actions: PromptActionDefinition[],
		dollarMentions?: DollarMentionAutocompleteOptions,
		workspaceRoots?: readonly WorkspaceAutocompleteRoot[],
		commandUsage?: (name: string) => number,
		internalUrlCaller?: () => InternalUrlCallerContext,
		modelMentions?: ModelMentionCandidateSource,
		emojiAutocomplete: () => boolean = () => true,
		mentionOptions?: {
			mentionModels?: ModelsMentionHost;
			secrets?: SecretsMentionHost;
			recentFiles?: () => readonly string[];
			unifiedMentions?: UnifiedMentionEngine;
		},
	) {
		this.#commands = commands;
		this.#baseProvider = new CombinedAutocompleteProvider(commands, basePath, { workspaceRoots, commandUsage });
		this.#internalUrlCaller = internalUrlCaller ?? (() => ({ cwd: basePath }));
		this.#modelMentions = modelMentions;
		this.#emojiAutocomplete = emojiAutocomplete;
		this.#actions = actions;
		this.#dollarMentions = dollarMentions;
		this.#unifiedMentions =
			mentionOptions?.unifiedMentions ??
			(mentionOptions?.mentionModels || mentionOptions?.secrets
				? new UnifiedMentionEngine({
						getBasePath: () => this.#internalUrlCaller().cwd ?? basePath,
						getCurrentSessionId: () => this.#internalUrlCaller().sessionId,
						models: mentionOptions.mentionModels,
						secrets: mentionOptions.secrets,
						recentFiles: mentionOptions.recentFiles,
					})
				: undefined);
	}

	warmMentions(): void {
		this.#unifiedMentions?.warm();
	}

	invalidateSecrets(): void {
		this.#unifiedMentions?.invalidateSecrets();
	}

	trySyncMentionCompletion(
		lines: string[],
		cursorLine: number,
		cursorCol: number,
		lock?: MentionCategoryId,
	): UnifiedMentionSnapshot | null {
		if (!this.#unifiedMentions) return null;
		const textBeforeCursor = (lines[cursorLine] ?? "").slice(0, cursorCol);
		const slash = this.#slashArgument(lines, cursorLine, textBeforeCursor);
		const model = modelArgumentOf(slash);
		if (model !== undefined) {
			const mention = modelArgumentMention(model);
			const snapshot = this.#unifiedMentions.querySync([mention], 0, mention.length);
			return snapshot && asModelArgument(snapshot, model);
		}
		if (slash && acceptsArguments(slash.command)) return null;
		return this.#unifiedMentions.querySync(lines, cursorLine, cursorCol, lock);
	}

	getMentionSuggestions(
		lines: string[],
		cursorLine: number,
		cursorCol: number,
		signal?: AbortSignal,
		onPartial?: (snapshot: UnifiedMentionSnapshot) => void,
		lock?: MentionCategoryId,
	): Promise<UnifiedMentionSnapshot | null> {
		if (!this.#unifiedMentions) return Promise.resolve(null);
		const textBeforeCursor = (lines[cursorLine] ?? "").slice(0, cursorCol);
		const slash = this.#slashArgument(lines, cursorLine, textBeforeCursor);
		const model = modelArgumentOf(slash);
		if (model !== undefined) {
			const mention = modelArgumentMention(model);
			return this.#unifiedMentions
				.queryAsync(
					[mention],
					0,
					mention.length,
					signal,
					onPartial && (partial => onPartial(asModelArgument(partial, model))),
				)
				.then(snapshot => snapshot && asModelArgument(snapshot, model));
		}
		if (slash && acceptsArguments(slash.command)) return Promise.resolve(null);
		return this.#unifiedMentions.queryAsync(lines, cursorLine, cursorCol, signal, onPartial, lock);
	}

	applyMentionCompletion(
		lines: string[],
		cursorLine: number,
		cursorCol: number,
		item: MentionItem,
		prefix: string,
		effortOverride?: Effort | "auto",
	): { lines: string[]; cursorLine: number; cursorCol: number } {
		if (!this.#unifiedMentions) {
			return this.applyCompletion(lines, cursorLine, cursorCol, item, prefix);
		}
		return this.#unifiedMentions.applyCompletion(lines, cursorLine, cursorCol, item, prefix, effortOverride);
	}
	async getSuggestions(
		lines: string[],
		cursorLine: number,
		cursorCol: number,
		signal?: AbortSignal,
		onPartial?: (suggestions: { items: AutocompleteItem[]; prefix: string }) => void,
	): Promise<{ items: AutocompleteItem[]; prefix: string } | null> {
		if (signal?.aborted) return null;
		const textBeforeCursor = (lines[cursorLine] || "").slice(0, cursorCol);
		if (this.#unifiedMentions && !this.#isInSlashCommandArguments(lines, cursorLine, textBeforeCursor)) {
			const snapshot = await this.#unifiedMentions.queryAsync(lines, cursorLine, cursorCol, signal, partial =>
				onPartial?.({ items: [...partial.items], prefix: partial.prefix }),
			);
			if (snapshot) {
				return snapshot.items.length > 0 ? { items: [...snapshot.items], prefix: snapshot.prefix } : null;
			}
		}
		// If unified completion is absent or not applicable, never fall back to Files for `@s:`.
		if (extractSecretMentionPrefix(textBeforeCursor)) return null;
		if (!this.#outranksModelMention(lines, cursorLine, textBeforeCursor)) {
			const modelMention = await this.#modelMentionSuggestions(textBeforeCursor, signal, onPartial);
			if (modelMention) return modelMention;
		}
		if (this.#isInSlashCommandArguments(lines, cursorLine, textBeforeCursor)) {
			const argumentSuggestions = await this.#baseProvider.getSuggestions(
				lines,
				cursorLine,
				cursorCol,
				signal,
				onPartial,
			);
			if (argumentSuggestions) return argumentSuggestions;
			const modelMention = await this.#modelMentionSuggestions(textBeforeCursor, signal, onPartial);
			if (modelMention) return modelMention;
			// No slash-argument completion for this input: preserve numeric
			// GitHub references and internal URLs while keeping prompt-action
			// tokens such as `#copy` literal.
			const githubRefSuggestions = getGithubRefSuggestions(textBeforeCursor);
			if (githubRefSuggestions) return githubRefSuggestions;
			return getInternalUrlSuggestions(textBeforeCursor, undefined, signal, this.#internalUrlCaller);
		}

		const githubRefSuggestions = getGithubRefSuggestions(textBeforeCursor);
		if (githubRefSuggestions) return githubRefSuggestions;
		const promptActionPrefix = getPromptActionPrefix(textBeforeCursor);
		const dollarMentionPrefix = getDollarMentionPrefix(textBeforeCursor);
		if (dollarMentionPrefix) {
			const items = buildDollarMentionItems(dollarMentionPrefix, this.#dollarMentions);
			if (items.length > 0) {
				return { items, prefix: dollarMentionPrefix };
			}
		}
		if (promptActionPrefix) {
			const query = promptActionPrefix.slice(1).toLowerCase();
			const items = this.#actions
				.map(action => {
					const searchable = [action.label, action.description, ...action.keywords].join(" ").toLowerCase();
					if (!subsequenceMatch(query, searchable)) return null;
					return {
						value: action.label,
						label: action.label,
						description: action.description,
						actionId: action.id,
						execute: action.execute,
						score: subsequenceScore(query, searchable),
					} satisfies PromptActionAutocompleteItem & { score: number };
				})
				.filter(item => item !== null)
				.sort((a, b) => b.score - a.score)
				.map(({ score: _score, ...item }) => item);
			if (items.length > 0) {
				return { items, prefix: promptActionPrefix };
			}
		}

		const urlSuggestions = await getInternalUrlSuggestions(
			textBeforeCursor,
			undefined,
			signal,
			this.#internalUrlCaller,
		);
		if (urlSuggestions) return urlSuggestions;

		if (this.#emojiAutocomplete()) {
			const emojiSuggestions = getEmojiSuggestions(textBeforeCursor);
			if (emojiSuggestions) return emojiSuggestions;
		}

		return this.#baseProvider.getSuggestions(lines, cursorLine, cursorCol, signal, onPartial);
	}

	#isInSlashCommandArguments(lines: string[], cursorLine: number, textBeforeCursor: string): boolean {
		const slash = this.#slashArgument(lines, cursorLine, textBeforeCursor);
		return slash !== undefined && acceptsArguments(slash.command);
	}

	/** The command and argument text when the caret is past a leading `/command ` on the prompt's first line. */
	#slashArgument(lines: string[], cursorLine: number, textBeforeCursor: string): SlashArgument | undefined {
		const leadingSlashStart = findLeadingSlashCommandStart(textBeforeCursor);
		if (leadingSlashStart === null || lines.slice(0, cursorLine).some(line => (line || "").trim() !== "")) {
			return undefined;
		}
		const commandText = textBeforeCursor.slice(leadingSlashStart);
		const spaceIndex = commandText.indexOf(" ");
		if (spaceIndex === -1) return undefined;
		const commandName = commandText.slice(1, spaceIndex);
		const command = this.#commands.find(cmd => cmd.name === commandName || cmd.aliases?.includes(commandName));
		return command && { command, argument: commandText.slice(spaceIndex + 1) };
	}

	#outranksModelMention(lines: string[], cursorLine: number, textBeforeCursor: string): boolean {
		return (
			this.#isInSlashCommandArguments(lines, cursorLine, textBeforeCursor) ||
			getGithubRefContext(textBeforeCursor) !== null ||
			getPromptActionPrefix(textBeforeCursor) !== null
		);
	}

	applyCompletion(
		lines: string[],
		cursorLine: number,
		cursorCol: number,
		item: AutocompleteItem,
		prefix: string,
	): {
		lines: string[];
		cursorLine: number;
		cursorCol: number;
		onApplied?: () => void;
	} {
		if (this.#unifiedMentions && isMentionItem(item)) {
			return this.#unifiedMentions.applyCompletion(lines, cursorLine, cursorCol, item, prefix);
		}
		const githubRefCompletion = applyGithubRefCompletion(lines, cursorLine, cursorCol, item, prefix);
		if (githubRefCompletion) return githubRefCompletion;
		if (prefix.startsWith("#") && isPromptActionItem(item)) {
			if (item.actionId === "undo") {
				return { lines, cursorLine, cursorCol, onApplied: () => item.execute(prefix) };
			}
			const currentLine = lines[cursorLine] || "";
			const beforePrefix = currentLine.slice(0, cursorCol - prefix.length);
			const afterCursor = currentLine.slice(cursorCol);
			const newLines = [...lines];
			newLines[cursorLine] = beforePrefix + afterCursor;
			return { lines: newLines, cursorLine, cursorCol: beforePrefix.length, onApplied: () => item.execute(prefix) };
		}

		if (isModelMentionPrefix(prefix)) {
			return applyModelMentionCompletion(lines, cursorLine, cursorCol, item, prefix);
		}

		if (isInternalUrlPrefix(prefix)) {
			return applyInternalUrlCompletion(lines, cursorLine, cursorCol, item, prefix);
		}

		if (prefix.startsWith("$")) {
			const currentLine = lines[cursorLine] || "";
			const beforePrefix = currentLine.slice(0, cursorCol - prefix.length);
			const afterCursor = currentLine.slice(cursorCol);
			const newLines = [...lines];
			newLines[cursorLine] = beforePrefix + item.value + afterCursor;
			return {
				lines: newLines,
				cursorLine,
				cursorCol: beforePrefix.length + item.value.length,
			};
		}

		if (isEmojiPrefix(prefix)) {
			return applyEmojiCompletion(lines, cursorLine, cursorCol, item, prefix);
		}
		return this.#baseProvider.applyCompletion(lines, cursorLine, cursorCol, item, prefix);
	}

	getForceFileSuggestions(lines: string[], line: number, col: number, signal?: AbortSignal) {
		if (extractSecretMentionPrefix((lines[line] ?? "").slice(0, col))) {
			return this.getSuggestions(lines, line, col, signal);
		}
		return this.#baseProvider.getForceFileSuggestions(lines, line, col, signal);
	}

	shouldTriggerFileCompletion(lines: string[], line: number, col: number): boolean {
		return this.#baseProvider.shouldTriggerFileCompletion(lines, line, col);
	}

	getInlineHint(lines: string[], cursorLine: number, cursorCol: number): string | null {
		return this.#baseProvider.getInlineHint?.(lines, cursorLine, cursorCol) ?? null;
	}
	trySyncMidPromptSlashCompletion(lines: string[], cursorLine: number, cursorCol: number) {
		return this.#baseProvider.trySyncMidPromptSlashCompletion(lines, cursorLine, cursorCol);
	}
	trySyncSlashCompletion(textBeforeCursor: string): { items: AutocompleteItem[]; prefix: string } | null {
		return this.#baseProvider.trySyncSlashCompletion?.(textBeforeCursor) ?? null;
	}
	/**
	 * `^` mention rows for the token at the cursor. While a discovery retry runs, the current
	 * rows go out as a partial and the result is recomputed once it settles; aborts when the
	 * editor queues a newer request.
	 */
	async #modelMentionSuggestions(
		textBeforeCursor: string,
		signal: AbortSignal | undefined,
		onPartial: ((suggestions: { items: AutocompleteItem[]; prefix: string }) => void) | undefined,
	): Promise<{ items: AutocompleteItem[]; prefix: string } | null> {
		const mention = getModelMentionSuggestions(textBeforeCursor, this.#modelMentions);
		if (mention.kind === "unhandled") return null;
		const suggestions = mention.kind === "matched" ? mention.suggestions : null;
		if (!mention.pending) return suggestions;
		if (suggestions) onPartial?.(suggestions);
		await untilAborted(signal, mention.pending);
		if (signal?.aborted) return null;
		const settled = getModelMentionSuggestions(textBeforeCursor, this.#modelMentions);
		return settled.kind === "matched" ? settled.suggestions : null;
	}

	trySyncModelMentionCompletion(lines: string[], cursorLine: number, cursorCol: number): ModelMentionCompletion {
		const textBeforeCursor = (lines[cursorLine] || "").slice(0, cursorCol);
		if (this.#outranksModelMention(lines, cursorLine, textBeforeCursor)) return { kind: "unhandled" };
		return getModelMentionSuggestions(textBeforeCursor, this.#modelMentions);
	}
	trySyncInlineReplace(textBeforeCursor: string): { replaceLen: number; insert: string } | null {
		if (!this.#emojiAutocomplete()) return null;
		return tryEmojiInlineReplace(textBeforeCursor);
	}
}

export function createPromptActionAutocompleteProvider(
	options: PromptActionAutocompleteOptions,
): PromptActionAutocompleteProvider {
	const keys = (action: Keybinding) => formatKeyHints(options.keybindings.keysFor(action));
	const actions: PromptActionDefinition[] = [
		{
			id: "copy-line",
			label: "Copy current line",
			description: keys("app.clipboard.copyLine"),
			keywords: ["copy", "line", "clipboard", "current"],
			execute: options.copyCurrentLine,
		},
		{
			id: "copy-prompt",
			label: "Copy whole prompt",
			description: keys("app.clipboard.copyPrompt"),
			keywords: ["copy", "prompt", "clipboard", "message"],
			execute: options.copyPrompt,
		},
		{
			id: "undo",
			label: "Undo",
			description: keys("tui.editor.undo"),
			keywords: ["undo", "revert", "edit", "history"],
			execute: options.undo,
		},
		{
			id: "cursor-message-end",
			label: "Move cursor to message end",
			description: "Current message",
			keywords: ["move", "cursor", "message", "end", "prompt", "last", "bottom"],
			execute: options.moveCursorToMessageEnd,
		},
		{
			id: "cursor-message-start",
			label: "Move cursor to message start",
			description: "Current message",
			keywords: ["move", "cursor", "message", "start", "beginning", "prompt", "first", "top"],
			execute: options.moveCursorToMessageStart,
		},
		{
			id: "cursor-line-start",
			label: "Move cursor to line start",
			description: keys("tui.editor.cursorLineStart"),
			keywords: ["move", "cursor", "line", "start", "beginning", "home"],
			execute: options.moveCursorToLineStart,
		},
		{
			id: "cursor-line-end",
			label: "Move cursor to line end",
			description: keys("tui.editor.cursorLineEnd"),
			keywords: ["move", "cursor", "line", "end"],
			execute: options.moveCursorToLineEnd,
		},
	];

	return new PromptActionAutocompleteProvider(
		options.commands,
		options.basePath,
		actions,
		options.dollarMentions,
		options.workspaceRoots,
		options.commandUsage,
		options.internalUrlCaller,
		options.modelMentions,
		options.emojiAutocomplete,
		options.mentionModels || options.unifiedMentions || options.recentFiles || options.secrets
			? {
					mentionModels: options.mentionModels,
					secrets: options.secrets,
					recentFiles: options.recentFiles,
					unifiedMentions: options.unifiedMentions,
				}
			: undefined,
	);
}
