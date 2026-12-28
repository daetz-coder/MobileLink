const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { EventEmitter, once } = require('node:events');
const { appendFile, mkdir, mkdtemp, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { PassThrough } = require('node:stream');
const { test } = require('node:test');

test('Claude Code history, queued edits, resume and archive survive the mobile bridge', async (t) => {
  const { loadClaudeConversations } = await import('../bridge/claude-conversations.mjs');
  const root = await mkdtemp(join(tmpdir(), 'mobilecodex-claude-test-'));
  t.after(() => rm(root, { recursive: true }));
  const home = join(root, 'config');
  const logDirectory = join(home, 'projects', 'project');
  await mkdir(logDirectory, { recursive: true });
  const sessionId = randomUUID();
  const threadId = 'claude:' + sessionId;
  const log = join(logDirectory, sessionId + '.jsonl');
  const row = (type, content, id = randomUUID(), fields = {}) => ({
    type, cwd: root, uuid: id, sessionId, timestamp: new Date().toISOString(),
    message: { role: type, content }, ...fields,
  });
  const replyAt = new Date(Date.now() - 2000).toISOString();
  const initial = [
    row('user', 'First question', undefined, { timestamp: new Date(Date.parse(replyAt) - 1000).toISOString() }),
    row('assistant', [{ type: 'tool_use', name: 'Read', id: 'tool-1', input: { file_path: 'README.md' } }]),
    row('user', [{ type: 'tool_result', tool_use_id: 'tool-1', content: 'Found it' }]),
    row('assistant', [{ type: 'tool_use', name: 'Agent', id: 'agent-1', input: { description: 'Review', prompt: 'Read the code' } }]),
    row('user', [{ type: 'tool_result', tool_use_id: 'agent-1', content: 'Agent launched' }], undefined,
      { toolUseResult: { status: 'async_launched', resolvedModel: 'sonnet' } }),
    row('user', '<task-notification><tool-use-id>agent-1</tool-use-id><status>completed</status><summary>Review complete</summary></task-notification>'),
    row('assistant', [{ type: 'text', text: 'First answer' }], undefined, { timestamp: replyAt, message: { content: 'First answer', stop_reason: 'end_turn' } }),
    row('user', 'Hidden subagent transcript', undefined, { isSidechain: true }),
    { type: 'custom-title', customTitle: 'Desktop chat', sessionId },
  ];
  await writeFile(log, initial.map(value => JSON.stringify(value)).join('\n') + '\n');
  const started = new EventEmitter();
  const launch = (_binary, args, options) => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stdin = new PassThrough();
    let input = '';
    child.stdin.on('data', chunk => {
      input += chunk;
      const lines = input.split('\n');
      input = lines.pop();
      for (const line of lines) {
        const message = JSON.parse(line);
        if (message.type === 'user') started.emit('run', { child, args, options, user: message });
        else if (message.type === 'control_request' && message.request.subtype === 'initialize') {
          child.stdout.write(JSON.stringify({ type: 'control_response', response: {
            subtype: 'success', request_id: message.request_id,
          } }) + '\n');
        }
        else started.emit('control', message);
      }
    });
    child.kill = () => {
      child.stdout.end();
      child.emit('close', null);
    };
    return child;
  };
  const bridge = await loadClaudeConversations(join(root, 'state'), {
    home, configuredBinary: process.execPath, launch,
  });
  const [shell] = (await bridge.catalog()).threads;
  assert.equal(shell.id, threadId);
  assert.equal(shell.title, 'Desktop chat');
  assert.equal(shell.providerInstanceId, 'claudeAgent');
  assert.equal(shell.runtimeMode, 'approval-required');
  assert.equal(shell.status, 'completed');
  assert.equal(shell.latestRunStartedAt, initial[0].timestamp);
  assert.equal(shell.latestRunCompletedAt, replyAt);
  assert.equal(shell.latestRunId, threadId + ':run:' + initial[0].uuid);
  let { projection } = await bridge.detail(threadId);
  assert.deepEqual(projection.messages.map(message => message.text), ['First question', 'First answer']);
  assert.equal(projection.messages.find(message => message.role === 'assistant').updatedAt, replyAt);
  assert.equal(projection.turnItems.find(item => item.type === 'dynamic_tool').output, 'Found it');
  assert.deepEqual(projection.subagents.map(({ title, model, status, result }) => [title, model, status, result]), [
    ['Review', 'sonnet', 'completed', 'Review complete'],
  ]);

  assert.equal(projection.subagents[0].childThreadId, null);
  const directory = join(logDirectory, sessionId, 'subagents');
  await mkdir(directory, { recursive: true });
  const childId = threadId + ':agent:a123abc';
  const file = join(directory, 'agent-a123abc');
  await writeFile(file + '.meta.json', JSON.stringify({ toolUseId: 'agent-1' }));
  const lines = [
    row('user', 'Read the code'),
    row('assistant', [{ type: 'tool_use', name: 'Read', id: 'read', input: {} }]),
    row('user', [{ type: 'tool_result', tool_use_id: 'read', content: 'File contents' }]),
    row('assistant', 'Review complete'),
  ].map(entry => ({ ...entry, isSidechain: true, agentId: 'a123abc' }));
  lines.push({ ...lines[0], agentId: 'unrelated' });
  await writeFile(file + '.jsonl', lines.map(entry => JSON.stringify(entry)).join('\n'));
  const linked = (await bridge.detail(threadId)).projection;
  assert.equal(linked.subagents[0].childThreadId, childId);
  assert.equal(linked.turnItems.find(item => item.type === 'subagent').childThreadId, childId);
  const childView = (await bridge.detail(childId, { bounded: true })).projection;
  assert.equal(childView.thread.lineage.parentThreadId, threadId);
  assert.equal(childView.thread.lineage.relationshipToParent, 'subagent');
  assert.deepEqual(childView.messages.map(message => message.text), ['Read the code', 'Review complete']);
  assert.equal(childView.turnItems.find(item => item.type === 'dynamic_tool').output, 'File contents');
  assert.equal(await bridge.workspaceForThread(childId), root);
  const childUpdate = { ...row('assistant', 'Later update'), isSidechain: true, agentId: 'a123abc' };
  await appendFile(file + '.jsonl', '\n' + JSON.stringify(childUpdate) + '\n');
  const refreshed = (await bridge.detail(childId)).projection;
  assert.deepEqual(refreshed.messages.map(message => message.text), ['Read the code', 'Review complete', 'Later update']);
  await assert.rejects(bridge.detail(threadId + ':agent:../escape'));
  await assert.rejects(bridge.prompt(childId, randomUUID(), 'read only'));
  const firstRun = once(started, 'run');
  const firstId = randomUUID();
  await bridge.prompt(threadId, firstId, 'Follow up');
  const [{ child, args, options, user }] = await firstRun;
  assert.deepEqual(args.slice(-2), ['--resume', sessionId]);
  assert.equal(options.cwd, root);
  assert.equal(user.uuid, firstId);
  assert.equal(args.includes('--permission-prompt-tool=stdio'), true);
  assert.equal(args[args.indexOf('--permission-mode') + 1], 'manual');

  async function streamSubagent(event) {
    const changed = new Promise(resolve => {
      const unwatch = bridge.onCatalogChange(() => { unwatch(); resolve(); });
    });
    child.stdout.write(JSON.stringify(event) + '\n');
    await changed;
    return (await bridge.catalog()).threads[0].activeSubagentCount;
  }
  assert.equal(await streamSubagent(row('assistant', [
    { type: 'tool_use', name: 'Agent', id: 'agent-live', input: { prompt: 'Review' } },
  ])), 1);
  assert.equal(await streamSubagent(row('user', [
    { type: 'tool_result', tool_use_id: 'agent-live', content: 'Done' },
  ])), undefined);

  const permissionChanged = new Promise(resolve => {
    const unwatch = bridge.onCatalogChange(() => { unwatch(); resolve(); });
  });
  child.stdout.write(JSON.stringify({
    type: 'control_request', request_id: 'permission-1', request: {
      subtype: 'can_use_tool', tool_name: 'Bash', tool_use_id: 'tool-use-1', input: { command: 'pwd' },
    },
  }) + '\n');
  await permissionChanged;
  ({ projection } = await bridge.detail(threadId));
  assert.equal(projection.thread.pendingRuntimeRequest.id, 'permission-1');
  assert.equal(projection.runtimeRequests[0].status, 'pending');
  const reply = once(started, 'control');
  await bridge.dispatch({ threadId, type: 'runtime-request.respond', requestId: 'permission-1', decision: 'accept' });
  assert.deepEqual((await reply)[0], { type: 'control_response', response: {
    subtype: 'success', request_id: 'permission-1', response: {
      behavior: 'allow', updatedInput: { command: 'pwd' }, toolUseID: 'tool-use-1',
    },
  } });
  assert.equal((await bridge.detail(threadId)).projection.thread.pendingRuntimeRequest, null);

  const queuedId = randomUUID();
  const firstRunStartedAt = (await bridge.detail(threadId)).projection.thread.latestRunStartedAt;
  await bridge.prompt(threadId, queuedId, 'Before edit');
  ({ projection } = await bridge.detail(threadId));
  const queued = projection.runs.find(run => run.status === 'queued');
  assert.equal(queued.userMessageId, queuedId);
  assert.ok(Date.parse(queued.requestedAt) >= Date.parse(firstRunStartedAt));
  await bridge.dispatch({ threadId, type: 'queued-run.edit', runId: queued.id, text: 'After edit' });
  ({ projection } = await bridge.detail(threadId));
  assert.equal(projection.runs.find(run => run.status === 'queued').requestedAt, queued.requestedAt);
  await assert.rejects(bridge.dispatch({ threadId, type: 'queued-run.cancel', runId: queued.id }), /changed/);
  const nextRun = once(started, 'run');
  child.stdout.end(JSON.stringify({ type: 'result', is_error: false }) + '\n');
  child.emit('close', 0);
  const [next] = await nextRun;
  assert.equal(next.user.message.content, 'After edit');

  const heldId = randomUUID();
  await bridge.prompt(threadId, heldId, 'Wait here');
  const waitForStop = () => new Promise(resolve => {
    const follow = bridge.follow(threadId, async () => {
      const detail = await bridge.detail(threadId);
      if (detail.projection.thread.status === 'interrupted') {
        follow.stop();
        resolve();
      }
    });
  });
  const finished = waitForStop();
  await bridge.dispatch({ threadId, type: 'thread.stop' });
  await finished;
  const laterId = randomUUID();
  await bridge.prompt(threadId, laterId, 'Wait here too');
  ({ projection } = await bridge.detail(threadId));
  assert.equal(projection.thread.status, 'interrupted');
  const heldRuns = projection.runs.filter(run => run.status === 'queued');
  assert.deepEqual(heldRuns.map(run => [run.userMessageId, run.queueHeld]), [[heldId, true], [laterId, true]]);
  await bridge.dispatch({ threadId, type: 'queued-run.cancel', runId: heldRuns[1].id });
  const resumed = once(started, 'run');
  await bridge.dispatch({ threadId, type: 'queue.resume' });
  const [{ user: resumedUser }] = await resumed;
  assert.equal(resumedUser.uuid, heldId);
  const resumedFinished = waitForStop();
  await bridge.dispatch({ threadId, type: 'thread.stop' });
  await resumedFinished;
  await bridge.dispatch({ threadId, type: 'thread.archive' });
  const reopened = await loadClaudeConversations(join(root, 'state'), { home, configuredBinary: process.execPath });
  assert.equal((await reopened.catalog()).threads.length, 0);
  assert.equal((await reopened.catalog(true)).threads[0].id, threadId);
  assert.equal((await reopened.detail(threadId)).projection.thread.status, 'interrupted');

  const newId = randomUUID();
  const newThread = await bridge.create(root, newId, { model: 'sonnet', effort: 'high' });
  const newRun = once(started, 'run');
  await bridge.prompt(newThread, newId, 'Test model selection');
  const [configured] = await newRun;
  assert.deepEqual(configured.args.slice(-4), ['--model', 'sonnet', '--effort', 'high']);
  const completed = new Promise(resolve => {
    const follow = bridge.follow(newThread, async () => {
      const detail = await bridge.detail(newThread);
      if (detail.projection.thread.status === 'completed') {
        follow.stop();
        resolve(detail.projection.thread.modelSelection);
      }
    });
  });
  configured.child.stdout.end(JSON.stringify({ type: 'result', is_error: false }) + '\n');
  configured.child.emit('close', 0);
  assert.deepEqual(await completed, {
    instanceId: 'claudeAgent', model: 'sonnet',
    options: [{ id: 'reasoningEffort', value: 'high' }],
  });
});

test('Claude runtime modes persist and drive the permission flags', async (t) => {
  const { loadClaudeConversations } = await import('../bridge/claude-conversations.mjs');
  const root = await mkdtemp(join(tmpdir(), 'mobilecodex-claude-modes-'));
  t.after(() => rm(root, { recursive: true }));
  const home = join(root, 'config');
  const workspace = join(root, 'repo');
  await mkdir(workspace, { recursive: true });
  const launches = new EventEmitter();
  const launch = (_binary, args, options) => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stdin = new PassThrough();
    const run = { child, args, options };
    run.started = new Promise(resolve => { run.resolveStarted = resolve; });
    launches.emit('run', run);
    let input = '';
    child.stdin.on('data', chunk => {
      input += chunk;
      const lines = input.split('\n');
      input = lines.pop();
      for (const line of lines) {
        const message = JSON.parse(line);
        if (message.type === 'control_request' && message.request.subtype === 'initialize') {
          child.stdout.write(JSON.stringify({ type: 'control_response', response: {
            subtype: 'success', request_id: message.request_id,
          } }) + '\n');
        } else if (message.type === 'user') {
          run.resolveStarted();
        }
      }
    });
    child.kill = () => {
      child.stdout.end();
      child.emit('close', null);
    };
    return child;
  };
  const bridge = await loadClaudeConversations(join(root, 'state'), {
    home, configuredBinary: process.execPath, launch,
  });
  const id = await bridge.create(workspace, randomUUID(), { runtimeMode: 'full-access' });
  const modeOf = run => run.args[run.args.indexOf('--permission-mode') + 1];
  const settled = () => new Promise(resolve => {
    const follow = bridge.follow(id, async () => {
      const detail = await bridge.detail(id);
      if (detail.projection.thread.status !== 'running') {
        follow.stop();
        resolve(detail.projection.thread);
      }
    });
  });
  async function finish(run) {
    const done = settled();
    run.child.stdout.end(JSON.stringify({ type: 'result', is_error: false }) + '\n');
    run.child.emit('close', 0);
    return done;
  }

  assert.equal((await bridge.detail(id)).projection.thread.runtimeMode, 'full-access');
  const firstLaunch = once(launches, 'run');
  await bridge.prompt(id, randomUUID(), 'First');
  const first = (await firstLaunch)[0];
  await first.started;
  assert.equal(modeOf(first), 'bypassPermissions');
  await finish(first);

  await bridge.dispatch({ threadId: id, type: 'thread.runtime-mode.set', runtimeMode: 'approval-required' });
  assert.equal((await bridge.detail(id)).projection.thread.runtimeMode, 'approval-required');
  const secondLaunch = once(launches, 'run');
  await bridge.prompt(id, randomUUID(), 'Second');
  const second = (await secondLaunch)[0];
  await second.started;
  assert.equal(modeOf(second), 'manual');
  await finish(second);

  const thirdLaunch = once(launches, 'run');
  await bridge.dispatch({
    threadId: id, type: 'message.dispatch', messageId: randomUUID(), text: 'Third', runtimeMode: 'auto',
    modelSelection: { instanceId: 'claudeAgent', model: 'opus', options: [{ id: 'reasoningEffort', value: 'high' }] },
  });
  const third = (await thirdLaunch)[0];
  await third.started;
  assert.equal(modeOf(third), 'auto');
  assert.deepEqual(third.args.slice(-4), ['--model', 'opus', '--effort', 'high']);
  assert.equal((await bridge.detail(id)).projection.thread.runtimeMode, 'auto');
  await finish(third);

  await assert.rejects(
    bridge.dispatch({ threadId: id, type: 'thread.runtime-mode.set', runtimeMode: 'plan' }),
    /unavailable/,
  );
  assert.equal((await bridge.detail(id)).projection.thread.runtimeMode, 'auto');
});

test('Claude detail tolerates a transcript deleted during the index cache window', async (t) => {
  const { loadClaudeConversations } = await import('../bridge/claude-conversations.mjs');
  const root = await mkdtemp(join(tmpdir(), 'mobilecodex-claude-deleted-'));
  t.after(() => rm(root, { recursive: true }));
  const home = join(root, 'config');
  const logDirectory = join(home, 'projects', 'project');
  await mkdir(logDirectory, { recursive: true });
  const sessionId = randomUUID();
  const threadId = 'claude:' + sessionId;
  const log = join(logDirectory, sessionId + '.jsonl');
  const timestamp = new Date().toISOString();
  await writeFile(log, [
    { type: 'user', cwd: root, uuid: randomUUID(), sessionId, timestamp, message: { role: 'user', content: 'hello' } },
    { type: 'assistant', cwd: root, uuid: randomUUID(), sessionId, timestamp, message: { content: 'hi', stop_reason: 'end_turn' } },
  ].map((value) => JSON.stringify(value)).join('\n') + '\n');
  const bridge = await loadClaudeConversations(join(root, 'state'), {
    home, configuredBinary: process.execPath,
  });
  assert.equal((await bridge.catalog()).threads[0].id, threadId);
  await rm(log);
  const detail = await bridge.detail(threadId);
  assert.equal(detail.projection.thread.id, threadId);
});

test('Claude desktop sessions inherit the requested model and reasoning effort', async (t) => {
  const { loadClaudeConversations } = await import('../bridge/claude-conversations.mjs');
  const root = await mkdtemp(join(tmpdir(), 'mobilecodex-claude-inherit-'));
  t.after(() => rm(root, { recursive: true }));
  const home = join(root, 'config');
  const logDirectory = join(home, 'projects', 'project');
  await mkdir(logDirectory, { recursive: true });
  const sessionId = randomUUID();
  const threadId = 'claude:' + sessionId;
  const at = new Date().toISOString();
  const log = join(logDirectory, sessionId + '.jsonl');
  const initial = [
    { type: 'user', cwd: root, uuid: randomUUID(), sessionId, timestamp: at,
      message: { role: 'user', content: 'First question' } },
    { type: 'assistant', cwd: root, uuid: randomUUID(), sessionId, timestamp: at,
      requestedModel: 'claude-sonnet-5', effort: 'high', permissionMode: 'manual',
      message: { role: 'assistant', model: 'deepseek-v4.1-flash', stop_reason: 'end_turn',
        content: [{ type: 'text', text: 'First answer' }] } },
  ];
  await writeFile(log, initial.map(value => JSON.stringify(value)).join('\n') + '\n');

  const started = new EventEmitter();
  const launch = (_binary, args) => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stdin = new PassThrough();
    let input = '';
    child.stdin.on('data', chunk => {
      input += chunk;
      const lines = input.split('\n');
      input = lines.pop();
      for (const line of lines) {
        const message = JSON.parse(line);
        if (message.type === 'control_request' && message.request.subtype === 'initialize') {
          child.stdout.write(JSON.stringify({ type: 'control_response', response: {
            subtype: 'success', request_id: message.request_id,
          } }) + '\n');
        } else if (message.type === 'user') {
          started.emit('run', { child, args });
        }
      }
    });
    child.kill = () => {
      child.stdout.end();
      child.emit('close', null);
    };
    return child;
  };

  const bridge = await loadClaudeConversations(join(root, 'state'), {
    home, configuredBinary: process.execPath, launch,
  });
  const [shell] = (await bridge.catalog()).threads;
  assert.equal(shell.runtimeMode, 'approval-required');
  assert.deepEqual(shell.modelSelection, {
    instanceId: 'claudeAgent', model: 'sonnet',
    options: [{ id: 'reasoningEffort', value: 'high' }],
  });

  const firstRun = once(started, 'run');
  await bridge.prompt(threadId, randomUUID(), 'Continue');
  const [first] = await firstRun;
  assert.equal(first.args[first.args.indexOf('--permission-mode') + 1], 'manual');
  assert.equal(first.args[first.args.indexOf('--model') + 1], 'sonnet');
  assert.equal(first.args[first.args.indexOf('--effort') + 1], 'high');
  first.child.stdout.end(JSON.stringify({ type: 'result', is_error: false }) + '\n');
  first.child.emit('close', 0);

  await bridge.dispatch({
    threadId, type: 'thread.model-selection.set',
    modelSelection: { instanceId: 'claudeAgent', model: 'opus', options: [{ id: 'reasoningEffort', value: 'low' }] },
  });
  const secondRun = once(started, 'run');
  await bridge.prompt(threadId, randomUUID(), 'Continue with the phone choice');
  const [second] = await secondRun;
  assert.equal(second.args[second.args.indexOf('--model') + 1], 'opus');
  assert.equal(second.args[second.args.indexOf('--effort') + 1], 'low');
});

test('Claude phone messages resume directly instead of delegating to a desktop inbox socket', async (t) => {
  const { loadClaudeConversations } = await import('../bridge/claude-conversations.mjs');
  const { createServer } = require('node:net');
  const { unlink } = require('node:fs/promises');
  const { spawn } = require('node:child_process');
  const root = await mkdtemp(join(tmpdir(), 'mobilecodex-claude-live-'));
  const socketPath = join(tmpdir(), 'mlink-' + randomUUID().slice(0, 8) + '.sock');
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
    await unlink(socketPath).catch(() => {});
  });
  const home = join(root, 'config');
  const logDirectory = join(home, 'projects', 'project');
  const sessionsDirectory = join(home, 'sessions');
  await mkdir(logDirectory, { recursive: true });
  await mkdir(sessionsDirectory, { recursive: true });
  const sessionId = randomUUID();
  const threadId = 'claude:' + sessionId;
  const log = join(logDirectory, sessionId + '.jsonl');
  const past = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  const legacyPeerId = randomUUID();
  await writeFile(log, [
    { type: 'user', cwd: root, uuid: randomUUID(), sessionId, timestamp: past,
      permissionMode: 'bypassPermissions', message: { role: 'user', content: 'Earlier question' } },
    { type: 'assistant', cwd: root, uuid: randomUUID(), sessionId,
      timestamp: new Date(Date.parse(past) + 1000).toISOString(),
      message: { role: 'assistant', content: [{ type: 'text', text: 'Earlier answer' }], stop_reason: 'end_turn' } },
    { type: 'user', cwd: root, uuid: randomUUID(), sessionId, isMeta: true,
      timestamp: new Date(Date.parse(past) + 2000).toISOString(),
      origin: { kind: 'peer', from: 'bridge:mobilelink', name: 'MobileLink', msg_id: legacyPeerId, body: 'Historical peer' },
      message: { role: 'user', content: '<cross-session-message>Historical peer</cross-session-message>' } },
    { type: 'assistant', cwd: root, uuid: randomUUID(), sessionId,
      timestamp: new Date(Date.parse(past) + 3000).toISOString(),
      message: { role: 'assistant', content: [{ type: 'text', text: 'Historical reply' }], stop_reason: 'end_turn' } },
  ].map(row => JSON.stringify(row)).join('\n') + '\n');
  const recordPath = join(sessionsDirectory, process.pid + '.json');
  await writeFile(recordPath, JSON.stringify({
    pid: process.pid, sessionId, cwd: root, kind: 'interactive', entrypoint: 'claude-desktop-3p',
    status: 'idle', peerProtocol: 1, messagingSocketPath: socketPath,
  }));

  let inboxHit = false;
  const server = createServer(() => { inboxHit = true; });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, resolve);
  });
  t.after(() => new Promise(resolve => server.close(resolve)));

  const script = join(root, 'fake-claude.mjs');
  await writeFile(script, [
    "import { createInterface } from 'node:readline';",
    "import { appendFileSync } from 'node:fs';",
    `const log = ${JSON.stringify(log)};`,
    `const sessionId = ${JSON.stringify(sessionId)};`,
    `const cwd = ${JSON.stringify(root)};`,
    "const lines = createInterface({ input: process.stdin });",
    "for await (const line of lines) {",
    "  const msg = JSON.parse(line);",
    "  if (msg.type === 'control_request') {",
    "    console.log(JSON.stringify({ type: 'control_response', response: { request_id: msg.request_id, subtype: 'success' } }));",
    "  } else if (msg.type === 'user') {",
    "    const now = new Date().toISOString();",
    "    appendFileSync(log, JSON.stringify({ type: 'user', cwd, uuid: msg.uuid, sessionId, timestamp: now, message: msg.message }) + '\\n');",
    "    const assistant = { type: 'assistant', cwd, uuid: '00000000-0000-4000-8000-000000000001', sessionId, timestamp: now, message: { role: 'assistant', content: [{ type: 'text', text: 'Direct reply' }], stop_reason: 'end_turn' } };",
    "    appendFileSync(log, JSON.stringify(assistant) + '\\n');",
    "    console.log(JSON.stringify(assistant));",
    "    console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'Direct reply' }));",
    "  }",
    "}",
  ].join('\n'));

  let launchedArgs = null;
  const bridge = await loadClaudeConversations(join(root, 'state'), {
    home, configuredBinary: process.execPath,
    launch: (_bin, args, opts) => {
      launchedArgs = args;
      return spawn(process.execPath, [script], opts);
    },
  });

  const messageId = randomUUID();
  await bridge.prompt(threadId, messageId, 'From phone');

  let thread;
  for (let attempt = 0; attempt < 40; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 100));
    thread = (await bridge.detail(threadId)).projection.thread;
    if (thread.status === 'completed') break;
  }
  assert.equal(thread.status, 'completed');
  assert.equal(inboxHit, false);
  assert.ok(launchedArgs.includes('--resume'));
  assert.ok(launchedArgs.includes(sessionId));
  const { projection } = await bridge.detail(threadId);
  assert.deepEqual(projection.messages.map(m => m.text), [
    'Earlier question', 'Earlier answer', 'Historical peer', 'Historical reply', 'From phone', 'Direct reply',
  ]);
});

test('Claude follow streams desktop-initiated turns back to the phone', async (t) => {
  const { loadClaudeConversations } = await import('../bridge/claude-conversations.mjs');
  const { createServer } = require('node:net');
  const { appendFile, unlink } = require('node:fs/promises');
  const root = await mkdtemp(join(tmpdir(), 'mobilecodex-claude-follow-'));
  const socketPath = join(tmpdir(), 'mlink-' + randomUUID().slice(0, 8) + '.sock');
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
    await unlink(socketPath).catch(() => {});
  });
  const home = join(root, 'config');
  const logDirectory = join(home, 'projects', 'project');
  const sessionsDirectory = join(home, 'sessions');
  await mkdir(logDirectory, { recursive: true });
  await mkdir(sessionsDirectory, { recursive: true });

  const sessionId = randomUUID();
  const threadId = 'claude:' + sessionId;
  const log = join(logDirectory, sessionId + '.jsonl');
  const past = new Date(Date.now() - 60_000).toISOString();
  await writeFile(log, [
    { type: 'user', cwd: root, uuid: randomUUID(), sessionId, timestamp: past,
      message: { role: 'user', content: 'Initial question' } },
    { type: 'assistant', cwd: root, uuid: randomUUID(), sessionId,
      timestamp: new Date(Date.parse(past) + 1000).toISOString(),
      message: { role: 'assistant', content: [{ type: 'text', text: 'Initial answer' }], stop_reason: 'end_turn' } },
  ].map(row => JSON.stringify(row)).join('\n') + '\n');

  const recordPath = join(sessionsDirectory, process.pid + '.json');
  await writeFile(recordPath, JSON.stringify({
    pid: process.pid, sessionId, cwd: root, kind: 'interactive', entrypoint: 'claude-desktop-3p',
    status: 'idle', peerProtocol: 1, messagingSocketPath: socketPath,
  }));
  const server = createServer(() => {});
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, resolve);
  });
  t.after(() => new Promise(resolve => server.close(resolve)));

  const bridge = await loadClaudeConversations(join(root, 'state'), {
    home, configuredBinary: process.execPath,
  });
  await bridge.catalog();

  let notifications = 0;
  const subscription = bridge.follow(threadId, () => { notifications++; });
  subscription.connect();
  t.after(() => subscription.stop());

  await new Promise(resolve => setTimeout(resolve, 150));

  // Desktop starts a turn: status becomes busy and user message is written
  const desktopUserId = randomUUID();
  const now = Date.now();
  await writeFile(recordPath, JSON.stringify({
    pid: process.pid, sessionId, cwd: root, kind: 'interactive', entrypoint: 'claude-desktop-3p',
    status: 'busy', peerProtocol: 1, messagingSocketPath: socketPath,
  }));
  await appendFile(log, JSON.stringify({
    type: 'user', cwd: root, uuid: desktopUserId, sessionId,
    timestamp: new Date(now).toISOString(),
    message: { role: 'user', content: 'Typed on desktop' },
  }) + '\n');

  for (let attempt = 0; attempt < 25; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 150));
    const detail = await bridge.detail(threadId);
    if (notifications > 0 && detail.projection.thread.status === 'running') break;
  }
  const busyDetail = await bridge.detail(threadId);
  assert.ok(notifications > 0, 'follow notified on desktop turn start');
  assert.equal(busyDetail.projection.thread.status, 'running');
  assert.equal(busyDetail.projection.thread.activeRunId, threadId + ':run:' + desktopUserId);
  const busyCatalog = await bridge.catalog();
  assert.equal(busyCatalog.threads.find(item => item.id === threadId)?.status, 'running');

  // Desktop finishes the turn
  const beforeFinish = notifications;
  await appendFile(log, JSON.stringify({
    type: 'assistant', cwd: root, uuid: randomUUID(), sessionId,
    timestamp: new Date(now + 200).toISOString(),
    message: { role: 'assistant', content: [{ type: 'text', text: 'Desktop reply' }], stop_reason: 'end_turn' },
  }) + '\n');
  await writeFile(recordPath, JSON.stringify({
    pid: process.pid, sessionId, cwd: root, kind: 'interactive', entrypoint: 'claude-desktop-3p',
    status: 'idle', peerProtocol: 1, messagingSocketPath: socketPath,
  }));

  for (let attempt = 0; attempt < 25; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 150));
    if (notifications > beforeFinish && (await bridge.detail(threadId)).projection.thread.status === 'completed') break;
  }
  const doneDetail = await bridge.detail(threadId);
  assert.equal(doneDetail.projection.thread.status, 'completed');
  assert.deepEqual(doneDetail.projection.messages.map(m => m.text), [
    'Initial question', 'Initial answer', 'Typed on desktop', 'Desktop reply',
  ]);
});

test('Claude trims oversized tool inputs and outputs in thread snapshots', async (t) => {
  const { loadClaudeConversations } = await import('../bridge/claude-conversations.mjs');
  const root = await mkdtemp(join(tmpdir(), 'mobilecodex-claude-trim-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, 'config');
  const logDirectory = join(home, 'projects', 'project');
  await mkdir(logDirectory, { recursive: true });
  const sessionId = randomUUID();
  const threadId = 'claude:' + sessionId;
  const past = new Date(Date.now() - 60_000).toISOString();
  const hugeText = 'x'.repeat(10_000);
  await writeFile(join(logDirectory, sessionId + '.jsonl'), [
    { type: 'user', cwd: root, uuid: randomUUID(), sessionId, timestamp: past,
      message: { role: 'user', content: 'Trim tools' } },
    { type: 'assistant', cwd: root, uuid: randomUUID(), sessionId, timestamp: past,
      message: { role: 'assistant', content: [
        { type: 'tool_use', id: 'read-1', name: 'Read', input: { file_path: '/tmp/a.txt' } },
        { type: 'tool_use', id: 'write-1', name: 'Write', input: { file_path: '/tmp/b.txt', content: hugeText } },
        { type: 'tool_use', id: 'bash-1', name: 'Bash', input: { command: 'cat /tmp/a.txt' } },
      ] } },
    { type: 'user', cwd: root, uuid: randomUUID(), sessionId, timestamp: past,
      message: { role: 'user', content: [
        { type: 'tool_result', tool_use_id: 'read-1', content: hugeText },
        { type: 'tool_result', tool_use_id: 'write-1', content: 'ok' },
        { type: 'tool_result', tool_use_id: 'bash-1', content: hugeText },
      ] } },
    { type: 'assistant', cwd: root, uuid: randomUUID(), sessionId, timestamp: past,
      message: { role: 'assistant', content: [{ type: 'text', text: 'Done' }], stop_reason: 'end_turn' } },
  ].map(row => JSON.stringify(row)).join('\n') + '\n');

  const bridge = await loadClaudeConversations(join(root, 'state'), { home, configuredBinary: process.execPath });
  const { projection } = await bridge.detail(threadId);
  const items = projection.turnItems;
  const readItem = items.find(i => i.type === 'dynamic_tool' && i.toolName === 'Read');
  const writeItem = items.find(i => i.type === 'dynamic_tool' && i.toolName === 'Write');
  const bashItem = items.find(i => i.type === 'command_execution');
  assert.ok(readItem.output.length <= 401);
  assert.ok(writeItem.input.content.length <= 401);
  assert.equal(writeItem.input.file_path, '/tmp/b.txt');
  assert.ok(bashItem.output.length <= 1601);
});

test('Claude projects desktop queue-operation records into queued runs', async (t) => {
  const { loadClaudeConversations } = await import('../bridge/claude-conversations.mjs');
  const root = await mkdtemp(join(tmpdir(), 'mobilecodex-claude-dqueue-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, 'config');
  const logDirectory = join(home, 'projects', 'project');
  await mkdir(logDirectory, { recursive: true });
  const sessionId = randomUUID();
  const threadId = 'claude:' + sessionId;
  const past = new Date(Date.now() - 60_000).toISOString();
  await writeFile(join(logDirectory, sessionId + '.jsonl'), [
    { type: 'user', cwd: root, uuid: randomUUID(), sessionId, timestamp: past,
      message: { role: 'user', content: 'First' } },
    { type: 'queue-operation', operation: 'enqueue', timestamp: past, sessionId, content: 'Removed msg' },
    { type: 'queue-operation', operation: 'remove', timestamp: past, sessionId, content: 'Removed msg' },
    { type: 'queue-operation', operation: 'enqueue', timestamp: past, sessionId, content: 'Dequeued msg' },
    { type: 'queue-operation', operation: 'dequeue', timestamp: past, sessionId },
    { type: 'queue-operation', operation: 'enqueue', timestamp: past, sessionId, content: 'Still queued' },
  ].map(row => JSON.stringify(row)).join('\n') + '\n');

  const bridge = await loadClaudeConversations(join(root, 'state'), { home, configuredBinary: process.execPath });
  const cat = await bridge.catalog();
  assert.equal(cat.threads.find(item => item.id === threadId)?.queuedMessageCount, 1);
  const { projection } = await bridge.detail(threadId);
  const queuedRun = projection.runs.find(run => run.status === 'queued');
  assert.ok(queuedRun, 'desktop queued run is projected');
  assert.equal(queuedRun.queueCanEdit, false);
  assert.equal(projection.messages.at(-1)?.text, 'Still queued');
});

test('Claude streams thinking_delta live and counts active desktop subagents', async (t) => {
  const { loadClaudeConversations } = await import('../bridge/claude-conversations.mjs');
  const root = await mkdtemp(join(tmpdir(), 'mobilecodex-claude-think-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, 'config');
  const logDirectory = join(home, 'projects', 'project');
  const sessionsDirectory = join(home, 'sessions');
  await mkdir(logDirectory, { recursive: true });
  await mkdir(sessionsDirectory, { recursive: true });

  const sessionId = randomUUID();
  const threadId = 'claude:' + sessionId;
  const past = new Date(Date.now() - 5000).toISOString();
  await writeFile(join(logDirectory, sessionId + '.jsonl'), [
    { type: 'user', cwd: root, uuid: randomUUID(), sessionId, timestamp: past,
      message: { role: 'user', content: 'Run subagent' } },
    { type: 'assistant', cwd: root, uuid: randomUUID(), sessionId, timestamp: past,
      message: { role: 'assistant', content: [
        { type: 'tool_use', id: 'sub-desktop-1', name: 'Agent', input: { description: 'Scout', prompt: 'Inspect' } },
      ] } },
  ].map(row => JSON.stringify(row)).join('\n') + '\n');
  await writeFile(join(sessionsDirectory, process.pid + '.json'), JSON.stringify({
    pid: process.pid, sessionId, cwd: root, status: 'busy',
  }));

  const started = new EventEmitter();
  const launch = () => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stdin = new PassThrough();
    let input = '';
    child.stdin.on('data', chunk => {
      input += chunk;
      const lines = input.split('\n');
      input = lines.pop();
      for (const line of lines) {
        const message = JSON.parse(line);
        if (message.type === 'control_request' && message.request.subtype === 'initialize') {
          child.stdout.write(JSON.stringify({ type: 'control_response', response: {
            subtype: 'success', request_id: message.request_id,
          } }) + '\n');
        } else if (message.type === 'user') {
          started.emit('run', child);
        }
      }
    });
    child.kill = () => {
      child.stdout.end();
      child.emit('close', null);
    };
    return child;
  };

  const bridge = await loadClaudeConversations(join(root, 'state'), {
    home, configuredBinary: process.execPath, launch,
  });
  t.after(() => bridge.close());

  const cat = await bridge.catalog();
  assert.equal(cat.threads.find(item => item.id === threadId)?.activeSubagentCount, 1);

  const newThread = await bridge.create(root, randomUUID(), {});
  const runPromise = once(started, 'run');
  await bridge.prompt(newThread, randomUUID(), 'Think live');
  const [child] = await runPromise;
  child.stdout.write(JSON.stringify({ event: { delta: { type: 'thinking_delta', thinking: 'Checking logs...' } } }) + '\n');
  await new Promise(resolve => setTimeout(resolve, 20));

  const liveDetail = await bridge.detail(newThread);
  const liveThought = liveDetail.projection.turnItems.find(item => item.type === 'reasoning');
  assert.equal(liveThought?.text, 'Checking logs...');

  child.stdout.end(JSON.stringify({ type: 'result', is_error: false }) + '\n');
  child.emit('close', 0);
});

test('Claude unwraps a desktop continuation envelope into the new prompt', async (t) => {
  const { loadClaudeConversations } = await import('../bridge/claude-conversations.mjs');
  const root = await mkdtemp(join(tmpdir(), 'mobilecodex-claude-continue-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, 'config');
  const logDirectory = join(home, 'projects', 'project');
  await mkdir(logDirectory, { recursive: true });
  const sessionId = randomUUID();
  const threadId = 'claude:' + sessionId;
  const past = new Date(Date.now() - 60_000).toISOString();
  const prompt = '这里这个 Background 是不是有 bug？';
  const envelope = [
    '我们刚刚是不是修改了这个作色？',
    '',
    '改动我都核对完了，下面是最新配色。',
    '',
    'Background task stopped',
    '· Background shell command didn\'t finish before the previous session ended',
    '',
    'Continue where you left off.' + prompt,
  ].join('\n');
  await writeFile(join(logDirectory, sessionId + '.jsonl'), [
    { type: 'user', cwd: root, uuid: randomUUID(), sessionId, timestamp: past,
      message: { role: 'user', content: envelope } },
    { type: 'assistant', cwd: root, uuid: randomUUID(), sessionId,
      timestamp: new Date(Date.parse(past) + 1000).toISOString(),
      message: { role: 'assistant', content: [{ type: 'text', text: '回答' }], stop_reason: 'end_turn' } },
    { type: 'user', cwd: root, uuid: randomUUID(), sessionId,
      timestamp: new Date(Date.parse(past) + 2000).toISOString(),
      message: { role: 'user', content: 'Continue where you left off.' } },
  ].map(row => JSON.stringify(row)).join('\n') + '\n');

  const bridge = await loadClaudeConversations(join(root, 'state'), { home, configuredBinary: process.execPath });
  t.after(() => bridge.close());
  const { projection } = await bridge.detail(threadId);
  assert.deepEqual(projection.messages.map(message => message.text), [prompt, '回答']);
});

test('Claude tracks live background shell tasks and stops them from the phone', async (t) => {
  const { loadClaudeConversations } = await import('../bridge/claude-conversations.mjs');
  const root = await mkdtemp(join(tmpdir(), 'mobilecodex-claude-background-'));
  const bridgeHolder = { current: null };
  t.after(async () => {
    bridgeHolder.current?.close();
    await rm(root, { recursive: true, force: true });
  });
  const home = join(root, 'config');
  const logDirectory = join(home, 'projects', 'project');
  const sessionsDirectory = join(home, 'sessions');
  await mkdir(logDirectory, { recursive: true });
  await mkdir(sessionsDirectory, { recursive: true });
  const sessionId = randomUUID();
  const threadId = 'claude:' + sessionId;
  const past = Date.now() - 60_000;
  const at = (offset) => new Date(past + offset).toISOString();
  await writeFile(join(logDirectory, sessionId + '.jsonl'), [
    { type: 'user', cwd: root, uuid: randomUUID(), sessionId, timestamp: at(0),
      message: { role: 'user', content: 'Run the preview' } },
    { type: 'assistant', cwd: root, uuid: randomUUID(), sessionId, timestamp: at(1000),
      message: { role: 'assistant', content: [
        { type: 'tool_use', id: 'bg-tool-1', name: 'Bash', input: { command: 'npm run dev', run_in_background: true } },
      ] } },
    { type: 'user', cwd: root, uuid: randomUUID(), sessionId, timestamp: at(2000),
      message: { role: 'user', content: [
        { type: 'tool_result', tool_use_id: 'bg-tool-1', content: 'Command running in background with ID: bg-1' },
      ] },
      toolUseResult: { backgroundTaskId: 'bg-1', backgroundOutputPath: join(root, 'bg-1.output') } },
    { type: 'queue-operation', operation: 'enqueue', sessionId, timestamp: at(3000),
      content: '<task-notification><task-id>bg-1</task-id><tool-use-id>bg-tool-1</tool-use-id><status>completed</status><summary>Dev server ready</summary></task-notification>' },
    { type: 'assistant', cwd: root, uuid: randomUUID(), sessionId, timestamp: at(4000),
      message: { role: 'assistant', content: [
        { type: 'tool_use', id: 'bg-tool-2', name: 'Bash', input: { command: 'npm run preview', run_in_background: true } },
      ] } },
    { type: 'user', cwd: root, uuid: randomUUID(), sessionId, timestamp: at(5000),
      message: { role: 'user', content: [
        { type: 'tool_result', tool_use_id: 'bg-tool-2', content: 'Command running in background with ID: bg-2' },
      ] },
      toolUseResult: { backgroundTaskId: 'bg-2', backgroundOutputPath: join(root, 'bg-2.output') } },
  ].map(row => JSON.stringify(row)).join('\n') + '\n');

  const record = { pid: process.pid, sessionId, cwd: root, status: 'idle' };
  const recordPath = join(sessionsDirectory, process.pid + '.json');
  await writeFile(recordPath, JSON.stringify(record));
  const stopped = [];
  const bridge = await loadClaudeConversations(join(root, 'state'), {
    home, configuredBinary: process.execPath,
    stopProcess: async (outputPath) => { stopped.push(outputPath); return true; },
  });
  bridgeHolder.current = bridge;

  const shell = (await bridge.catalog()).threads.find(item => item.id === threadId);
  assert.deepEqual(shell.pendingBackgroundTasks, [
    { taskId: 'bg-tool-2', kind: 'command', description: 'npm run preview' },
  ]);

  let { projection } = await bridge.detail(threadId);
  assert.deepEqual(projection.turnItems.filter(item => item.type === 'command_execution')
    .map(item => item.status), ['completed', 'running']);

  // Background work cannot outlive the session process; a stale task must not hold the phone.
  await rm(recordPath);
  assert.deepEqual((await bridge.catalog()).threads.find(item => item.id === threadId)
    .pendingBackgroundTasks, []);
  await writeFile(recordPath, JSON.stringify(record));

  await bridge.dispatch({ threadId, type: 'thread.stop' });
  assert.deepEqual(stopped, [join(root, 'bg-2.output')]);
  assert.deepEqual((await bridge.catalog()).threads.find(item => item.id === threadId)
    .pendingBackgroundTasks, []);
  ({ projection } = await bridge.detail(threadId));
  assert.deepEqual(projection.turnItems.filter(item => item.type === 'command_execution')
    .map(item => item.status), ['completed', 'interrupted']);
});

test('Claude keeps background Agent dispatches running even without toolUseResult.status async_launched', async (t) => {
  const { loadClaudeConversations } = await import('../bridge/claude-conversations.mjs');
  const root = await mkdtemp(join(tmpdir(), 'mobilecodex-claude-bg-agent-'));
  const bridgeHolder = { current: null };
  t.after(async () => {
    bridgeHolder.current?.close();
    await rm(root, { recursive: true, force: true });
  });
  const home = join(root, 'config');
  const logDirectory = join(home, 'projects', 'project');
  const sessionsDirectory = join(home, 'sessions');
  await mkdir(logDirectory, { recursive: true });
  await mkdir(sessionsDirectory, { recursive: true });
  const sessionId = randomUUID();
  const threadId = 'claude:' + sessionId;
  const past = Date.now() - 60_000;
  const at = (offset) => new Date(past + offset).toISOString();
  const transcriptPath = join(logDirectory, sessionId + '.jsonl');
  await writeFile(transcriptPath, [
    { type: 'user', cwd: root, uuid: randomUUID(), sessionId, timestamp: at(0),
      message: { role: 'user', content: 'Audit in background' } },
    { type: 'assistant', cwd: root, uuid: randomUUID(), sessionId, timestamp: at(1000),
      message: { role: 'assistant', content: [
        { type: 'tool_use', id: 'agent-bg-1', name: 'Agent',
          input: { description: 'Audit logs', prompt: 'Check logs', run_in_background: true } },
      ] } },
    { type: 'user', cwd: root, uuid: randomUUID(), sessionId, timestamp: at(2000),
      message: { role: 'user', content: [
        { type: 'tool_result', tool_use_id: 'agent-bg-1', content: 'Async agent launched successfully.\nagentId: a123' },
      ] } },
  ].map(row => JSON.stringify(row)).join('\n') + '\n');
  await writeFile(join(sessionsDirectory, process.pid + '.json'),
    JSON.stringify({ pid: process.pid, sessionId, cwd: root, status: 'idle' }));

  const bridge = await loadClaudeConversations(join(root, 'state'), { home, configuredBinary: process.execPath });
  bridgeHolder.current = bridge;

  const shell = (await bridge.catalog()).threads.find(item => item.id === threadId);
  assert.equal(shell.activeSubagentCount, 1);
  assert.deepEqual(shell.pendingBackgroundTasks, [
    { taskId: 'agent-bg-1', kind: 'subagent', description: 'Audit logs' },
  ]);

  let { projection } = await bridge.detail(threadId);
  assert.equal(projection.subagents[0]?.status, 'running');
  assert.equal(projection.turnItems.find(item => item.type === 'subagent')?.status, 'running');

  await writeFile(transcriptPath, [
    { type: 'queue-operation', operation: 'enqueue', sessionId, timestamp: at(3000),
      content: '<task-notification><tool-use-id>agent-bg-1</tool-use-id><status>completed</status><summary>All clear</summary></task-notification>' },
  ].map(row => JSON.stringify(row)).join('\n') + '\n', { flag: 'a' });

  const bridge2 = await loadClaudeConversations(join(root, 'state'), { home, configuredBinary: process.execPath });
  t.after(() => bridge2.close());
  const updatedShell = (await bridge2.catalog()).threads.find(item => item.id === threadId);
  assert.equal(updatedShell.activeSubagentCount ?? 0, 0);
  ({ projection } = await bridge2.detail(threadId));
  assert.equal(projection.subagents[0]?.status, 'completed');
  assert.equal(projection.subagents[0]?.result, 'All clear');
});


