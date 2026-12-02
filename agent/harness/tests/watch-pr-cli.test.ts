import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { statSync } from "node:fs";
import { join } from "node:path";
import {
  HELP,
  type CliRuntime,
  main,
  parseArgs,
} from "../../skills/ulw/scripts/watch-pr/cli.ts";
import { WatcherQueryError } from "../../skills/ulw/scripts/watch-pr/github.ts";
import {
  renderJson,
  renderPretty,
} from "../../skills/ulw/scripts/watch-pr/render.ts";
import type {
  GitHubReader,
  WatcherVerdict,
} from "../../skills/ulw/scripts/watch-pr/types.ts";
import { parsePrNumber } from "../../skills/ulw/scripts/watch-pr/types.ts";
import { fakeReader, passingCheck } from "./watch-pr-fakes.ts";

const launcher = join(
  import.meta.dir,
  "../../skills/ulw/scripts/watch-pr/watch-pr"
);

function testRuntime(reader: GitHubReader): {
  readonly runtime: CliRuntime;
  readonly stdout: string[];
  readonly stderr: string[];
} {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    stdout,
    stderr,
    runtime: {
      reader,
      clock: {
        now: () => 0,
        observedAt: () => "2026-07-26T00:00:00.000Z",
        async sleep() {
          throw new Error("test unexpectedly slept");
        },
      },
      stdout: (value) => stdout.push(value),
      stderr: (value) => stderr.push(value),
    },
  };
}

describe("parseArgs", () => {
  it("uses the specified defaults", () => {
    expect(parseArgs([])).toMatchObject({
      kind: "run",
      options: {
        owner: null,
        repo: null,
        pr: null,
        mode: "single",
        stackPrs: [],
        statusOnly: false,
        pretty: false,
        polling: {
          interval: 60,
          sweepInterval: 300,
          timeout: 0,
          maxQueryErrors: 5,
          allowDraft: false,
        },
      },
    });
  });

  it("parses a frozen queued stack bottom-to-top", () => {
    const parsed = parseArgs([
      "--queued-stack",
      "--stack-prs",
      "#10, 11,#12",
      "--interval",
      "2.5",
      "--sweep-interval",
      "30",
      "--timeout",
      "0",
      "--max-query-errors",
      "3",
      "--allow-draft",
      "--pretty",
    ]);
    if (parsed.kind !== "run") throw new Error("expected run");
    expect(parsed.options.mode).toBe("queued-stack");
    expect(parsed.options.stackPrs.map(Number)).toEqual([10, 11, 12]);
    expect(parsed.options.polling).toEqual({
      interval: 2.5,
      sweepInterval: 30,
      timeout: 0,
      maxQueryErrors: 3,
      allowDraft: true,
    });
    expect(parsed.options.pretty).toBe(true);
  });

  it("reads repository and PR from separate and inline values", () => {
    const parsed = parseArgs(["--owner=o", "--repo", "r", "--pr", "#12"]);
    if (parsed.kind !== "run") throw new Error("expected run");
    expect(parsed.options).toMatchObject({ owner: "o", repo: "r" });
    expect(Number(parsed.options.pr)).toBe(12);
  });

  it("selects the mode from the stack flags", () => {
    const modeOf = (argv: readonly string[]): string => {
      const parsed = parseArgs(argv);
      if (parsed.kind !== "run") throw new Error("expected run");
      return parsed.options.mode;
    };
    expect(modeOf(["--stack"])).toBe("stack");
    expect(modeOf(["--queued-stack"])).toBe("queued-stack");
    expect(modeOf(["--status-only"])).toBe("single");
  });

  it("reports help for either spelling", () => {
    expect(parseArgs(["--help"])).toEqual({ kind: "help" });
    expect(parseArgs(["-h"])).toEqual({ kind: "help" });
  });

  it("returns usage errors as values with the offending option named", () => {
    expect(parseArgs(["--interval", "0"])).toEqual({
      kind: "usage-error",
      message:
        "option '--interval <seconds>' argument '0' is invalid. must be greater than zero",
    });
    expect(parseArgs(["--stack", "--queued-stack"])).toEqual({
      kind: "usage-error",
      message: "option '--stack' cannot be used with option '--queued-stack'",
    });
    expect(parseArgs(["--stack-prs", "1"])).toEqual({
      kind: "usage-error",
      message: "--stack-prs requires --queued-stack",
    });
    expect(parseArgs(["--queued-stack", "--stack-prs", "1,1"])).toEqual({
      kind: "usage-error",
      message:
        "option '--stack-prs <n,...>' argument '1,1' is invalid. contains a duplicate PR",
    });
  });

  it("only documents flags the parser accepts", () => {
    const documented = [...HELP.matchAll(/^ {2}(?:-\w, )?(--[a-z-]+)/gm)].map(
      (match) => match[1]
    );
    expect(documented).toHaveLength(14);
    for (const flag of documented) {
      const parsed = parseArgs([flag, "1"]);
      expect(
        parsed.kind === "usage-error" && /unknown option/i.test(parsed.message)
      ).toBe(false);
    }
  });
});

describe("rendering", () => {
  const context = {
    owner: "owner",
    repo: "repo",
    number: parsePrNumber(1),
  };
  const status = {
    schemaVersion: 1,
    sequence: 1,
    observedAt: "2026-07-26T00:00:00.000Z",
    mode: "single",
    kind: "STATUS",
    terminal: true,
    exitCode: 0,
    reason: "status-only",
    rows: [
      {
        kind: "merged",
        context,
        facts: {
          context,
          mergeable: "MERGEABLE",
          mergeStateStatus: "CLEAN",
          reviewDecision: "APPROVED",
          headRefOid: "head",
          headRefName: "feature",
          baseRefName: "main",
          state: "MERGED",
          mergedAt: "now",
          isDraft: false,
        },
      },
    ],
  } satisfies WatcherVerdict;

  it("emits compact valid JSON by default", () => {
    const rendered = renderJson(status);
    expect(rendered.endsWith("\n")).toBe(true);
    expect(JSON.parse(rendered)).toEqual(status);
  });

  it("renders the Markdown table from the same verdict only", () => {
    const rendered = renderPretty(status);
    expect(rendered).toContain("| PR | CI | Review | Merge |");
    expect(rendered).toContain(
      "| [#1](https://github.com/owner/repo/pull/1) | \u2014 | \u2014 | ✅ merged |"
    );
  });

  it("names the review-bot annotations on an unresolved thread line", () => {
    const blocked = {
      schemaVersion: 1,
      sequence: 2,
      observedAt: "2026-07-26T00:00:00.000Z",
      mode: "single",
      kind: "BLOCKER",
      terminal: true,
      exitCode: 3,
      blocker: {
        kind: "review-threads",
        pr: context,
        threads: [
          {
            id: "PRRT_1",
            firstComment: {
              authorLogin: "chatgpt-codex-connector",
              authorIsBot: false,
              body: "**P2** Route every restart through the hold\n\nmore detail",
              path: "src/hold.ts",
              line: 7,
              createdAt: "now",
            },
            isReviewBot: true,
            reviewBotPasses: 1,
          },
        ],
      },
    } satisfies WatcherVerdict;
    expect(renderPretty(blocked)).toBe(
      [
        "BLOCKER: review-threads",
        "pr=1",
        "unresolved=1",
        "PRRT_1 src/hold.ts 7 chatgpt-codex-connector isReviewBot=true reviewBotPasses=1 **P2** Route every restart through the hold",
        "",
      ].join("\n")
    );
  });
});

describe("main", () => {
  it("rejects every invalid mode and numeric shape as usage", async () => {
    const invalid = [
      ["--unknown"],
      ["positional"],
      ["--owner"],
      ["--pretty=yes"],
      ["--pr", "0"],
      ["--pr", "abc"],
      ["--interval", "0"],
      ["--interval=abc"],
      ["--sweep-interval=-1"],
      ["--timeout=-1"],
      ["--timeout", "-1"],
      ["--max-query-errors", "1.5"],
      ["--stack", "--queued-stack"],
      ["--stack-prs", "1,2"],
      ["--queued-stack", "--stack-prs", "1,1"],
    ];
    for (const argv of invalid) {
      const harness = testRuntime(fakeReader());
      expect(await main(argv, harness.runtime)).toBe(64);
      expect(harness.stdout).toEqual([]);
      expect(harness.stderr.join("")).toMatch(/^error: /);
    }
  });

  it("bypasses the queue machine for queued-stack status-only", async () => {
    const reader = fakeReader();
    const harness = testRuntime(reader);
    const code = await main(
      [
        "--owner",
        "owner",
        "--repo",
        "repo",
        "--queued-stack",
        "--stack-prs",
        "1",
        "--status-only",
      ],
      harness.runtime
    );
    expect(code).toBe(0);
    expect(harness.stdout).toHaveLength(1);
    const verdict: unknown = JSON.parse(harness.stdout[0]);
    expect(verdict).toMatchObject({
      kind: "STATUS",
      terminal: true,
      exitCode: 0,
      mode: "queued-stack",
    });
    expect(harness.stdout[0]).not.toContain('"kind":"QUEUE"');
  });

  it("returns exit 4 for a hidden GitHub-side CI refusal", async () => {
    const reader = fakeReader({
      facts: { mergeStateStatus: "BLOCKED" },
      fastPath: { kind: "checks", checks: [passingCheck()] },
      commitRollups: [{ oid: "head", state: "FAILURE" }],
    });
    const harness = testRuntime(reader);
    const code = await main(
      ["--owner", "owner", "--repo", "repo", "--pr", "1"],
      harness.runtime
    );
    expect(code).toBe(4);
    expect(harness.stdout).toHaveLength(1);
    expect(JSON.parse(harness.stdout[0])).toMatchObject({
      kind: "BLOCKER",
      exitCode: 4,
      blocker: {
        kind: "failing-checks",
        ci: { kind: "ci-github-rejected" },
      },
    });
  });

  it("reports an unresolvable PR context as the status-query blocker", async () => {
    const base = fakeReader();
    const reader = {
      ...base,
      async currentPr(): Promise<never> {
        throw new WatcherQueryError({
          kind: "command-exit",
          retryable: true,
          code: 1,
          detail: "no pull requests found for branch",
        });
      },
    } satisfies GitHubReader;
    const harness = testRuntime(reader);
    expect(await main([], harness.runtime)).toBe(7);
    expect(JSON.parse(harness.stdout[0])).toMatchObject({
      kind: "BLOCKER",
      exitCode: 7,
      blocker: {
        kind: "status-query",
        failures: 1,
        failure: { detail: "no pull requests found for branch" },
      },
    });
  });

  it("shows help without touching the reader", async () => {
    const reader = fakeReader();
    const harness = testRuntime(reader);
    expect(await main(["--help"], harness.runtime)).toBe(0);
    expect(harness.stdout.join("")).toContain("JSON (NDJSON while polling)");
    expect(reader.calls).toEqual([]);
  });
});

describe("launcher", () => {
  it("is executable and runs on bun alone, with no installed dependency", () => {
    expect(statSync(launcher).mode & 0o111).not.toBe(0);
    const child = spawnSync(process.execPath, [launcher, "--help"], {
      encoding: "utf8",
      timeout: 15_000,
    });
    expect(child.error).toBeUndefined();
    expect(child.status).toBe(0);
    expect(child.stdout).toBe(HELP);
    expect(child.stderr).toBe("");
  });

  it("exits 64 on a usage error before any GitHub call", () => {
    const child = spawnSync(process.execPath, [launcher, "--stack-prs", "1"], {
      encoding: "utf8",
      timeout: 15_000,
    });
    expect(child.error).toBeUndefined();
    expect(child.status).toBe(64);
    expect(child.stdout).toBe("");
    expect(child.stderr).toBe("error: --stack-prs requires --queued-stack\n");
  });
});
