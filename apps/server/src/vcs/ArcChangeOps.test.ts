import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as ArcBranchBase from "./ArcBranchBase.ts";
import * as ArcChangeOps from "./ArcChangeOps.ts";
import type * as VcsDriver from "./VcsDriver.ts";
import type * as VcsProcess from "./VcsProcess.ts";

const result = (stdout: string, exitCode = 0, stderr = ""): VcsProcess.VcsProcessOutput => ({
  exitCode: ChildProcessSpawner.ExitCode(exitCode),
  stdout,
  stderr,
  stdoutTruncated: false,
  stderrTruncated: false,
});

// Shapes copied from `arc info --json --ahead-behind`, `arc info --json --mount` and
// `arc pr status --json` in a real working copy.
const prStatus = {
  id: 16664061,
  url: "https://a.yandex-team.ru/review/16664061",
  author: "tester",
  summary: "BROWSER-1: remove unused methods.",
  status: "draft",
  merge_allowed: false,
  from_branch: "users/tester/topic",
  to_branch: "releases/browser/master",
  updated_at: { seconds: 1793006681, nanos: 893542000 },
};

const fakeArc = Effect.fn("test.fakeArc")(function* (
  info: Record<string, unknown>,
  respond?: (args: string[]) => string | null,
) {
  const calls: string[][] = [];
  const execute: VcsDriver.VcsDriver["Service"]["execute"] = (input) => {
    const args = [...input.args];
    calls.push(args);
    const custom = respond?.(args);
    if (custom === "network-failure") return Effect.succeed(result("", 1, "[FAIL] timeout\n"));
    if (custom === "not-found")
      return Effect.succeed(result("", 1, "[FAIL] Can't find any PR with id\n"));
    if (custom !== null && custom !== undefined) return Effect.succeed(result(custom));
    if (args[0] === "info" && args.includes("--mount"))
      return Effect.succeed(
        result(JSON.stringify({ repository: "arcadia", default_branch: "trunk" })),
      );
    if (args[0] === "info") return Effect.succeed(result(JSON.stringify(info)));
    if (args[0] === "rev-parse") return Effect.succeed(result("a".repeat(40)));
    if (args[0] === "merge-base")
      return Effect.succeed(result(JSON.stringify({ base: "b".repeat(40) })));
    return Effect.succeed(result(""));
  };
  const changes = ArcChangeOps.make({
    execute,
    readDiff: () => Effect.succeed({ diff: "", files: [] }),
    safeRelative: () => true,
    branchBase: yield* ArcBranchBase.make(execute, () => Effect.succeed("/repo")),
  });
  return { changes, calls };
});

describe("ArcChangeOps", () => {
  it.effect("reads a published branch's counts and pull request into remote status", () =>
    Effect.gen(function* () {
      const { changes, calls } = yield* fakeArc(
        { branch: "topic", remote: "users/tester/topic", counts: { ahead: 2, behind: 1 } },
        (args) => (args[0] === "pr" ? JSON.stringify(prStatus) : null),
      );
      assert.deepEqual(yield* changes.remoteStatus("/repo"), {
        hasUpstream: true,
        aheadCount: 2,
        behindCount: 1,
        pr: {
          number: 16664061,
          title: "BROWSER-1: remove unused methods.",
          url: "https://a.yandex-team.ru/review/16664061",
          baseRef: "releases/browser/master",
          headRef: "users/tester/topic",
          state: "open",
          isDraft: true,
          updatedAt: "2026-10-26T09:24:41.000Z",
        },
      });
      assert.deepEqual(
        calls.find((args) => args[0] === "pr"),
        ["pr", "status", "--json", "users/tester/topic"],
      );
      // A fresh server learns the shared base from the existing PR.
      assert.equal((yield* changes.branchState("/repo")).baseRef, "releases/browser/master");
    }),
  );

  it.effect("treats a tracked shared branch as the base, not as the upstream", () =>
    Effect.gen(function* () {
      const { changes, calls } = yield* fakeArc({
        branch: "topic",
        remote: "releases/browser/master",
        counts: { ahead: 1, behind: 729 },
      });
      assert.deepEqual(yield* changes.branchState("/repo"), {
        branch: "topic",
        defaultBranch: "trunk",
        remote: "releases/browser/master",
        commitSha: null,
        upstream: null,
        baseRef: "releases/browser/master",
        aheadCount: 1,
        behindCount: 0,
      });
      assert.deepEqual(yield* changes.remoteStatus("/repo"), {
        hasUpstream: false,
        aheadCount: 1,
        behindCount: 0,
        pr: null,
      });
      assert.ok(calls.every((args) => args[0] !== "pr"));
    }),
  );

  it.effect("keeps the shared base after a push retargets the branch to users/", () =>
    Effect.gen(function* () {
      const info: Record<string, unknown> = {
        branch: "topic",
        hash: "h1",
        remote: "releases/browser/master",
        user_login: "tester",
      };
      const { changes, calls } = yield* fakeArc(info, (args) =>
        args[0] === "pr"
          ? "not-found"
          : args[0] === "log"
            ? '[{"commit":"c1","message":"Fix"}]'
            : null,
      );
      yield* changes.push("/repo", yield* changes.branchState("/repo"));
      // Arc now tracks the published branch, as `push --set-upstream` does.
      info.remote = "users/tester/topic";
      assert.equal((yield* changes.branchState("/repo")).baseRef, "releases/browser/master");

      const status = yield* changes.remoteStatus("/repo");
      yield* changes.remoteStatus("/repo");
      assert.equal(status.aheadOfDefaultCount, 1);
      assert.deepEqual(
        calls.filter((args) => args[0] === "log"),
        [
          ["log", "--json", "-n", "100", `${"b".repeat(40)}..${"a".repeat(40)}`],
          ["log", "--json", "-n", "100", `${"b".repeat(40)}..${"a".repeat(40)}`],
        ],
      );
    }),
  );

  it.effect("counts commits ahead of the default branch when nothing is tracked", () =>
    Effect.gen(function* () {
      const { changes, calls } = yield* fakeArc({ branch: "topic" }, (args) =>
        args[0] === "log" ? JSON.stringify([{ commit: "a" }, { commit: "b" }]) : null,
      );
      assert.equal((yield* changes.branchState("/repo")).aheadCount, 2);
      assert.deepEqual(
        calls.find((args) => args[0] === "log"),
        ["log", "--json", "-n", "100", `${"b".repeat(40)}..${"a".repeat(40)}`],
      );
    }),
  );

  it.effect("reports no pull request when Arc has none or cannot be reached", () =>
    Effect.gen(function* () {
      const info = { branch: "topic", remote: "users/tester/topic" };
      const missing = yield* fakeArc(info, (args) => (args[0] === "pr" ? "not-found" : null));
      assert.equal(yield* missing.changes.findChangeRequest("/repo", "users/tester/topic"), null);
      const offline = yield* fakeArc(info, (args) => (args[0] === "pr" ? "network-failure" : null));
      const error = yield* offline.changes
        .findChangeRequest("/repo", "users/tester/topic")
        .pipe(Effect.flip);
      assert.equal(error._tag, "VcsProcessExitError");
      assert.equal((yield* offline.changes.remoteStatus("/repo")).pr, null);
    }),
  );

  it.effect("stops a commit if the checkout moves while staging", () =>
    Effect.gen(function* () {
      const info = {
        branch: "topic",
        hash: "a".repeat(40),
        remote: "users/tester/topic",
        user_login: "tester",
      };
      const { changes, calls } = yield* fakeArc(info, (args) => {
        if (args[0] === "add") info.branch = "other";
        return null;
      });
      const expected = yield* changes.branchState("/repo");
      yield* changes.commit("/repo", "Fix", expected).pipe(Effect.flip);
      assert.ok(calls.some(([command]) => command === "add"));
      assert.ok(calls.every(([command]) => command !== "commit"));
      info.branch = "topic";
      info.hash = "b".repeat(40);
      yield* changes.push("/repo", expected).pipe(Effect.flip);
      assert.ok(calls.every(([command]) => command !== "push"));
    }),
  );

  it.effect("refuses PR creation when the branch changes after preparing its text", () =>
    Effect.gen(function* () {
      const info: Record<string, unknown> = {
        branch: "topic-a",
        remote: "users/tester/topic-a",
        hash: "a".repeat(40),
        user_login: "tester",
      };
      const { changes, calls } = yield* fakeArc(info, (args) =>
        args[0] === "log" ? "[]" : args[0] === "pr" ? JSON.stringify({ id: 9 }) : null,
      );
      const range = yield* changes.readRangeContext("/repo", "trunk");
      info.branch = "topic-b";
      info.remote = "users/tester/topic-b";
      yield* changes
        .createChangeRequest({
          cwd: "/repo",
          title: "A's changes",
          body: "",
          baseRef: "trunk",
          expected: range.expected,
        })
        .pipe(Effect.flip);
      assert.ok(calls.every((args) => args[0] !== "pr"));
    }),
  );

  it.effect(
    "never pushes the default branch, a tracked shared branch or a colleague's branch",
    () =>
      Effect.gen(function* () {
        const trunk = yield* fakeArc({ branch: "trunk", remote: "trunk", user_login: "tester" });
        const error = yield* trunk.changes
          .push("/repo", yield* trunk.changes.branchState("/repo"))
          .pipe(Effect.flip);
        assert.equal(error._tag, "VcsUnsupportedOperationError");
        assert.ok(trunk.calls.every((args) => args[0] !== "push"));

        const release = yield* fakeArc({
          hash: "a".repeat(40),
          branch: "topic",
          remote: "releases/browser/master",
          user_login: "tester",
        });
        assert.deepEqual(
          yield* release.changes.push("/repo", yield* release.changes.branchState("/repo")),
          {
            upstream: "users/tester/topic",
            setUpstream: true,
          },
        );
        assert.deepEqual(
          release.calls.find((args) => args[0] === "push"),
          ["push", "--set-upstream", "users/tester/topic"],
        );

        const colleague = yield* fakeArc({
          branch: "topic",
          remote: "users/other/topic",
          user_login: "tester",
        });
        const pushRefused = yield* colleague.changes
          .push("/repo", yield* colleague.changes.branchState("/repo"))
          .pipe(Effect.flip);
        assert.equal(pushRefused._tag, "VcsUnsupportedOperationError");
        const prRefused = yield* colleague.changes
          .createChangeRequest({
            cwd: "/repo",
            title: "Fix",
            body: "",
            baseRef: null,
            expected: {
              branch: "topic",
              upstream: "users/tester/topic",
              commitSha: "a".repeat(40),
            },
          })
          .pipe(Effect.flip);
        assert.equal(prRefused._tag, "VcsUnsupportedOperationError");
        assert.ok(colleague.calls.every((args) => args[0] !== "push" && args[0] !== "pr"));
      }),
  );
});
