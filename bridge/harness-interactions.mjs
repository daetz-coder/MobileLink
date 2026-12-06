const requestKey = id => 'dsh:' + id
const supportedEvents = new Set(['approval/request', 'user-questions/request'])

export function harnessInteractions(client) {
  const watchers = new Map()
  const requests = new Map()
  let close, clientId
  function notify(threadId) {
    for (const callback of watchers.get(threadId) ?? []) callback(true)
  }
  function forget(entry) {
    if (requests.get(requestKey(entry.eventId)) !== entry) return
    requests.delete(requestKey(entry.eventId))
    notify(entry.threadId)
  }
  function acknowledge(entry, outcome) {
    return client.answerInteraction({ clientId: entry.clientId, eventId: entry.eventId, outcome })
  }
  function delegate(entry) {
    void acknowledge(entry, { kind: 'next' }).catch(() => close?.())
  }
  function connect() {
    if (close || !watchers.size) return
    close = client.followInteractions(frame => {
      if (frame.type === 'ready') {
        clientId = frame.clientId
        return
      }
      if (frame.type === 'cancel') {
        const entry = requests.get(requestKey(frame.eventId))
        if (entry) forget(entry)
        return
      }
      if (frame.type !== 'waterfall' || !clientId) return
      const { eventId, event, request } = frame
      const threadId = 'dsh:' + frame.agentId
      const entry = { eventId, clientId, threadId, event, request, createdAt: new Date().toISOString() }
      if (!watchers.has(threadId) || !supportedEvents.has(event) ||
          (event === 'user-questions/request' && (request.wait?.timed ||
            !Array.isArray(request.questions) || !request.questions.length ||
            request.questions.some(question => question.intent || !question.id?.trim() ||
              !question.question?.trim() || question.options?.some(option => !option.label?.trim()))))) {
        delegate(entry)
        return
      }
      requests.set(requestKey(eventId), entry)
      notify(threadId)
    }, () => {
      close = undefined
      clientId = undefined
      for (const entry of requests.values()) forget(entry)
    })
  }
  return {
    watch(threadId, callback) {
      let callbacks = watchers.get(threadId)
      if (!callbacks) watchers.set(threadId, callbacks = new Set())
      callbacks.add(callback)
      connect()
      return () => {
        callbacks.delete(callback)
        if (callbacks.size) return
        watchers.delete(threadId)
        if (!watchers.size) {
          close?.()
          return
        }
        for (const entry of requests.values()) {
          if (entry.threadId !== threadId || entry.resolving) continue
          forget(entry)
          delegate(entry)
        }
      }
    },
    connect,
    project(snapshot) {
      const p = snapshot.projection
      for (const entry of requests.values()) {
        if (entry.threadId !== p.thread.id) continue
        const { eventId, createdAt, request } = entry
        const requestId = requestKey(eventId)
        const kind = entry.event === 'approval/request' ? 'permission' : 'user_input'
        const ordinal = p.turnItems.length
        const base = {
          id: 'dsh-request:' + eventId, threadId: p.thread.id, runId: p.thread.activeRunId,
          nodeId: null, providerThreadId: null, providerTurnId: null, nativeItemRef: null,
          parentItemId: null, ordinal, status: 'waiting', title: null,
          startedAt: createdAt, completedAt: null, updatedAt: createdAt, requestId,
        }
        p.runtimeRequests.push({
          id: requestId, nodeId: base.id, providerTurnId: null, nativeRequestRef: null,
          kind, status: 'pending', responseCapability: { type: 'live', providerSessionId: p.thread.id },
          createdAt, resolvedAt: null,
        })
        const tool = request.callId && p.turnItems.find(item => item.nativeItemRef?.nativeId === request.callId)
        const item = kind === 'permission'
          ? { ...base, type: 'approval_request', requestKind: kind,
              prompt: typeof tool?.input === 'string' ? tool.input : tool?.input ? JSON.stringify(tool.input) : request.toolName, reason: request.reason }
          : { ...base, type: 'user_input_request', questions: request.questions.map(question => ({
              id: question.id, question: question.question,
              header: question.header?.trim() || question.question,
              options: (question.options ?? []).map(option => ({ ...option, description: option.description ?? option.label })),
              allowCustomAnswer: true,
              ...(question.multiSelect === true ? { multiSelect: true } : {}),
            })) }
        p.turnItems.push(item)
        p.visibleTurnItems.push({
          position: ordinal, visibility: 'local', sourceThreadId: p.thread.id, sourceItemId: item.id, item,
        })
      }
      return snapshot
    },
    summary(threadId) {
      for (const entry of requests.values()) {
        if (entry.threadId === threadId) return {
          id: requestKey(entry.eventId), createdAt: entry.createdAt,
          kind: entry.event === 'approval/request' ? 'permission' : 'user_input',
        }
      }
      return null
    },
    async respond(command) {
      const entry = requests.get(command.requestId)
      if (entry?.threadId !== command.threadId || entry.resolving)
        throw Error('The Harness request has already closed')
      let value
      if (entry.event === 'approval/request') {
        if (command.decision !== 'accept' && command.decision !== 'decline')
          throw Error('Choose allow once or decline')
        value = command.decision === 'accept' ? 'allowed-once' : 'rejected'
      } else {
        if (Object.keys(command.attachmentsByQuestionId ?? {}).length) throw Error('This Harness question accepts text only')
        value = { answers: entry.request.questions.map(question => {
          const input = command.answers?.[question.id]
          const values = Array.isArray(input) ? input : typeof input === 'string' ? [input] : input?.answers
          if (!values?.length || values.some(answer => typeof answer !== 'string' || !answer.trim()) ||
              (!question.multiSelect && values.length !== 1))
            throw Error('A Harness question is unanswered')
          const labels = new Set(question.options?.map(option => option.label))
          const selected = values.filter(answer => labels.has(answer))
          const custom = values.filter(answer => !labels.has(answer))
          return { id: question.id, selected, ...(custom.length ? { custom: custom.join('\n') } : {}) }
        }) }
      }
      entry.resolving = true
      try {
        await acknowledge(entry, { kind: 'result', value })
        forget(entry)
      } finally {
        entry.resolving = false
        if (!watchers.has(entry.threadId) && requests.get(command.requestId) === entry) {
          forget(entry)
          delegate(entry)
        }
      }
    },
  }
}
