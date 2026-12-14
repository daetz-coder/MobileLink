import { createHash } from "node:crypto";
import { basename, extname } from "node:path";

export const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
export const attachmentReference = /^mc_([\da-f-]{36})_([\da-f-]{36})_([\da-f]{16})_(\d{1,3})$/i;
export const itemFingerprint = (id) => createHash("sha256").update(id).digest("hex").slice(0, 16);

const raster = {
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif",
  ".webp": "image/webp", ".avif": "image/avif", ".bmp": "image/bmp", ".heic": "image/heic",
  ".heif": "image/heif", ".tif": "image/tiff", ".tiff": "image/tiff",
};
const mimeTypes = {
  ...raster, ".svg": "image/svg+xml", ".ico": "image/x-icon", ".pdf": "application/pdf",
  ".mp4": "video/mp4", ".webm": "video/webm", ".mov": "video/quicktime", ".m4v": "video/mp4",
  ".mkv": "video/x-matroska", ".avi": "video/x-msvideo", ".ogv": "video/ogg",
  ".mp3": "audio/mpeg", ".ogg": "audio/ogg", ".oga": "audio/ogg", ".weba": "audio/webm",
  ".wav": "audio/wav", ".flac": "audio/flac",
  ".aac": "audio/aac", ".m4a": "audio/mp4", ".opus": "audio/ogg", ".aiff": "audio/aiff",
  ".csv": "text/csv", ".tsv": "text/tab-separated-values", ".doc": "application/msword",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xls": "application/vnd.ms-excel", ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".ppt": "application/vnd.ms-powerpoint", ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};
export const previewMime = (path) => mimeTypes[extname(path).toLowerCase()];

function inlineImage(source, fallbackMime) {
  if (typeof source !== "string" || !source) return null;
  const dataUrl = /^data:(image\/[\w.+-]+);base64,/i.exec(source);
  const mimeType = dataUrl ? dataUrl[1].toLowerCase() : fallbackMime;
  if (!Object.values(raster).includes(mimeType)) return null;
  const data = dataUrl ? source.slice(dataUrl[0].length) : source;
  if (data.length > 28_000_000 || !/^[A-Za-z0-9+/]/.test(data)) return null;
  return { mimeType, data };
}

function generatedImage(item) {
  return inlineImage(item.result, "image/png");
}

export function desktopImage(item, index) {
  if (item.type === "imageGeneration" && index === 0 && item.status === "completed") {
    const path = typeof item.savedPath === "string" ? item.savedPath : null;
    const image = generatedImage(item);
    const mimeType = path && raster[extname(path).toLowerCase()] || image?.mimeType;
    return mimeType ? { path, inline: image, mimeType, name: path ? basename(path) : "image.png" } : null;
  }
  if (item.type !== "userMessage" || !Array.isArray(item.content)) return null;
  const part = item.content[index];
  if (part?.type === "localImage" && typeof part.path === "string") {
    const mimeType = raster[extname(part.path).toLowerCase()];
    return mimeType ? { path: part.path, mimeType, name: basename(part.path) } : null;
  }
  const image = part?.type === "image" && inlineImage(part.url);
  return image ? { inline: image, mimeType: image.mimeType, name: "image." + image.mimeType.slice(6) } : null;
}

export function desktopImageAttachments(threadId, turnId, item) {
  if (!uuid.test(threadId) || !uuid.test(turnId)) return [];
  const indexes = item.type === "userMessage" ? (Array.isArray(item.content) ? item.content.keys() : []) : [0];
  const attachments = [];
  for (const index of indexes) {
    if (index > 999) break;
    const image = desktopImage(item, index);
    if (!image) continue;
    const bytes = image.inline
      ? Buffer.byteLength(image.inline.data, "base64")
      : 0;
    attachments.push({
      type: "image",
      id: `mc_${threadId}_${turnId}_${itemFingerprint(item.id)}_${index}`,
      name: Array.from(image.name.trim() || "image").slice(0, 120).join(""),
      mimeType: image.mimeType,
      sizeBytes: bytes <= 10 * 1024 * 1024 ? bytes : 0,
    });
  }
  return attachments;
}

const outputBlocks = (value) => Array.isArray(value) ? value
  : Array.isArray(value?.content) ? value.content : [value];

function toolImage(block) {
  if (block?.type !== "image" || (block.source && block.source.type !== "base64")) return null;
  const mimeType = block.source?.media_type ?? block.mimeType;
  if (typeof mimeType !== "string" ||
      !["image/png", "image/jpeg", "image/gif", "image/webp"].includes(mimeType.toLowerCase())) return null;
  return { mimeType: mimeType.toLowerCase(), data: block.source?.data ?? block.data };
}

export function toolImages(output) {
  const images = [];
  for (const block of outputBlocks(output)) {
    const image = toolImage(block);
    if (image) images.push(image);
    if (images.length === 8) break;
  }
  return images;
}

export function desktopToolOutput(item, metadataOnly = true) {
  let output;
  if (item.type === "mcpToolCall" || item.type === "dynamicToolCall") {
    const content = item.result?.content ?? (Array.isArray(item.contentItems) ? item.contentItems.map((block) =>
      block?.type === "inputImage" ? { type: "image", ...inlineImage(block.imageUrl) } :
        block?.type === "inputText" ? { type: "text", text: block.text } : block) : undefined);
    const structured = item.result?.structuredContent;
    output = structured != null && Object.keys(structured).length
      ? toolImages(content).length ? { content, structuredContent: structured } : structured
      : content ?? item.error ?? null;
  } else if (item.type === "claudeTool") {
    output = item.output;
  } else {
    return item;
  }
  if (!metadataOnly) return output;
  const omit = (block) => {
    const image = toolImage(block);
    return image ? { type: "image", mimeType: image.mimeType } : block;
  };
  if (Array.isArray(output)) return output.map(omit);
  if (Array.isArray(output?.content)) return { ...output, content: output.content.map(omit) };
  return omit(output);
}
