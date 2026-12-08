import { mergeShellCatalogs } from "../harness-conversations.mjs";
import { detailSnapshot, nextSequence, shellSnapshot } from "../t3-desktop.mjs";

// Desktop and bridge thread views shared by the HTTP routes and the RPC socket.
export function createThreadViews({ openDesktop, queue, pins, harness, claude, antigravity,
  bridgeFor, isBridgeThread, defaultModel }) {
  const desktopCatalogs = new Map();
  async function readDesktopShell(client, archived, options) {
    try {
      const snapshot = await shellSnapshot(client, archived, await defaultModel(client), queue, options);
      if (pins) for (const thread of snapshot.threads) pins.apply(thread);
      desktopCatalogs.set(Boolean(archived), snapshot);
      return snapshot;
    } catch (error) {
      if (!harness && !claude && !antigravity) throw error;
      return desktopCatalogs.get(Boolean(archived)) ?? {
        schemaVersion: 1, snapshotSequence: nextSequence(), threads: [], projects: [], archivedThreads: [],
      };
    }
  }
  async function withDesktop(c, fn) {
    const client = openDesktop();
    try {
      return c.json(await fn(client));
    } catch (e) {
      return c.json({ error: e.message }, 503);
    } finally {
      client.close();
    }
  }
  function compactSnapshot(snapshot, requested) {
    const p = snapshot.projection;
    // Bridge engines build every item locally, so clearing turnItems would leave the client
    // dependent on restoring them from visibleTurnItems. Send the plain snapshot instead.
    if (
      !requested ||
      isBridgeThread(p.thread?.id) ||
      !p.turnItems.length ||
      p.turnItems.length !== p.visibleTurnItems.length ||
      !p.visibleTurnItems.every(
        (row, i) => row.visibility === "local" && row.item === p.turnItems[i],
      )
    )
      return snapshot;
    return { ...snapshot, projection: { ...p, turnItems: [] }, turnItemsOmitLocalVisible: true };
  }
  async function shell(client, archived) {
    const snapshot = await readDesktopShell(client, archived);
    const [base, claudeSnapshot, antigravitySnapshot] = await Promise.all([
      // A Harness outage must not hide the desktop, Claude and Antigravity rows.
      harness ? harness.merge(snapshot, archived).catch(() => snapshot) : snapshot,
      claude?.catalog(archived).catch(() => undefined),
      antigravity?.catalog(archived).catch(() => undefined),
    ]);
    return mergeShellCatalogs(base, claudeSnapshot, antigravitySnapshot);
  }
  async function detail(client, id, options) {
    if (isBridgeThread(id)) {
      const bridge = bridgeFor(id);
      if (!bridge) throw Error("Chat bridge is unavailable");
      return bridge.detail(id, options);
    }
    const snapshot = await detailSnapshot(client, queue, id, await defaultModel(client), options);
    pins?.apply(snapshot.projection.thread);
    return snapshot;
  }
  return { readDesktopShell, withDesktop, compactSnapshot, shell, detail };
}
