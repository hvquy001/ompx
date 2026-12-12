import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import { imageLinksForMessage, materializeImageChipLinks } from "@oh-my-pi/pi-coding-agent/modes/utils/ui-helpers";
import { BlobStore, isBlobRef } from "@oh-my-pi/pi-coding-agent/session/blob-store";
import { getAgentDir, getBlobsDir, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";

const PNG_BYTES = Buffer.from([
	0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00,
	0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53, 0xde, 0x00, 0x00, 0x00, 0x0c, 0x49,
	0x44, 0x41, 0x54, 0x08, 0xd7, 0x63, 0xf8, 0xcf, 0xc0, 0x00, 0x00, 0x00, 0x03, 0x00, 0x01, 0x00, 0x05, 0xfe, 0xd4,
	0xef, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
]);
const PNG_B64 = PNG_BYTES.toString("base64");

type ChipSessionManager = Parameters<typeof imageLinksForMessage>[1];

/** The session-manager surface the image chip helpers use, backed by `blobs`. */
function chipSessionManager(blobs: BlobStore, hooks: { onPut?: (data: Buffer) => void } = {}): ChipSessionManager {
	return {
		putBlob: async (data, options) => {
			hooks.onPut?.(data);
			return blobs.put(data, options);
		},
		putBlobSync: (data, options) => {
			hooks.onPut?.(data);
			return blobs.putSync(data, options);
		},
		getArtifactsDir: () => null,
		getSessionId: () => "image-ref-blob-guards",
	};
}

describe("image chip links blob ref guards", () => {
	let previousAgentDir: string | undefined;
	let tempDir: TempDir | undefined;

	afterEach(async () => {
		if (previousAgentDir !== undefined) setAgentDir(previousAgentDir);
		previousAgentDir = undefined;
		if (tempDir) await tempDir.remove();
		tempDir = undefined;
	});

	function withAgentBlobs(): BlobStore {
		tempDir = TempDir.createSync("@image-ref-blob-");
		previousAgentDir = getAgentDir();
		setAgentDir(tempDir.path());
		fs.mkdirSync(getBlobsDir(), { recursive: true });
		return new BlobStore(getBlobsDir());
	}

	it("resolves a present blob ref through putBlob and returns a display path", () => {
		const blobs = withAgentBlobs();
		const { ref } = blobs.putSync(PNG_BYTES, { extension: "png" });
		expect(isBlobRef(ref)).toBe(true);

		const image: ImageContent = { type: "image", data: ref, mimeType: "image/png" };
		let putCalled = false;
		const links = imageLinksForMessage(
			[image],
			chipSessionManager(blobs, {
				onPut: data => {
					putCalled = true;
					expect(Buffer.compare(data, PNG_BYTES)).toBe(0);
				},
			}),
		);

		expect(putCalled).toBe(true);
		expect(links?.[0]).toBeTruthy();
		expect(typeof links?.[0]).toBe("string");
	});

	it("skips a missing blob ref without throwing (sync)", () => {
		const blobs = withAgentBlobs();
		const image: ImageContent = {
			type: "image",
			data: `blob:sha256:${"0".repeat(64)}`,
			mimeType: "image/png",
		};
		const sessionManager = chipSessionManager(blobs, {
			onPut: () => {
				throw new Error("putBlob must not run for missing refs");
			},
		});

		expect(() => imageLinksForMessage([image], sessionManager)).not.toThrow();

		const links = imageLinksForMessage([image], sessionManager);
		expect(links === undefined || links.every(link => link === undefined)).toBe(true);
	});

	it("skips a missing blob ref without throwing (async)", async () => {
		const blobs = withAgentBlobs();
		const image: ImageContent = {
			type: "image",
			data: `blob:sha256:${"a".repeat(64)}`,
			mimeType: "image/png",
		};

		const links = await materializeImageChipLinks(
			[image],
			chipSessionManager(blobs, {
				onPut: () => {
					throw new Error("putBlob must not run for missing refs");
				},
			}),
		);
		expect(links.every(link => link === undefined)).toBe(true);
	});

	it("is a no-op for inline base64 (existing behavior)", () => {
		const blobs = withAgentBlobs();
		const image: ImageContent = { type: "image", data: PNG_B64, mimeType: "image/png" };
		let sawBytes: Buffer | undefined;
		const sessionManager: ChipSessionManager = {
			...chipSessionManager(blobs),
			putBlobSync: data => {
				sawBytes = data;
				return {
					hash: "inline",
					path: "/tmp/inline",
					displayPath: "/tmp/inline.png",
					get ref() {
						return "blob:sha256:inline";
					},
				};
			},
		};
		const links = imageLinksForMessage([image], sessionManager);
		expect(sawBytes && Buffer.compare(sawBytes, PNG_BYTES)).toBe(0);
		expect(links?.[0]).toBe("/tmp/inline.png");
	});
});
