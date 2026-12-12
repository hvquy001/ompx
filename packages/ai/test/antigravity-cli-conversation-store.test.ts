import { constants, Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	conversationStorePath,
	forkConversation,
	readConversationCheckpoint,
} from "../src/providers/antigravity-cli/conversation-store";

const digest = "a".repeat(64);
const dirs: string[] = [];

afterEach(() => {
	for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/** An open agy-shaped WAL store, as while agy runs. */
function liveStore(): { dir: string; id: string; file: string; db: Database } {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-store-"));
	dirs.push(dir);
	const id = crypto.randomUUID();
	const file = conversationStorePath(dir, id);
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const db = new Database(file);
	db.run("PRAGMA journal_mode = wal");
	db.run("CREATE TABLE trajectory_meta (cascade_id TEXT, trajectory_id TEXT)");
	for (const table of ["steps", "parent_references", "gen_metadata", "executor_metadata"]) {
		db.run(`CREATE TABLE ${table} (idx INTEGER PRIMARY KEY, data TEXT)`);
		db.run(`INSERT INTO ${table} VALUES (0, '${table} 0'), (1, '${table} 1')`);
	}
	db.run("INSERT INTO trajectory_meta VALUES (?, ?)", [id, crypto.randomUUID()]);
	return { dir, id, file, db };
}

/** Close the store as agy does on exit: SQLite checkpoints and unlinks `-wal`/`-shm`. */
function exitAgy(state: { file: string; db: Database }): void {
	// Apple's system SQLite keeps the sidecars by default; agy's does not.
	state.db.fileControl(constants.SQLITE_FCNTL_PERSIST_WAL, 0);
	state.db.close();
	expect(fs.existsSync(`${state.file}-wal`)).toBe(false);
	expect(fs.existsSync(`${state.file}-shm`)).toBe(false);
}

describe("agy conversation store after agy exits", () => {
	it("records a checkpoint without the WAL sidecars", () => {
		const state = liveStore();
		exitAgy(state);

		expect(readConversationCheckpoint(state.dir, state.id, digest)).toEqual({
			steps: 2,
			generations: 2,
			executions: 2,
		});
	});

	it("forks a checkpoint recorded while agy ran, without the WAL sidecars", () => {
		const state = liveStore();
		const checkpoint = readConversationCheckpoint(state.dir, state.id, digest);
		exitAgy(state);

		const forkId = forkConversation(state.dir, state.id, checkpoint, digest);

		const fork = new Database(conversationStorePath(state.dir, forkId), { readonly: true });
		try {
			expect(fork.query("SELECT data FROM steps ORDER BY idx").all()).toEqual([
				{ data: "steps 0" },
				{ data: "steps 1" },
			]);
			expect(fork.query("SELECT cascade_id FROM trajectory_meta").get()).toEqual({ cascade_id: forkId });
		} finally {
			fork.close();
		}
	});

	it("forks history at recorded marks after agy compacts an earlier generation", () => {
		const state = liveStore();
		state.db.run("UPDATE gen_metadata SET data = zeroblob(4096) WHERE idx = 0");
		const checkpoint = readConversationCheckpoint(state.dir, state.id, digest);
		expect(checkpoint).toEqual({ steps: 2, generations: 2, executions: 2 });
		state.db.run("INSERT INTO steps VALUES (2, 'user'), (3, 'answer 77')");
		state.db.run("INSERT INTO gen_metadata VALUES (2, 'later generation')");
		state.db.run("UPDATE gen_metadata SET data = x'01' WHERE idx = 0");
		state.db.run("INSERT INTO executor_metadata VALUES (2, 'later execution')");
		exitAgy(state);

		const forkId = forkConversation(state.dir, state.id, checkpoint, digest);

		const fork = new Database(conversationStorePath(state.dir, forkId), { readonly: true });
		try {
			expect(fork.query("SELECT idx FROM steps ORDER BY idx").all()).toEqual([{ idx: 0 }, { idx: 1 }]);
			expect(fork.query("SELECT idx FROM gen_metadata ORDER BY idx").all()).toEqual([{ idx: 0 }, { idx: 1 }]);
			expect(fork.query("SELECT hex(data) AS data FROM gen_metadata WHERE idx = 0").get()).toEqual({ data: "01" });
			expect(fork.query("SELECT idx FROM executor_metadata ORDER BY idx").all()).toEqual([{ idx: 0 }, { idx: 1 }]);
		} finally {
			fork.close();
		}
	});

	it("forks a recorded checkpoint from a sibling account directory on account rotation or resume", () => {
		const source = liveStore();
		const checkpoint = readConversationCheckpoint(source.dir, source.id, digest);
		exitAgy(source);
		const targetAccountDir = path.join(path.dirname(source.dir), "sibling-account");
		const forkId = forkConversation(targetAccountDir, source.id, checkpoint, digest);
		const forkedPath = conversationStorePath(targetAccountDir, forkId);
		expect(fs.existsSync(forkedPath)).toBe(true);
		expect(fs.existsSync(`${forkedPath}.checkpoints`)).toBe(true);
		fs.rmSync(targetAccountDir, { recursive: true, force: true });
	});
});
