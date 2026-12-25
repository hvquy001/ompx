/**
 * Cursor Provider
 *
 * Loads Cursor rules (`~/.cursor/rules`, `.cursor/rules` in cwd) into the rulebook. Disabled unless
 * opted in through `rules.enableCursorUser` / `rules.enableCursorProject`, because rules are
 * injected into prompts.
 * Priority: 50 (tool-specific provider)
 */
import * as path from "node:path";
import { registerProvider } from "../capability";
import { type Rule, ruleCapability } from "../capability/rule";
import type { LoadContext, LoadResult } from "../capability/types";
import { cfgRulesEnableCursorProject, cfgRulesEnableCursorUser } from "../extensibility/settings";
import { discoverRuleFromMarkdown, loadFilesFromDir } from "./helpers";
import { isTrustedOptIn } from "./trusted-opt-in";

const PROVIDER_ID = "cursor";

async function loadRules(ctx: LoadContext): Promise<LoadResult<Rule>> {
	const roots: { root: string; level: "user" | "project" }[] = [];
	if (isTrustedOptIn(cfgRulesEnableCursorUser)) roots.push({ root: ctx.home, level: "user" });
	if (isTrustedOptIn(cfgRulesEnableCursorProject)) roots.push({ root: ctx.cwd, level: "project" });

	const results = await Promise.all(
		roots.map(({ root, level }) =>
			loadFilesFromDir<Rule>(ctx, path.join(root, ".cursor", "rules"), PROVIDER_ID, level, {
				extensions: ["mdc", "md"],
				transform: (name, content, filePath, source) =>
					discoverRuleFromMarkdown(name, content, filePath, source, { stripNamePattern: /\.(mdc|md)$/ }),
			}),
		),
	);

	return {
		items: results.flatMap(result => result.items),
		warnings: results.flatMap(result => result.warnings ?? []),
	};
}

registerProvider<Rule>(ruleCapability.id, {
	id: PROVIDER_ID,
	displayName: "Cursor",
	description: "Load rules from .cursor/rules/ (opt-in)",
	priority: 50,
	load: loadRules,
});
