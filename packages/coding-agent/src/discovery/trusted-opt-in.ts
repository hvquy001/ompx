import type { Setting } from "../config/registry";
import { settings } from "../config/settings";

/**
 * Whether the operator opted into a risky cross-tool import. Reads only user config and runtime
 * overrides, so a repository cannot enable it for itself; fails closed before `Settings.init()`.
 */
export function isTrustedOptIn(toggle: Setting<boolean, string>): boolean {
	try {
		return settings.getTrusted(toggle);
	} catch {
		return false;
	}
}
