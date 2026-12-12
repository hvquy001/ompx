import { replaceTabs } from "@oh-my-pi/pi-tui/text/width";
import { defaultPresenter } from "./default";
import { registerToolPresenter } from "./registry";

interface SshArgs {
	host?: string;
	command?: string;
}

function label(args?: SshArgs) {
	return [
		{ t: "SSH", s: "toolTitle" },
		{ t: replaceTabs(args?.host ?? ""), s: "muted" },
		{ t: replaceTabs(args?.command ?? "") },
	];
}

registerToolPresenter<SshArgs, unknown>("ssh", {
	merge: true,
	streamsBody: true,
	call: args => ({ label: label(args) }),
	result: (result, state, args) => ({
		...defaultPresenter.result?.(result, state, args),
		head: undefined,
		label: label(args),
	}),
});
