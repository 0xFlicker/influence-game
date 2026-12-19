import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { byteDigest } from "@influence/engine/competitions/package-integrity";

const MODULE_CSS_SENTINEL = "__PUZZLER_MODULE_CSS_SENTINEL__";

function compileCssModuleSource(filePath: string, css: string): { css: string; classes: Record<string, string> } {
  const scope = createHash("sha256").update(filePath).digest("hex").slice(0, 8);
  const classes: Record<string, string> = {};
  const sanitized = css.replace(/url\(\s*["']?\/visual\/[^"')]+["']?\s*\)/g, "none");
  const scoped = sanitized.replace(/\.([A-Za-z_][A-Za-z0-9_-]*)/g, (match, name: string, offset: number, source: string) => {
    const prev = offset > 0 ? source[offset - 1] : "";
    if (prev && /[0-9]/.test(prev)) return match;
    const mapped = `pm_${scope}_${name}`;
    classes[name] = mapped;
    return `.${mapped}`;
  });
  return { css: scoped, classes };
}

async function compileHouseRendererStylesheet(webRoot: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "puzzler-renderer-css-"));
  try {
    const helperUrl = pathToFileURL(resolve(webRoot, "src/lib/replay-export/house-styles.ts")).href;
    const mod = (await import(helperUrl)) as { writeHouseStylesheet: (directory: string) => Promise<string> };
    const cssPath = await mod.writeHouseStylesheet(dir);
    return await readFile(cssPath, "utf8");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function resolveWebAlias(webRoot: string, subpath: string): string {
  const base = resolve(webRoot, "src", subpath);
  for (const candidate of [base, `${base}.ts`, `${base}.tsx`, join(base, "index.ts"), join(base, "index.tsx")]) {
    if (existsSync(candidate)) return candidate;
  }
  return `${base}.ts`;
}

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
  const stylesheetCss = await compileHouseRendererStylesheet(webRoot);
  const collectedModuleCss: string[] = [];
  const entry = "trusted-scene-renderer-entry.ts";
  const build = await Bun.build({
    entrypoints: [resolve(webRoot, "src/components/games/puzzler", entry)],
    tsconfig: resolve(webRoot, "tsconfig.json"),
    target: "browser",
    format: "esm",
    minify: true,
    splitting: false,
    sourcemap: "none",
    define: {
      "process.env.NODE_ENV": '"production"',
      PUZZLER_FONT_DATA: JSON.stringify(fontData),
      PUZZLER_FONT_LICENSE: JSON.stringify(fontLicense),
      PUZZLER_STYLESHEET_CSS: JSON.stringify(stylesheetCss),
      PUZZLER_MODULE_CSS: JSON.stringify(MODULE_CSS_SENTINEL),
    },
    plugins: [
      {
        name: "house-renderer-dependencies",
        setup(builder) {
          builder.onResolve({ filter: /^react(?:\/jsx-runtime)?$/ }, (args) => ({
            path: resolve(webRoot, "node_modules/react", args.path === "react" ? "index.js" : "jsx-runtime.js"),
          }));
          builder.onResolve({ filter: /^react-dom(?:\/server)?$/ }, (args) => ({
            path: resolve(webRoot, "node_modules/react-dom", args.path === "react-dom" ? "index.js" : "server.browser.js"),
          }));
          builder.onResolve({ filter: /^@\// }, (args) => ({
            path: resolveWebAlias(webRoot, args.path.slice(2)),
          }));
          builder.onResolve({ filter: /^@influence\/engine\/audio-delivery$/ }, () => ({
            path: resolve(repositoryRoot, "packages/engine/src/audio-delivery.ts"),
          }));
          builder.onResolve({ filter: /^@influence\/engine\/visual-speech$/ }, () => ({
            path: resolve(repositoryRoot, "packages/engine/src/visual-speech.ts"),
          }));
          builder.onResolve({ filter: /^@influence\/engine\/puzzler\/narrator-text$/ }, () => ({
            path: resolve(repositoryRoot, "packages/engine/src/puzzler/narrator-text.ts"),
          }));
          builder.onResolve({ filter: /^@influence\/engine\/competitions\/scene-svg-limits$/ }, () => ({
            path: resolve(repositoryRoot, "packages/engine/src/competitions/scene-svg-limits.ts"),
          }));
          builder.onLoad({ filter: /\.module\.css$/ }, async (args) => {
            const raw = await readFile(args.path, "utf8");
            const compiled = compileCssModuleSource(args.path, raw);
            collectedModuleCss.push(compiled.css);
            return {
              loader: "js",
              contents: `export default ${JSON.stringify(compiled.classes)};`,
            };
          });
        },
      },
    ],
  });
  if (!build.success || build.outputs.length !== 1) {
    throw new Error(`Trusted Puzzler renderer build failed: ${build.logs.map((log) => log.message).join("; ")}`);
  }
  const outputText = (await build.outputs[0]!.text()).replace(
    JSON.stringify(MODULE_CSS_SENTINEL),
    () => JSON.stringify(collectedModuleCss.join("\n")),
  );
  const bytes = new TextEncoder().encode(outputText);
  return { digest: byteDigest(bytes), bytes };
}

/** Bundle or load the trusted Puzzler preview runner for headless snapshot rendering. */
export async function buildTrustedPuzzlerPreviewScript(repositoryRoot: string, bundled = false): Promise<Uint8Array> {
  if (bundled) {
    return new Uint8Array(await Bun.file(resolve(repositoryRoot, "preview.js")).arrayBuffer());
  }
  const previewEntry = resolve(repositoryRoot, "packages/web/src/components/games/puzzler/preview.ts");
  const build = await Bun.build({
    entrypoints: [previewEntry],
    target: "bun",
  });
  if (!build.success || build.outputs.length !== 1) {
    throw new Error(`Trusted Puzzler preview build failed: ${build.logs.map((log) => log.message).join("; ")}`);
  }
  return new Uint8Array(await build.outputs[0]!.arrayBuffer());
}
