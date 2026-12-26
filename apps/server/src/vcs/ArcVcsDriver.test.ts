import { assert, describe, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";
import { CheckpointRef } from "@t3tools/contracts/baseSchemas";
import {
  VcsProcessExitError,
  VcsProcessSpawnError,
  VcsProcessTimeoutError,
  type VcsError,
} from "@t3tools/contracts/vcs";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as ArcVcsDriver from "./ArcVcsDriver.ts";
import * as VcsProcess from "./VcsProcess.ts";

const TestLayer = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);

const output = (stdout: string): VcsProcess.VcsProcessOutput => ({
  exitCode: ChildProcessSpawner.ExitCode(0),
  stdout,
  stderr: "",
  stdoutTruncated: false,
  stderrTruncated: false,
});

const HEAD = "1".repeat(40);
const BASE = "b".repeat(40);
const PARENT = "a".repeat(40);
const COMMIT = "c".repeat(40);
const logEntry = (commit: string, message: string) =>
  JSON.stringify({ commit, parents: [PARENT], date: "2026-10-21T10:56:32+03:00", message });

const fixture = Effect.fn("test.arcFixture")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-arc-" });
  const cwd = path.join(root, "browser", "client");
  yield* fs.makeDirectory(path.join(root, ".arc"));
  yield* fs.makeDirectory(cwd, { recursive: true });
  yield* fs.writeFileString(path.join(cwd, "new file.txt"), "new\nfile\n");
  const status = {
    branch_info: { local: { name: "users/test/topic" } },
    status: {
      changed: [
        { path: "browser/client/tracked.txt", status: "modified", type: "file" },
        { path: "elsewhere.txt", status: "modified", type: "file" },
      ],
      staged: [{ path: "browser/client/staged.txt", status: "added", type: "file" }],
      untracked: [{ path: "browser/client/new file.txt", status: "untracked", type: "file" }],
    },
  };
  const patch =
    "diff --git a/tracked.txt b/tracked.txt\n--- a/tracked.txt\n+++ b/tracked.txt\n@@ -1 +1 @@\n-old\n+new\n";
  // nativefs copies have no mount counter.
  const counter: Effect.Effect<VcsProcess.VcsProcessOutput, VcsError> = Effect.succeed({
    ...output(""),
    exitCode: ChildProcessSpawner.ExitCode(1),
  });
  const responses: {
    counter: Effect.Effect<VcsProcess.VcsProcessOutput, VcsError>;
    info: string;
    reflog: string;
    headReflog: string;
    headReflogTruncated: boolean;
    revisions: Map<string, string>;
    commitRefs: Map<string, string[]>;
    head: string;
    defaultBranch: string;
    pr: string;
    prStatus?: Effect.Effect<VcsProcess.VcsProcessOutput>;
    prHistory: string;
    streamedDiff?: string;
    diff: VcsProcess.VcsProcessOutput;
    status: VcsProcess.VcsProcessOutput;
    files: VcsProcess.VcsProcessOutput;
    mergeBase: Effect.Effect<VcsProcess.VcsProcessOutput, VcsError>;
    mergeBases: Map<string, string>;
    log: VcsProcess.VcsProcessOutput;
  } = {
    counter,
    mergeBases: new Map(),
    info: JSON.stringify({ branch: "users/test/topic", hash: HEAD }),
    reflog: "",
    headReflog: "",
    headReflogTruncated: false,
    revisions: new Map(),
    commitRefs: new Map(),
    head: HEAD,
    defaultBranch: "trunk",
    pr: "",
    prHistory: "",
    mergeBase: Effect.succeed(output(JSON.stringify({ base: BASE, ahead: 2, behind: 0 }))),
    log: output(`${logEntry(COMMIT, "Second\n\nBody")}\n${logEntry(PARENT, "First")}\n`),
    diff: output(patch),
    status: output(""),
    files: output("tracked.txt\n../outside\n.arc/config\n"),
  };
  const calls: VcsProcess.VcsProcessInput[] = [];
  const process = VcsProcess.VcsProcess.of({
    run: (input) => {
      calls.push(input);
      if (input.command === "/usr/bin/xattr") return responses.counter;
      assert.equal(input.command, "arc");
      switch (input.args[0]) {
        case "info":
          return Effect.succeed(
            output(
              JSON.stringify(
                input.args.includes("--mount")
                  ? { repository: "arcadia", default_branch: responses.defaultBranch }
                  : { hash: responses.head, ...JSON.parse(responses.info) },
              ),
            ),
          );
        case "rev-parse":
          if (input.args[1]?.endsWith("deleted-base"))
            return Effect.succeed({ ...output(""), exitCode: ChildProcessSpawner.ExitCode(1) });
          return Effect.succeed(
            output(
              `${input.args[1] === "HEAD" ? responses.head : (responses.revisions.get(input.args[1]!) ?? PARENT)}\n`,
            ),
          );
        case "reflog":
          return Effect.succeed({
            ...output(
              input.args.at(-1) === "HEAD"
                ? responses.headReflog
                : input.args.includes("^branch: created from ")
                  ? responses.reflog
                      .split("\n")
                      .filter((line) => line.includes("branch: created from "))
                      .join("\n")
                  : responses.reflog,
            ),
            stdoutTruncated: input.args.at(-1) === "HEAD" && responses.headReflogTruncated,
          });
        case "pr":
          if (input.args[1] === "status" && responses.prStatus) return responses.prStatus;
          return Effect.succeed(
            output(input.args[1] === "history" ? responses.prHistory : responses.pr),
          );
        case "merge-base": {
          const base = responses.mergeBases.get(`${input.args[3]}:${input.args[4]}`);
          return base ? Effect.succeed(output(JSON.stringify({ base }))) : responses.mergeBase;
        }
        case "log":
          return Effect.succeed(
            input.args.includes("--no-walk")
              ? output(
                  JSON.stringify([
                    {
                      ...JSON.parse(logEntry(input.args.at(-1)!, "Fix the thing\n\nDetails")),
                      branches: { remote: responses.commitRefs.get(input.args.at(-1)!) ?? [] },
                    },
                  ]),
                )
              : responses.log,
          );
        case "root":
          return Effect.succeed(output(`${root}\n`));
        case "status":
          return Effect.succeed({
            ...responses.status,
            stdout:
              responses.status.stdout ||
              JSON.stringify({
                ...status,
                branch_info: { local: { name: JSON.parse(responses.info).branch } },
              }),
          });
        case "diff":
          if (!input.args.includes("--name-status") && input.onStdoutChunk) {
            const bytes = new TextEncoder().encode(responses.streamedDiff ?? responses.diff.stdout);
            for (const byte of bytes) input.onStdoutChunk(Uint8Array.of(byte));
          }
          return Effect.succeed(
            input.args.includes("--name-status")
              ? output(
                  JSON.stringify([
                    { names: [{ path: "tracked.txt" }, { path: "listed.txt" }, { path: "../up" }] },
                  ]),
                )
              : responses.diff,
          );
        case "ls-files":
          return Effect.succeed(responses.files);
        case "show":
          return Effect.succeed(output(`${input.args[1]}\n`));
        default:
          return Effect.die(`Unexpected Arc command: ${input.args[0]}`);
      }
    },
  });
  const driver = yield* ArcVcsDriver.make.pipe(
    Effect.provideService(VcsProcess.VcsProcess, process),
    Effect.provideService(HostProcess.Platform, "darwin"),
  );
  return { driver, root, cwd, calls, fs, path, status, responses };
});

describe("ArcVcsDriver", () => {
  it.effect("detects Arc and scopes staged, unstaged and untracked changes to the project", () =>
    Effect.gen(function* () {
      const { driver, root, cwd, calls } = yield* fixture();
      assert.equal((yield* driver.detectRepository(cwd))?.rootPath, root);
      const status = yield* driver.workingTree.localStatus({ cwd });
      assert.equal(calls.find((call) => call.args[0] === "status")?.timeoutMs, 120_000);
      assert.equal(status.refName, "users/test/topic");
      assert.equal(status.supportsMutations, false);
      assert.equal(status.supportsStackedActions, true);
      assert.equal(status.workingTree.rootPath, cwd);
      assert.deepEqual(status.workingTree.files.map((file) => file.path).sort(), [
        "new file.txt",
        "staged.txt",
        "tracked.txt",
      ]);
      assert.equal(status.workingTree.insertions, 3);
      assert.equal(status.workingTree.deletions, 1);
      assert.ok(
        calls.some(
          (call) =>
            call.args[0] === "diff" &&
            call.args.includes("HEAD") &&
            call.args.includes("--relative=."),
        ),
      );
      const files = yield* driver.listWorkspaceFiles(cwd);
      assert.deepEqual(files.paths, ["tracked.txt", "new file.txt"]);
      assert.ok(
        calls.every((call) => call.args[0] !== "ls-files" || !call.args.includes("--others")),
      );
    }).pipe(Effect.provide(TestLayer)),
  );

  it.effect(
    "includes untracked text in review without touching the index and reads original contents from Arc",
    () =>
      Effect.gen(function* () {
        const { driver, cwd, calls } = yield* fixture();
        const result = yield* driver.workingTree.getDiffPreview({ cwd });
        assert.equal(result.sources[0]!.kind, "working-tree");
        assert.match(result.sources[0]!.diff, /new file mode/);
        assert.match(result.sources[0]!.diff, /\+new\n\+file/);
        assert.equal(result.sources[0]!.files?.length, 3);
        const contents = yield* driver.workingTree.getDiffFileContents({
          cwd,
          sourceKind: "working-tree",
          changeType: "new",
          baseRef: "HEAD",
          headRef: null,
          oldPath: "new file.txt",
          newPath: "new file.txt",
        });
        assert.deepEqual(contents, { oldContents: "", newContents: "new\nfile\n" });
        assert.ok(
          calls.every(
            (call) => !["add", "reset", "stash", "checkout"].includes(call.args[0] ?? ""),
          ),
        );
      }).pipe(Effect.provide(TestLayer)),
  );

  it.effect(
    "rejects paths outside the project, including symlinks, and unsupported review sources",
    () =>
      Effect.gen(function* () {
        const { driver, root, cwd, fs, path, status } = yield* fixture();
        yield* fs.writeFileString(path.join(root, "secret"), "secret\n");
        yield* fs.symlink(path.join(root, "secret"), path.join(cwd, "link"));
        yield* fs.symlink(path.join(root, "missing"), path.join(cwd, "broken"));
        yield* fs.writeFileString(path.join(cwd, "local.txt"), "private contents");
        yield* fs.symlink("local.txt", path.join(cwd, "local-link"));
        status.status.untracked.push(
          { path: "browser/client/local-link", status: "untracked", type: "symlink" },
          { path: "browser/client/link", status: "untracked", type: "file" },
          { path: "browser/client/broken", status: "untracked", type: "file" },
        );
        const local = yield* driver.workingTree.localStatus({ cwd });
        assert.ok(local.workingTree.files.some((file) => file.path === "link"));
        assert.ok(local.workingTree.files.some((file) => file.path === "broken"));
        assert.ok(local.workingTree.files.some((file) => file.path === "new file.txt"));
        const context = yield* driver.changes.prepareCommitContext(cwd, ["local-link"]);
        assert.match(context!.stagedPatch, /new file mode 120000/);
        assert.match(context!.stagedPatch, /\+local.txt/);
        assert.notMatch(context!.stagedPatch, /private contents/);
        for (const filePath of ["../secret", "/etc/passwd", "link"]) {
          const error = yield* driver.workingTree
            .getDiffFileContents({
              cwd,
              sourceKind: "working-tree",
              changeType: "new",
              baseRef: "HEAD",
              headRef: null,
              oldPath: filePath,
              newPath: filePath,
            })
            .pipe(Effect.flip);
          assert.equal(error._tag, "VcsRepositoryDetectionError");
        }
        const error = yield* driver.workingTree
          .getDiffPreview({ cwd, commitSha: "abc" })
          .pipe(Effect.flip);
        assert.equal(error._tag, "VcsRepositoryDetectionError");
        assert.equal(
          (yield* driver.checkpoints
            .captureCheckpoint({ cwd, checkpointRef: CheckpointRef.make("unused") })
            .pipe(Effect.flip))._tag,
          "VcsUnsupportedOperationError",
        );
      }).pipe(Effect.provide(TestLayer)),
  );
  it.effect(
    "bounds incomplete patch and metadata output without treating it as a complete preview",
    () =>
      Effect.gen(function* () {
        const { driver, cwd, responses } = yield* fixture();
        responses.streamedDiff =
          responses.diff.stdout +
          "diff --git a/listed.txt b/listed.txt\n--- /dev/null\n+++ b/listed.txt\n@@ -0,0 +1,2 @@\n+++ first\n+last\n";
        responses.diff = {
          ...responses.diff,
          stdout: responses.diff.stdout.slice(0, -5),
          stdoutTruncated: true,
        };
        const preview = yield* driver.workingTree.getDiffPreview({ cwd });
        assert.equal(preview.sources[0]?.truncated, true);
        // A truncated range patch takes its complete file list from Arc's name-status.
        assert.equal(preview.sources[1]?.truncated, true);
        assert.deepEqual(preview.sources[1]?.files?.map((file) => file.path).sort(), [
          "listed.txt",
          "new file.txt",
          "tracked.txt",
        ]);
        const range = preview.sources[1]!;
        assert.equal(range.diff, "");
        assert.deepEqual(
          range.files?.find((file) => file.path === "listed.txt"),
          {
            path: "listed.txt",
            previousPath: null,
            additions: 2,
            deletions: 0,
          },
        );
        assert.equal(range.files?.find((file) => file.path === "tracked.txt")?.deletions, 1);
        assert.equal(
          preview.sources[0]?.files?.find((file) => file.path === "new file.txt")?.additions,
          2,
        );
        responses.status = { ...responses.status, stdoutTruncated: true };
        assert.equal(
          (yield* driver.workingTree.localStatus({ cwd }).pipe(Effect.flip))._tag,
          "VcsRepositoryDetectionError",
        );
        responses.status = { ...responses.status, stdoutTruncated: false };
        responses.files = {
          ...responses.files,
          stdout: "complete.txt\npartial",
          stdoutTruncated: true,
        };
        const files = yield* driver.listWorkspaceFiles(cwd);
        assert.deepEqual(files.paths, ["complete.txt", "new file.txt"]);
        assert.equal(files.truncated, true);
      }).pipe(Effect.provide(TestLayer)),
  );

  it.effect("reruns Arc status only when the mount counter or arc info changes", () =>
    Effect.gen(function* () {
      const { driver, root, cwd, calls, responses } = yield* fixture();
      const runs = (command: string) => calls.filter((call) => call.args[0] === command).length;
      const localStatus = driver.workingTree.localStatus({ cwd });

      yield* localStatus;
      yield* localStatus;
      assert.equal(runs("status"), 2);
      assert.equal(runs("info"), 1);

      responses.counter = Effect.succeed(output("7\n"));
      yield* localStatus;
      yield* localStatus;
      yield* driver.workingTree.getDiffPreview({ cwd });
      assert.equal(runs("status"), 3);
      // The preview's branch range diffs from the merge-base; only the HEAD diff is cached.
      assert.equal(
        calls.filter((call) => call.args[0] === "diff" && call.args.includes("HEAD")).length,
        3,
      );
      assert.deepEqual(calls.find((call) => call.command === "/usr/bin/xattr")?.args, [
        "-p",
        "user.arc.get.counter",
        root,
      ]);

      responses.counter = Effect.succeed(output("8\n"));
      yield* localStatus;
      assert.equal(runs("status"), 4);

      responses.info = JSON.stringify({ branch: "users/test/topic", hash: "next" });
      yield* localStatus;
      assert.equal(runs("status"), 5);

      yield* TestClock.adjust(Duration.minutes(1));
      yield* localStatus;
      assert.equal(runs("status"), 6);

      responses.counter = Effect.fail(
        new VcsProcessSpawnError({
          operation: "test",
          command: "/usr/bin/xattr",
          cwd,
          cause: "missing",
        }),
      );
      yield* localStatus;
      yield* localStatus;
      assert.equal(runs("status"), 8);
    }).pipe(Effect.provide(TestLayer)),
  );

  it.effect(
    "compares the branch from its trunk merge-base to the working copy and reads both sides",
    () =>
      Effect.gen(function* () {
        const { driver, cwd, calls } = yield* fixture();
        const preview = yield* driver.workingTree.getDiffPreview({ cwd });
        assert.deepEqual(
          preview.sources.map((source) => source.kind),
          ["working-tree", "branch-range"],
        );
        const branch = preview.sources[1]!;
        assert.equal(branch.title, "Changes vs arcadia/trunk");
        assert.equal(branch.baseRef, "arcadia/trunk");
        assert.equal(branch.headRef, "users/test/topic");
        assert.match(branch.diff, /new file mode/);
        assert.deepEqual(branch.files?.map((file) => file.path).sort(), [
          "new file.txt",
          "tracked.txt",
        ]);
        assert.ok(
          calls.some(
            (call) =>
              call.args.join(" ") === `merge-base --json --leftmost ${PARENT} ${HEAD}` &&
              call.timeoutMs === 120_000,
          ),
        );
        assert.ok(
          calls.some(
            (call) =>
              call.args[0] === "diff" &&
              call.args.includes(BASE) &&
              call.args.includes("--relative=.") &&
              !call.args.includes("HEAD"),
          ),
        );
        assert.equal(calls.filter((call) => call.args[0] === "status").length, 1);

        const contents = yield* driver.workingTree.getDiffFileContents({
          cwd,
          sourceKind: "branch-range",
          changeType: "change",
          baseRef: branch.baseRef,
          headRef: branch.headRef,
          oldPath: "new file.txt",
          newPath: "new file.txt",
        });
        assert.deepEqual(contents, {
          oldContents: `${BASE}:browser/client/new file.txt\n`,
          newContents: "new\nfile\n",
        });
        assert.equal(calls.filter((call) => call.args[0] === "merge-base").length, 1);
      }).pipe(Effect.provide(TestLayer)),
  );

  it.effect("shows a single commit against its first parent without reading the working copy", () =>
    Effect.gen(function* () {
      const { driver, cwd, calls } = yield* fixture();
      const preview = yield* driver.workingTree.getDiffPreview({ cwd, commitSha: COMMIT });
      const [source] = preview.sources;
      assert.equal(preview.sources.length, 1);
      assert.equal(source?.kind, "commit");
      assert.equal(source?.id, COMMIT);
      assert.equal(source?.title, "Commit ccccccc");
      assert.equal(source?.commitSubject, "Fix the thing");
      assert.equal(source?.baseRef, PARENT);
      assert.equal(source?.headRef, COMMIT);
      assert.deepEqual(
        source?.files?.map((file) => file.path),
        ["tracked.txt"],
      );
      assert.notMatch(source!.diff, /new file mode/);
      assert.ok(calls.every((call) => call.args[0] !== "status"));
      const diff = calls.find((call) => call.args[0] === "diff")!;
      assert.deepEqual(diff.args.slice(-4), [PARENT, COMMIT, "--", "."]);

      const contents = yield* driver.workingTree.getDiffFileContents({
        cwd,
        sourceKind: "commit",
        changeType: "change",
        baseRef: PARENT,
        headRef: COMMIT,
        oldPath: "tracked.txt",
        newPath: "tracked.txt",
      });
      assert.deepEqual(contents, {
        oldContents: `${PARENT}:browser/client/tracked.txt\n`,
        newContents: `${COMMIT}:browser/client/tracked.txt\n`,
      });
      const stale = yield* driver.workingTree
        .getDiffFileContents({
          cwd,
          sourceKind: "commit",
          changeType: "change",
          baseRef: BASE,
          headRef: COMMIT,
          oldPath: "tracked.txt",
          newPath: "tracked.txt",
        })
        .pipe(Effect.flip);
      assert.equal(stale._tag, "VcsRepositoryDetectionError");
    }).pipe(Effect.provide(TestLayer)),
  );

  it.effect(
    "lists branch commits after the merge-base, keeping complete lines when truncated",
    () =>
      Effect.gen(function* () {
        const { driver, cwd, calls, responses } = yield* fixture();
        responses.info = JSON.stringify({ branch: "wp/topic", hash: HEAD });
        responses.reflog = JSON.stringify({
          after: BASE,
          description: "branch: created from releases/browser/master",
        });
        const result = yield* driver.workingTree.getBranchCommits({ cwd });
        assert.deepEqual(calls.find((call) => call.args[0] === "merge-base")?.args, [
          "merge-base",
          "--json",
          "--leftmost",
          PARENT,
          HEAD,
        ]);
        assert.deepEqual(result, {
          commits: [
            { sha: COMMIT, subject: "Second", committedAt: "2026-10-21T10:56:32+03:00" },
            { sha: PARENT, subject: "First", committedAt: "2026-10-21T10:56:32+03:00" },
          ],
          truncated: false,
        });
        assert.deepEqual(calls.find((call) => call.args[0] === "log")?.args, [
          "log",
          "--json-lines",
          "-n",
          "101",
          `${BASE}..${HEAD}`,
        ]);
        responses.log = {
          ...responses.log,
          stdout: `${logEntry(COMMIT, "Second")}\n{"commit":"`,
          stdoutTruncated: true,
        };
        const truncated = yield* driver.workingTree.getBranchCommits({ cwd });
        assert.deepEqual(
          truncated.commits.map((commit) => commit.sha),
          [COMMIT],
        );
        assert.equal(truncated.truncated, true);
        for (const [branch, source] of Object.entries({
          "wp/from-deleted": "deleted-base",
          "wp/from-revision": "HEAD~2",
        })) {
          responses.info = JSON.stringify({ branch, hash: HEAD });
          responses.reflog = JSON.stringify({
            after: PARENT,
            description: `branch: created from ${source}`,
          });
          const preview = yield* driver.workingTree.getDiffPreview({ cwd });
          assert.equal(
            preview.sources.find((entry) => entry.kind === "branch-range")?.baseRef,
            PARENT,
          );
        }
      }).pipe(Effect.provide(TestLayer)),
  );

  it.effect("compares a published branch with its checkout base after reading its PR", () =>
    Effect.gen(function* () {
      const { driver, cwd, responses } = yield* fixture();
      const branch = "wp/topic";
      const upstream = "users/test/wp/topic";
      responses.info = JSON.stringify({ branch, remote: upstream });
      responses.reflog = JSON.stringify({
        after: BASE,
        description: "branch: created from releases/browser/warm/master",
      });
      responses.pr = JSON.stringify({
        id: 123,
        from_branch: upstream,
        to_branch: "releases/browser/master",
        status: "open",
      });
      assert.equal(
        (yield* driver.changes.branchState(cwd)).baseRef,
        "releases/browser/warm/master",
      );
      assert.equal(
        (yield* driver.changes.branchState(`${cwd}/nested-project`)).baseRef,
        "releases/browser/warm/master",
      );
      const { pr } = yield* driver.changes.remoteStatus(cwd);
      assert.equal(pr?.baseRef, "releases/browser/master");
      const preview = yield* driver.workingTree.getDiffPreview({ cwd });
      assert.equal(preview.sources[1]?.baseRef, "arcadia/releases/browser/warm/master");

      responses.info = JSON.stringify({ branch, remote: "releases/browser/warm/master" });
      yield* driver.changes.branchState(cwd);
      responses.info = JSON.stringify({ branch, remote: upstream });
      yield* driver.changes.remoteStatus(cwd);
      const cached = yield* driver.workingTree.getDiffPreview({ cwd });
      assert.equal(cached.sources[1]?.baseRef, "arcadia/releases/browser/warm/master");
      responses.head = PARENT;
      responses.info = JSON.stringify({ branch });
      responses.reflog = JSON.stringify({
        after: PARENT,
        time: "2026-12-03T00:00:00Z",
        description: "branch: created from trunk",
      });
      responses.log = output("[]");
      assert.equal((yield* driver.changes.branchState(cwd)).baseRef, "trunk");
      assert.equal(
        (yield* driver.workingTree.getDiffPreview({ cwd })).sources[1]?.baseRef,
        "arcadia/trunk",
      );
    }).pipe(Effect.provide(TestLayer)),
  );

  it.effect("uses the submitted PR range over a local creation branch and stale remote tip", () =>
    Effect.gen(function* () {
      const { driver, cwd, responses, calls } = yield* fixture();
      const remote = "users/test/topic";
      responses.info = JSON.stringify({ branch: "wp/topic", remote });
      responses.reflog = [
        { before: PARENT, after: HEAD, description: "rebase: finished" },
        { after: COMMIT, description: "branch: created from wp/other" },
      ]
        .map((entry) => JSON.stringify(entry))
        .join("\n");
      responses.headReflog = JSON.stringify({ after: HEAD, description: "rebase: finished" });
      responses.revisions.set("arcadia/wp/other", "");
      responses.revisions.set("wp/other", COMMIT);
      responses.revisions.set("arcadia/releases/master", PARENT);
      responses.mergeBases.set(`${BASE}:${PARENT}`, PARENT);
      responses.revisions.set(`${COMMIT}^`, BASE);
      for (const sha of [BASE, COMMIT, PARENT]) responses.mergeBases.set(`${sha}:${HEAD}`, sha);
      responses.pr = JSON.stringify({
        id: 123,
        from_branch: remote,
        to_branch: "releases/master",
        status: "open",
      });
      responses.prHistory = JSON.stringify({
        source_branch: remote,
        target_branch: "releases/master",
        iterations: [
          { action: "commit", commit: HEAD },
          { action: "commit", commit: COMMIT },
        ],
      });
      const preview = (baseRef?: string) => driver.workingTree.getDiffPreview({ cwd, baseRef });
      assert.equal((yield* preview("wp/other")).sources[1]?.baseRef, "wp/other");
      assert.ok(!calls.some((call) => call.args[0] === "pr"));
      assert.equal((yield* preview()).sources[1]?.baseRef, BASE);
      yield* driver.changes.remoteStatus(cwd);
      assert.equal((yield* preview()).sources[1]?.baseRef, BASE);
      assert.equal(
        (yield* preview("arcadia/releases/master")).sources[1]?.baseRef,
        "arcadia/releases/master",
      );
      yield* driver.workingTree.getBranchCommits({ cwd });
      assert.ok(calls.some((call) => call.args.includes(`${BASE}..${HEAD}`)));
      assert.equal(calls.filter((call) => call.args[1] === "history").length, 1);
      const local = "d".repeat(40);
      responses.head = local;
      responses.mergeBases.set(`${BASE}:${local}`, BASE);
      responses.mergeBases.set(`${PARENT}:${local}`, PARENT);
      assert.equal((yield* preview()).sources[1]?.baseRef, BASE);
      const merged = "e".repeat(40);
      responses.revisions.set("arcadia/releases/master", merged);
      responses.mergeBases.set(`${merged}:${local}`, merged);
      responses.mergeBases.set(`${BASE}:${merged}`, BASE);
      assert.equal((yield* preview()).sources[1]?.baseRef, merged);
      responses.revisions.set("arcadia/releases/master", "");
      responses.head = "f".repeat(40);
      responses.mergeBases.set(`${BASE}:${responses.head}`, PARENT);
      assert.equal((yield* preview()).sources[1]?.baseRef, "wp/other");
      responses.head = HEAD;
      yield* TestClock.adjust(Duration.seconds(31));
      responses.pr = "offline";
      assert.equal((yield* preview()).sources[1]?.baseRef, BASE);
      responses.pr = JSON.stringify({
        id: 123,
        from_branch: remote,
        to_branch: "releases/master",
        status: "open",
      });
      responses.reflog = responses.reflog.replace("wp/other", "trunk");
      responses.info = JSON.stringify({ branch: "wp/topic", remote: "trunk" });
      yield* driver.changes.branchState(cwd);
      responses.info = JSON.stringify({ branch: "wp/topic", remote });
      assert.equal((yield* preview()).sources[1]?.baseRef, BASE);
      responses.reflog = responses.reflog.replace("trunk", "wp/other");
      responses.info = JSON.stringify({ branch: "wp/another", remote: "users/test/another" });
      assert.equal((yield* preview()).sources[1]?.baseRef, "wp/other");
      responses.info = JSON.stringify({ branch: "wp/topic", remote });
      responses.pr = responses.pr.replace('"open"', '"closed"');
      yield* driver.changes.remoteStatus(cwd);
      assert.equal((yield* preview()).sources[1]?.baseRef, "wp/other");
    }).pipe(Effect.provide(TestLayer)),
  );

  it.effect("retains a verified PR parent when checking for a newer merge base stalls", () =>
    Effect.gen(function* () {
      const { driver, cwd, responses } = yield* fixture();
      const remote = "users/test/topic";
      responses.info = JSON.stringify({ branch: "topic", remote });
      responses.pr = JSON.stringify({
        id: 123,
        from_branch: remote,
        to_branch: "releases/master",
        status: "open",
      });
      responses.prHistory = JSON.stringify({
        source_branch: remote,
        target_branch: "releases/master",
        iterations: [{ action: "commit", commit: HEAD }],
      });
      responses.revisions.set(`${HEAD}^`, BASE);
      responses.mergeBases.set(`${BASE}:${HEAD}`, BASE);
      responses.mergeBases.set(`${PARENT}:${HEAD}`, PARENT);
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      responses.mergeBase = Deferred.succeed(started, undefined).pipe(
        Effect.andThen(Deferred.await(release)),
        Effect.as(output(JSON.stringify({ base: PARENT }))),
      );
      const pending = yield* driver.workingTree
        .getDiffPreview({ cwd, sourceKind: "branch-range" })
        .pipe(Effect.forkChild);
      yield* Deferred.await(started);
      yield* TestClock.adjust(Duration.seconds(6));
      yield* Deferred.succeed(release, undefined);
      assert.equal((yield* Fiber.join(pending)).sources[0]?.baseRef, BASE);

      responses.prHistory = "";
      responses.revisions.set("arcadia/releases/master", "");
      yield* TestClock.adjust(Duration.minutes(6));
      yield* driver.changes.remoteStatus(cwd);
      const fallback = yield* driver.workingTree.getDiffPreview({
        cwd,
        sourceKind: "branch-range",
      });
      assert.equal(fallback.sources[0]?.baseRef, "arcadia/trunk");
    }).pipe(Effect.provide(TestLayer)),
  );

  it.effect("keeps the local comparison available during a slow PR lookup", () =>
    Effect.gen(function* () {
      const { driver, cwd, responses } = yield* fixture();
      responses.info = JSON.stringify({ branch: "topic", remote: "users/test/topic" });
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      responses.prStatus = Deferred.succeed(started, undefined).pipe(
        Effect.andThen(Deferred.await(release)),
        Effect.as(output("{}")),
      );
      const pending = yield* driver.workingTree
        .getDiffPreview({ cwd, sourceKind: "branch-range" })
        .pipe(Effect.forkChild);
      yield* Deferred.await(started);
      yield* TestClock.adjust(Duration.seconds(6));
      yield* Deferred.succeed(release, undefined);
      assert.equal((yield* Fiber.join(pending)).sources[0]?.baseRef, "arcadia/trunk");
    }).pipe(Effect.provide(TestLayer)),
  );

  it.effect("never labels an old comparison with a different checkout's branch", () =>
    Effect.gen(function* () {
      const { driver, cwd, responses, status } = yield* fixture();
      responses.status = output(
        JSON.stringify({ ...status, branch_info: { local: { name: "other" } } }),
      );
      const failure = yield* driver.workingTree
        .getDiffPreview({ cwd, sourceKind: "branch-range" })
        .pipe(Effect.flip);
      assert.equal(failure._tag, "VcsRepositoryDetectionError");
    }).pipe(Effect.provide(TestLayer)),
  );

  it.effect("ignores rebases from an older creation of the same branch", () =>
    Effect.gen(function* () {
      const { driver, cwd, responses } = yield* fixture();
      responses.info = JSON.stringify({ branch: "wp/reused", remote: "users/test/wp/reused" });
      responses.head = COMMIT;
      responses.reflog = [
        { after: PARENT, time: "new", description: "branch: created from trunk" },
        { before: HEAD, after: COMMIT, description: "rebase: finished" },
        { after: PARENT, time: "old", description: "branch: created from releases/browser/master" },
      ]
        .map((entry) => JSON.stringify(entry))
        .join("\n");
      responses.headReflog = [
        { before: HEAD, after: COMMIT, description: "rebase: finished" },
        { before: HEAD, after: BASE, description: "rebase: checkout" },
      ]
        .map((entry) => JSON.stringify(entry))
        .join("\n");
      responses.mergeBases.set(`${BASE}:${HEAD}`, PARENT);
      responses.mergeBases.set(`${BASE}:${COMMIT}`, BASE);
      responses.revisions.set("arcadia/releases/browser/master", BASE);
      responses.commitRefs.set(BASE, ["arcadia/releases/browser/master"]);
      assert.equal((yield* driver.changes.branchState(cwd, "pr")).baseRef, "trunk");
      assert.equal(
        (yield* driver.workingTree.getDiffPreview({ cwd })).sources[1]?.baseRef,
        "arcadia/trunk",
      );
    }).pipe(Effect.provide(TestLayer)),
  );

  it.effect("keeps an unknown status target on its automatic comparison instead of trunk", () =>
    Effect.gen(function* () {
      const { driver, cwd, responses, calls } = yield* fixture();
      responses.info = JSON.stringify({ branch: "wp/topic", remote: "users/test/wp/topic" });
      responses.head = COMMIT;
      responses.reflog = [
        { before: HEAD, after: COMMIT, description: "rebase: finished" },
        { after: PARENT, description: "branch: created from releases/browser/warm/master" },
      ]
        .map((entry) => JSON.stringify(entry))
        .join("\n");
      responses.headReflog = [
        { before: HEAD, after: COMMIT, description: "rebase: finished" },
        { before: HEAD, after: BASE, description: "rebase: checkout" },
      ]
        .map((entry) => JSON.stringify(entry))
        .join("\n");
      responses.mergeBases.set(`${BASE}:${HEAD}`, PARENT);
      responses.mergeBases.set(`${BASE}:${COMMIT}`, BASE);
      responses.revisions.set(BASE, BASE);
      responses.mergeBases.set(`${PARENT}:${COMMIT}`, PARENT);
      responses.mergeBases.set(`${BASE}:${PARENT}`, PARENT);
      responses.pr = "{}";
      responses.log = output("[]");
      yield* driver.changes.remoteStatus(cwd);
      assert.equal(
        calls.some((call) => call.args[0] === "rev-parse" && call.args[1] === "arcadia/trunk"),
        false,
      );
      assert.ok(
        calls.some((call) => call.args[0] === "log" && call.args.at(-1) === `${BASE}..${COMMIT}`),
      );
    }).pipe(Effect.provide(TestLayer)),
  );

  it.effect("does not infer a PR target from unreadable history", () =>
    Effect.gen(function* () {
      const { driver, cwd, responses } = yield* fixture();
      responses.info = JSON.stringify({ branch: "wp/topic", remote: "users/test/wp/topic" });
      responses.reflog = "unreadable metadata";
      assert.equal((yield* driver.changes.branchState(cwd, "pr")).baseRef, null);
      responses.head = COMMIT;
      responses.reflog = [
        { before: HEAD, after: COMMIT, description: "rebase: finished" },
        { after: PARENT, description: "branch: created from trunk" },
      ]
        .map((entry) => JSON.stringify(entry))
        .join("\n");
      responses.headReflog = "unreadable metadata";
      assert.equal((yield* driver.changes.branchState(cwd, "pr")).baseRef, null);
      responses.headReflog = [
        { before: BASE, after: COMMIT, description: "rebase: finished" },
        { before: HEAD, after: BASE, description: "rebase: checkout" },
      ]
        .map((entry) => JSON.stringify(entry))
        .join("\n");
      responses.mergeBases.set(`${BASE}:${COMMIT}`, BASE);
      responses.mergeBase = Effect.fail(
        new VcsProcessTimeoutError({
          operation: "ArcBranchBase.resolve",
          command: "arc",
          cwd,
          timeoutMs: 120_000,
        }),
      );
      assert.equal((yield* driver.changes.branchState(cwd, "pr")).baseRef, null);
      responses.mergeBases.set(`${BASE}:${HEAD}`, PARENT);
      responses.commitRefs.set(BASE, ["arcadia/releases/new"]);
      responses.revisions.set("arcadia/releases/new", BASE);
      responses.mergeBases.set(`${BASE}:${BASE}`, BASE);
      yield* TestClock.adjust(Duration.minutes(1));
      assert.equal((yield* driver.changes.branchState(cwd, "pr")).baseRef, "releases/new");
    }).pipe(Effect.provide(TestLayer)),
  );

  it.effect("follows a completed rebase instead of the original shared base", () =>
    Effect.gen(function* () {
      const { driver, cwd, responses, fs, path } = yield* fixture();
      yield* fs.writeFileString(path.join(cwd, "tracked.txt"), "new\n");
      const original = JSON.stringify({
        after: PARENT,
        description: "branch: created from releases/browser/warm/master",
      });
      responses.info = JSON.stringify({
        branch: "wp/topic",
        remote: "releases/browser/warm/master",
      });
      responses.reflog = original;
      yield* driver.changes.branchState(cwd);
      yield* driver.workingTree.getDiffPreview({ cwd });

      responses.head = COMMIT;
      responses.mergeBases.set(`${BASE}:${HEAD}`, PARENT);
      responses.mergeBases.set(`${BASE}:${COMMIT}`, BASE);
      responses.mergeBases.set(`${BASE}:${PARENT}`, PARENT);
      responses.revisions.set("arcadia/releases/browser/master", BASE);
      responses.commitRefs.set(BASE, ["arcadia/releases/browser/master"]);
      responses.info = JSON.stringify({
        branch: "wp/topic",
        remote: "users/test/wp/topic",
        user_login: "test",
      });
      responses.reflog = [
        JSON.stringify({ before: HEAD, after: COMMIT, description: "rebase: finished" }),
        original,
      ].join("\n");
      responses.headReflog = [
        { before: PARENT, after: PARENT, description: "rebase: finished" },
        { before: PARENT, after: PARENT, description: "rebase: checkout" },
        { before: HEAD, after: COMMIT, description: "rebase: finished" },
        { before: BASE, after: COMMIT, description: "rebase: Fix" },
        { before: HEAD, after: BASE, description: "rebase: checkout" },
      ]
        .map((entry) => JSON.stringify(entry))
        .join("\n");
      const preview = yield* driver.workingTree.getDiffPreview({ cwd });
      assert.equal(preview.sources[1]?.baseRef, "arcadia/releases/browser/master");
      assert.equal((yield* driver.changes.branchState(cwd)).baseRef, "releases/browser/master");
      assert.equal(preview.sources[1]?.diff.includes("+new"), true);
      assert.equal((yield* driver.workingTree.getBranchCommits({ cwd })).commits.length, 2);
      const contents = yield* driver.workingTree.getDiffFileContents({
        cwd,
        sourceKind: "branch-range",
        baseRef: BASE,
        headRef: "wp/topic",
        oldPath: "tracked.txt",
        newPath: "tracked.txt",
        changeType: "change",
      });
      assert.ok(contents.oldContents.startsWith(`${BASE}:`));
      const explicit = yield* driver.workingTree.getDiffPreview({
        cwd,
        baseRef: "arcadia/releases/browser/master",
      });
      assert.equal(explicit.sources[1]?.baseRef, "arcadia/releases/browser/master");
      responses.revisions.set("arcadia/releases/browser/warm/master", COMMIT);
      assert.equal((yield* driver.changes.branchState(cwd)).baseRef, "releases/browser/master");
      const newerHead = "d".repeat(40);
      responses.head = newerHead;
      responses.revisions.set("arcadia/releases/browser/master", COMMIT);
      responses.mergeBases.set(`${BASE}:${newerHead}`, BASE);
      responses.mergeBases.set(`${COMMIT}:${newerHead}`, COMMIT);
      assert.equal(
        (yield* driver.workingTree.getDiffPreview({ cwd })).sources[1]?.baseRef,
        "arcadia/releases/browser/master",
      );
      const advanced = yield* driver.workingTree.getDiffFileContents({
        cwd,
        sourceKind: "branch-range",
        baseRef: "arcadia/releases/browser/master",
        headRef: "wp/topic",
        oldPath: "tracked.txt",
        newPath: "tracked.txt",
        changeType: "change",
      });
      assert.ok(advanced.oldContents.startsWith(`${COMMIT}:`));
      yield* TestClock.adjust(Duration.minutes(1));
      responses.commitRefs.set(BASE, [
        "arcadia/releases/browser/master",
        "arcadia/releases/browser/warm/master",
      ]);
      assert.equal((yield* driver.changes.branchState(cwd)).baseRef, null);
    }).pipe(Effect.provide(TestLayer)),
  );

  it.effect("keeps the last completed base across interactive, unrelated and aborted rebases", () =>
    Effect.gen(function* () {
      const { driver, cwd, responses } = yield* fixture();
      const creation = {
        after: PARENT,
        description: "branch: created from releases/browser/warm/master",
      };
      const finished = { before: PARENT, after: COMMIT, description: "rebase: finished" };
      const checkout = { before: PARENT, after: BASE, description: "rebase: checkout" };
      responses.mergeBases.set(`${BASE}:${PARENT}`, PARENT);
      responses.mergeBases.set(`${BASE}:${HEAD}`, BASE);
      responses.headReflog =
        [
          finished,
          { before: BASE, after: COMMIT, description: "rebase: checkout" },
          { before: BASE, after: COMMIT, description: "rebase: finished" },
          { before: BASE, after: COMMIT, description: "rebase: abort" },
          checkout,
        ]
          .map((entry) => JSON.stringify(entry))
          .join("\n") + '\n{"after":';
      responses.headReflogTruncated = true;
      for (const [index, remote] of [
        undefined,
        "users/test/wp/topic",
        "releases/browser/warm/master",
      ].entries()) {
        responses.info = JSON.stringify({ branch: `wp/topic-${index}`, remote });
        responses.reflog = [finished, creation].map((entry) => JSON.stringify(entry)).join("\n");
        assert.equal((yield* driver.workingTree.getDiffPreview({ cwd })).sources[1]?.baseRef, BASE);
      }
      responses.headReflogTruncated = false;
      responses.info = JSON.stringify({
        branch: "wp/interactive",
        remote: "users/test/wp/interactive",
      });
      const interactive = { before: COMMIT, after: HEAD, description: "rebase: finished" };
      responses.reflog = [interactive, finished, creation]
        .map((entry) => JSON.stringify(entry))
        .join("\n");
      responses.headReflog = [
        { before: HEAD, after: HEAD, description: "rebase: abort" },
        { before: HEAD, after: PARENT, description: "rebase: checkout" },
        interactive,
        finished,
        checkout,
      ]
        .map((entry) => JSON.stringify(entry))
        .join("\n");
      assert.equal((yield* driver.workingTree.getDiffPreview({ cwd })).sources[1]?.baseRef, BASE);

      responses.info = JSON.stringify({ branch: "wp/unrelated" });
      responses.reflog = JSON.stringify(creation);
      assert.equal(
        (yield* driver.workingTree.getDiffPreview({ cwd })).sources[1]?.baseRef,
        "arcadia/releases/browser/warm/master",
      );
      responses.info = JSON.stringify({ branch: "wp/missing-checkout" });
      responses.reflog = [interactive, creation].map((entry) => JSON.stringify(entry)).join("\n");
      responses.headReflog = JSON.stringify(interactive);
      assert.equal((yield* driver.changes.branchState(cwd, "pr")).baseRef, null);
      assert.equal(
        (yield* driver.workingTree.getDiffPreview({ cwd })).sources[1]?.baseRef,
        "arcadia/releases/browser/warm/master",
      );
    }).pipe(Effect.provide(TestLayer)),
  );

  it.effect("rejects obsolete and internal rebase bases and resolves moving refs afresh", () =>
    Effect.gen(function* () {
      const { driver, cwd, responses, fs, path, calls } = yield* fixture();
      yield* fs.writeFileString(path.join(cwd, "tracked.txt"), "current\n");
      const creation = {
        after: PARENT,
        description: "branch: created from releases/browser/warm/master",
      };
      responses.info = JSON.stringify({ branch: "wp/reset" });
      responses.reflog = [
        { before: PARENT, after: COMMIT, description: "rebase: finished" },
        creation,
      ]
        .map((entry) => JSON.stringify(entry))
        .join("\n");
      responses.headReflog = [
        { before: BASE, after: COMMIT, description: "rebase: finished" },
        { before: PARENT, after: BASE, description: "rebase: checkout" },
      ]
        .map((entry) => JSON.stringify(entry))
        .join("\n");
      responses.mergeBases.set(`${BASE}:${HEAD}`, PARENT);
      responses.mergeBases.set(`${BASE}:${PARENT}`, PARENT);
      assert.equal(
        (yield* driver.workingTree.getDiffPreview({ cwd })).sources[1]?.baseRef,
        "arcadia/releases/browser/warm/master",
      );

      responses.info = JSON.stringify({ branch: "wp/squash" });
      responses.mergeBases.set(`${BASE}:${HEAD}`, BASE);
      responses.mergeBases.set(`${BASE}:${PARENT}`, BASE);
      assert.equal(
        (yield* driver.workingTree.getDiffPreview({ cwd })).sources[1]?.baseRef,
        "arcadia/releases/browser/warm/master",
      );

      const readOld = () =>
        driver.workingTree.getDiffFileContents({
          cwd,
          sourceKind: "branch-range",
          baseRef: "arcadia/main",
          headRef: "wp/reset",
          oldPath: "tracked.txt",
          newPath: "tracked.txt",
          changeType: "change",
        });
      assert.ok((yield* readOld()).oldContents.startsWith(`${BASE}:`));
      responses.revisions.set("arcadia/main", COMMIT);
      responses.mergeBases.set(`${COMMIT}:${HEAD}`, PARENT);
      assert.ok((yield* readOld()).oldContents.startsWith(`${PARENT}:`));
      assert.ok(
        calls
          .filter((call) => call.args[0] === "merge-base")
          .every((call) => call.args.slice(3).every((ref) => /^[0-9a-f]{40}$/.test(ref))),
      );
    }).pipe(Effect.provide(TestLayer)),
  );

  it.effect("omits the branch range and commits when Arc cannot resolve the merge-base", () =>
    Effect.gen(function* () {
      const { driver, cwd, calls, responses } = yield* fixture();
      responses.mergeBase = Effect.fail(
        new VcsProcessExitError({
          operation: "ArcVcsDriver.resolveBase",
          command: "arc",
          cwd,
          exitCode: 1,
          detail: "unknown reference",
        }),
      );
      responses.info = JSON.stringify({ branch: "wp/no-upstream" });
      assert.equal((yield* driver.changes.branchState(cwd)).aheadCount, 0);
      const preview = yield* driver.workingTree.getDiffPreview({ cwd });
      assert.deepEqual(
        preview.sources.map((source) => source.kind),
        ["working-tree"],
      );
      assert.deepEqual(yield* driver.workingTree.getBranchCommits({ cwd }), {
        commits: [],
        truncated: false,
      });
      // A failed lookup is not cached, so the next request asks Arc again.
      assert.equal(calls.filter((call) => call.args[0] === "merge-base").length, 3);
      assert.ok(calls.every((call) => call.args[0] !== "log"));
      // A timeout is remembered for this HEAD, so a slow merge-base does not stall every refresh.
      responses.mergeBase = Effect.fail(
        new VcsProcessTimeoutError({
          operation: "ArcVcsDriver.resolveBase",
          command: "arc",
          cwd,
          timeoutMs: 15_000,
        }),
      );
      yield* driver.workingTree.getBranchCommits({ cwd });
      yield* driver.workingTree.getDiffPreview({ cwd });
      assert.equal(calls.filter((call) => call.args[0] === "merge-base").length, 4);
      responses.head = "d".repeat(40);
      responses.info = JSON.stringify({ branch: "wp/slow" });
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      responses.mergeBase = Deferred.succeed(started, undefined).pipe(
        Effect.andThen(Deferred.await(release)),
        Effect.as(output(JSON.stringify({ base: BASE }))),
      );
      const pending = yield* driver.changes.branchState(cwd).pipe(Effect.forkChild);
      yield* Deferred.await(started);
      yield* TestClock.adjust(Duration.seconds(2));
      assert.equal((yield* Fiber.join(pending)).aheadCount, 0);
      yield* Deferred.succeed(release, undefined);
    }).pipe(Effect.provide(TestLayer)),
  );

  it.effect("compares with the tracked release branch without holding the preview on it", () =>
    Effect.gen(function* () {
      const { driver, cwd, calls, responses } = yield* fixture();
      responses.info = JSON.stringify({ branch: "my-fix", remote: "releases/browser/master" });
      const onlyWorking = yield* driver.workingTree.getDiffPreview({
        cwd,
        sourceKind: "working-tree",
      });
      assert.deepEqual(
        onlyWorking.sources.map((source) => source.kind),
        ["working-tree"],
      );
      assert.ok(calls.every((call) => call.args[0] !== "merge-base" && call.args[0] !== "reflog"));
      const started = yield* Deferred.make<void>();
      const mergeBase = yield* Deferred.make<void>();
      responses.mergeBase = Deferred.succeed(started, undefined).pipe(
        Effect.andThen(Deferred.await(mergeBase)),
        Effect.as(output(JSON.stringify({ base: BASE }))),
      );

      const pending = yield* driver.workingTree
        .getDiffPreview({ cwd, sourceKind: "branch-range", metadataOnly: true })
        .pipe(Effect.forkChild);
      // The preview starts its wait before the detached merge-base runs.
      yield* Deferred.await(started);
      yield* TestClock.adjust(Duration.seconds(2));
      const first = yield* Fiber.join(pending);
      assert.deepEqual(
        first.sources.map((source) => source.kind),
        ["working-tree"],
      );

      yield* Deferred.succeed(mergeBase, undefined);
      const next = yield* driver.workingTree.getDiffPreview({ cwd });
      assert.equal(next.sources[1]?.baseRef, "arcadia/releases/browser/master");
      assert.deepEqual(
        calls.filter((call) => call.args[0] === "merge-base").map((call) => call.args.join(" ")),
        [`merge-base --json --leftmost ${PARENT} ${HEAD}`],
      );
    }).pipe(Effect.provide(TestLayer)),
  );
});
