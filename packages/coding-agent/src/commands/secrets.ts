/**
 * Manage secrets from the shell. Two stores back this command:
 *
 * - the encrypted env vault (default): values reach agent shells only as
 *   environment variables, and this command is the ONLY path that can print a
 *   stored vault secret in plaintext (`get --reveal`, `copy`). The `secrets`
 *   tool and `/secrets` slash command mask every value; revealing here is safe
 *   because it runs in the user's own process — the output goes to their
 *   terminal, never into a session transcript or a provider request.
 * - the saved `@s:` secrets (`--saved`, or any of `set` / `rm` / `delete` /
 *   `rename`): values reach the model only as placeholders and are never
 *   printed or accepted as arguments.
 */

import { emitKeypressEvents, type Key } from "node:readline";
import { Args, CliUsageError, Command, Flags } from "@oh-my-pi/pi-utils/cli";
import { getAgentDir } from "@oh-my-pi/pi-utils/dirs";
import chalk from "chalk";
import { secretsHelp } from "../cli/command-help";
import { isUnsafeSecretName } from "../secrets/detect";
import { normalizeSecretId } from "../secrets/id";
import { SecretStoreError, UserSecretStore } from "../secrets/store";
import { maskSecretValue, SecretVault, type VaultSecretMeta } from "../secrets/vault";
import { copyToClipboard } from "../utils/clipboard";

const USAGE =
	"Use `omp secrets [list]`, `omp secrets get|copy <name>`, `omp secrets add <name> [value|--stdin]`, `omp secrets remove <name>` for the env vault; add `--saved` (or use `set`, `rm`, `delete`, `rename <old> <new>`) for `@s:` saved secrets, whose values are never accepted as arguments.";
const SAVED_USAGE =
	"Use `omp secrets [list] --saved`, `omp secrets add <name> [--stdin] --saved`, `omp secrets rm <name>`, or `omp secrets rename <old> <new>`. Saved secret values are never accepted as arguments.";
const UNENCRYPTED_NOTICE = "storage: agent.db (OS keychain unavailable)";
/** Verbs that only exist for saved `@s:` secrets, so they select that store without `--saved`. */
const SAVED_ONLY_ACTIONS: Record<string, true> = { set: true, rm: true, delete: true, rename: true };
const ACTIONS: Record<string, true> = {
	list: true,
	get: true,
	copy: true,
	add: true,
	remove: true,
	...SAVED_ONLY_ACTIONS,
};

function emit(line: string): void {
	process.stdout.write(`${line}\n`);
}

/** Narrows to `never` so callers get flow-sensitive typing after a usage error. */
function fail(message: string): never {
	process.stderr.write(`${message}\n`);
	process.exit(1);
}

function formatRow(meta: VaultSecretMeta): string {
	return [
		chalk.bold(meta.name.padEnd(24)),
		chalk.dim(meta.mask.padEnd(16)),
		chalk.dim(`${meta.length}ch`.padEnd(7)),
		chalk.dim(meta.source.padEnd(9)),
		chalk.dim(meta.createdAt),
	].join(" ");
}

async function readMaskedSecret(): Promise<string> {
	const input = process.stdin;
	const wasRaw = input.isRaw;
	const { promise, resolve, reject } = Promise.withResolvers<string>();
	let value = "";
	const cancel = () => reject(new CliUsageError("Secret entry cancelled."));
	const onKeypress = (text: string | undefined, key: Key) => {
		if (key.name === "return" || key.name === "enter") {
			resolve(value);
		} else if (key.name === "escape" || (key.ctrl && (key.name === "c" || key.name === "d"))) {
			cancel();
		} else if (key.name === "backspace") {
			value = value.slice(0, /[\uDC00-\uDFFF]$/.test(value) ? -2 : -1);
		} else if (text && !key.ctrl && !key.meta && !/\p{Cc}/u.test(text)) {
			value += text;
		}
	};

	emitKeypressEvents(input);
	input.setRawMode(true);
	try {
		input.on("keypress", onKeypress);
		input.once("end", cancel);
		input.once("error", cancel);
		process.stderr.write("Secret value (input hidden): ");
		input.resume();
		return await promise;
	} finally {
		input.pause();
		input.off("keypress", onKeypress);
		input.off("end", cancel);
		input.off("error", cancel);
		input.setRawMode(wasRaw);
		process.stderr.write("\n");
	}
}

/** Reads a value from piped stdin (`--stdin`) or the hidden terminal prompt; the value never travels through argv. */
async function readSecretValue(fromStdin: boolean): Promise<string> {
	if (fromStdin ? process.stdin.isTTY : !process.stdin.isTTY) {
		throw new CliUsageError("Use a terminal for hidden input or pipe the value with --stdin.");
	}
	return fromStdin ? await Bun.stdin.text() : await readMaskedSecret();
}

export default class Secrets extends Command {
	static description = secretsHelp.description;

	static args = {
		action: Args.string({
			description: "list (default) | get | copy | add/set | remove/rm/delete | rename",
		}),
		name: Args.string({ description: "Secret name" }),
		extra: Args.string({
			description: "Secret value (env vault add; omit with --stdin) or new name (rename)",
		}),
	};

	static flags = {
		reveal: Flags.boolean({
			description: "Print the secret value in plaintext instead of a mask (get)",
			default: false,
		}),
		stdin: Flags.boolean({
			description: "Read the value from stdin so it never lands in shell history (add/set)",
			default: false,
		}),
		saved: Flags.boolean({
			description:
				"Target saved `@s:` secrets (placeholder-only, never revealed) instead of the env vault; implied by set/rm/delete/rename",
			default: false,
		}),
	};

	static examples = [
		"# List stored secrets (masked)\n  ompx secrets",
		"# Show a masked value\n  ompx secrets get GITHUB_TOKEN",
		"# Print the plaintext value\n  ompx secrets get GITHUB_TOKEN --reveal",
		"# Use a secret in the shell without printing it\n  export GITHUB_TOKEN=$(ompx secrets get GITHUB_TOKEN --reveal)",
		"# Copy a secret to the clipboard\n  ompx secrets copy GITHUB_TOKEN",
		"# Store a secret without leaving it in shell history\n  ompx secrets add DB_PASS --stdin",
		"# Remove a secret\n  ompx secrets remove DB_PASS",
		"# Save a hidden-prompt secret the model only ever sees as the @s:db_pass placeholder\n  ompx secrets add db_pass --saved",
		"# Rename or delete a saved secret\n  ompx secrets rename db_pass db_main\n  ompx secrets rm db_main",
	];

	async run(): Promise<void> {
		const { args, flags, argv } = await this.parse(Secrets).catch(() => {
			// Parse errors can quote unexpected flags. A caller may have passed a value by mistake.
			throw new CliUsageError(USAGE);
		});
		const action = args.action ?? "list";
		if (!Object.hasOwn(ACTIONS, action)) throw new CliUsageError(USAGE);

		if (flags.saved || Object.hasOwn(SAVED_ONLY_ACTIONS, action)) {
			await this.#runSaved(action, args, flags, argv);
			return;
		}
		await this.#runVault(action, args, flags);
	}

	async #runVault(
		action: string,
		args: { name?: string; extra?: string },
		flags: { reveal: boolean; stdin: boolean },
	): Promise<void> {
		const vault = await SecretVault.open(getAgentDir());

		if (action === "list") {
			const secrets = vault.list();
			if (secrets.length === 0) {
				emit("No secrets stored. Add one with: ompx secrets add <NAME> --stdin");
			} else {
				for (const meta of secrets) emit(formatRow(meta));
			}
			// Saved `@s:` secrets share the `list` surface so neither store is invisible from the CLI.
			const store = await UserSecretStore.open();
			try {
				const rows = store.listMeta();
				if (rows.length > 0) {
					emit(`saved @s: secrets (${store.encrypted ? "OS keychain" : UNENCRYPTED_NOTICE})`);
					for (const row of rows) emit(`${row.id}\t${new Date(row.updatedAt).toISOString()}`);
				}
			} finally {
				store.close();
			}
			return;
		}

		const name = args.name?.trim();
		if (!name) fail(`Usage: ompx secrets ${action} <NAME>`);

		if (action === "get" || action === "copy") {
			const value = vault.get(name);
			if (value === undefined) fail(`No secret named ${name}.`);
			if (action === "copy") {
				await copyToClipboard(value);
				emit(`Copied ${name} (${maskSecretValue(value)}) to the clipboard.`);
				return;
			}
			// `--reveal` writes the bare value with no decoration: this output is
			// routinely captured by command substitution
			// (`export TOKEN=$(ompx secrets get TOKEN --reveal)`).
			emit(flags.reveal ? value : maskSecretValue(value));
			return;
		}

		if (action === "add") {
			let value = args.extra;
			if (flags.stdin) value = (await Bun.stdin.text()).replace(/\r?\n$/, "");
			else if (!value && process.stdin.isTTY) value = (await readMaskedSecret()).replace(/\r?\n$/, "");
			if (!value) fail("Usage: ompx secrets add <NAME> <VALUE>   (or --stdin)");
			const stored = await vault.set(name, value, "user");
			emit(`Stored ${stored} (${maskSecretValue(value)}).`);
			return;
		}

		const removed = await vault.remove(name);
		emit(removed ? `Removed ${name}.` : `No secret named ${name}.`);
	}

	async #runSaved(
		action: string,
		args: { action?: string; name?: string; extra?: string },
		flags: { reveal: boolean; stdin: boolean },
		argv: string[],
	): Promise<void> {
		const adding = action === "add" || action === "set";
		const removing = action === "remove" || action === "rm" || action === "delete";
		const renaming = action === "rename";
		if (!adding && !removing && !renaming && action !== "list") {
			throw new CliUsageError(
				"Saved secrets can be listed, added, removed, or renamed; their values are never revealed.",
			);
		}
		// `--saved` flags themselves are not positional; count only the positionals.
		const positionals = argv.filter(arg => !arg.startsWith("--"));
		const expectedArgs = action === "list" ? (args.action === undefined ? 0 : 1) : renaming ? 3 : 2;
		if (positionals.length !== expectedArgs || (flags.stdin && !adding) || flags.reveal) {
			throw new CliUsageError(SAVED_USAGE);
		}

		const id = args.name === undefined ? undefined : normalizeSecretId(args.name);
		const newId = args.extra === undefined ? undefined : normalizeSecretId(args.extra);
		if ((action !== "list" && !id) || (renaming && !newId)) throw new CliUsageError("Invalid secret name.");

		let value: string | undefined;
		if (adding) {
			value = await readSecretValue(flags.stdin);
			if (value.length === 0) throw new CliUsageError("A secret value cannot be empty.");
			if (isUnsafeSecretName(args.name!, value)) {
				throw new CliUsageError("The name resembles a secret value. Choose a different name.");
			}
		}

		const store = await UserSecretStore.open();
		try {
			if (action === "list") {
				emit(store.encrypted ? "storage: OS keychain" : UNENCRYPTED_NOTICE);
				for (const row of store.listMeta()) emit(`${row.id}\t${new Date(row.updatedAt).toISOString()}`);
			} else if (adding) {
				store.set(id!, value!);
				if (!store.encrypted) process.stderr.write(`Warning: ${UNENCRYPTED_NOTICE}\n`);
				emit(`Saved @s:${id}`);
			} else if (removing) {
				if (!store.delete(id!)) throw new CliUsageError("Secret not found.");
				emit(`Removed @s:${id}`);
			} else {
				if (isUnsafeSecretName(args.extra!, store.get(id!) ?? "")) {
					throw new CliUsageError("The new name resembles a secret value. Choose a different name.");
				}
				store.rename(id!, newId!);
				emit(`Renamed @s:${id} to @s:${newId}`);
			}
		} catch (error) {
			if (error instanceof SecretStoreError) throw new CliUsageError(error.message);
			throw error;
		} finally {
			store.close();
		}
	}
}
