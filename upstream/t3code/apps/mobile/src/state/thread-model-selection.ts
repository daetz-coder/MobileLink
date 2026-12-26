import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type ModelSelection,
  type RuntimeMode,
  type ThreadId,
} from "@t3tools/contracts";

import { scopedThreadKey } from "../lib/scopedEntities";
import * as Dialog from "../components/ui/Dialog";
import { msg } from "gt-react-native";
import { m } from "../i18n/messages";
import { appAtomRegistry } from "./atom-registry";
import { activeComposerDraftKey, getQueuedRunEdit, isQueuedRunEditSaving } from "./queued-run-edit";
import { readEnvironmentScope } from "./session";
import { environmentThreadShells, threadEnvironment } from "./threads";
import {
  releaseComposerDraftModelSelection,
  releaseComposerDraftRuntimeMode,
  updateComposerDraftSettings,
} from "./use-composer-drafts";

/** Sets an existing thread's pick on the thread, so any next turn runs on it. */
export function selectThreadModel(
  ref: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly draftKey?: string;
  },
  value: ModelSelection,
): void {
  const threadKey = scopedThreadKey(ref.environmentId, ref.threadId);
  // Its own object, so an older reply for an equal pick cannot release this one.
  const modelSelection = { ...value };
  const draftKey = activeComposerDraftKey(
    threadKey,
    ref.draftKey ?? threadKey,
    getQueuedRunEdit(threadKey),
  );
  if (draftKey !== threadKey && isQueuedRunEditSaving(threadKey)) return;
  updateComposerDraftSettings(draftKey, { modelSelection });
  if (draftKey !== threadKey) return;
  const thread = appAtomRegistry.get(environmentThreadShells.threadShellAtom(ref));
  // Another instance replaces the live session, which may hold an open question; that pick
  // still waits for a sent message.
  if (
    thread?.modelSelection.instanceId !== modelSelection.instanceId ||
    !readEnvironmentScope(ref.environmentId, AuthOrchestrationOperateScope)
  ) {
    return;
  }
  void runAtomCommand(
    appAtomRegistry,
    threadEnvironment.setModelSelection,
    { environmentId: ref.environmentId, input: { threadId: ref.threadId, modelSelection } },
    { label: "change model", reportFailure: true, reportDefect: true },
  ).then((result) => {
    // Released on the reply, so a later change from another client shows.
    releaseComposerDraftModelSelection(threadKey, modelSelection);
    if (result._tag !== "Success") {
      const error = squashAtomCommandFailure(result);
      Dialog.alert(
        m(msg("Could not apply model selection")),
        m(
          msg("This model pick was not saved. {detail}", {
            detail: errorDisplayMessage(error, m) ?? m(msg("Try again.")),
          }),
        ),
      );
    }
  });
}

const pendingModes = new Map<string, Promise<void>>();

export function selectThreadRuntimeMode(
  ref: { readonly environmentId: EnvironmentId; readonly threadId: ThreadId },
  runtimeMode: RuntimeMode,
): void {
  if (!readEnvironmentScope(ref.environmentId, AuthOrchestrationOperateScope)) return;
  const key = scopedThreadKey(ref.environmentId, ref.threadId);
  updateComposerDraftSettings(key, { runtimeMode });
  const previous = pendingModes.get(key) ?? Promise.resolve();
  const pending = previous.then(async () => {
    if (pendingModes.get(key) !== pending) return;
    const result = await runAtomCommand(
      appAtomRegistry,
      threadEnvironment.setRuntimeMode,
      { environmentId: ref.environmentId, input: { threadId: ref.threadId, runtimeMode } },
      { label: "change permissions", reportFailure: false, reportDefect: true },
    );
    if (pendingModes.get(key) !== pending) return;
    const shell = environmentThreadShells.threadShellAtom(ref);
    const confirmed = () => {
      const thread = appAtomRegistry.get(shell);
      return thread?.runtimeMode === runtimeMode && !thread.source.runtimeModeInherited;
    };
    const release = () => {
      if (pendingModes.get(key) !== pending) return;
      pendingModes.delete(key);
      releaseComposerDraftRuntimeMode(key, runtimeMode);
    };
    // The RPC acknowledgement can arrive before the new shell reaches the composer.
    if (result._tag === "Success" && !confirmed()) {
      const finish = () => {
        unsubscribe();
        clearTimeout(timer);
        release();
      };
      const timer = setTimeout(finish, 5000);
      const unsubscribe = appAtomRegistry.subscribe(shell, () => {
        if (confirmed() || pendingModes.get(key) !== pending) finish();
      });
      return;
    }
    release();
    if (result._tag !== "Success") {
      Dialog.alert(
        m(msg("Could not update thread")),
        errorDisplayMessage(squashAtomCommandFailure(result), m) ?? m(msg("Try again.")),
      );
    }
  });
  pendingModes.set(key, pending);
}
