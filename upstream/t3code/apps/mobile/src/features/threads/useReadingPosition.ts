import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { runtime } from "../../lib/runtime";
import { MobileDatabase, cacheStats } from "../../persistence/mobile-database";

type Position = { id: string; offset: number; tail?: string; distance?: number };
export function useReadingPosition(input: {
  environmentId: EnvironmentId;
  threadId: ThreadId;
  ready: boolean;
  rendered: boolean;
  explicitJump: boolean;
  history:
    | {
        readonly cursor?: string | null;
        readonly loading: boolean;
        readonly error: string | null;
        readonly onLoadEarlier: () => void;
      }
    | undefined;
  rows: readonly { id: string }[];
  scroll: (index: number, position: Position) => void;
}) {
  const { environmentId, threadId, ready, explicitJump, history, rows } = input;
  const key = JSON.stringify([environmentId, threadId]);
  const [pending, setPending] = useState<{ key: string; position: Position } | null>(null);
  const opened = useRef({ key, at: performance.now(), rendered: false });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- measure native list readiness, not connection completion
  useEffect(() => {
    if (opened.current.key !== key)
      opened.current = { key, at: performance.now(), rendered: false };
    if (input.rendered && !opened.current.rendered) {
      cacheStats.renderMs = Math.round(performance.now() - opened.current.at);
      opened.current.rendered = true;
    }
    if (ready && opened.current.at >= 0) {
      cacheStats.firstPaintMs = Math.round(performance.now() - opened.current.at);
      opened.current.at = -1;
    }
  }, [key, ready, input.rendered]);
  const cancelled = useRef(false);
  const jumpOwner = useRef<string | null>(null);
  const requested = useRef(new Set<string>());
  const cancel = () => {
    cancelled.current = true;
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- restore persisted anchors only until the reader takes control
  useEffect(() => {
    if (jumpOwner.current !== key) jumpOwner.current = null;
    if (explicitJump) jumpOwner.current = key;
    cancelled.current = jumpOwner.current === key;
    requested.current.clear();
    if (cancelled.current) return;
    let active = true;
    void runtime
      .runPromise(
        MobileDatabase.pipe(
          Effect.flatMap((db) => db.loadCache(environmentId, "reading", threadId)),
        ),
      )
      .then((value) => {
        if (!active || cancelled.current || Option.isNone(value)) return;
        const position: Position = JSON.parse(value.value);
        if (typeof position?.id === "string" && Number.isFinite(position.offset))
          setPending({ key, position });
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [environmentId, threadId, key, explicitJump]);
  const restore = useEffectEvent((index: number, position: Position) =>
    input.scroll(index, position),
  );
  const earlier = useEffectEvent(() => input.history?.onLoadEarlier());
  const cursor = history?.cursor;
  const index = pending?.key === key ? rows.findIndex((row) => row.id === pending.position.id) : -1;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- wait for native list measurements and local pages before scrolling
  useEffect(() => {
    if (!ready || explicitJump || cancelled.current || pending?.key !== key) return;
    if (index >= 0) {
      cancelled.current = true;
      restore(index, pending.position);
      return;
    }
    if (
      !cursor ||
      history?.loading ||
      history?.error ||
      requested.current.has(cursor) ||
      requested.current.size >= 24
    )
      return;
    let active = true;
    const pageKey = JSON.stringify([threadId, JSON.stringify([cursor, null, null])]);
    void runtime
      .runPromise(
        MobileDatabase.pipe(
          Effect.flatMap(
            (db) => db.hasHistoryPage?.(environmentId, pageKey) ?? Effect.succeed(false),
          ),
        ),
      )
      .then((value) => {
        if (active && !cancelled.current && value) {
          requested.current.add(cursor);
          earlier();
        }
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [
    ready,
    explicitJump,
    pending,
    key,
    index,
    cursor,
    history?.loading,
    history?.error,
    threadId,
    environmentId,
  ]);
  const save = (position: Position | null) => {
    cancel();
    void runtime
      .runPromise(
        MobileDatabase.pipe(
          Effect.flatMap((db) =>
            position === null
              ? db.removeCache(environmentId, "reading", threadId)
              : db.saveCache(environmentId, "reading", threadId, 1, JSON.stringify(position)),
          ),
        ),
      )
      .catch(() => {});
  };
  return { cancel, save };
}
