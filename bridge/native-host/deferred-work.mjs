import { createHash } from "node:crypto";

const workTypes = new Set(["command_execution", "dynamic_tool", "file_change", "reasoning"]);
const foldable = (item) => workTypes.has(item.type) && !item.viewedImagePath &&
  !(Array.isArray(item.output) && item.output.some((block) => block?.type === "image"));
export const workCursorPrefix = "mlw1.";
const encode = (fields) => workCursorPrefix + Buffer.from(JSON.stringify(fields)).toString("base64url");
const digest = (rows) => createHash("sha256").update(JSON.stringify(rows.map(
  ({ item }) => [item.runId, item.id, item.updatedAt],
))).digest("base64url");

// Keep the command and tool name useful in the work list. The existing getTurnItem
// RPC supplies the original input and output on expansion, including for live runs.
function preview(item) {
  if (item.type === "file_change" && (item.diffStr || item.oldStr || item.newStr)) {
    const { diffStr, oldStr, newStr, ...summary } = item;
    return { ...summary, outputOmitted: true };
  }
  if (item.type === "reasoning" && item.text.length > 96 && !item.streaming)
    return { ...item, text: item.text.slice(0, 96) + "…", outputOmitted: true };
  if (item.type === "command_execution") {
    const { output, input, ...rest } = item;
    return { ...rest, input: input.length > 180 ? input.slice(0, 180) + "…" : input, outputOmitted: true };
  }
  if (item.type === "dynamic_tool") {
    const { output, input, ...rest } = item;
    const smallInput = JSON.stringify(input).length <= 256;
    const images = Array.isArray(output) && output.length > 0 && output.every((block) => block?.type === "image");
    if (images && smallInput && JSON.stringify(output).length <= 1024) return item;
    return { ...rest, input: smallInput ? input : { truncated: true, summary: "…" }, outputOmitted: true };
  }
  return item;
}

// Work cursors are reproducible after a bridge restart. Never store the full
// projection in a server cache or reuse an ordinal against a different page.
export function deferWork(snapshot, cursor) {
  const p = snapshot.projection;
  const rows = p.visibleTurnItems;
  const visible = [];
  const completed = new Set(p.runs.filter((run) => run.status === "completed").map((run) => run.id));
  for (let i = 0; i < rows.length;) {
    const row = rows[i++];
    let item = preview(row.item);
    if (completed.has(item.runId) && foldable(row.item)) {
      const start = i - 1;
      while (i < rows.length && rows[i].item.runId === item.runId && foldable(rows[i].item)) i++;
      const group = rows.slice(start, i);
      if (group.length > 1) {
        item = { ...item, deferredWork: {
          cursor: encode([cursor, item.ordinal, group.length, digest(group), 0]),
          itemCount: group.length, lastOrdinal: group.at(-1).item.ordinal,
        } };
      }
    }
    visible.push({ ...row, position: visible.length, item });
  }
  return { ...snapshot, projection: { ...p, visibleTurnItems: visible, turnItems: visible.map((row) => row.item) } };
}

export class InvalidWorkCursorError extends Error {
  constructor() { super("Invalid work cursor"); }
}

export async function workPage(detail, client, id, token, anchor) {
  if (!anchor || !token.startsWith(workCursorPrefix) || token.length > 8192) throw new InvalidWorkCursorError();
  const encoded = token.slice(workCursorPrefix.length);
  if (!/^[A-Za-z0-9_-]+$/.test(encoded)) throw new InvalidWorkCursorError();
  let fields;
  try {
    fields = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
  } catch {
    throw new InvalidWorkCursorError();
  }
  if (!Array.isArray(fields) || fields.length !== 5) throw new InvalidWorkCursorError();
  const [cursor, ordinal, count, hash, offset] = fields;
  if (!(cursor === null || typeof cursor === "string") ||
      typeof hash !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(hash) ||
      ![ordinal, count, offset].every(Number.isSafeInteger) || ordinal < 0 || offset < 0 || offset >= count)
    throw new InvalidWorkCursorError();
  const snapshot = await detail(client, id, { bounded: true, cursor, deferMedia: true });
  const rows = snapshot.projection.visibleTurnItems;
  const start = rows.findIndex((row) => row.sourceItemId === anchor);
  const group = rows.slice(start, start + count);
  if (start < 0 || group.length !== count || digest(group) !== hash) throw Error("Work history changed");
  const items = [];
  let bytes = 2;
  for (let i = offset; i < count && items.length < 64; i++) {
    const row = group[i];
    const entry = { ...row, position: ordinal + i, item: { ...preview(row.item), ordinal: ordinal + i } };
    const size = Buffer.byteLength(JSON.stringify(entry)) + (items.length ? 1 : 0);
    // An indivisible item may exceed the budget. Always advance by at least one.
    if (items.length && bytes + size > 96 * 1024) break;
    items.push(entry);
    bytes += size;
  }
  const next = offset + items.length;
  const nextCursor = next < count ? encode([cursor, ordinal, count, hash, next]) : null;
  return { items, snapshotSequence: snapshot.snapshotSequence, nextCursor, hasMoreHistory: nextCursor !== null };
}
