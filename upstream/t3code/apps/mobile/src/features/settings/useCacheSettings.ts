import { useState } from "react";
import { Alert } from "react-native";
import { Image } from "expo-image";
import * as Effect from "effect/Effect";
import { useGT } from "gt-react-native";
import { runtime } from "../../lib/runtime";
import {
  MobileDatabase,
  cacheStats,
  defaultCachePolicy,
  type CachePolicy,
  type ClientCacheKind,
  type ClientCacheSummaryRow,
} from "../../persistence/mobile-database";

const size = (bytes: number) =>
  bytes < 1048576 ? Math.ceil(bytes / 1024) + " KB" : (bytes / 1048576).toFixed(1) + " MB";
function next(values: number[], current: number) {
  return values[(values.indexOf(current) + 1) % values.length]!;
}

async function accessCache(action?: "images" | "pages" | "all" | CachePolicy) {
  if (action === "images" || action === "all")
    await Promise.all([Image.clearMemoryCache(), Image.clearDiskCache()]);
  return runtime.runPromise(
    Effect.gen(function* () {
      const db = yield* MobileDatabase;
      if (action === "all") yield* db.clearAllCaches;
      if (action === "pages") {
        for (const row of yield* db.inspectCaches) {
          if (row.kind === "history" || row.kind === "reading")
            yield* db.clearCacheKind(row.environmentId, row.kind);
        }
      }
      const config = db.policy
        ? yield* db.policy(typeof action === "object" ? action : undefined)
        : defaultCachePolicy;
      return [yield* db.inspectCaches, config] as const;
    }),
  );
}

export function useCacheSettings() {
  const gt = useGT();
  const [expanded, setExpanded] = useState(false);
  const [entries, setEntries] = useState<readonly ClientCacheSummaryRow[]>([]);
  const [policy, setPolicy] = useState(defaultCachePolicy);
  const [busy, setBusy] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const run = async (action?: "images" | "pages" | "all" | CachePolicy) => {
    if (busy) return;
    setBusy(true);
    try {
      const [summary, config] = await accessCache(action);
      setEntries(summary);
      setPolicy(config);
      setLoaded(true);
    } catch {
      Alert.alert(gt("Could not access the local cache"));
    }
    setBusy(false);
  };
  const stat = (kind?: ClientCacheKind) =>
    entries.filter((row) => !kind || row.kind === kind).reduce((n, row) => n + row.payloadBytes, 0);
  const row = (id: string, label: string, value?: string, onPress?: () => void) => ({
    id,
    icon: undefined,
    label,
    value,
    disabled: busy || !loaded,
    onPress,
  });
  const action = (label: string, command: "images" | "pages" | "all" | CachePolicy) => () =>
    Alert.alert(
      typeof command === "object"
        ? label +
            " · " +
            (command.days !== policy.days
              ? gt("{count} days", { count: command.days })
              : command.limitMiB + " MB")
        : label,
      gt(
        "Removed content will need to download again. Drafts, unsent messages and pairing are kept.",
      ),
      [
        { text: gt("Cancel"), style: "cancel" },
        { text: gt("Continue"), style: "destructive", onPress: () => void run(command) },
      ],
    );
  const limit = gt("Conversation cache limit");
  const days = gt("Keep conversations for");
  const pages = gt("Clear older pages and reading positions");
  const images = gt("Clear image cache");
  const all = gt("Clear all local caches");
  const stats = cacheStats;
  return {
    id: "local-cache",
    label: gt("Storage and cache"),
    icon: "internaldrive" as const,
    value: busy ? "…" : loaded ? size(stat()) : undefined,
    expanded,
    onPress: () => {
      if (!expanded) void run();
      setExpanded(!expanded);
    },
    children: [
      row("snapshots", gt("Recent messages"), size(stat("thread"))),
      row("pages", gt("History and tool pages"), size(stat("history"))),
      row("other", gt("Other database caches"), size(stat() - stat("thread") - stat("history"))),
      row(
        "limit",
        limit,
        policy.limitMiB + " MB",
        action(limit, { ...policy, limitMiB: next([256, 512, 1024, 2048, 4096], policy.limitMiB) }),
      ),
      row(
        "retention",
        days,
        gt("{count} days", { count: policy.days }),
        action(days, { ...policy, days: next([30, 90, 180, 365], policy.days) }),
      ),
      row(
        "preload",
        gt("Preload recent local chats"),
        policy.preload ? gt("On") : gt("Off"),
        () => void run({ ...policy, preload: !policy.preload }),
      ),
      row(
        "hits",
        gt("Cache hits / reads · last read"),
        stats.hits + " / " + (stats.hits + stats.misses) + " · " + stats.readMs + " ms",
        () => void run(),
      ),
      row(
        "stages",
        gt("Decode · initial layout · settled"),
        [stats.decodeMs, stats.renderMs, stats.firstPaintMs].join(" / ") +
          " ms" +
          (stats.decodedHit ? " ✓" : ""),
      ),
      row(
        "paint",
        gt("List ready · content read locally"),
        stats.firstPaintMs + " ms · " + size(stats.savedBytes),
      ),
      row(
        "writes",
        gt("Last local save · write errors"),
        (stats.lastWrite ? new Date(stats.lastWrite).toLocaleTimeString() : "—") +
          " · " +
          stats.failures,
      ),
      row("clear-images", images, undefined, action(images, "images")),
      row("clear-history", pages, undefined, action(pages, "pages")),
      row("clear-all", all, undefined, action(all, "all")),
    ],
  };
}
