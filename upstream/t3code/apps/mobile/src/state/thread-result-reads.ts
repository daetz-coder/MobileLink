import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { AsyncResult, Atom } from "effect/reactivity";

import { appAtomRegistry } from "./atom-registry";
import { mobilePreferencesAtom, saveMobilePreferences } from "./preferences";

const NO_READS: Readonly<Record<string, number>> = {};

export const localThreadResultReadsAtom = Atom.map(mobilePreferencesAtom, (result) =>
  AsyncResult.isSuccess(result)
    ? (result.value.localThreadResultsSeenThrough ?? NO_READS)
    : NO_READS,
);

export function updateLocalThreadResultRead(key: string, readThrough: number) {
  const previous = appAtomRegistry.get(localThreadResultReadsAtom)[key] ?? 0;
  if (previous === readThrough || (readThrough > 0 && previous > readThrough)) return;
  void runAtomCommand(appAtomRegistry, saveMobilePreferences, {
    transform: (current) => ({
      localThreadResultsSeenThrough: {
        ...current.localThreadResultsSeenThrough,
        [key]:
          readThrough === 0
            ? 0
            : Math.max(current.localThreadResultsSeenThrough?.[key] ?? 0, readThrough),
      },
    }),
  });
}

export function markThreadResultReviewed(key: string, completedAt: number) {
  return runAtomCommand(appAtomRegistry, saveMobilePreferences, {
    transform: (current) => ({
      threadResultsReviewedThrough: {
        ...current.threadResultsReviewedThrough,
        [key]: Math.max(current.threadResultsReviewedThrough?.[key] ?? 0, completedAt),
      },
    }),
  });
}
