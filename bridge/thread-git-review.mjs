import { constants } from "node:fs";
import { execFile } from "node:child_process";
import { open, realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";

const maxFiles = 500;
const maxPatchBytes = 128 * 1024;
const gitOptions = ["--no-pager", "--no-optional-locks", "--literal-pathspecs", "-c", "core.fsmonitor=false"];
const diffOptions = ["--no-ext-diff", "--no-textconv", "--no-color", "--no-renames"];

function git(cwd, args, { maxBuffer = 1024 * 1024, allowedExit = [], truncate = false } = {}) {
  return new Promise((resolve, reject) => {
    execFile("git", [...gitOptions, ...args], { cwd, timeout: 8000, maxBuffer }, (error, output) => {
      if (!error || allowedExit.includes(error.code)) return resolve({ output, truncated: false });
      if (truncate && error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
        return resolve({ output, truncated: true });
      }
      reject(error);
    });
  });
}

function inside(root, path) {
  const name = relative(root, path);
  return name !== ".." && !name.startsWith(".." + sep) && !isAbsolute(name);
}

// VCS streams and explicit refreshes arrive in bursts, and every status read
// spawns up to eight git processes. Reuse the last result briefly and share
// in-flight reads for the same workspace.
const cacheTtlMs = { repository: 3000, branch: 1000, status: 500, files: 500, refs: 3000 };
const cacheLimit = 32;
const readCaches = new Map();

function cachedRead(name, key, load) {
  let cache = readCaches.get(name);
  if (!cache) {
    cache = new Map();
    readCaches.set(name, cache);
  }
  const now = Date.now();
  const hit = cache.get(key);
  if (hit && (hit.pending || now - hit.at < cacheTtlMs[name])) return hit.promise;

  const entry = { at: now, pending: true, promise: undefined };
  entry.promise = Promise.resolve()
    .then(load)
    .then((value) => {
      entry.at = Date.now();
      entry.pending = false;
      return value;
    })
    .catch((error) => {
      if (cache.get(key) === entry) cache.delete(key);
      throw error;
    });
  cache.set(key, entry);
  if (cache.size > cacheLimit) {
    for (const oldest of cache.keys()) {
      if (oldest !== key) {
        cache.delete(oldest);
        break;
      }
    }
  }
  return entry.promise;
}

export function clearGitCaches() {
  readCaches.clear();
}

function statusPrefix(root, workspace) {
  if (!root || !inside(root, workspace)) return null;
  const name = relative(root, workspace);
  return name ? `${name.split(sep).join("/")}/` : "";
}

async function readStatus(workspace, root) {
  let prefix = statusPrefix(root, workspace);
  if (prefix === null) {
    const { output } = await git(workspace, ["rev-parse", "--show-prefix"]);
    prefix = output.replace(/\n$/, "");
  }
  const status = await git(workspace, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--", "."], {
    truncate: true,
  });
  const entries = status.output.split("\0");
  entries.pop();
  const files = [];
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index];
    const code = entry.slice(0, 2);
    const path = entry.slice(3);
    const movedFrom = /[RC]/.test(code) ? entries[++index] : null;
    if (!path.startsWith(prefix) || !inside(workspace, resolve(workspace, path.slice(prefix.length)))) continue;
    files.push({
      path: path.slice(prefix.length),
      previousPath: movedFrom?.startsWith(prefix) ? movedFrom.slice(prefix.length) : null,
      staged: code[0] !== " " && code !== "??",
      unstaged: code[1] !== " " && code !== "??",
      untracked: code === "??",
      code,
    });
  }
  return { files, truncated: status.truncated };
}

function repository(cwd) {
  return cachedRead("repository", cwd, () => readRepository(cwd));
}

async function readRepository(cwd) {
  try {
    const [top, headRef, remotes, defaultRef] = await Promise.all([
      git(cwd, ["rev-parse", "--show-toplevel"]),
      git(cwd, ["symbolic-ref", "--quiet", "HEAD"], { allowedExit: [1, 128] }),
      git(cwd, ["remote"]),
      git(cwd, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"], { allowedExit: [1, 128] }),
    ]);
    const rootLine = top.output.trimEnd();
    const headLine = headRef.output.trimEnd();
    const refName = headLine.startsWith("refs/heads/") ? headLine.slice("refs/heads/".length) : null;
    return { refName, root: rootLine,
      hasPrimaryRemote: remotes.output.length > 0, defaultRef: defaultRef.output.trimEnd().replace(/^origin\//, "") };
  } catch (error) {
    if (!error.message.includes("not a git repository")) throw error;
    return null;
  }
}

export async function readGitBranch(cwd) {
  return cachedRead("branch", cwd, async () => {
    const repo = await repository(cwd);
    return { refName: repo?.refName ?? null, isRepo: repo !== null };
  });
}

export async function readGitRefs(cwd, input) {
  const repo = await repository(cwd);
  if (!repo) return { refs: [], isRepo: false, hasPrimaryRemote: false, nextCursor: null, totalCount: 0 };
  const query = typeof input.query === "string" ? input.query.toLowerCase() : "";
  const offset = Number.isSafeInteger(input.cursor) ? Math.max(0, input.cursor) : 0;
  const limit = Number.isSafeInteger(input.limit) ? Math.max(1, Math.min(input.limit, 200)) : 60;
  const output = await cachedRead("refs", cwd, async () => {
    const res = await git(cwd, ["for-each-ref", "--format=%(refname)%00%(upstream)%00%(HEAD)%00%(worktreepath)",
      "refs/heads", "refs/remotes"]);
    return res.output;
  });
  const refs = output.split("\n").filter(Boolean).flatMap((row) => {
    const [fullName, upstream, head, worktree] = row.split("\0");
    const isRemote = fullName.startsWith("refs/remotes/");
    if ((isRemote && (fullName.endsWith("/HEAD") || input.refKind === "local")) ||
        (!isRemote && input.refKind === "remote")) return [];
    const name = fullName.replace(/^refs\/(?:heads|remotes)\//, "");
    if (!name.toLowerCase().includes(query)) return [];
    return [{ name, isRemote, current: head === "*", isDefault: name === repo.defaultRef,
      worktreePath: worktree || null, ...(upstream ? { upstreamRef: upstream } : {}),
      ...(isRemote ? { remoteName: name.split("/")[0] } : {}) }];
  });
  return { refs: refs.slice(offset, offset + limit), isRepo: true, hasPrimaryRemote: repo.hasPrimaryRemote,
    isAtRepositoryRoot: cwd === repo.root, totalCount: refs.length,
    nextCursor: offset + limit < refs.length ? offset + limit : null };
}

export async function readGitStatus(cwd) {
  return cachedRead("status", cwd, () => readGitStatusNow(cwd));
}

// Bound extra I/O on repositories with generated trees. Never read links or pipes.
async function newFileLines(cwd, path) {
  const file = await open(resolve(cwd, path), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || !info.size || info.size > 256 * 1024) return 0;
    const buffer = Buffer.alloc(info.size);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    if (!bytesRead || buffer.subarray(0, bytesRead).includes(0)) return 0;
    let lines = buffer[bytesRead - 1] === 10 ? 0 : 1;
    for (let i = 0; i < bytesRead; i++) if (buffer[i] === 10) lines++;
    return lines;
  } finally { await file.close(); }
}

async function readGitStatusNow(cwd) {
  const repo = await repository(cwd);
  const remote = { hasUpstream: false, aheadCount: 0, behindCount: 0, pr: null };
  const workingTree = { files: [], insertions: 0, deletions: 0 };
  if (!repo) return { local: { isRepo: false, refName: null, hasPrimaryRemote: false,
    isDefaultRef: false, hasWorkingTreeChanges: false, workingTree }, remote };

  const [status, staged, unstaged, upstream] = await Promise.all([
    cachedRead("files", cwd, () => readStatus(cwd, repo.root)),
    git(cwd, ["diff", "--cached", ...diffOptions, "--relative", "--numstat", "-z", "--", "."], { truncate: true }),
    git(cwd, ["diff", ...diffOptions, "--relative", "--numstat", "-z", "--", "."], { truncate: true }),
    git(cwd, ["rev-list", "--left-right", "--count", "HEAD...@{upstream}"], { allowedExit: [128] }),
  ]);
  const counts = new Map();
  for (const { output } of [staged, unstaged]) {
    for (const row of output.split("\0").slice(0, -1)) {
      const match = /^(\d+|-)\t(\d+|-)\t([\s\S]+)$/.exec(row);
      if (!match) continue;
      const [, adds, deletes, path] = match;
      const totals = counts.get(path) ?? { insertions: 0, deletions: 0 };
      totals.insertions += Number(adds) || 0;
      totals.deletions += Number(deletes) || 0;
      counts.set(path, totals);
    }
  }
  const untracked = status.files.slice(0, maxFiles).filter(file => file.untracked).slice(0, 64);
  for (let i = 0; i < untracked.length; i += 8) {
    await Promise.all(untracked.slice(i, i + 8).map(async ({ path }) => {
      const insertions = await newFileLines(cwd, path).catch(() => 0);
      counts.set(path, { insertions, deletions: 0 });
    }));
  }
  for (const { path, previousPath } of status.files.slice(0, maxFiles)) {
    const current = counts.get(path);
    const previous = counts.get(previousPath);
    const insertions = (current?.insertions ?? 0) + (previous?.insertions ?? 0);
    const deletions = (current?.deletions ?? 0) + (previous?.deletions ?? 0);
    workingTree.files.push({ path, insertions, deletions });
    workingTree.insertions += insertions;
    workingTree.deletions += deletions;
  }
  const upstreamCounts = /^(\d+)\s+(\d+)/.exec(upstream.output);
  if (upstreamCounts) {
    remote.hasUpstream = true;
    remote.aheadCount = Number(upstreamCounts[1]);
    remote.behindCount = Number(upstreamCounts[2]);
  }
  return { local: { isRepo: true, refName: repo.refName, hasPrimaryRemote: repo.hasPrimaryRemote,
    isDefaultRef: !!repo.defaultRef && repo.refName === repo.defaultRef,
    hasWorkingTreeChanges: status.files.length > 0, workingTree: { ...workingTree, rootPath: cwd } }, remote };
}

// The authenticated conversation determines the working directory for every Git command.
export function installThreadGitReview(app, workspaceForThread) {
  app.get("/api/mobilecodex/thread-git/:threadId", async (c) => {
    const file = c.req.query("path");
    try {
      const workspacePath = await workspaceForThread(c.req.param("threadId"));
      if (typeof workspacePath !== "string" || !isAbsolute(workspacePath)) {
        return c.json({ error: "workspaceUnavailable" }, 404);
      }
      const workspace = await realpath(workspacePath);
      const contents = await cachedRead("files", workspace, () => readStatus(workspace));
      if (file === undefined) {
        const { output } = await git(workspace, ["symbolic-ref", "--quiet", "--short", "HEAD"], { allowedExit: [1] });
        const branch = output.trimEnd();
        const revision = branch ? null : (await git(workspace, ["rev-parse", "--short", "HEAD"])).output.trimEnd();
        return c.json({
          branch: branch || null,
          revision,
          files: contents.files.slice(0, maxFiles),
          truncated: contents.truncated || contents.files.length > maxFiles,
        });
      }
      const entry = contents.files.find(({ path }) => path === file);
      if (!entry) return c.json({ error: "changeUnavailable" }, 404);
      const patchOptions = { maxBuffer: maxPatchBytes, truncate: true };
      const paths = entry.previousPath ? [entry.previousPath, entry.path] : [entry.path];
      const blocks = [];
      if (entry.staged) {
        blocks.push({ kind: "staged", ...await git(workspace, ["diff", "--cached", ...diffOptions, "--", ...paths], patchOptions) });
      }
      if (entry.unstaged) {
        blocks.push({ kind: "unstaged", ...await git(workspace, ["diff", ...diffOptions, "--", ...paths], patchOptions) });
      }
      if (entry.untracked) {
        blocks.push({
          kind: "untracked",
          ...await git(workspace, ["diff", "--no-index", ...diffOptions, "--", "/dev/null", `./${entry.path}`], {
            ...patchOptions, allowedExit: [1],
          }),
        });
      }
      return c.json({ blocks });
    } catch (error) {
      if (typeof error.message === "string" && error.message.includes("not a git repository")) {
        return c.json({ error: "noRepository" }, 404);
      }
      return c.json({ error: "gitUnavailable" }, 503);
    }
  });
}
