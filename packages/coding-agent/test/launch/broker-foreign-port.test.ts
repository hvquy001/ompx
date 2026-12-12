import { afterEach, describe, expect, it } from "bun:test";
import * as net from "node:net";
import { rejection, shProc, TestDaemon } from "../fixtures/daemon-proc-harness";

let daemon: TestDaemon | undefined;

afterEach(async () => {
	await daemon?.dispose();
	daemon = undefined;
});

describe.skipIf(process.platform === "win32")("daemon port readiness", () => {
	// Regression: a foreign listener already bound to `ready.port` satisfied the
	// port probe, so a service whose own bind failed (EADDRINUSE) was reported
	// ready and the agent claimed the foreign server as its own.
	it("refuses to start when ready.port is already served by another process", async () => {
		const started = await TestDaemon.start();
		daemon = started.daemon;
		const { conn } = started;
		const root = started.daemon.root;
		const foreign = net.createServer(socket => socket.end());
		await new Promise<void>(resolve => foreign.listen(0, "127.0.0.1", resolve));
		try {
			const address = foreign.address();
			if (!address || typeof address === "string") throw new Error("foreign listener has no port");

			const failure = await rejection(
				conn.openProc(
					"foreign-port",
					shProc("exec sleep 30", root, { ready: { port: address.port, timeoutMs: 5_000 } }),
				),
			);

			expect(failure).toMatch(/already accepts connections/);
			expect(failure).toMatch(/another process holds it/);
			const { units } = await conn.request({ op: "list" });
			expect(units.some(unit => unit.key === "foreign-port")).toBeFalse();
		} finally {
			await new Promise<void>(resolve => foreign.close(() => resolve()));
		}
	}, 20_000);
});
