import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { useAtomValue } from "@effect/atom-react";
import { AsyncResult } from "effect/reactivity";
import { useGT } from "gt-react-native";
import { useRef, useState } from "react";
import { View } from "react-native";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { saveMobilePreferences } from "../../state/preferences";
import { localThreadResultReadsAtom } from "../../state/thread-result-reads";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { unseenThreadRunResultAt } from "./recent-run-results";

export function useUnreadChats(threads: readonly EnvironmentThreadShell[]) {
  const gt = useGT();
  const reads = useAtomValue(localThreadResultReadsAtom);
  const visit = useAtomCommand(threadEnvironment.visit);
  const save = useAtomCommand(saveMobilePreferences);
  const inProgress = useRef(false);
  const [busy, setBusy] = useState(false);
  const unreadAt = (thread: EnvironmentThreadShell) =>
    unseenThreadRunResultAt(thread, reads[scopedThreadKey(thread.environmentId, thread.id)]);

  async function markAll() {
    if (inProgress.current) return;
    inProgress.current = true;
    setBusy(true);
    const mark = async () => {
      const legacyReads: Record<string, number> = {};
      const visits = [];
      for (const thread of threads) {
        const endedAt = unreadAt(thread);
        if (!endedAt) continue;
        if (thread.lastVisitedAt === undefined) {
          legacyReads[scopedThreadKey(thread.environmentId, thread.id)] = endedAt;
        } else {
          visits.push({ environmentId: thread.environmentId, input: {
            threadId: thread.id, visitedAt: new Date(endedAt).toISOString(),
          } });
        }
      }
      let failed = false;
      if (Object.keys(legacyReads).length) {
        const result = await save({ transform: (current) => {
          const next = { ...current.localThreadResultsSeenThrough };
          for (const [key, through] of Object.entries(legacyReads)) {
            next[key] = Math.max(next[key] ?? 0, through);
          }
          return { localThreadResultsSeenThrough: next };
        } });
        failed = !AsyncResult.isSuccess(result);
      }
      for (let i = 0; i < visits.length; i += 6) {
        const results = await Promise.all(visits.slice(i, i + 6).map((item) => visit(item)));
        if (results.some((result) => !AsyncResult.isSuccess(result))) failed = true;
      }
      if (failed) Dialog.alert(gt("Some chats are still unread. Try again."));
    };
    await mark().catch(() => {
      Dialog.alert(gt("Some chats are still unread. Try again."));
    }).finally(() => {
      inProgress.current = false;
      setBusy(false);
    });
  }

  return { count: threads.reduce((total, thread) => total + Number(unreadAt(thread) > 0), 0), busy, markAll };
}

export function MarkAllChatsRead({ threads }: { threads: readonly EnvironmentThreadShell[] }) {
  const gt = useGT();
  const { count, busy, markAll } = useUnreadChats(threads);
  if (!busy && count === 0) return null;
  return (
    <View className="self-end px-3">
      <Button tone="text" size="compact" label={gt("Mark all as read")} loading={busy} onPress={markAll} />
    </View>
  );
}
