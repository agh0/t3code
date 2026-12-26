import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as ArcanumApi from "./ArcanumApi.ts";

const unexpected = () => Effect.die("Unexpected host operation");
const host = SourceControlHost.SourceControlHost.of({
  settings: { get: unexpected(), getWithSecrets: unexpected, update: unexpected },
  process: {
    run: () =>
      Effect.succeed({
        exitCode: ChildProcessSpawner.ExitCode(0),
        stdout: "token-still-printed\n",
        stderr: "",
        stdoutTruncated: false,
        stderrTruncated: false,
      }),
  },
  git: {
    execute: unexpected,
    resolveCommit: unexpected,
    remotes: unexpected,
    readConfigValue: unexpected,
    resolvePrimaryRemoteName: unexpected,
    ensureRemote: unexpected,
    listLocalBranchNames: unexpected,
    fetchRemoteBranch: unexpected,
    fetchRemoteTrackingBranch: unexpected,
    setBranchUpstream: unexpected,
    createBranch: unexpected,
    writeConfigValue: unexpected,
    switchRef: unexpected,
  },
});

it.effect("probes the API and forgets authentication when a printed token is revoked", () => {
  let status = 200;
  let requests = 0;
  const http = HttpClient.make((request) => {
    requests++;
    return Effect.succeed(
      HttpClientResponse.fromWeb(
        request,
        new Response("{}", { status, headers: { "x-arcanum-user": "tester" } }),
      ),
    );
  });
  return Effect.gen(function* () {
    const api = yield* ArcanumApi.ArcanumApi;
    const auth = yield* api.probeAuth;
    assert.equal(auth.status, "authenticated");
    assert.equal(Option.getOrNull(auth.account), "tester");
    yield* api.probeAuth;
    assert.equal(requests, 1);
    status = 401;
    const error = yield* api
      .get({ operation: "getReview", path: "/api/v1/review-requests/1" }, Schema.Struct({}))
      .pipe(Effect.flip);
    assert.equal(error.reason, "unauthenticated");
    assert.equal((yield* api.probeAuth).status, "unauthenticated");
    status = 503;
    assert.equal((yield* api.probeAuth).status, "unknown");
    status = 200;
    assert.equal((yield* api.probeAuth).status, "authenticated");
  }).pipe(
    Effect.provide(ArcanumApi.layer),
    Effect.provideService(HttpClient.HttpClient, http),
    Effect.provideService(SourceControlHost.SourceControlHost, host),
  );
});

it.effect("does not restore authentication from a late viewer response after revocation", () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    let delay = true;
    const http = HttpClient.make((request) => {
      if (delay) {
        delay = false;
        return Deferred.succeed(started, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
          Effect.as(
            HttpClientResponse.fromWeb(
              request,
              new Response("{}", { headers: { "x-arcanum-user": "old-viewer" } }),
            ),
          ),
        );
      }
      return Effect.succeed(
        HttpClientResponse.fromWeb(request, new Response("{}", { status: 401 })),
      );
    });
    yield* Effect.gen(function* () {
      const api = yield* ArcanumApi.ArcanumApi;
      const pending = yield* api.probeAuth.pipe(Effect.forkChild);
      yield* Deferred.await(started);
      yield* api
        .get({ operation: "getReview", path: "/api/v1/review-requests/1" }, Schema.Struct({}))
        .pipe(Effect.flip);
      yield* Deferred.succeed(release, undefined);
      assert.equal((yield* Fiber.join(pending)).status, "unauthenticated");
      assert.equal((yield* api.probeAuth).status, "unauthenticated");
    }).pipe(
      Effect.provide(ArcanumApi.layer),
      Effect.provideService(HttpClient.HttpClient, http),
      Effect.provideService(SourceControlHost.SourceControlHost, host),
    );
  }),
);

it.effect("does not report sign-out when a viewer response spans credential rotation", () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    let delay = false;
    const http = HttpClient.make((request) => {
      const response = HttpClientResponse.fromWeb(
        request,
        new Response("{}", { headers: { "x-arcanum-user": "tester" } }),
      );
      if (!delay) return Effect.succeed(response);
      delay = false;
      return Deferred.succeed(started, undefined).pipe(
        Effect.andThen(Deferred.await(release)),
        Effect.as(response),
      );
    });
    yield* Effect.gen(function* () {
      const api = yield* ArcanumApi.ArcanumApi;
      const get = api.get(
        { operation: "getReview", path: "/api/v1/review-requests/1" },
        Schema.Struct({}),
      );
      yield* get;
      yield* TestClock.adjust("299 seconds");
      delay = true;
      const pending = yield* api.probeAuth.pipe(Effect.forkChild);
      yield* Deferred.await(started);
      yield* TestClock.adjust("1 second");
      yield* get;
      yield* Deferred.succeed(release, undefined);
      assert.equal((yield* Fiber.join(pending)).status, "unknown");
      assert.equal((yield* api.probeAuth).status, "authenticated");
    }).pipe(
      Effect.provide(ArcanumApi.layer),
      Effect.provideService(HttpClient.HttpClient, http),
      Effect.provideService(SourceControlHost.SourceControlHost, host),
    );
  }),
);
