import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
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
    hookArgs: string[] = ["origin", "https://example.invalid/repo.git"],
  ) => {
    writeFileSync(logFile, "");
    const result = spawnSync("bash", [hookPath, ...hookArgs], {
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
    git,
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

test("pre-push rejects uncached pushes when working tree is dirty or does not match HEAD", () => {
  const fixture = createFixtureRepo();
  try {
    const firstOid = fixture.commitFile("packages/web/src/a.tsx", "export const a = 1;\n");
    const secondOid = fixture.commitFile("packages/web/src/b.tsx", "export const b = 2;\n");

    // Pushing an uncached non-HEAD commit must fail closed without running tests on HEAD.
    const wrongHead = fixture.runHook(`refs/heads/other ${firstOid} refs/heads/other ${fixture.baseOid}\n`);
    expect(wrongHead.result.status).toBe(1);
    expect(wrongHead.result.stderr).toContain("do not match checked-out HEAD");
    expect(wrongHead.calls).toEqual([]);

    // Dirty tracked file must fail closed.
    writeFileSync(join(fixture.root, "packages/web/src/b.tsx"), "export const b = 999;\n");
    const dirtyTracked = fixture.runHook(`refs/heads/feat ${secondOid} refs/heads/feat ${firstOid}\n`);
    expect(dirtyTracked.result.status).toBe(1);
    expect(dirtyTracked.result.stderr).toContain("Working tree does not match pushed commit");
    expect(dirtyTracked.calls).toEqual([]);
    fixture.git("checkout", "--", "packages/web/src/b.tsx");

    // Untracked file in a tested path must also fail closed.
    writeFileSync(join(fixture.root, "packages/web/src/untracked.ts"), "export const u = 1;\n");
    const dirtyUntracked = fixture.runHook(`refs/heads/feat ${secondOid} refs/heads/feat ${firstOid}\n`);
    expect(dirtyUntracked.result.status).toBe(1);
    expect(dirtyUntracked.result.stderr).toContain("Working tree does not match pushed commit");
    expect(dirtyUntracked.calls).toEqual([]);
  } finally {
    fixture.cleanup();
  }
});

test("pre-push classifies large diffs (>3000 files) without SIGPIPE under pipefail", () => {
  const fixture = createFixtureRepo();
  try {
    const dir = join(fixture.root, "packages/api/src/many");
    mkdirSync(dir, { recursive: true });
    for (let i = 0; i < 3100; i += 1) {
      writeFileSync(join(dir, `file-${String(i).padStart(4, "0")}.ts`), `export const n = ${i};\n`);
    }
    fixture.git("add", "packages/api/src/many");
    fixture.git("commit", "--quiet", "-m", "add many api files");
    const largeOid = fixture.git("rev-parse", "HEAD");

    const res = fixture.runHook(`refs/heads/feat ${largeOid} refs/heads/feat ${fixture.baseOid}\n`);
    expect(res.result.status).toBe(0);
    expect(res.calls).toEqual([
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

test("pre-push PostgreSQL probe accepts IPv6 loopback URLs", async () => {
  const server = createServer((socket) => socket.end());
  let port = 0;
  try {
    await new Promise<void>((resolveListen, rejectListen) => {
      server.once("error", rejectListen);
      server.listen(0, "::1", () => {
        port = (server.address() as AddressInfo).port;
        resolveListen();
      });
    });
  } catch {
    // Skip only if the host disables IPv6 loopback entirely.
    server.close();
    return;
  }

  const fixture = createFixtureRepo();
  try {
    const apiOid = fixture.commitFile("packages/api/src/ipv6.ts", "export const ok = true;\n");
    const res = fixture.runHook(
      `refs/heads/feat ${apiOid} refs/heads/feat ${fixture.baseOid}\n`,
      {
        PRE_PUSH_SKIP_DB_PROBE: "0",
        TEST_DATABASE_URL: `postgresql://influence:influence@[::1]:${port}/influence_test`,
      },
    );
    expect(res.result.status).toBe(0);
    expect(res.calls).toContain("run test:postgres|GIT_DIR=");
  } finally {
    fixture.cleanup();
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
  }
});

test("pre-push --verify-head warms the cache for feature, main-tracking, and detached HEAD paths", () => {
  const fixture = createFixtureRepo();
  try {
    // 1. Untracked feature branch with API change warms all lanes
    fixture.git("checkout", "-b", "feat");
    const apiOid = fixture.commitFile("packages/api/src/warm.ts", "export const warm = true;\n");

    const warmed = fixture.runHook("", {}, ["--verify-head"]);
    expect(warmed.result.status).toBe(0);
    expect(warmed.calls).toContain("run typecheck|GIT_DIR=");
    expect(warmed.calls).toContain("run test:postgres|GIT_DIR=");

    const pushed = fixture.runHook(`refs/heads/feat ${apiOid} refs/heads/feat ${fixture.baseOid}\n`);
    expect(pushed.result.status).toBe(0);
    expect(pushed.calls).toEqual([]);

    // 2. Local branch tracking refs/remotes/origin/main with web-only change warms postgres lane too
    fixture.git("remote", "add", "origin", "https://example.invalid/repo.git");
    fixture.git("update-ref", "refs/remotes/origin/main", fixture.baseOid);
    fixture.git("checkout", "-b", "release-prep", fixture.baseOid);
    fixture.git("config", "branch.release-prep.remote", "origin");
    fixture.git("config", "branch.release-prep.merge", "refs/heads/main");
    fixture.git("config", "push.default", "upstream");
    const webMainOid = fixture.commitFile("packages/web/src/release.tsx", "export const r = 1;\n");

    const warmedMain = fixture.runHook("", {}, ["--verify-head"]);
    expect(warmedMain.result.status).toBe(0);
    expect(warmedMain.calls).toContain("run test:postgres|GIT_DIR=");

    const pushedMain = fixture.runHook(`refs/heads/release-prep ${webMainOid} refs/heads/main ${fixture.baseOid}\n`);
    expect(pushedMain.result.status).toBe(0);
    expect(pushedMain.calls).toEqual([]);

    // 3. Detached HEAD with web-only change runs static + provider-free (no postgres)
    fixture.git("checkout", "--detach", fixture.baseOid);
    const detachedOid = fixture.commitFile("packages/web/src/detached.tsx", "export const d = 1;\n");
    const warmedDetached = fixture.runHook("", {}, ["--verify-head"]);
    expect(warmedDetached.result.status).toBe(0);
    expect(warmedDetached.calls).toContain("run test|GIT_DIR=");
    expect(warmedDetached.calls).not.toContain("run test:postgres|GIT_DIR=");
    const pushedDetached = fixture.runHook(`HEAD ${detachedOid} refs/heads/other ${fixture.baseOid}\n`);
    expect(pushedDetached.result.status).toBe(0);
    expect(pushedDetached.calls).toEqual([]);
  } finally {
    fixture.cleanup();
  }
});
