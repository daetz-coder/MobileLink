import { createHmac, timingSafeEqual } from "node:crypto";
import { constants } from "node:fs";
import { open, realpath, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import {
  attachmentReference, desktopImage, desktopToolOutput, itemFingerprint, previewMime, toolImages, uuid,
} from "./thread-media.mjs";

const ttl = 60 * 60_000;
const maxImageBytes = 20 * 1024 * 1024;
const inside = (root, target) => {
  const path = relative(root, target);
  return !isAbsolute(path) && path !== ".." && !path.startsWith(".." + sep);
};
const validPath = (path) => typeof path === "string" && path.length > 0 &&
  path.length <= 4096 && !/[\0\r\n]/.test(path);

function resolvePath(path, workspace) {
  return path.startsWith("~/") ? resolve(homedir(), path.slice(2)) : resolve(workspace, path);
}

function referencesMedia(item, path, workspace) {
  if (item.type === "imageView") {
    return validPath(item.path) && resolvePath(item.path, workspace) === path;
  }
  if (item.type !== "agentMessage" || typeof item.text !== "string") return false;
  for (const match of item.text.matchAll(/\]\((<[^>\r\n]+>|[^\s()]+)(?:[ \t]+["'][^\r\n]*?["'])?\)/g)) {
    const destination = match[1].replace(/^<|>$/g, "");
    try {
      const target = /^file:/i.test(destination) ? fileURLToPath(destination) :
        decodeURIComponent(destination.split(/[?#]/, 1)[0]);
      if (validPath(target) && resolvePath(target, workspace) === path) return true;
    } catch {}
  }
  return false;
}

function revision(file) {
  return [file.dev, file.ino, file.size, file.mtimeMs, file.ctimeMs].join(":");
}

async function fileAsset(path, roots, name = basename(path), mimeType = previewMime(path)) {
  if (!mimeType) return null;
  const [target, ...canonicalRoots] = await Promise.all([
    realpath(path), ...roots.map((root) => realpath(root).catch(() => null)),
  ]);
  if (!canonicalRoots.some((root) => root !== null && inside(root, target))) return null;
  const file = await stat(target);
  return file.isFile() ? { name, mimeType, target, revision: revision(file) } : null;
}

function imageBytes(image) {
  if (!image?.data || typeof image.data !== "string" || image.data.length > 28_000_000) return null;
  const bytes = Buffer.from(image.data, "base64");
  return bytes.length > 0 && bytes.length <= maxImageBytes ? bytes : null;
}

function rangeFor(header, size) {
  if (!header) return null;
  const parts = /^bytes=(\d*)-(\d*)$/i.exec(header);
  if (!parts || (!parts[1] && !parts[2]) || size === 0) return false;
  const start = parts[1] ? Number(parts[1]) : Math.max(0, size - Number(parts[2]));
  const end = parts[1] && parts[2] ? Math.min(Number(parts[2]), size - 1) : size - 1;
  return start <= end ? { start, end } : false;
}

async function sendAsset(c, asset, download = false) {
  if (!asset) return c.notFound();
  const filename = encodeURIComponent(asset.name || "file").replace(/[!'()*]/g,
    (char) => "%" + char.charCodeAt(0).toString(16));
  const headers = {
    "Cache-Control": "private, no-store",
    "Content-Security-Policy": "default-src 'none'; sandbox",
    "X-Content-Type-Options": "nosniff",
    "Content-Type": asset.mimeType,
    "Content-Disposition": (download ? "attachment" : "inline") + "; filename*=UTF-8''" + filename,
  };
  if (asset.bytes) return new Response(c.req.method === "HEAD" ? null : asset.bytes, {
    headers: { ...headers, "Content-Length": String(asset.bytes.length) },
  });

  const file = await open(asset.target, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  let streaming = false;
  try {
    const info = await file.stat();
    // Check the path and the opened descriptor, including ancestor symlink swaps.
    if (await realpath(asset.target) !== asset.target ||
        !info.isFile() || revision(info) !== asset.revision) return c.notFound();
    const range = rangeFor(c.req.header("Range"), info.size);
    headers["Accept-Ranges"] = "bytes";
    if (range === false) return new Response(null, {
      status: 416, headers: { ...headers, "Content-Range": `bytes */${info.size}` },
    });
    headers["Content-Length"] = String(range ? range.end - range.start + 1 : info.size);
    if (range) headers["Content-Range"] = `bytes ${range.start}-${range.end}/${info.size}`;
    const body = c.req.method === "HEAD" || info.size === 0
      ? null : Readable.toWeb(file.createReadStream(range ?? {}));
    streaming = body !== null;
    return new Response(body, { status: range ? 206 : 200, headers });
  } finally {
    if (!streaming) await file.close();
  }
}

export function installSignedThreadAssets(app, key) {
  const sign = (body) => createHmac("sha256", key).update("mobilecodex-asset-v1:" + body).digest("base64url");
  const assetRoute = { resolve: null };
  app.on(["GET", "HEAD"], "/api/assets/:token/:name", async (c) => {
    try {
      const token = c.req.param("token");
      if (token.length > 8000) return c.notFound();
      const [body, signature, extra] = token.split(".");
      if (!body || !signature || extra !== undefined ||
          !/^[\w-]{43}$/.test(signature) ||
          !timingSafeEqual(Buffer.from(signature), Buffer.from(sign(body)))) return c.notFound();
      const { expiresAt, asset, resource, download } = JSON.parse(Buffer.from(body, "base64url").toString());
      if (expiresAt < Date.now()) return c.notFound();
      return await sendAsset(c, asset ?? await assetRoute.resolve?.(resource), download);
    } catch {
      return c.notFound();
    }
  });
  function signUrl(asset, fields) {
    if (!asset) return null;
    const expiresAt = Date.now() + ttl;
    const body = Buffer.from(JSON.stringify({ expiresAt, ...fields })).toString("base64url");
    const name = asset.name && ![".", ".."].includes(asset.name) ? asset.name : "file";
    const relativeUrl = `/api/assets/${body}.${sign(body)}/${encodeURIComponent(name)}`;
    if (relativeUrl.length > 4096) return null;
    return { relativeUrl, expiresAt, ...(asset.revision ? { fileRevision: asset.revision } : {}) };
  }
  return {
    set resolve(resolveAsset) { assetRoute.resolve = resolveAsset; },
    async createUrl(resource) {
      const asset = await assetRoute.resolve(resource);
      return signUrl(asset, {
        download: resource.disposition === "attachment",
        ...(asset?.bytes ? { resource } : { asset }),
      });
    },
    async createLocalDownload(path, root, name, mimeType) {
      const asset = await fileAsset(path, [root], name, mimeType);
      return signUrl(asset, { download: true, asset });
    },
  };
}

export function installThreadAssetResolver(app, { openDesktop, workspaceForThread, bridgeDetail, signedAssets, uploads }) {
  const codexHome = process.env.CODEX_HOME || join(homedir(), ".codex");
  async function findItem(client, threadId, turnId, matches) {
    let cursor = null;
    if (turnId) {
      try {
        do {
          const page = await client.call("thread/items/list", { threadId, turnId, cursor, limit: 32 });
          const item = page.data.map((row) => row.item).find(matches);
          if (item) return item;
          if (page.nextCursor === cursor) return null;
          cursor = page.nextCursor;
        } while (cursor);
        return null;
      } catch (error) {
        if (!/not supported|method not found|unknown method/i.test(error.message)) throw error;
      }
    }
    do {
      const page = await client.call("thread/turns/list", { threadId, cursor, limit: 4, itemsView: "full" })
        .catch(async (error) => {
          if (cursor || !/not supported|method not found|unknown method/i.test(error.message)) throw error;
          const { thread } = await client.call("thread/read", { threadId, includeTurns: true });
          return { data: thread.turns };
        });
      for (const turn of page.data) {
        if (turnId && turn.id !== turnId) continue;
        const item = turn.items.find(matches);
        if (item || turnId) return item ?? null;
      }
      if (page.nextCursor === cursor) return null;
      cursor = page.nextCursor;
    } while (cursor);
    return null;
  }

  async function itemAsset(threadId, turnId, matches, index, isTool) {
    const client = openDesktop();
    try {
      const item = await findItem(client, threadId, turnId, matches);
      if (!item) return null;
      if (isTool) {
        const image = toolImages(desktopToolOutput(item, false))[index];
        const bytes = imageBytes(image);
        return bytes ? { bytes, mimeType: image.mimeType, name: `image-${index + 1}.${image.mimeType.slice(6)}` } : null;
      }
      const image = desktopImage(item, index);
      if (!image) return null;
      if (validPath(image.path)) {
        const { thread } = await client.call("thread/read", { threadId, includeTurns: false });
        const roots = item.type === "imageGeneration" ? [join(codexHome, "generated_images", threadId)] :
          [join(codexHome, "attachments"), tmpdir(), "/tmp", ...(uploads ? [uploads.root] : [])];
        if (thread.cwd && isAbsolute(thread.cwd)) roots.push(thread.cwd);
        const file = await fileAsset(resolve(thread.cwd || "/", image.path), roots, image.name, image.mimeType)
          .catch(() => null);
        if (file) return file;
      }
      const bytes = imageBytes(image.inline);
      return bytes ? { bytes, name: image.name, mimeType: image.inline.mimeType } : null;
    } finally {
      client.close();
    }
  }

  async function resolveAsset(resource) {
    if (resource?._tag === "attachment" && typeof resource.attachmentId === "string") {
      const uploaded = await uploads?.resolve(resource.attachmentId);
      if (uploaded) return uploaded;
      const ref = attachmentReference.exec(resource.attachmentId);
      if (!ref || !uuid.test(ref[1]) || !uuid.test(ref[2])) return null;
      return itemAsset(ref[1], ref[2], (item) => itemFingerprint(item.id) === ref[3], Number(ref[4]), false);
    }
    if (resource?._tag === "tool-output-image") {
      const { threadId, itemId, index } = resource;
      if (!Number.isInteger(index) || index < 0 || index >= 8 || typeof itemId !== "string") return null;
      if (uuid.test(threadId)) return itemAsset(threadId, null, (item) => item.id === itemId, index, true);
      const item = await bridgeDetail(threadId, itemId);
      const image = item?.type === "dynamic_tool" && toolImages(item.output)[index];
      const bytes = imageBytes(image);
      return bytes ? { bytes, mimeType: image.mimeType, name: `image-${index + 1}.${image.mimeType.slice(6)}` } : null;
    }
    if (resource?._tag !== "workspace-file" && resource?._tag !== "media-file") return null;
    const { path, threadId } = resource;
    if (!validPath(path) || !previewMime(path) || typeof threadId !== "string") return null;
    const workspace = await workspaceForThread(threadId);
    if (!workspace || !isAbsolute(workspace)) return null;
    const requested = resolvePath(path, workspace);
    const roots = [workspace];
    if (uuid.test(threadId)) roots.push(join(codexHome, "generated_images", threadId));
    const local = await fileAsset(requested, roots).catch(() => null);
    if (local || !uuid.test(threadId)) return local;
    const preview = await fileAsset(requested, [join(codexHome, "visualizations"), tmpdir(), "/tmp"])
      .catch(() => null);
    if (!preview) return null;
    // Desktop can put previews in temporary folders or its visualization library. The path
    // must appear in the selected conversation before it can be opened over the connection.
    const client = openDesktop();
    try {
      const item = await findItem(client, threadId, null, (item) => referencesMedia(item, requested, workspace));
      return item ? preview : null;
    } finally {
      client.close();
    }
  }

  signedAssets.resolve = resolveAsset;
  app.get("/api/mobilecodex/thread-media/:threadId", async (c) => {
    try {
      const threadId = c.req.param("threadId");
      const { path, turnId, itemId, index } = c.req.query();
      const asset = path
        ? await resolveAsset({ _tag: "media-file", threadId, path })
        : uuid.test(threadId) && uuid.test(turnId) && itemId && /^\d{1,3}$/.test(index)
          ? await itemAsset(threadId, turnId, (item) => item.id === itemId, Number(index), false)
          : null;
      return await sendAsset(c, asset);
    } catch {
      return c.notFound();
    }
  });
}
