import { build } from "esbuild";
import { cp, mkdir } from "node:fs/promises";

const common = { bundle: true, sourcemap: true, logLevel: "info", target: "es2022" };
await mkdir("dist", { recursive: true });
await build({ ...common, entryPoints: ["src/ext/extension.ts"], outfile: "dist/extension.js", platform: "node", format: "cjs", external: ["vscode"],
  // VS Code answers require("vscode") only, so import("vscode") has to become that.
  supported: { "dynamic-import": false } });
await build({ ...common, entryPoints: ["src/webview/main.ts"], outfile: "dist/webview.js", platform: "browser", format: "iife", external: ["fs", "path"], loader: { ".css": "text" } });
await cp("node_modules/canvaskit-wasm/bin/canvaskit.wasm", "dist/canvaskit.wasm");
