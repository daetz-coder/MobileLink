const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { mkdtemp, mkdir, rm, writeFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { test } = require("node:test");
const { Hono } = require("hono");

test("shows staged, unstaged and new changes without escaping the thread's workspace", async (t) => {
  const { clearGitCaches, installThreadGitReview, readGitBranch, readGitRefs, readGitStatus } = await import("../bridge/thread-git-review.mjs");
  const root = await mkdtemp(join(tmpdir(), "mobilelink-review-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, "workspace");
  await mkdir(workspace);
  const git = (...args) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8", stdio: "pipe" });
  git("init", "-b", "main");
  await writeFile(join(root, "outside.txt"), "outside\n");
  await writeFile(join(workspace, "示例.txt"), "original\n");
  git("add", ".");
  git("-c", "user.name=MobileLink", "-c", "user.email=test@example.invalid", "commit", "-m", "Initial");
  await writeFile(join(workspace, "示例.txt"), "staged\n");
  git("add", ".");
  await writeFile(join(workspace, "示例.txt"), "working\n");
  await writeFile(join(workspace, "-"), "new file\n");
  await writeFile(join(root, "outside.txt"), "private change\n");
  const before = git("status", "--porcelain");
  const app = new Hono();
  app.use("/api/*", (c, next) => c.req.header("authorization") === "Bearer owner" ? next() : c.body(null, 401));
  installThreadGitReview(app, () => workspace);
  const get = (path, auth = true) => app.request(
    "/api/mobilecodex/thread-git/chat" + (path === undefined ? "" : "?" + new URLSearchParams({ path })),
    { headers: auth ? { authorization: "Bearer owner" } : {} },
  );

  const overview = await (await get()).json();
  assert.equal(overview.branch, "main");
  assert.deepEqual(overview.files.map(({path, code}) => [path, code]), [["示例.txt", "MM"], ["-", "??"]]);
  const { blocks } = await (await get("示例.txt")).json();
  assert.deepEqual(blocks.map(({kind}) => kind), ["staged", "unstaged"]);
  assert.match(blocks[0].output, /\+staged/);
  assert.match(blocks[1].output, /\+working/);
  const added = await (await get("-")).json();
  assert.equal(added.blocks[0].kind, "untracked");
  assert.match(added.blocks[0].output, /\+new file/);
  assert.equal((await get("../outside.txt")).status, 404);
  assert.equal((await get(undefined, false)).status, 401);
  const [first, concurrent] = await Promise.all([readGitStatus(workspace), readGitStatus(workspace)]);
  assert.equal(concurrent, first);
  const { local } = first;
  assert.equal(local.refName, "main");
  assert.deepEqual(local.workingTree.files.find(row => row.path === "示例.txt"), {
    path: "示例.txt", insertions: 2, deletions: 2,
  });
  const [branch, branchAgain] = await Promise.all([readGitBranch(workspace), readGitBranch(workspace)]);
  assert.equal(branchAgain, branch);
  assert.deepEqual(branch, { refName: "main", isRepo: true });
  await writeFile(join(workspace, "later.txt"), "later\n");
  clearGitCaches();
  const refreshed = await readGitStatus(workspace);
  assert.ok(refreshed.local.workingTree.files.some(({ path }) => path === "later.txt"));
  assert.notEqual(refreshed, first);
  const refs = await readGitRefs(workspace, { refKind: "local" });
  assert.deepEqual(refs.refs.map(({ name, current }) => [name, current]), [["main", true]]);
  await rm(join(workspace, "later.txt"));
  clearGitCaches();
  assert.equal(git("status", "--porcelain"), before);
});
