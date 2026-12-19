import { execFile } from "node:child_process";
import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, readdir, readFile, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const attachmentId = /^ml-upload-[a-f0-9-]{36}$/;
const mimePattern = /^[a-z0-9][a-z0-9.+-]*\/[a-z0-9][a-z0-9.+-]*$/i;
const imageTypes = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
const downscalableImageTypes = new Set(["image/png", "image/jpeg", "image/webp"]);
const imageMaxEdge = 1536;
const imageLimit = 10 * 1024 * 1024;
const fileLimit = 50 * 1024 * 1024;

export function installThreadUploads(app, state, key) {
  const root = join(state, "attachments");
  const writes = new Set();
  const sign = (body) => createHmac("sha256", key).update("mobilelink-upload:" + body).digest("base64url");
  const folder = (id) => join(root, id);
  const payloadPath = ({ id, name }) => {
    const extension = extname(name);
    return join(folder(id), "content" + (/^\.[a-z0-9]{1,12}$/i.test(extension) ? extension : ""));
  };

  // Every request in a thread re-sends its images, so oversized originals are
  // downscaled once per upload before Codex reads them.
  async function downscaledImage(asset) {
    if (!downscalableImageTypes.has(asset.mimeType)) return asset.target;
    const extension = extname(asset.target);
    const output = join(folder(asset.id), `downscaled-${imageMaxEdge}${extension}`);
    try {
      const { stdout } = await execFileAsync(
        "sips", ["-g", "pixelWidth", "-g", "pixelHeight", asset.target], { timeout: 10_000 },
      );
      const width = Number(/pixelWidth:\s*(\d+)/.exec(stdout)?.[1]);
      const height = Number(/pixelHeight:\s*(\d+)/.exec(stdout)?.[1]);
      if (!Number.isFinite(width) || !Number.isFinite(height) || Math.max(width, height) <= imageMaxEdge)
        return asset.target;
      const [sourceInfo, cached] = await Promise.all([
        stat(asset.target), stat(output).catch(() => null),
      ]);
      if (cached?.isFile() && cached.size > 0 && cached.mtimeMs >= sourceInfo.mtimeMs) return output;
      const temporary = join(folder(asset.id), `downscale-${randomUUID()}${extension}`);
      try {
        await execFileAsync(
          "sips", ["-Z", String(imageMaxEdge), "-s", "formatOptions", "82", asset.target, "--out", temporary],
          { timeout: 20_000 },
        );
        const rendered = await stat(temporary);
        if (!rendered.isFile() || rendered.size === 0) throw Error("Downscaled image is empty");
        await rename(temporary, output);
      } catch (error) {
        await unlink(temporary).catch(() => {});
        throw error;
      }
      return output;
    } catch (error) {
      console.warn("[thread-uploads] could not downscale image:", error.message);
      return asset.target;
    }
  }

  function create(input) {
    const { name, mimeType, sizeBytes } = input ?? {};
    const type = input?.type === "file" ? "file" : "image";
    if (typeof name !== "string" || !name.trim() || /[\x00-\x1f\x7f]/.test(name) || name.length > 255 ||
        typeof mimeType !== "string" || mimeType.length > 100 || !mimePattern.test(mimeType) ||
        (type === "image" && !imageTypes.has(mimeType)) ||
        !Number.isSafeInteger(sizeBytes) || sizeBytes < 1 || sizeBytes > (type === "image" ? imageLimit : fileLimit)) {
      throw Error("Invalid attachment name, type or size.");
    }
    const id = "ml-upload-" + randomUUID();
    const expiresAt = Date.now() + 10 * 60_000;
    const fileName = basename(name.trim().replaceAll("\\", "/")).slice(0, 150);
    if (!fileName || fileName === "." || fileName === ".." || fileName === "metadata.json") {
      throw Error("Invalid attachment name.");
    }
    const body = Buffer.from(JSON.stringify({ id, name: fileName, mimeType, sizeBytes, type, expiresAt })).toString("base64url");
    return { attachmentId: id, expiresAt, relativeUrl: "/api/attachments/upload/" + body + "." + sign(body) };
  }

  async function resolve(id) {
    if (typeof id !== "string" || !attachmentId.test(id)) return null;
    try {
      const data = JSON.parse(await readFile(join(folder(id), "metadata.json"), "utf8"));
      const target = payloadPath(data);
      const info = await stat(target);
      return { ...data, target, revision: [info.dev, info.ino, info.size, info.mtimeMs, info.ctimeMs].join(":") };
    } catch {
      return null;
    }
  }

  async function remove(id) {
    if (typeof id !== "string" || !attachmentId.test(id) || writes.has(id)) return;
    writes.add(id);
    try {
      if (await stat(join(folder(id), ".sent")).then(() => true, () => false)) return;
      await rm(folder(id), { force: true, recursive: true });
    } finally {
      writes.delete(id);
    }
  }

  const abandonedTtl = 24 * 60 * 60_000;
  const sentTtl = 7 * 24 * 60 * 60_000;
  async function sweep() {
    let entries;
    try { entries = await readdir(root, { withFileTypes: true }); } catch { return; }
    const now = Date.now();
    for (const entry of entries) {
      if (!entry.isDirectory() || !attachmentId.test(entry.name) || writes.has(entry.name)) continue;
      const directory = folder(entry.name);
      try {
        const sentInfo = await stat(join(directory, ".sent")).catch(() => null);
        if (sentInfo) {
          if (now - sentInfo.mtimeMs > sentTtl) await rm(directory, { force: true, recursive: true });
          continue;
        }
        const info = await stat(directory);
        if (now - info.mtimeMs > abandonedTtl) await rm(directory, { force: true, recursive: true });
      } catch {}
    }
  }
  const sweepTimer = setInterval(() => { void sweep(); }, 60 * 60_000);
  sweepTimer.unref?.();
  void sweep();

  app.post("/api/attachments/upload/:token", async (c) => {
    const token = c.req.param("token");
    if (token.length > 2500) return c.notFound();
    const [body, signature, extra] = token.split(".");
    if (!body || !signature || extra !== undefined || !/^[\w-]{43}$/.test(signature) ||
        !timingSafeEqual(Buffer.from(signature), Buffer.from(sign(body)))) return c.notFound();
    let data;
    try { data = JSON.parse(Buffer.from(body, "base64url").toString()); } catch { return c.notFound(); }
    const { id, mimeType, sizeBytes, expiresAt } = data;
    if (expiresAt <= Date.now()) return c.notFound();
    const contentLength = c.req.header("content-length");
    const contentType = c.req.header("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
    if (contentType !== mimeType.toLowerCase() ||
        (contentLength !== undefined && Number(contentLength) !== sizeBytes) || !c.req.raw.body) {
      return c.body(null, 400);
    }
    if (writes.has(id)) return c.body(null, 409);
    writes.add(id);
    const destination = folder(id);
    let created = false;
    try {
      if (await resolve(id)) return c.body(null, 204);
      await mkdir(destination, { recursive: true, mode: 0o700 });
      const temporary = join(destination, ".uploading");
      let length = 0;
      await pipeline(Readable.fromWeb(c.req.raw.body), new Transform({
        transform(chunk, _encoding, callback) {
          length += chunk.length;
          callback(length <= sizeBytes ? null : Error("Attachment exceeds declared size."), chunk);
        },
      }), createWriteStream(temporary, { flags: "w", mode: 0o600 }));
      if (length !== sizeBytes) throw Error("Attachment size does not match.");
      await rename(temporary, payloadPath(data));
      await writeFile(join(destination, "metadata.json"), JSON.stringify(data), { mode: 0o600 });
      created = true;
      return c.body(null, 204);
    } catch {
      return c.body(null, 400);
    } finally {
      if (!created && !await resolve(id)) await rm(destination, { force: true, recursive: true }).catch(() => {});
      writes.delete(id);
    }
  });

  return {
    root,
    create,
    resolve,
    remove,
    sweep,
    close() { clearInterval(sweepTimer); },
    async inputs(attachments) {
      const files = [];
      const images = [];
      if (!Array.isArray(attachments)) return { files, images };
      let imageBytes = 0;
      const locked = new Set();
      const newMarkers = [];
      try {
        for (const attachment of attachments) {
          const id = attachment?.id;
          if (!locked.has(id)) {
            if (writes.has(id)) throw Error("The attachment is busy. Try again.");
            writes.add(id);
            locked.add(id);
          }
          const asset = await resolve(id);
          if (!asset || asset.type !== attachment.type || asset.mimeType !== attachment.mimeType ||
              asset.sizeBytes !== attachment.sizeBytes) throw Error("This attachment is no longer available. Attach it again.");
          if (asset.type === "file") {
            files.push({ name: asset.name, path: asset.target });
          } else {
            imageBytes += asset.sizeBytes;
            // Matches PROVIDER_SEND_TURN_MAX_TOTAL_IMAGE_BYTES in packages/contracts,
            // which is what the phone validates against before uploading.
            if (imageBytes > 80 * 1024 * 1024) throw Error("Images exceed the combined size limit.");
            images.push({ name: asset.name, path: await downscaledImage(asset), mimeType: asset.mimeType });
          }
        }
        for (const id of locked) {
          const marker = join(folder(id), ".sent");
          try {
            await writeFile(marker, "", { flag: "wx", mode: 0o600 });
            newMarkers.push(marker);
          } catch (error) {
            if (error.code !== "EEXIST") throw error;
          }
        }
      } catch (error) {
        await Promise.allSettled(newMarkers.map((marker) => unlink(marker)));
        throw error;
      } finally {
        for (const id of locked) writes.delete(id);
      }
      return { files, images };
    },
  };
}

export function withAttachmentPaths(text, files = []) {
  if (files.length === 0) return text;
  return [text, "Files attached from MobileLink:", ...files.map(({ name, path }) =>
    `${JSON.stringify(name)}: ${JSON.stringify(path)}`)].filter(Boolean).join("\n");
}

export function withMobileContext(text, records) {
  if (!Array.isArray(records) || records.length === 0) return text;
  const context = records.filter((record) => record && typeof record.kind === "string" &&
    record.kind !== "image" && record.kind !== "file");
  if (context.length === 0) return text;
  const prompt = [text, "Context supplied with this message:", JSON.stringify(context)].filter(Boolean).join("\n");
  if (prompt.length > 120_000) throw Error("The message and its context are too long. Remove some context and try again.");
  return prompt;
}
