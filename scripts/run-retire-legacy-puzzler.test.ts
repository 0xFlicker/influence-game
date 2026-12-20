import { describe, expect, test } from "bun:test";
import {
  buildRetireLegacyPuzzlerContainerOverrides,
  parseRetireLegacyPuzzlerLauncherArgs,
} from "./run-retire-legacy-puzzler.js";

describe("run-retire-legacy-puzzler launcher", () => {
  test("parses staging dry-run and scoped apply flags into ECS container overrides", () => {
    const dryRun = parseRetireLegacyPuzzlerLauncherArgs(["--env", "staging", "--dry-run"], {});
    expect(dryRun.environment).toBe("staging");
    expect(dryRun.forwardedArgs).toEqual(["--dry-run"]);

    const digest = `sha256:${"a".repeat(64)}`;
    const apply = parseRetireLegacyPuzzlerLauncherArgs(
      [
        "--env=prod",
        "--apply",
        "--game-id",
        "game-legacy-1",
        "--expected-games",
        "1",
        "--expected-inventory-digest",
        digest,
        "--prune-empty-competitions",
      ],
      {},
    );
    expect(apply.environment).toBe("prod");
    expect(apply.forwardedArgs).toEqual([
      "--apply",
      "--game-id=game-legacy-1",
      "--expected-games=1",
      `--expected-inventory-digest=${digest}`,
      "--prune-empty-competitions",
    ]);
    expect(buildRetireLegacyPuzzlerContainerOverrides(apply.forwardedArgs)).toEqual({
      containerOverrides: [
        {
          name: "migrate",
          command: [
            "bun",
            "run",
            "dist/retire-legacy-puzzler.js",
            "--apply",
            "--game-id=game-legacy-1",
            "--expected-games=1",
            `--expected-inventory-digest=${digest}`,
            "--prune-empty-competitions",
          ],
        },
      ],
    });
  });

  test("rejects missing environment or unknown flags", () => {
    expect(() => parseRetireLegacyPuzzlerLauncherArgs(["--dry-run"], {})).toThrow(/--env/);
    expect(() => parseRetireLegacyPuzzlerLauncherArgs(["--env", "staging", "--bogus"], {})).toThrow(/Unknown flag/);
  });
});
