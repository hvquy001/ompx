import * as path from "node:path";
// Deep import: the pi-utils barrel loads the host native addon, which is
// absent on cross-compiling release runners.
import { APP_NAME, USER_AGENT, VERSION } from "@oh-my-pi/pi-utils/dirs";
import { embeddedAddonFiles, type NativeEmbedTarget } from "../../natives/scripts/embed-native";
import { author } from "../package.json" with { type: "json" };
import { buildDocsIndexPayload } from "./generate-docs-index";
import { embeddedRelayExtensionFiles } from "./embed-relay-extension";
import { createJsonParsePlugin } from "./json-parse-plugin";
import { createLegacyPiVirtualModulePlugin } from "./legacy-pi-virtual-module";
import { brandWindowsExecutable, type WindowsBranding } from "./windows-branding";

/** Native runtime dependencies always resolved from the on-demand install instead of embedded into compiled binaries. */
export const COMPILED_EXTERNAL_DEPENDENCIES: readonly string[] = Object.freeze([
	"@huggingface/transformers",
	"fastembed",
	"onnxruntime-node",
]);

/** Inputs shared by local and release coding-agent binary builds. */
export interface CodingAgentCompileOptions {
	/** Absolute repository root used for package resolution. */
	readonly repoRoot: string;
	/** Absolute CLI entrypoint. */
	readonly entrypoint: string;
	/** Absolute standalone executable output path. */
	readonly outfile: string;
	/**
	 * Native addon target embedded for the runtime loader to extract; `null`
	 * compiles without one (probe builds that never load the addon).
	 */
	readonly native: NativeEmbedTarget | null;
	/** Optional cross-compilation runtime target. */
	readonly target?: Bun.Build.CompileTarget;
	/** Optional unmodified Bun executable used as the standalone runtime template. */
	readonly executablePath?: string;
	/** Match release builds that minify identifiers while retaining names. */
	readonly minifyIdentifiers?: boolean;
	/** Disable Bun's built-in Darwin signing before the caller re-signs. */
	readonly skipBuiltinCodesign?: boolean;
}

/** omp's Windows executable identity, stamped over Bun's. */
const OMP_WINDOWS_BRANDING: WindowsBranding = {
	name: APP_NAME,
	icon: path.join(import.meta.dir, "..", "assets", "omp.ico"),
	title: APP_NAME,
	publisher: author.name,
	version: VERSION,
	description: `${APP_NAME} coding agent`,
	copyright: `Copyright (c) ${author.name}`,
};

/**
 * Compile the coding-agent executable with its legacy Pi compatibility module
 * graph supplied by an in-memory build plugin rather than generated files.
 * Windows executables get omp's icon and version resources in place of Bun's.
 */
export async function compileCodingAgent(options: CodingAgentCompileOptions): Promise<void> {
	const previousCodesignSetting = Bun.env.BUN_NO_CODESIGN_MACHO_BINARY;
	if (options.skipBuiltinCodesign) {
		Bun.env.BUN_NO_CODESIGN_MACHO_BINARY = "1";
	}
	try {
		const output = await Bun.build({
			entrypoints: [options.entrypoint],
			root: options.repoRoot,
			external: [...COMPILED_EXTERNAL_DEPENDENCIES],
			files: {
				...(options.native ? await embeddedAddonFiles(options.native) : {}),
				...(await embeddedRelayExtensionFiles()),
			},
			define: {
				"process.env.PI_COMPILED": JSON.stringify("true"),
				"process.env.PI_DOCS_EMBED": JSON.stringify((await buildDocsIndexPayload()).payload),
			},
			// ESM output keeps dependency `import.meta.resolve` valid and is required
			// for chunk splitting below.
			format: "esm",
			// Precompiled bytecode is disabled: with `bytecode: true` the compiled
			// executable aborts at startup with `SyntaxError: import.meta is only
			// valid inside modules`, while the same graph runs fine from source and
			// from `dist/cli.js`. Bytecode also rejects top-level await in the
			// bundle graph, so the first module that needs it would break the
			// released binary the same way. Build without it until the graph is
			// TLA-free again — the boot-time gain (~30 ms vs ~256 ms) is not worth
			// shipping an executable that cannot start.
			bytecode: false,
			// Split modules reached only through dynamic `import()` into chunks
			// loaded on first use. As one chunk, every process that re-enters the
			// binary (daemon broker, js-eval and embed workers, sessions) pays for
			// the whole 45 MB bundle's module record and top-level scope: a helper
			// process such as `ompx mnemopi-embed-server` holds ~108 MB of private
			// memory single-chunk vs ~22 MB split, and an idle session ~10-20 MB
			// less. Windows standalone executables key modules with backslash paths
			// (see `isProcessEntry` in cli.ts), so chunk resolution there stays
			// single-chunk until it is verified on a Windows host.
			splitting: !(options.target?.startsWith("bun-windows") ?? process.platform === "win32"),
			// Bun's default `./chunk-[hash].[ext]` collides when several split
			// modules hash identically (Bun 1.4.2: "Multiple files share the same
			// output path" for the discovery providers); the source dir keeps them
			// distinct.
			naming: { chunk: "chunks/[dir]/[name]-[hash].[ext]" },
			minify: {
				identifiers: options.minifyIdentifiers ?? false,
				keepNames: true,
			},
			plugins: [createJsonParsePlugin(), await createLegacyPiVirtualModulePlugin()],
			compile: {
				// Bun's process-wide fetch User-Agent default. Any explicit
				// provider fingerprint (Anthropic/Codex OAuth) still wins.
				execArgv: [`--user-agent=${USER_AGENT}`],
				...(options.executablePath
					? { executablePath: options.executablePath }
					: options.target
						? { target: options.target }
						: {}),
				outfile: options.outfile,
				autoloadBunfig: false,
				autoloadDotenv: false,
				autoloadTsconfig: false,
				autoloadPackageJson: false,
			},
			throw: false,
		});
		if (!output.success) {
			throw new Error(`Coding-agent binary bundle failed:\n${output.logs.map(log => log.message).join("\n")}`);
		}
		if (options.target ? options.target.startsWith("bun-windows") : process.platform === "win32") {
			await brandWindowsExecutable(output.outputs[0].path, OMP_WINDOWS_BRANDING);
		}
	} finally {
		if (previousCodesignSetting === undefined) {
			delete Bun.env.BUN_NO_CODESIGN_MACHO_BINARY;
		} else {
			Bun.env.BUN_NO_CODESIGN_MACHO_BINARY = previousCodesignSetting;
		}
	}
}
