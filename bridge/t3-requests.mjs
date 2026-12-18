const kinds = new Map([
  ["item/commandExecution/requestApproval", "command"],
  ["item/fileChange/requestApproval", "file-change"],
  ["item/permissions/requestApproval", "permission"],
  ["item/tool/requestUserInput", "user_input"],
]);

// Request ids belong to a specific daemon socket. Keep them out of persisted state.
export function mobileRequests() {
  const pending = new Map();
  return {
    observe(event) {
      if (event.method === "serverRequest/resolved") {
        const id = String(event.params?.requestId);
        const threadId = pending.get(id)?.event.params.threadId;
        pending.delete(id);
        return threadId;
      }
      if (event.id == null || !kinds.has(event.method) || !event.params?.threadId) return;
      const id = String(event.id);
      if (pending.has(id)) return;
      pending.set(id, { event, createdAt: new Date().toISOString() });
      return event.params.threadId;
    },
    summaries() {
      return [...pending].map(([id, { event, createdAt }]) => ({
        threadId: event.params.threadId,
        request: { id, kind: kinds.get(event.method), createdAt },
      }));
    },
    has(threadId, requestId) {
      return pending.get(requestId)?.event.params.threadId === threadId;
    },
    project(snapshot, projected = new Set()) {
      const p = snapshot.projection;
      for (const [requestId, { event, createdAt }] of pending) {
        const params = event.params;
        if (params.threadId !== p.thread.id || projected.has(requestId)) continue;
        projected.add(requestId);
        const kind = kinds.get(event.method);
        const base = {
          id: "request:" + requestId,
          threadId: p.thread.id,
          runId: params.turnId ?? null,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: Math.max(p.turnItems.length, (p.turnItems.at(-1)?.ordinal ?? -1) + 1, (snapshot.latestLocalTurnOrdinal ?? -1) + 1),
          status: "waiting",
          title: null,
          startedAt: createdAt,
          completedAt: null,
          updatedAt: createdAt,
          requestId,
        };
        p.runtimeRequests.push({
          id: requestId,
          nodeId: params.itemId || base.id,
          providerTurnId: null,
          nativeRequestRef: null,
          kind,
          status: "pending",
          responseCapability: { type: "live", providerSessionId: p.thread.id },
          createdAt,
          resolvedAt: null,
        });
        const item =
          kind === "user_input"
            ? {
                ...base,
                type: "user_input_request",
                questions: params.questions.map((q) => ({
                  ...q,
                  options: (q.options || []).map((o) => ({
                    ...o,
                    description: o.description || o.label,
                  })),
                  allowCustomAnswer: true,
                })),
              }
            : {
                ...base,
                type: "approval_request",
                requestKind: kind,
                prompt: params.command || JSON.stringify(params, null, 2),
                reason: params.reason || undefined,
                options: [
                  { decision: "accept", label: "允许本次" },
                  { decision: "decline", label: "拒绝" },
                ],
              };
        p.turnItems.push(item);
        p.visibleTurnItems.push({
          position: p.visibleTurnItems.length,
          visibility: "local",
          sourceThreadId: p.thread.id,
          sourceItemId: item.id,
          item,
        });
      }
      return snapshot;
    },
    respond(client, c) {
      const entry = pending.get(c.requestId);
      if (!entry || entry.event.params.threadId !== c.threadId)
        throw Error("This request has already closed.");
      const { method, params, id } = entry.event;
      let response;
      if (kinds.get(method) === "user_input") {
        const answers = {};
        for (const question of params.questions) {
          const a = c.answers?.[question.id];
          const values = Array.isArray(a) ? a : typeof a === "string" ? [a] : a?.answers;
          if (
            !Array.isArray(values) ||
            !values.length ||
            !values.every((x) => typeof x === "string")
          )
            throw Error("A question is unanswered.");
          answers[question.id] = { answers: values };
        }
        response = { answers };
      } else {
        if (!["accept", "decline"].includes(c.decision))
          throw Error("Choose allow once or decline.");
        response =
          method === "item/permissions/requestApproval"
            ? { permissions: c.decision === "accept" ? params.permissions : {}, scope: "turn" }
            : { decision: c.decision };
      }
      client.respond(id, response);
      pending.delete(c.requestId);
    },
  };
}
