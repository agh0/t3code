import * as Duration from "effect/Duration";
import * as Option from "effect/Option";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import {
  VcsProcessExitError,
  VcsRepositoryDetectionError,
  VcsUnsupportedOperationError,
  type VcsError,
} from "@t3tools/contracts/vcs";
import type { ReviewDiffFileStat } from "@t3tools/contracts/review";
import { quoteGitPatchPath } from "@t3tools/shared/gitPatchPath";
import type * as VcsDriver from "./VcsDriver.ts";
import type * as ArcBranchBase from "./ArcBranchBase.ts";

const MAX_METADATA_BYTES = 1024 * 1024;
const MAX_PATCH_BYTES = 2 * 1024 * 1024;
const WRITE_TIMEOUT_MS = 10 * 60_000;
const MAX_AHEAD_COUNT = 100;
const ARCANUM_REVIEW_URL = "https://a.yandex-team.ru/review/";
// Arc publishes user branches under users/<login>/; other server branches (trunk, releases/...)
// are shared bases that a local branch may track but must never be pushed to implicitly.
const USER_BRANCH_PREFIX = "users/";

const decodeJson = <S extends Schema.Top>(schema: S) =>
  Schema.decodeEffect(Schema.fromJsonString(schema));
const decodeInfo = decodeJson(
  Schema.Struct({
    branch: Schema.optional(Schema.String),
    hash: Schema.optional(Schema.String),
    remote: Schema.optional(Schema.String),
    user_login: Schema.optional(Schema.String),
    counts: Schema.optional(
      Schema.Struct({
        ahead: Schema.optional(Schema.Number),
        behind: Schema.optional(Schema.Number),
      }),
    ),
  }),
);

const decodeLog = decodeJson(
  Schema.Array(Schema.Struct({ commit: Schema.String, message: Schema.optional(Schema.String) })),
);
const decodeBranches = decodeJson(
  Schema.Array(Schema.Struct({ name: Schema.String, local: Schema.optional(Schema.Boolean) })),
);
const decodePullRequest = decodeJson(
  Schema.Struct({
    id: Schema.Number,
    url: Schema.optional(Schema.String),
    summary: Schema.optional(Schema.String),
    status: Schema.optional(Schema.String),
    from_branch: Schema.optional(Schema.String),
    to_branch: Schema.optional(Schema.String),
    updated_at: Schema.optional(Schema.Struct({ seconds: Schema.Number })),
  }),
);
const decodeCreatedPullRequest = decodeJson(
  Schema.Struct({ id: Schema.Number, url: Schema.optional(Schema.String) }),
);

const MISSING_PULL_REQUEST = /Can't find any PR|No pull request|No remote branch/;

function lastOutputLine(result: { readonly stdout: string; readonly stderr: string }) {
  const line = `${result.stderr}\n${result.stdout}`
    .split("\n")
    .map((value) => value.trim())
    .findLast((value) => value.length > 0);
  return line?.slice(0, 300);
}

function firstLine(message: string | undefined) {
  return message?.split("\n")[0]?.trim() ?? "";
}

function changeRequestState(status: string | undefined) {
  if (status === "merged") return "merged" as const;
  if (status === "discarded" || status === "closed") return "closed" as const;
  return "open" as const;
}

function filterPatch(diff: string, paths: ReadonlyArray<string>) {
  const headers = paths.map((value) => ` ${quoteGitPatchPath(`b/${value}`)}\n`);
  return diff
    .split(/(?=^diff --git )/m)
    .filter((chunk) =>
      headers.some((header) => chunk.slice(0, chunk.indexOf("\n") + 1).endsWith(header)),
    )
    .join("");
}

function summarizeFiles(files: ReadonlyArray<ReviewDiffFileStat>) {
  return files.map((file) => `${file.path} (+${file.additions} -${file.deletions})`).join("\n");
}

export interface ArcChangeOpsInput {
  readonly execute: VcsDriver.VcsDriver["Service"]["execute"];
  readonly readDiff: (cwd: string) => Effect.Effect<
    {
      readonly diff: string;
      readonly files: ReadonlyArray<ReviewDiffFileStat>;
    },
    VcsError
  >;
  readonly safeRelative: (value: string) => boolean;
  readonly branchBase: ArcBranchBase.ArcBranchBase;
}

const invalid = (cwd: string, operation: string, detail: string, cause?: unknown) =>
  new VcsRepositoryDetectionError({
    cwd,
    operation: `ArcVcsDriver.${operation}`,
    detail,
    ...(cause === undefined ? {} : { cause }),
  });

export const findChangeRequest = Effect.fn("ArcVcsDriver.findChangeRequest")(function* (
  execute: ArcChangeOpsInput["execute"],
  cwd: string,
  headRef: string,
) {
  const result = yield* execute({
    operation: "ArcVcsDriver.findChangeRequest",
    cwd,
    args: ["pr", "status", "--json", headRef],
    allowNonZeroExit: true,
    maxOutputBytes: MAX_METADATA_BYTES,
  });
  if (result.exitCode !== 0) {
    if (MISSING_PULL_REQUEST.test(`${result.stderr}\n${result.stdout}`)) return null;
    return yield* new VcsProcessExitError({
      operation: "ArcVcsDriver.findChangeRequest",
      command: "arc pr",
      cwd,
      exitCode: result.exitCode,
      detail: lastOutputLine(result) ?? "Arc exited with a non-zero status.",
    });
  }
  const pr = yield* decodePullRequest(result.stdout).pipe(
    Effect.mapError((cause) =>
      invalid(cwd, "findChangeRequest", "Arc returned invalid pull request metadata.", cause),
    ),
  );
  if (pr.from_branch !== undefined && pr.from_branch !== headRef) return null;
  const updatedAt =
    pr.updated_at === undefined
      ? null
      : DateTime.formatIso(DateTime.makeUnsafe(pr.updated_at.seconds * 1000));
  return {
    number: pr.id,
    title: pr.summary?.trim() || `PR ${pr.id}`,
    url: pr.url || `${ARCANUM_REVIEW_URL}${pr.id}`,
    baseRef: pr.to_branch || "trunk",
    headRef,
    state: changeRequestState(pr.status),
    ...(pr.status === "draft" ? { isDraft: true } : {}),
    updatedAt,
  } satisfies VcsDriver.VcsChangeRequest;
});

export const make = ({
  execute,
  readDiff,
  safeRelative,
  branchBase,
}: ArcChangeOpsInput): VcsDriver.VcsChangeOps => {
  const unsupported = (operation: string, detail: string) =>
    new VcsUnsupportedOperationError({
      kind: "arc",
      operation: `ArcVcsDriver.${operation}`,
      detail,
    });
  const run = Effect.fnUntraced(function* (
    cwd: string,
    operation: string,
    args: ReadonlyArray<string>,
    options?: { readonly timeoutMs?: number; readonly maxOutputBytes?: number },
  ) {
    const result = yield* execute({
      operation: `ArcVcsDriver.${operation}`,
      cwd,
      args,
      allowNonZeroExit: true,
      maxOutputBytes: MAX_METADATA_BYTES,
      ...options,
    });
    if (result.exitCode !== 0)
      return yield* new VcsProcessExitError({
        operation: `ArcVcsDriver.${operation}`,
        command: `arc ${args[0]}`,
        cwd,
        argumentCount: args.length,
        exitCode: result.exitCode,
        // Arc prints actionable reasons (hook failures, rejected pushes) as its last line.
        detail: lastOutputLine(result) ?? "Arc exited with a non-zero status.",
      });
    return result;
  });
  const runJson = <A>(
    cwd: string,
    operation: string,
    args: ReadonlyArray<string>,
    decode: (input: string) => Effect.Effect<A, Schema.SchemaError>,
    options?: { readonly timeoutMs?: number },
  ) =>
    run(cwd, operation, args, options).pipe(
      Effect.flatMap((result) =>
        decode(result.stdout).pipe(
          Effect.mapError((cause) =>
            invalid(cwd, operation, "Arc returned invalid metadata.", cause),
          ),
        ),
      ),
    );
  const readInfo = (cwd: string, args: ReadonlyArray<string> = []) =>
    runJson(cwd, "readInfo", ["info", "--json", ...args], decodeInfo);
  const readDefaultBranch = branchBase.defaultBranch;
  const readLog = (cwd: string, args: ReadonlyArray<string>) =>
    runJson(cwd, "readLog", ["log", "--json", ...args], decodeLog);

  const readBranchState = Effect.fn("ArcVcsDriver.branchState")(function* (
    cwd: string,
    purpose: "status" | "pr" = "status",
  ) {
    const [info, defaultBranch] = yield* Effect.all(
      [readInfo(cwd, ["--ahead-behind"]), readDefaultBranch(cwd)],
      { concurrency: "unbounded" },
    );
    const branch = info.branch || null;
    const remote = info.remote || null;
    const published = remote?.startsWith(USER_BRANCH_PREFIX) === true;
    if (branch && remote && !published) yield* branchBase.rememberTracked(cwd, branch, remote);
    const baseRef = yield* branchBase
      .target(cwd, purpose === "pr" ? Duration.infinity : Duration.seconds(2), info)
      .pipe(Effect.orElseSucceed(() => null));
    const aheadCount =
      remote === null && branch !== null && branch !== defaultBranch
        ? ((yield* countAheadOfBase(cwd, baseRef, info)) ?? 0)
        : (info.counts?.ahead ?? 0);
    const state = {
      branch,
      remote,
      commitSha: info.hash ?? null,
      defaultBranch,
      upstream: published ? remote : null,
      baseRef,
      aheadCount,
      // Behind a shared base is not something a push or a change request has to resolve first.
      behindCount: published ? (info.counts?.behind ?? 0) : 0,
    } satisfies VcsDriver.VcsChangeBranchState;
    return { state, info };
  });
  const branchState = (cwd: string, purpose?: "status" | "pr") =>
    readBranchState(cwd, purpose).pipe(Effect.map(({ state }) => state));
  const countAheadOfBase = Effect.fn("ArcVcsDriver.countAheadOfBase")(
    function* (
      cwd: string,
      base: string | null,
      info: Effect.Success<ReturnType<typeof readInfo>>,
    ) {
      const comparison = yield* branchBase.resolve(
        cwd,
        base ? yield* branchBase.serverRef(cwd, base) : undefined,
        { observedInfo: info },
      );
      if (!comparison) return null;
      return (yield* readLog(cwd, [
        "-n",
        String(MAX_AHEAD_COUNT),
        `${comparison.mergeBase}..${comparison.head}`,
      ])).length;
    },
    (effect) =>
      effect.pipe(
        Effect.timeoutOption(Duration.seconds(2)),
        Effect.map(Option.getOrNull),
        Effect.orElseSucceed(() => null),
      ),
  );

  // `arc push` and `arc pr create --push` write to the tracked branch, which may be a colleague's.
  const rejectForeignUpstream = (
    operation: string,
    info: { readonly remote?: string | undefined; readonly user_login?: string | undefined },
  ) =>
    info.remote?.startsWith(USER_BRANCH_PREFIX) &&
    !info.remote.startsWith(`${USER_BRANCH_PREFIX}${info.user_login}/`)
      ? unsupported(
          operation,
          `This branch tracks ${info.remote}, which belongs to another user. Push it from the terminal.`,
        )
      : Effect.void;

  const checkPaths = (cwd: string, operation: string, paths: ReadonlyArray<string>) =>
    paths.every(safeRelative)
      ? Effect.void
      : Effect.fail(invalid(cwd, operation, "File paths must stay within the project."));

  const verifyCheckout = Effect.fn("ArcVcsDriver.verifyCheckout")(function* (
    cwd: string,
    expected: VcsDriver.VcsChangeCheckout,
    observed?: Effect.Success<ReturnType<typeof readInfo>>,
  ) {
    const info = observed ?? (yield* readInfo(cwd));
    if (
      !info.hash ||
      info.hash !== expected.commitSha ||
      (info.branch || null) !== expected.branch ||
      (info.remote || null) !== expected.remote
    )
      return yield* invalid(
        cwd,
        "verifyCheckout",
        "The branch, upstream or HEAD changed. Refresh and retry.",
      );
  });

  const validatePush = Effect.fn("ArcVcsDriver.validatePush")(function* (cwd: string) {
    const [info, defaultBranch] = yield* Effect.all([readInfo(cwd), readDefaultBranch(cwd)], {
      concurrency: 2,
    });
    if (!info.branch) return yield* unsupported("push", "Cannot push from detached HEAD.");
    if (info.branch === defaultBranch)
      return yield* unsupported(
        "push",
        `Arc does not push to ${defaultBranch}. Commit on a feature branch instead.`,
      );
    if (!info.user_login)
      return yield* invalid(cwd, "push", "Arc did not report the signed-in user.");
    yield* rejectForeignUpstream("push", info);
    return { ...info, branch: info.branch, user_login: info.user_login };
  });

  return {
    validatePush: (cwd) => validatePush(cwd).pipe(Effect.asVoid),
    branchState,
    findChangeRequest: (cwd, headRef) => findChangeRequest(execute, cwd, headRef),
    remoteStatus: Effect.fn("ArcVcsDriver.remoteStatus")(function* (cwd) {
      const { state, info } = yield* readBranchState(cwd);
      const pr =
        state.upstream !== null && state.branch !== state.defaultBranch
          ? yield* findChangeRequest(execute, cwd, state.upstream).pipe(
              Effect.tap((request) =>
                state.branch && state.upstream
                  ? branchBase.rememberRequest(cwd, state.branch, state.upstream, request)
                  : Effect.void,
              ),
              Effect.catch((error) =>
                Effect.logWarning("Arc pull request lookup failed.", {
                  errorTag: error._tag,
                }).pipe(Effect.as(null)),
              ),
            )
          : null;
      const aheadOfDefaultCount =
        state.upstream !== null && pr?.state !== "open" && state.commitSha
          ? yield* countAheadOfBase(cwd, state.baseRef, info)
          : undefined;
      return {
        hasUpstream: state.upstream !== null,
        aheadCount: state.aheadCount,
        behindCount: state.behindCount,
        ...(aheadOfDefaultCount == null ? {} : { aheadOfDefaultCount }),
        pr,
      };
    }),
    prepareCommitContext: Effect.fn("ArcVcsDriver.prepareCommitContext")(
      function* (cwd, filePaths) {
        const result = yield* readDiff(cwd);
        const files = filePaths
          ? result.files.filter((file) => filePaths.includes(file.path))
          : result.files;
        if (files.length === 0) return null;
        return {
          stagedSummary: summarizeFiles(files),
          stagedPatch: filePaths ? filterPatch(result.diff, filePaths) : result.diff,
        };
      },
    ),
    recentCommitSubjects: Effect.fn("ArcVcsDriver.recentCommitSubjects")(function* (cwd) {
      const commits = yield* readLog(cwd, ["-n", "20"]);
      return commits.map((commit) => firstLine(commit.message)).filter(Boolean);
    }),
    listBranchNames: Effect.fn("ArcVcsDriver.listBranchNames")(function* (cwd) {
      const branches = yield* runJson(cwd, "listBranchNames", ["branch", "--json"], decodeBranches);
      return branches.filter((branch) => branch.local !== false).map((branch) => branch.name);
    }),
    createBranch: Effect.fn("ArcVcsDriver.createBranch")(
      function* (cwd, name, inheritedBaseRef, expected) {
        yield* verifyCheckout(cwd, expected);
        yield* run(cwd, "createBranch", ["checkout", "--no-track", "-b", name]);
        if (inheritedBaseRef) yield* branchBase.rememberTracked(cwd, name, inheritedBaseRef);
      },
    ),
    commit: Effect.fn("ArcVcsDriver.commit")(function* (cwd, message, expected, filePaths) {
      // Status and diffs are scoped to the project directory, so commits are too.
      const paths = filePaths && filePaths.length > 0 ? filePaths : ["."];
      if (filePaths) yield* checkPaths(cwd, "commit", filePaths);
      yield* verifyCheckout(cwd, expected);
      yield* run(cwd, "commit", ["add", "--all", "--", ...paths]);
      yield* verifyCheckout(cwd, expected);
      yield* run(cwd, "commit", ["commit", "--no-edit", "--message", message, "--", ...paths], {
        timeoutMs: WRITE_TIMEOUT_MS,
      });
      const info = yield* readInfo(cwd);
      if (
        !info.hash ||
        (info.branch || null) !== expected.branch ||
        (info.remote || null) !== expected.remote
      )
        return yield* invalid(
          cwd,
          "commit",
          "Could not verify the checkout after committing. Check the branch before retrying.",
        );
      return { commitSha: info.hash };
    }),
    push: Effect.fn("ArcVcsDriver.push")(function* (cwd, expected) {
      const info = yield* validatePush(cwd);
      yield* verifyCheckout(cwd, expected, info);
      const userPrefix = `${USER_BRANCH_PREFIX}${info.user_login}/`;
      if (info.remote?.startsWith(userPrefix)) {
        yield* run(cwd, "push", ["push"], { timeoutMs: WRITE_TIMEOUT_MS });
        return { upstream: info.remote, setUpstream: false };
      }
      const upstream = info.branch.startsWith(userPrefix)
        ? info.branch
        : `${userPrefix}${info.branch}`;
      if (info.remote) {
        yield* branchBase.rememberTracked(cwd, info.branch, info.remote);
        yield* verifyCheckout(cwd, expected);
      }
      yield* run(cwd, "push", ["push", "--set-upstream", upstream], {
        timeoutMs: WRITE_TIMEOUT_MS,
      });
      return { upstream, setUpstream: true };
    }),
    readRangeContext: Effect.fn("ArcVcsDriver.readRangeContext")(function* (cwd, baseRef) {
      const info = yield* readInfo(cwd);
      if (!info.branch || !info.remote?.startsWith(USER_BRANCH_PREFIX) || !info.hash)
        return yield* invalid(cwd, "readRangeContext", "Push the branch before creating a PR.");
      const target = yield* branchBase.target(cwd, Duration.infinity, info);
      if (!target)
        return yield* invalid(
          cwd,
          "readRangeContext",
          "Cannot determine the PR target. Create the PR from the terminal with an explicit target.",
        );
      if (
        (yield* branchBase.serverRef(cwd, baseRef)) !== (yield* branchBase.serverRef(cwd, target))
      )
        return yield* invalid(
          cwd,
          "readRangeContext",
          "The PR target changed. Refresh the branch state or create the PR from the terminal with an explicit target.",
        );
      const comparison = yield* branchBase.resolve(cwd, yield* branchBase.serverRef(cwd, baseRef), {
        observedInfo: info,
      });
      if (!comparison)
        return yield* invalid(
          cwd,
          "readRangeContext",
          "Could not resolve the branch comparison base.",
        );
      if (info.hash !== comparison.head)
        return yield* invalid(
          cwd,
          "readRangeContext",
          "The branch changed while preparing the PR. Retry from the current branch.",
        );
      const [commits, stat, patch] = yield* Effect.all(
        [
          readLog(cwd, ["-n", "50", `${comparison.mergeBase}..${comparison.head}`]),
          run(cwd, "readRangeContext", [
            "diff",
            "--stat",
            "--no-color",
            "--base",
            comparison.mergeBase,
            comparison.head,
          ]),
          run(
            cwd,
            "readRangeContext",
            ["diff", "--git", "--no-color", "--base", comparison.mergeBase, comparison.head],
            {
              maxOutputBytes: MAX_PATCH_BYTES,
            },
          ),
        ],
        { concurrency: "unbounded" },
      );
      return {
        commitSummary: commits
          .map((commit) => `${commit.commit.slice(0, 7)} ${firstLine(commit.message)}`)
          .join("\n"),
        diffSummary: stat.stdout,
        diffPatch: patch.stdout,
        expected: { branch: info.branch, upstream: info.remote, commitSha: comparison.head },
      };
    }),
    createChangeRequest: Effect.fn("ArcVcsDriver.createChangeRequest")(function* (input) {
      const info = yield* readInfo(input.cwd);
      yield* rejectForeignUpstream("createChangeRequest", info);
      const baseRef = yield* branchBase.target(input.cwd);
      if (
        baseRef &&
        input.baseRef &&
        (yield* branchBase.serverRef(input.cwd, input.baseRef)) !==
          (yield* branchBase.serverRef(input.cwd, baseRef))
      )
        return yield* invalid(
          input.cwd,
          "createChangeRequest",
          "The PR target changed. Refresh the branch state before creating a PR.",
        );
      if (!baseRef)
        return yield* invalid(
          input.cwd,
          "createChangeRequest",
          "Cannot determine the PR target. Create the PR from the terminal with an explicit target.",
        );
      const current = yield* readInfo(input.cwd);
      if (
        current.branch !== input.expected.branch ||
        current.remote !== input.expected.upstream ||
        current.hash !== input.expected.commitSha
      )
        return yield* invalid(
          input.cwd,
          "createChangeRequest",
          "The branch, upstream or HEAD changed while generating the PR. Retry from the current branch.",
        );
      const message = input.body.trim() ? `${input.title}\n\n${input.body.trim()}` : input.title;
      const created = yield* runJson(
        input.cwd,
        "createChangeRequest",
        [
          "pr",
          "create",
          "--no-push",
          "--json",
          "--no-commits",
          "--no-edit",
          "--message",
          message,
          "--to",
          baseRef,
        ],
        decodeCreatedPullRequest,
        { timeoutMs: WRITE_TIMEOUT_MS },
      );
      yield* branchBase.rememberRequest(input.cwd, current.branch, current.remote, {
        number: created.id,
        baseRef,
        state: "open",
        updatedAt: null,
      });
      return { number: created.id, url: created.url || `${ARCANUM_REVIEW_URL}${created.id}` };
    }),
  };
};
