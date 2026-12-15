import { resolve } from "node:path";
import { byteDigest } from "@influence/engine/competitions/package-integrity";

/** Only the installed House source is compiled here, never a candidate-owned entry. */
export async function buildTrustedPuzzlerRenderer(repositoryRoot: string, bundled = false) {
  if (bundled) {
    const bytes = new Uint8Array(await Bun.file(resolve(repositoryRoot, "renderer.js")).arrayBuffer());
    return { digest: byteDigest(bytes), bytes };
  }
  const webRoot = resolve(repositoryRoot, "packages/web");
  const font = new Uint8Array(await Bun.file(resolve(webRoot, "public/fonts/Inter-Regular.woff2")).arrayBuffer());
  const fontData = `data:font/woff2;base64,${Buffer.from(font).toString("base64")}`;
  const fontLicense = await Bun.file(resolve(webRoot, "public/fonts/Inter-LICENSE.txt")).text();
  const entry = "trusted-scene-renderer-entry.ts";
  const build = await Bun.build({ entrypoints: [resolve(webRoot, "src/components/games/puzzler", entry)], tsconfig: resolve(webRoot, "tsconfig.json"), target: "browser", format: "esm", minify: true, splitting: false, sourcemap: "none", define: { "process.env.NODE_ENV": '"production"', PUZZLER_FONT_DATA: JSON.stringify(fontData), PUZZLER_FONT_LICENSE: JSON.stringify(fontLicense) }, plugins: [{ name: "house-renderer-dependencies", setup(builder) {
    builder.onResolve({ filter: /^react(?:\/jsx-runtime)?$/ }, args => ({ path: resolve(webRoot, "node_modules/react", args.path === "react" ? "index.js" : "jsx-runtime.js") }));
    builder.onResolve({ filter: /^@\// }, args => ({ path: resolve(webRoot, "src", `${args.path.slice(2)}.ts`) }));
    builder.onResolve({ filter: /^@influence\/engine\/audio-delivery$/ }, () => ({ path: resolve(repositoryRoot, "packages/engine/src/audio-delivery.ts") }));
    builder.onResolve({ filter: /^@influence\/engine\/visual-speech$/ }, () => ({ path: resolve(repositoryRoot, "packages/engine/src/visual-speech.ts") }));
    builder.onResolve({ filter: /^@influence\/engine\/competitions\/scene-svg-limits$/ }, () => ({ path: resolve(repositoryRoot, "packages/engine/src/competitions/scene-svg-limits.ts") }));
  } }] });
  if (!build.success || build.outputs.length !== 1) throw new Error(`Trusted Puzzler renderer build failed: ${build.logs.map(log => log.message).join("; ")}`);
  const bytes = new Uint8Array(await build.outputs[0]!.arrayBuffer());
  return { digest: byteDigest(bytes), bytes };
}
