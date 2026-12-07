const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { EventEmitter, once } = require('node:events');
const { mkdir, mkdtemp, rm, writeFile } = require('node:fs/promises');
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
  assert.equal(shell.runtimeMode, 'full-access');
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

  const firstRun = once(started, 'run');
  const firstId = randomUUID();
  await bridge.prompt(threadId, firstId, 'Follow up');
  const [{ child, args, options, user }] = await firstRun;
  assert.deepEqual(args.slice(-2), ['--resume', sessionId]);
  assert.equal(options.cwd, root);
  assert.equal(user.uuid, firstId);
  assert.equal(args.includes('--permission-prompt-tool=stdio'), true);
  assert.equal(args[args.indexOf('--permission-mode') + 1], 'bypassPermissions');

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
  const id = await bridge.create(workspace, randomUUID(), {});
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
  });
  const third = (await thirdLaunch)[0];
  await third.started;
  assert.equal(modeOf(third), 'auto');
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
      requestedModel: 'claude-sonnet-5', effort: 'high',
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
  assert.deepEqual(shell.modelSelection, {
    instanceId: 'claudeAgent', model: 'sonnet',
    options: [{ id: 'reasoningEffort', value: 'high' }],
  });

  const firstRun = once(started, 'run');
  await bridge.prompt(threadId, randomUUID(), 'Continue');
  const [first] = await firstRun;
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

test('Claude phone messages reach a live desktop session inbox', async (t) => {
  const { loadClaudeConversations } = await import('../bridge/claude-conversations.mjs');
  const { createServer } = require('node:net');
  const { appendFile, unlink } = require('node:fs/promises');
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
  await writeFile(log, [
    { type: 'user', cwd: root, uuid: randomUUID(), sessionId, timestamp: past,
      permissionMode: 'bypassPermissions', message: { role: 'user', content: 'Earlier question' } },
    { type: 'assistant', cwd: root, uuid: randomUUID(), sessionId,
      timestamp: new Date(Date.parse(past) + 1000).toISOString(),
      message: { role: 'assistant', content: [{ type: 'text', text: 'Earlier answer' }], stop_reason: 'end_turn' } },
  ].map(row => JSON.stringify(row)).join('\n') + '\n');
  const recordPath = join(sessionsDirectory, process.pid + '.json');
  const keyPath = join(sessionsDirectory, process.pid + '.' + 'a'.repeat(64) + '.key');
  await writeFile(recordPath, JSON.stringify({
    pid: process.pid, sessionId, cwd: root, kind: 'interactive', entrypoint: 'claude-desktop-3p',
    status: 'idle', peerProtocol: 1, messagingSocketPath: socketPath,
  }));
  await writeFile(keyPath, JSON.stringify({ peerToken: 'test-peer-token' }));

  const received = { auth: null, frame: null };
  let frameResolve;
  const posted = new Promise(resolve => { frameResolve = resolve; });
  const server = createServer(socket => {
    let buffer = '';
    socket.on('data', chunk => {
      buffer += chunk;
      let index;
      while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        if (!line) continue;
        const message = JSON.parse(line);
        if (message.type === 'auth') { received.auth = message.token; continue; }
        if (message.type !== 'user') continue;
        received.frame = message;
        const startedAt = Date.now();
        void (async () => {
          await writeFile(recordPath, JSON.stringify({
            pid: process.pid, sessionId, cwd: root, kind: 'interactive', entrypoint: 'claude-desktop-3p',
            status: 'busy', peerProtocol: 1, messagingSocketPath: socketPath,
          }));
          await appendFile(log, [
            { type: 'user', cwd: root, uuid: randomUUID(), sessionId,
              timestamp: new Date(startedAt).toISOString(), permissionMode: 'bypassPermissions',
              origin: { kind: 'peer', from: 'bridge:mobilelink', name: 'MobileLink', fromMode: 'bypass',
                msg_id: message.msg_id, body: 'From phone' },
              message: { role: 'user', content: message.message.content } },
            { type: 'assistant', cwd: root, uuid: randomUUID(), sessionId,
              timestamp: new Date(startedAt + 100).toISOString(),
              message: { role: 'assistant', content: [{ type: 'text', text: 'Phone answer' }], stop_reason: 'end_turn' } },
          ].map(row => JSON.stringify(row)).join('\n') + '\n');
          await writeFile(recordPath, JSON.stringify({
            pid: process.pid, sessionId, cwd: root, kind: 'interactive', entrypoint: 'claude-desktop-3p',
            status: 'idle', peerProtocol: 1, messagingSocketPath: socketPath,
          }));
          frameResolve();
        })().catch(() => {});
      }
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, resolve);
  });
  t.after(() => new Promise(resolve => server.close(resolve)));

  let launched = false;
  const bridge = await loadClaudeConversations(join(root, 'state'), {
    home, configuredBinary: process.execPath,
    launch: () => { launched = true; throw Error('the bridge must not spawn a second process'); },
  });
  const messageId = randomUUID();
  await bridge.prompt(threadId, messageId, 'From phone');
  await Promise.race([posted, new Promise((_, reject) => setTimeout(() => reject(Error('no inbox frame')), 5000))]);

  assert.equal(received.auth, 'test-peer-token');
  assert.equal(received.frame.from, 'bridge:mobilelink');
  assert.match(received.frame.message.content, /from-mode="bypass"/);
  assert.match(received.frame.message.content, /\nFrom phone\n<\/cross-session-message>$/);
  assert.equal(received.frame.msg_id, messageId);
  assert.equal(launched, false);

  let thread;
  for (let attempt = 0; attempt < 60; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 200));
    thread = (await bridge.detail(threadId)).projection.thread;
    if (thread.status === 'completed') break;
  }
  assert.equal(thread.status, 'completed');
  const { projection } = await bridge.detail(threadId);
  const turn = projection.turnItems.find(item => item.type === 'user_message' && item.id === messageId);
  assert.ok(turn, 'the delegated turn is in the projection');
  assert.deepEqual(projection.messages.map(message => message.text), ['Earlier question', 'Earlier answer', 'From phone', 'Phone answer']);
  assert.equal(projection.thread.latestRunId, threadId + ':run:' + messageId);
});

test('Claude live delegation supports acceptEdits, missing permissionMode, and image attachments', async (t) => {
  const { loadClaudeConversations } = await import('../bridge/claude-conversations.mjs');
  const { createServer } = require('node:net');
  const { appendFile, unlink } = require('node:fs/promises');
  const root = await mkdtemp(join(tmpdir(), 'mobilecodex-claude-live-modes-'));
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
  // No permissionMode recorded yet in the transcript.
  await writeFile(log, [
    { type: 'user', cwd: root, uuid: randomUUID(), sessionId, timestamp: past,
      message: { role: 'user', content: 'Initial' } },
  ].map(row => JSON.stringify(row)).join('\n') + '\n');
  const recordPath = join(sessionsDirectory, process.pid + '.json');
  await writeFile(recordPath, JSON.stringify({
    pid: process.pid, sessionId, cwd: root, kind: 'interactive', entrypoint: 'claude-desktop-3p',
    status: 'idle', peerProtocol: 1, messagingSocketPath: socketPath,
  }));

  const frames = [];
  let nextFrameResolve;
  let permissionMode = 'acceptEdits';
  const nextFrame = () => new Promise(resolve => { nextFrameResolve = resolve; });
  const server = createServer(socket => {
    let buffer = '';
    socket.on('data', chunk => {
      buffer += chunk;
      let index;
      while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        if (!line) continue;
        const message = JSON.parse(line);
        if (message.type !== 'user') continue;
        frames.push(message);
        const now = Date.now();
        void (async () => {
          await appendFile(log, [
            { type: 'user', cwd: root, uuid: randomUUID(), sessionId,
              timestamp: new Date(now).toISOString(), permissionMode,
              origin: { kind: 'peer', from: 'bridge:mobilelink', name: 'MobileLink', fromMode: 'prompting',
                msg_id: message.msg_id, body: 'Delivered' },
              message: { role: 'user', content: message.message.content } },
            { type: 'assistant', cwd: root, uuid: randomUUID(), sessionId,
              timestamp: new Date(now + 50).toISOString(),
              message: { role: 'assistant', content: [{ type: 'text', text: 'OK' }], stop_reason: 'end_turn' } },
          ].map(row => JSON.stringify(row)).join('\n') + '\n');
          nextFrameResolve?.();
        })().catch(() => {});
      }
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, resolve);
  });
  t.after(() => new Promise(resolve => server.close(resolve)));

  let launched = 0;
  const bridge = await loadClaudeConversations(join(root, 'state'), {
    home, configuredBinary: process.execPath,
    launch: () => { launched++; throw Error('must not spawn when delegating'); },
  });

  // 1. Missing permissionMode delegates with prompting mode
  const firstWait = nextFrame();
  await bridge.prompt(threadId, randomUUID(), 'Missing mode');
  await Promise.race([firstWait, new Promise((_, reject) => setTimeout(() => reject(Error('no first frame')), 5000))]);
  assert.equal(frames[0].pass, 'prompting');
  assert.match(frames[0].message.content, /from-mode="prompting"/);

  for (let attempt = 0; attempt < 40; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 150));
    if ((await bridge.detail(threadId)).projection.thread.status === 'completed') break;
  }

  // 2. acceptEdits + image attachment delegates with attachment path
  const secondWait = nextFrame();
  const imagePath = join(root, 'screenshot.png');
  await bridge.prompt(threadId, randomUUID(), 'Check image', [{ name: 'screenshot.png', path: imagePath, mimeType: 'image/png' }]);
  await Promise.race([secondWait, new Promise((_, reject) => setTimeout(() => reject(Error('no second frame')), 5000))]);
  assert.equal(frames[1].pass, 'prompting');
  assert.match(frames[1].message.content, /Files attached from MobileLink:/);
  assert.ok(frames[1].message.content.includes(JSON.stringify(imagePath)));
  assert.equal(launched, 0);

  // 3. A desktop session in default/plan mode also delegates; prompts stay on the desktop.
  permissionMode = 'plan';
  const thirdWait = nextFrame();
  await bridge.prompt(threadId, randomUUID(), 'Plan mode');
  await Promise.race([thirdWait, new Promise((_, reject) => setTimeout(() => reject(Error('no third frame')), 5000))]);
  assert.equal(frames[2].pass, 'prompting');
  assert.match(frames[2].message.content, /Plan mode/);
  assert.equal(launched, 0);

  for (let attempt = 0; attempt < 40; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 150));
    if ((await bridge.detail(threadId)).projection.thread.status === 'completed') break;
  }
  assert.equal((await bridge.detail(threadId)).projection.thread.status, 'completed');
});
