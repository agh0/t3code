import * as Cache from "effect/Cache";
import * as Clock from "effect/Clock";
import * as Data from "effect/Data";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { VcsRepositoryDetectionError, type VcsError } from "@t3tools/contracts/vcs";
import * as ArcChangeOps from "./ArcChangeOps.ts";
import type * as VcsDriver from "./VcsDriver.ts";

const COMMIT_ID = /^[0-9a-f]{40}$/i;
const USER_BRANCH_PREFIX = "users/";
const CREATED_FROM = "branch: created from ";
const decodeJson = <S extends Schema.Top>(schema: S) =>
  Schema.decodeEffect(Schema.fromJsonString(schema));
const decodeInfo = decodeJson(
  Schema.Struct({
    branch: Schema.optional(Schema.String),
    remote: Schema.optional(Schema.String),
    hash: Schema.optional(Schema.String),
  }),
);
type BranchInfo = Effect.Success<ReturnType<typeof decodeInfo>>;
const decodeMount = decodeJson(
  Schema.Struct({ repository: Schema.String, default_branch: Schema.String }),
);
const decodeMergeBase = decodeJson(Schema.Struct({ base: Schema.String }));
const decodeReflogEntry = decodeJson(
  Schema.Struct({
    before: Schema.optional(Schema.String),
    after: Schema.String,
    description: Schema.String,
    time: Schema.optional(Schema.String),
  }),
);
const decodeRequestHistory = decodeJson(
  Schema.Struct({
    source_branch: Schema.String,
    target_branch: Schema.String,
    iterations: Schema.Array(
      Schema.Struct({
        action: Schema.Literal("commit"),
        commit: Schema.String.check(Schema.isPattern(COMMIT_ID)),
      }),
    ),
  }),
);
type ReviewRequest = Pick<VcsDriver.VcsChangeRequest, "state" | "number" | "baseRef" | "updatedAt">;
class ReviewKey extends Data.Class<{
  root: string;
  branchKey: string;
  remote: string;
}> {}
class RequestHistoryKey extends Data.Class<{
  root: string;
  remote: string;
  target: string;
  number: number;
  updatedAt: string | null;
}> {}
const decodeCommitRefs = decodeJson(
  Schema.Array(
    Schema.Struct({
      branches: Schema.optional(
        Schema.Struct({ remote: Schema.optional(Schema.Array(Schema.String)) }),
      ),
    }),
  ),
);
class MergeBaseKey extends Data.Class<{ root: string; left: string; right: string }> {}
class RebaseRefsKey extends Data.Class<{ root: string; commit: string }> {}
class HistoryKey extends Data.Class<{
  root: string;
  branch: string;
  head: string;
  repository: string;
  generation: string;
}> {}

export const make = Effect.fn("ArcBranchBase.make")(function* (
  execute: VcsDriver.VcsDriver["Service"]["execute"],
  repositoryRoot: (cwd: string) => Effect.Effect<string, VcsError>,
) {
  const tracked = new Map<string, string>();
  const requests = new Map<string, string>();
  const lastReviews = new Map<string, ReviewRequest>();
  const rebaseTargets = new Map<string, string>();
  const keyOf = (root: string, branch: string, generation: string) =>
    `${root}\0${branch}\0${generation}`;
  const rememberBounded = <A>(map: Map<string, A>, key: string, ref: A) => {
    map.delete(key);
    if (map.size >= 256) {
      const oldest = map.keys().next().value;
      if (oldest !== undefined) map.delete(oldest);
    }
    map.set(key, ref);
  };
  const invalid = (cwd: string, detail: string, cause?: unknown) =>
    new VcsRepositoryDetectionError({
      cwd,
      operation: "ArcBranchBase.resolve",
      detail,
      ...(cause === undefined ? {} : { cause }),
    });
  const run = (cwd: string, args: ReadonlyArray<string>, maxOutputBytes = 1024 * 1024) =>
    execute({ operation: "ArcBranchBase.resolve", cwd, args, maxOutputBytes });
  const revision = Effect.fn("ArcBranchBase.revision")(function* (cwd: string, ref: string) {
    if (COMMIT_ID.test(ref)) return ref;
    if (!ref || ref.startsWith("-")) return yield* invalid(cwd, "Invalid Arc revision.");
    const result = yield* run(cwd, ["rev-parse", ref], 1024);
    const commit = result.stdout.trim();
    if (result.stdoutTruncated || !COMMIT_ID.test(commit))
      return yield* invalid(cwd, "Arc returned an invalid commit.");
    return commit;
  });
  const mounts = yield* Cache.makeWith(
    (root: string) =>
      run(root, ["info", "--json", "--mount"]).pipe(
        Effect.flatMap((result) => decodeMount(result.stdout)),
      ),
    {
      capacity: 256,
      timeToLive: (exit) => (Exit.isSuccess(exit) ? Duration.minutes(1) : Duration.zero),
    },
  );
  const mergeBases = yield* Cache.makeWith(
    ({ root, left, right }: MergeBaseKey) =>
      run(root, ["merge-base", "--json", "--leftmost", left, right]).pipe(
        Effect.flatMap((result) => decodeMergeBase(result.stdout)),
        Effect.map(({ base }) => (COMMIT_ID.test(base) ? base : null)),
        Effect.catchTags({ VcsProcessTimeoutError: () => Effect.succeed(null) }),
      ),
    {
      capacity: 256,
      timeToLive: (exit) =>
        Exit.isSuccess(exit)
          ? exit.value === null
            ? Duration.minutes(1)
            : Duration.infinity
          : Duration.zero,
    },
  );
  const mergeBase = (root: string, left: string, right: string) =>
    Cache.get(mergeBases, new MergeBaseKey({ root, left, right }));
  const readReflog = Effect.fn("ArcBranchBase.readReflog")(function* (
    root: string,
    ref: string,
    pattern: string,
  ) {
    // Arc applies -n before --grep, so a scan limit can hide the latest matching operation.
    const result = yield* run(root, [
      "reflog",
      "show",
      "--json",
      "--no-decorate",
      "--grep",
      pattern,
      ref,
    ]);
    const lines = result.stdout.split("\n");
    if (result.stdoutTruncated) lines.pop();
    return yield* Effect.forEach(
      lines.filter((line) => line.trim().length > 0),
      (line) => decodeReflogEntry(line),
    );
  });
  const generationOf = Effect.fn("ArcBranchBase.generationOf")(function* (
    root: string,
    branch: string,
  ) {
    if (branch.startsWith("-")) return yield* invalid(root, "Invalid Arc branch name.");
    const [entry] = yield* readReflog(root, branch, "^branch: created from ");
    return entry ? `${entry.after}\0${entry.description}\0${entry.time ?? ""}` : "";
  });
  const histories = yield* Cache.makeWith(
    Effect.fn("ArcBranchBase.history")(function* ({ root, branch, head, repository }: HistoryKey) {
      const entries = yield* readReflog(root, branch, "^(branch: created from |rebase: finished$)");
      const creationIndex = entries.findIndex((entry) =>
        entry.description.startsWith(CREATED_FROM),
      );
      const current = creationIndex < 0 ? entries : entries.slice(0, creationIndex);
      const rebases = current.filter((entry) => entry.description === "rebase: finished");
      let rebasedOnto: string | null = null;
      let incompleteRebase = false;
      if (rebases.length > 0) {
        const headReflog = yield* readReflog(root, "HEAD", "^rebase:");
        for (const rebase of rebases) {
          if (!rebase.before || !COMMIT_ID.test(rebase.before)) {
            incompleteRebase = true;
            continue;
          }
          let foundCheckout = false;
          for (const [index, finish] of headReflog.entries()) {
            if (finish.description !== "rebase: finished" || finish.after !== rebase.after)
              continue;
            for (const entry of headReflog.slice(index + 1)) {
              if (
                entry.description === "rebase: checkout" &&
                entry.before === rebase.before &&
                COMMIT_ID.test(entry.after)
              ) {
                foundCheckout = true;
                const [oldBase, currentBase] = yield* Effect.all(
                  [mergeBase(root, entry.after, rebase.before), mergeBase(root, entry.after, head)],
                  { concurrency: 2 },
                );
                if (oldBase === null || currentBase === null)
                  return yield* invalid(root, "Could not verify the Arc rebase base.");
                if (oldBase !== entry.after && currentBase === entry.after)
                  rebasedOnto = entry.after;
                break;
              }
              if (
                (entry.description === "rebase: abort" && entry.after === rebase.before) ||
                (entry.description === "rebase: finished" &&
                  rebases.some(
                    (older) => older.after === entry.after && older.after !== rebase.after,
                  ))
              )
                break;
            }
            if (foundCheckout) break;
          }
          if (!foundCheckout) incompleteRebase = true;
          if (rebasedOnto) break;
        }
      }
      const creation = entries.find((entry) => entry.description.startsWith(CREATED_FROM));
      if (!creation || !COMMIT_ID.test(creation.after))
        return { rebasedOnto, incompleteRebase, createdFrom: null };
      const source = creation.description.slice(CREATED_FROM.length);
      if (
        /^[\p{L}\p{N}_][\p{L}\p{M}\p{N}_./-]*$/u.test(source) &&
        source !== "HEAD" &&
        source !== branch
      ) {
        for (const ref of source.startsWith(`${repository}/`)
          ? [source]
          : [`${repository}/${source}`, source]) {
          const commit = yield* revision(root, ref).pipe(Effect.orElseSucceed(() => null));
          if (commit) return { rebasedOnto, incompleteRebase, createdFrom: ref };
        }
      }
      return { rebasedOnto, incompleteRebase, createdFrom: creation.after };
    }),
    {
      capacity: 256,
      timeToLive: (exit) => (Exit.isSuccess(exit) ? Duration.minutes(1) : Duration.zero),
    },
  );
  const context = Effect.fn("ArcBranchBase.context")(function* (
    cwd: string,
    readHistory = true,
    observedInfo?: BranchInfo,
  ) {
    const root = yield* repositoryRoot(cwd);
    const [info, mount] = yield* Effect.all(
      [
        observedInfo
          ? Effect.succeed(observedInfo)
          : run(root, ["info", "--json"]).pipe(
              Effect.flatMap((result) => decodeInfo(result.stdout)),
            ),
        Cache.get(mounts, root),
      ],
      { concurrency: 2 },
    );
    const head = info.hash && COMMIT_ID.test(info.hash) ? info.hash : yield* revision(root, "HEAD");
    const generation = readHistory && info.branch ? yield* generationOf(root, info.branch) : "";
    const history =
      readHistory && info.branch && !info.branch.startsWith("-")
        ? yield* Cache.get(
            histories,
            new HistoryKey({
              root,
              branch: info.branch,
              head,
              repository: mount.repository,
              generation,
            }),
          )
        : { rebasedOnto: null, incompleteRebase: false, createdFrom: null };
    const key = info.branch ? keyOf(root, info.branch, generation) : null;
    const shared =
      info.remote && !info.remote.startsWith(USER_BRANCH_PREFIX)
        ? info.remote
        : key
          ? tracked.get(key)
          : undefined;
    const serverRef = (ref: string) =>
      ref.startsWith(`${mount.repository}/`) ? ref : `${mount.repository}/${ref}`;
    const isShared = (ref: string | null): ref is string =>
      ref !== null &&
      ref.startsWith(`${mount.repository}/`) &&
      !ref.startsWith(`${mount.repository}/${USER_BRANCH_PREFIX}`);
    const requested = key && info.remote ? requests.get(`${key}\0${info.remote}`) : undefined;
    const fallback = shared
      ? serverRef(shared)
      : (history.createdFrom ?? serverRef(mount.default_branch));
    return {
      root,
      head,
      info,
      mount,
      history,
      fallback,
      serverRef,
      isShared,
      shared,
      requested,
      key,
    };
  });
  const recordReview = (key: string, pr: ReviewRequest | null) => {
    if (pr?.state === "open") rememberBounded(lastReviews, key, pr);
    else lastReviews.delete(key);
  };
  const reviewRequests = yield* Cache.makeWith(
    ({ root, remote, branchKey }: ReviewKey): Effect.Effect<ReviewRequest | null, VcsError> =>
      ArcChangeOps.findChangeRequest(execute, root, remote).pipe(
        Effect.tap((pr) => Effect.sync(() => recordReview(`${branchKey}\0${remote}`, pr))),
      ),
    {
      capacity: 256,
      timeToLive: (exit) => (Exit.isSuccess(exit) ? Duration.seconds(30) : Duration.zero),
    },
  );
  // Only history by PR number excludes local reflog entries. The cached parent belongs
  // to the submitted revision. Check it against the current checkout on every read.
  const requestParents = yield* Cache.makeWith(
    Effect.fn("ArcBranchBase.requestParent")(function* ({
      root,
      remote,
      target,
      number,
    }: RequestHistoryKey) {
      const result = yield* run(root, ["pr", "history", "--json", String(number)]);
      const history = yield* decodeRequestHistory(result.stdout);
      const first = history.iterations.at(-1);
      if (!first || history.source_branch !== remote || history.target_branch !== target)
        return null;
      return yield* revision(root, `${first.commit}^`);
    }),
    {
      capacity: 256,
      timeToLive: (exit) =>
        Exit.isSuccess(exit) && exit.value ? Duration.minutes(5) : Duration.seconds(5),
    },
  );
  // The lookup can still populate the cache after its caller stops waiting.
  const bounded = Effect.fnUntraced(function* <A, E>(
    effect: Effect.Effect<A, E>,
    maxMs: number,
    ready?: Effect.Effect<void>,
  ) {
    const fiber = yield* effect.pipe(Effect.forkDetach);
    const limit = (ready ?? Effect.void).pipe(
      Effect.andThen(Effect.sleep(Duration.millis(Math.max(0, maxMs)))),
      Effect.as(null),
    );
    return yield* Effect.raceFirst(Fiber.join(fiber), limit);
  });
  const reviewBase = Effect.fn("ArcBranchBase.reviewBase")(function* (
    key: ReviewKey,
    state: Effect.Success<ReturnType<typeof context>>,
  ) {
    const { root, remote, branchKey } = key;
    const { head, serverRef } = state;
    const deadline = (yield* Clock.currentTimeMillis) + 5000;
    const last = lastReviews.get(`${branchKey}\0${remote}`);
    const status = yield* Cache.get(reviewRequests, key).pipe(Effect.forkDetach);
    const pr = yield* Fiber.join(status).pipe(
      Effect.timeoutOption(Duration.seconds(last ? 1 : 5)),
      Effect.map(Option.getOrElse(() => last)),
      Effect.orElseSucceed(() => last),
    );
    if (pr?.state !== "open") return null;
    const target = serverRef(pr.baseRef);
    const tip = yield* revision(root, target).pipe(
      Effect.flatMap((sha) => mergeBase(root, sha, head)),
      Effect.orElseSucceed(() => null),
      Effect.forkDetach,
    );
    const parent = yield* bounded(
      Effect.gen(function* () {
        const sha = yield* Cache.get(
          requestParents,
          new RequestHistoryKey({
            root,
            remote,
            target: pr.baseRef,
            number: pr.number,
            updatedAt: pr.updatedAt ?? null,
          }),
        );
        return sha && (yield* mergeBase(root, sha, head)) === sha ? sha : null;
      }).pipe(Effect.orElseSucceed(() => null)),
      deadline - (yield* Clock.currentTimeMillis),
    );
    // A tracking ref may predate the PR. Only advance a verified parent when a
    // newer merge is proven. A slow or unavailable ref must not erase the parent.
    const advance = Effect.gen(function* () {
      const candidate = yield* Fiber.join(tip);
      if (!candidate) return null;
      if (!parent) return { baseRef: target, mergeBase: candidate };
      if (candidate !== parent && (yield* mergeBase(root, parent, candidate)) === parent)
        return { baseRef: candidate, mergeBase: candidate };
      return null;
    }).pipe(Effect.orElseSucceed(() => null));
    const remaining = deadline - (yield* Clock.currentTimeMillis);
    const newer = yield* bounded(advance, parent ? Math.min(1000, remaining) : remaining);
    return newer ?? (parent ? { baseRef: parent, mergeBase: parent } : null);
  });
  const resolve = Effect.fn("ArcBranchBase.resolve")(
    function* (
      cwd: string,
      explicitBaseRef?: string | null,
      options: { observedInfo?: BranchInfo; previewReady?: Effect.Effect<void> } = {},
    ) {
      const { observedInfo, previewReady } = options;
      const readState = context(cwd, !explicitBaseRef, observedInfo);
      const state = yield* previewReady ? bounded(readState, 2000, previewReady) : readState;
      if (!state) return null;
      const { remote, branch } = state.info;
      if (
        !explicitBaseRef &&
        !observedInfo &&
        state.key &&
        remote?.startsWith(USER_BRANCH_PREFIX) &&
        (state.history.incompleteRebase ||
          (!state.shared &&
            !state.history.rebasedOnto &&
            !state.isShared(state.history.createdFrom)))
      ) {
        const review = yield* reviewBase(
          new ReviewKey({ root: state.root, branchKey: state.key, remote }),
          state,
        );
        if (review) return { ...review, head: state.head, branch };
      }
      const lookup = Effect.gen(function* () {
        const named =
          !explicitBaseRef && state.history.rebasedOnto ? yield* targetForState(state) : null;
        let baseRef =
          explicitBaseRef ||
          (named ? state.serverRef(named) : state.history.rebasedOnto) ||
          state.fallback;
        if (!explicitBaseRef && !named && state.history.rebasedOnto) {
          let best = state.history.rebasedOnto;
          for (const ref of [
            state.shared ? state.serverRef(state.shared) : null,
            state.history.createdFrom,
            state.requested ? state.serverRef(state.requested) : null,
          ]) {
            if (!ref?.startsWith(`${state.mount.repository}/`)) continue;
            const tip = yield* revision(state.root, ref).pipe(Effect.orElseSucceed(() => null));
            if (!tip) continue;
            const candidate = yield* mergeBase(state.root, tip, state.head);
            if (candidate && (yield* mergeBase(state.root, best, candidate)) === best)
              best = candidate;
          }
          baseRef = best;
        }
        const left = yield* revision(state.root, baseRef);
        const base = yield* mergeBase(state.root, left, state.head);
        return base ? { baseRef, mergeBase: base, head: state.head, branch } : null;
      });
      return yield* previewReady ? bounded(lookup, 2000, previewReady) : lookup;
    },
    (effect) => effect.pipe(Effect.orElseSucceed(() => null)),
  );
  const rebaseRefs = yield* Cache.makeWith(
    ({ root, commit }: RebaseRefsKey) =>
      run(root, ["log", "--json", "--no-walk", "-n", "1", commit]).pipe(
        Effect.flatMap((result) => decodeCommitRefs(result.stdout)),
        Effect.map((commits) => commits[0]?.branches?.remote ?? []),
      ),
    {
      capacity: 256,
      timeToLive: (exit) => (Exit.isSuccess(exit) ? Duration.minutes(1) : Duration.zero),
    },
  );
  const targetForState = Effect.fn("ArcBranchBase.targetForState")(
    function* (state: Effect.Success<ReturnType<typeof context>>) {
      if (state.history.incompleteRebase) return null;
      const named = [
        state.shared ? state.serverRef(state.shared) : null,
        state.history.createdFrom,
        state.requested ? state.serverRef(state.requested) : null,
      ].filter(state.isShared);
      if (!state.history.rebasedOnto) {
        if (named.length === 0 && state.history.createdFrom) return null;
        return (named[0] ?? state.serverRef(state.mount.default_branch)).slice(
          state.mount.repository.length + 1,
        );
      }
      const refs = yield* Cache.get(
        rebaseRefs,
        new RebaseRefsKey({ root: state.root, commit: state.history.rebasedOnto }),
      ).pipe(Effect.orElseSucceed(() => []));
      const exact = [
        ...new Set(
          refs.filter(
            (ref) =>
              ref.startsWith(`${state.mount.repository}/`) &&
              !ref.slice(state.mount.repository.length + 1).startsWith(USER_BRANCH_PREFIX),
          ),
        ),
      ];
      if (exact.length > 1) return null;
      const targetKey = `${state.key ?? state.root}\0${state.history.rebasedOnto}`;
      const remembered = rebaseTargets.get(targetKey);
      const candidates =
        exact.length === 1 ? exact : remembered ? [remembered] : [...new Set(named)];
      const valid: string[] = [];
      for (const ref of candidates) {
        const tip = yield* revision(state.root, ref).pipe(Effect.orElseSucceed(() => null));
        if (
          tip &&
          (exact.length === 1 || remembered === ref || tip === state.history.rebasedOnto) &&
          (yield* mergeBase(state.root, state.history.rebasedOnto, tip)) ===
            state.history.rebasedOnto
        )
          valid.push(ref);
      }
      if (valid.length !== 1) return null;
      const [ref] = valid;
      if (!ref) return null;
      rememberBounded(rebaseTargets, targetKey, ref);
      return ref.slice(state.mount.repository.length + 1);
    },
    (effect, state) =>
      effect.pipe(
        Effect.mapError((cause) =>
          cause._tag === "SchemaError"
            ? invalid(state.root, "Arc returned invalid branch metadata.", cause)
            : cause,
        ),
      ),
  );
  const target = Effect.fn("ArcBranchBase.target")(function* (
    cwd: string,
    wait: Duration.Duration = Duration.infinity,
    observedInfo?: BranchInfo,
  ) {
    const lookup = context(cwd, true, observedInfo).pipe(
      Effect.flatMap(targetForState),
      Effect.mapError((cause) =>
        cause._tag === "SchemaError"
          ? invalid(cwd, "Arc returned invalid branch metadata.", cause)
          : cause,
      ),
    );
    const fiber = yield* lookup.pipe(Effect.forkDetach);
    const result = yield* Fiber.join(fiber).pipe(Effect.timeoutOption(wait));
    return Option.getOrNull(result);
  });
  const rememberRequest = Effect.fn("ArcBranchBase.rememberRequest")(function* (
    cwd: string,
    branch: string,
    remote: string,
    pr: ReviewRequest | null,
  ) {
    const root = yield* repositoryRoot(cwd);
    const generation = yield* generationOf(root, branch).pipe(Effect.orElseSucceed(() => ""));
    const branchKey = keyOf(root, branch, generation);
    const requestKey = `${branchKey}\0${remote}`;
    recordReview(requestKey, pr);
    if (pr?.state === "open") rememberBounded(requests, requestKey, pr.baseRef);
    else requests.delete(requestKey);
    yield* Cache.set(reviewRequests, new ReviewKey({ root, branchKey, remote }), pr);
  });
  const rememberTracked = Effect.fn("ArcBranchBase.rememberTracked")(function* (
    cwd: string,
    branch: string,
    ref: string,
  ) {
    const root = yield* repositoryRoot(cwd);
    const generation = yield* generationOf(root, branch).pipe(Effect.orElseSucceed(() => ""));
    rememberBounded(tracked, keyOf(root, branch, generation), ref);
  });
  const serverRef = Effect.fn("ArcBranchBase.serverRef")(
    function* (cwd: string, ref: string) {
      const root = yield* repositoryRoot(cwd);
      const mount = yield* Cache.get(mounts, root);
      return ref.startsWith(`${mount.repository}/`) || COMMIT_ID.test(ref)
        ? ref
        : `${mount.repository}/${ref}`;
    },
    (effect, cwd) =>
      effect.pipe(
        Effect.mapError((cause) =>
          cause._tag === "SchemaError"
            ? invalid(cwd, "Arc returned invalid mount metadata.", cause)
            : cause,
        ),
      ),
  );
  const defaultBranch = Effect.fn("ArcBranchBase.defaultBranch")(
    function* (cwd: string) {
      const root = yield* repositoryRoot(cwd);
      return (yield* Cache.get(mounts, root)).default_branch;
    },
    (effect, cwd) =>
      effect.pipe(
        Effect.mapError((cause) =>
          cause._tag === "SchemaError"
            ? invalid(cwd, "Arc returned invalid mount metadata.", cause)
            : cause,
        ),
      ),
  );
  return { resolve, target, rememberTracked, rememberRequest, serverRef, defaultBranch };
});
export type ArcBranchBase = Effect.Success<ReturnType<typeof make>>;
