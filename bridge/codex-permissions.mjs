import { DatabaseSync } from "node:sqlite";
import { homedir } from "node:os";
import { join } from "node:path";

const profiles = new Map([
  ["approval-required", ":read-only"],
  ["auto-accept-edits", ":workspace"],
  ["auto", ":workspace"],
  ["full-access", ":danger-full-access"],
]);

export function codexPermissions(mode) {
  const permissions = profiles.get(mode);
  if (!permissions) throw Error("That Codex runtime mode is unavailable.");
  return {
    permissions,
    approvalPolicy: mode === "full-access" ? "never" : "on-request",
    approvalsReviewer: mode === "auto" ? "auto_review" : "user",
  };
}

export function codexMode(settings) {
  const sandbox = settings?.sandboxPolicy ?? settings?.sandbox;
  if (!sandbox) return undefined;
  if (sandbox.type === "dangerFullAccess" || sandbox.type === "disabled") return "full-access";
  if (sandbox.type === "workspaceWrite" || (sandbox.type === "managed" &&
      sandbox.file_system?.entries?.some(entry => entry.access === "write"))) {
    return ["auto_review", "guardian_subagent"].includes(settings.approvalsReviewer)
      ? "auto" : "auto-accept-edits";
  }
  return "approval-required";
}

// thread/list and thread/read omit policies. Read only the requested rows, without
// resuming every historical conversation. Live settings also carry the reviewer.
const live = new Map();
export function observeCodexPermissions(id, settings) {
  const mode = codexMode(settings);
  if (!id || !mode) return;
  live.delete(id);
  live.set(id, mode);
  if (live.size > 2048) live.delete(live.keys().next().value);
}

export function applyCodexPermissions(threads, home = process.env.CODEX_HOME || join(homedir(), ".codex")) {
  if (!threads?.length) return;
  const stored = new Map();
  let db;
  try {
    db = new DatabaseSync(join(home, "state_5.sqlite"), { readOnly: true });
    const placeholders = threads.map(() => "?").join(",");
    const rows = db.prepare("SELECT id, sandbox_policy FROM threads WHERE id IN (" + placeholders + ")")
      .all(...threads.map(thread => thread.id));
    for (const row of rows) {
      stored.set(row.id, codexMode({ sandbox: JSON.parse(row.sandbox_policy) }));
    }
  } catch {
    // Older or remote daemons may have no local index.
  } finally {
    db?.close();
  }
  for (const thread of threads) {
    if (thread.status?.type === "notLoaded") live.delete(thread.id);
    const mode = codexMode(thread) ?? live.get(thread.id) ?? stored.get(thread.id);
    if (mode) thread.runtimeMode = mode;
    else if (!thread.runtimeMode) thread.runtimeModeInherited = true;
  }
}
