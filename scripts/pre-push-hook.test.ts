import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const hookPath = resolve(".githooks/pre-push");
const ZERO_OID = "0000000000000000000000000000000000000000";

function createFixtureRepo() {
  const root = mkdtempSync(join(tmpdir(), "pre-push-hook-test-"));
  const fakeBin = join(root, "bin");
  const logFile = join(root, "bun-calls.log");
  mkdirSync(fakeBin, { recursive: true });
  mkdirSync(join(root, "node_modules"), { recursive: true });
  writeFileSync(logFile, "");

  const fakeBun = join(fakeBin, "bun");
  writeFileSync(
    fakeBun,
    `#!/usr/bin/env bash\nprintf '%s|GIT_DIR=%s\\n' "$*" "\${GIT_DIR:-}" >> "${logFile}"\n`,
  );
  chmodSync(fakeBun, 0o755);

  const cleanEnv = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")),
  );

  const git = (...args: string[]) => {
    const result = spawnSync("git", args, { cwd: root, env: cleanEnv, encoding: "utf8" });
    if (result.status !== 0) {
      throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
    }
    return result.stdout.trim();
  };

  git("init", "--quiet", "-b", "main");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.invalid");

  const commitFile = (relPath: string, content: string) => {
    const full = join(root, relPath);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, content);
    git("add", relPath);
    git("commit", "--quiet", "-m", `update ${relPath}`);
    return git("rev-parse", "HEAD");
  };

  const baseOid = commitFile("README.md", "initial\n");

  const runHook = (
    stdin: string,
    extraEnv: Record<string, string> = {},
  ) => {
    writeFileSync(logFile, "");
    const result = spawnSync("bash", [hookPath, "origin", "https://example.invalid/repo.git"], {
      cwd: root,
      input: stdin,
      env: {
        ...cleanEnv,
        PATH: `${fakeBin}:${process.env.PATH}`,
        PRE_PUSH_SKIP_DB_PROBE: "1",
        ...extraEnv,
      },
      encoding: "utf8",
    });
    const calls = readFileSync(logFile, "utf8")
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
    return { result, calls };
  };

  return {
    root,
    baseOid,
    commitFile,
    runHook,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

test("pre-push hook is executable and valid bash", () => {
  const mode = statSync(hookPath).mode;
  expect(mode & 0o111).not.toBe(0);
  const syntax = spawnSync("bash", ["-n", hookPath], { encoding: "utf8" });
  expect(syntax.status).toBe(0);
});

test("pre-push skips docs-only commits and branch deletions", () => {
  const fixture = createFixtureRepo();
  try {
    const docsOid = fixture.commitFile("docs/notes.md", "hello\n");
    const docsPush = fixture.runHook(`refs/heads/feat ${docsOid} refs/heads/feat ${fixture.baseOid}\n`);
    expect(docsPush.result.status).toBe(0);
    expect(docsPush.calls).toEqual([]);

    const deletePush = fixture.runHook(`(delete) ${ZERO_OID} refs/heads/feat ${docsOid}\n`);
    expect(deletePush.result.status).toBe(0);
    expect(deletePush.calls).toEqual([]);
  } finally {
    fixture.cleanup();
  }
});

test("pre-push runs static + provider-free for web-only changes and caches clean SHAs", () => {
  const fixture = createFixtureRepo();
  try {
    const webOid = fixture.commitFile("packages/web/src/page.tsx", "export const x = 1;\n");
    const first = fixture.runHook(
      `refs/heads/feat ${webOid} refs/heads/feat ${fixture.baseOid}\n`,
      { GIT_DIR: join(fixture.root, ".git") },
    );
    expect(first.result.status).toBe(0);
    expect(first.calls).toEqual([
      "run typecheck|GIT_DIR=",
      "run mcp:schemas:check|GIT_DIR=",
      "run lint|GIT_DIR=",
      "run test|GIT_DIR=",
    ]);

    const second = fixture.runHook(`refs/heads/feat ${webOid} refs/heads/feat ${fixture.baseOid}\n`);
    expect(second.result.status).toBe(0);
    expect(second.calls).toEqual([]);
  } finally {
    fixture.cleanup();
  }
});

test("pre-push runs postgres tests only for packages/api or main pushes and supports explicit bypass", () => {
  const fixture = createFixtureRepo();
  try {
    const scriptOid = fixture.commitFile("scripts/helper.ts", "export const ok = true;\n");
    const scriptPush = fixture.runHook(`refs/heads/feat ${scriptOid} refs/heads/feat ${fixture.baseOid}\n`);
    expect(scriptPush.result.status).toBe(0);
    expect(scriptPush.calls).toEqual([
      "run typecheck|GIT_DIR=",
      "run mcp:schemas:check|GIT_DIR=",
      "run lint|GIT_DIR=",
      "run test|GIT_DIR=",
    ]);

    const mainPush = fixture.runHook(`refs/heads/main ${scriptOid} refs/heads/main ${fixture.baseOid}\n`);
    expect(mainPush.result.status).toBe(0);
    expect(mainPush.calls).toEqual(["run test:postgres|GIT_DIR="]);

    const apiOid = fixture.commitFile("packages/api/src/index.ts", "export const ok = true;\n");
    const bypassed = fixture.runHook(
      `refs/heads/feat ${apiOid} refs/heads/feat ${scriptOid}\n`,
      { SKIP_PRE_PUSH_TESTS: "1" },
    );
    expect(bypassed.result.status).toBe(0);
    expect(bypassed.calls).toEqual([]);

    const full = fixture.runHook(`refs/heads/feat ${apiOid} refs/heads/feat ${scriptOid}\n`);
    expect(full.result.status).toBe(0);
    expect(full.calls).toEqual([
      "run typecheck|GIT_DIR=",
      "run mcp:schemas:check|GIT_DIR=",
      "run lint|GIT_DIR=",
      "run test|GIT_DIR=",
      "run test:postgres|GIT_DIR=",
    ]);
  } finally {
    fixture.cleanup();
  }
});
