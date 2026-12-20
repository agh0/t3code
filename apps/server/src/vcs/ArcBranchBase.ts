import * as Cache from "effect/Cache";
import * as Data from "effect/Data";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { VcsRepositoryDetectionError, type VcsError } from "@t3tools/contracts";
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
  const rebaseTargets = new Map<string, string>();
  const keyOf = (root: string, branch: string, generation: string) =>
    `${root}\0${branch}\0${generation}`;
  const rememberBounded = (map: Map<string, string>, key: string, ref: string) => {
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
    const requested = key ? requests.get(key) : undefined;
    const fallback = shared
      ? serverRef(shared)
      : (history.createdFrom ?? serverRef(requested ?? mount.default_branch));
    return { root, head, info, mount, history, fallback, serverRef, shared, requested, key };
  });
  const resolve = Effect.fn("ArcBranchBase.resolve")(
    function* (
      cwd: string,
      explicitBaseRef?: string | null,
      wait = Duration.infinity,
      observedInfo?: BranchInfo,
    ) {
      const lookup = Effect.gen(function* () {
        const state = yield* context(cwd, !explicitBaseRef, observedInfo);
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
        return base ? { baseRef, mergeBase: base, head: state.head } : null;
      });
      const fiber = yield* lookup.pipe(Effect.forkDetach);
      const result = yield* Fiber.join(fiber).pipe(Effect.timeoutOption(wait));
      return Option.getOrNull(result);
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
      ].flatMap((ref) =>
        ref !== null &&
        ref.startsWith(`${state.mount.repository}/`) &&
        !ref.slice(state.mount.repository.length + 1).startsWith(USER_BRANCH_PREFIX)
          ? [ref]
          : [],
      );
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
  const remember = Effect.fn("ArcBranchBase.remember")(function* (
    cwd: string,
    branch: string,
    ref: string,
    kind: "tracked" | "request",
  ) {
    const root = yield* repositoryRoot(cwd);
    const generation = yield* generationOf(root, branch).pipe(Effect.orElseSucceed(() => ""));
    rememberBounded(kind === "tracked" ? tracked : requests, keyOf(root, branch, generation), ref);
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
  return { resolve, target, remember, serverRef, defaultBranch };
});
export type ArcBranchBase = Effect.Success<ReturnType<typeof make>>;
