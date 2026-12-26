import { EnvironmentId } from "@t3tools/contracts";
import { refreshUsageLimits } from "@t3tools/client-runtime/state/usage";
import * as Cause from "effect/Cause";
import { AsyncResult, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

type RefreshResult = AsyncResult.AsyncResult<void, string>;

const state = vi.hoisted(() => ({
  refresh: (_environmentId: string): Promise<RefreshResult> => {
    throw new Error("refresh not set up");
  },
}));
vi.mock("../../state/server", async () => {
  const Effect = await import("effect/Effect");
  return {
    serverEnvironment: {
      refreshProviders: {
        label: "refresh providers",
        run: (
          _registry: unknown,
          input: {
            readonly environmentId: string;
            readonly input?: { readonly limitsOnly?: boolean };
          },
        ) => {
          expect(input.input).toEqual({ limitsOnly: true });
          return Effect.promise(() => state.refresh(input.environmentId)).pipe(
            Effect.flatMap((result) =>
              result._tag === "Failure" ? Effect.failCause(result.cause) : Effect.void,
            ),
          );
        },
      },
    },
  };
});

import {
  environmentIdsKey,
  limitsRefreshFailuresAtom,
  refreshEnvironmentLimits,
  shouldRefreshAccount,
} from "./usageLimitsRefresh";

const success: RefreshResult = AsyncResult.success(undefined);
const failure: RefreshResult = AsyncResult.failure(Cause.fail("offline"));

function setup(refresh: (environmentId: string) => Promise<RefreshResult>) {
  state.refresh = refresh;
  const registry = AtomRegistry.make();
  return {
    registry,
    failures: (ids: readonly EnvironmentId[]) => {
      const atom = limitsRefreshFailuresAtom(environmentIdsKey(ids));
      registry.mount(atom);
      return registry.get(atom);
    },
  };
}

it("keeps a newer environment failure when an older refresh finishes", async () => {
  const a = EnvironmentId.make("mobile-limits-a");
  const b = EnvironmentId.make("mobile-limits-b");
  const pending = Promise.withResolvers<RefreshResult>();
  const { registry, failures } = setup((environmentId) =>
    environmentId === a ? pending.promise : Promise.resolve(failure),
  );
  failures([a, b]);
  const first = refreshEnvironmentLimits(registry, a);
  await refreshEnvironmentLimits(registry, b, { automatic: true });
  expect(failures([a, b])).toEqual([b]);
  pending.resolve(success);
  await first;
  expect(failures([a, b])).toEqual([b]);
});

it("does not let an older refresh clear a newer failure for the same environment", async () => {
  const a = EnvironmentId.make("mobile-limits-race-a");
  const b = EnvironmentId.make("mobile-limits-race-b");
  const aFirst = Promise.withResolvers<RefreshResult>();
  const bFirst = Promise.withResolvers<RefreshResult>();
  let aCalls = 0;
  const { registry, failures } = setup((environmentId) =>
    environmentId === b
      ? bFirst.promise
      : ++aCalls === 1
        ? aFirst.promise
        : Promise.resolve(failure),
  );
  failures([a, b]);
  const older = Promise.all([
    refreshEnvironmentLimits(registry, a, { automatic: true }),
    refreshEnvironmentLimits(registry, b, { automatic: true }),
  ]);
  aFirst.resolve(success);
  await refreshUsageLimits(a, () => aFirst.promise);
  await refreshEnvironmentLimits(registry, a);
  expect(failures([a])).toEqual([a]);
  bFirst.resolve(success);
  await older;
  expect(failures([a, b])).toEqual([a]);
});

it("skips an automatic refresh inside the throttle window without touching the outcome", async () => {
  const a = EnvironmentId.make("mobile-limits-throttle");
  const { registry, failures } = setup(() => Promise.resolve(failure));
  failures([a]);
  await refreshEnvironmentLimits(registry, a);
  expect(failures([a])).toEqual([a]);
  state.refresh = () => Promise.resolve(success);
  await refreshEnvironmentLimits(registry, a, { automatic: true });
  expect(failures([a])).toEqual([a]);
  await refreshEnvironmentLimits(registry, a);
  expect(failures([a])).toEqual([]);
});

it("retries a failed limits probe after five seconds even if its RPC succeeded", () => {
  const last = { finishedAt: 100_000, failed: false, retries: 0 };
  const stale = { checkedAt: new Date(98_000).toISOString(), windows: [],
    unavailable: { reason: "probeFailed" as const } };
  expect(shouldRefreshAccount(104_999, stale, last)).toBe(false);
  expect(shouldRefreshAccount(105_000, stale, last)).toBe(true);
  expect(shouldRefreshAccount(105_000, stale, { ...last, retries: 2 })).toBe(false);
  expect(shouldRefreshAccount(160_000, stale, { ...last, retries: 2 })).toBe(true);
  const healthy = { checkedAt: stale.checkedAt, windows: [] };
  expect(shouldRefreshAccount(105_000, healthy, last)).toBe(false);
  expect(shouldRefreshAccount(105_000, healthy, { ...last, failed: true })).toBe(true);
  expect(shouldRefreshAccount(160_000, healthy, last)).toBe(true);
});

it("a failed limits command does not block automatic retries for five minutes", async () => {
  vi.useFakeTimers();
  try {
    const a = EnvironmentId.make("mobile-limits-short-retry");
    const { registry, failures } = setup(() => Promise.resolve(failure));
    failures([a]);
    await refreshEnvironmentLimits(registry, a);
    state.refresh = () => Promise.resolve(success);
    await vi.advanceTimersByTimeAsync(5_001);
    await refreshEnvironmentLimits(registry, a, { automatic: true });
    expect(failures([a])).toEqual([]);
  } finally {
    vi.useRealTimers();
  }
});
