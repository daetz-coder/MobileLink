const cacheLimit = 24 * 1024 * 1024;

export function threadSearchReader(readDetail) {
  const cache = new Map();
  const loading = new Map();
  let cacheSize = 0;
  async function readMessages(threadId, client, signal) {
    const pages = [];
    const cursors = new Set();
    let cursor = null;
    do {
      signal?.throwIfAborted();
      cursors.add(cursor);
      const { projection, historyCursor } = await readDetail(threadId, client, cursor);
      signal?.throwIfAborted();
      pages.push(projection.visibleTurnItems.flatMap(({ item }) => {
        if (!["user_message", "assistant_message"].includes(item.type) || !item.text) return [];
        return [{ id: item.messageId, runId: item.runId ?? null, text: item.text, lowerText: item.text.toLowerCase(),
          source: item.type === "user_message" ? "user" : "assistant", createdAt: item.createdAt ?? null }];
      }));
      cursor = historyCursor;
    } while (cursor && !cursors.has(cursor));
    const messages = new Map();
    // Details return the most recent page first, with messages in chronological order on each page.
    for (const page of pages.reverse()) {
      for (const message of page) messages.set(message.id, message);
    }
    return [...messages.values()];
  }
  function read(thread, client, signal) {
    const cacheable = thread.status !== "running" && thread.updatedAt;
    const key = cacheable ? JSON.stringify([thread.id, thread.updatedAt]) : null;
    if (key !== null && cache.has(key)) return Promise.resolve(cache.get(key).messages);
    // A cancelled search must not poison a concurrent reader of the same chat.
    if (!signal && key !== null && loading.has(key)) return loading.get(key);
    const request = readMessages(thread.id, client, signal).then((messages) => {
      const size = messages.reduce((sum, item) => sum + item.text.length * 4 + 128, 0);
      if (key !== null && size <= cacheLimit) {
        if (cache.has(key)) return messages;
        while (cacheSize + size > cacheLimit || cache.size >= 512) {
          const oldest = cache.keys().next().value;
          cacheSize -= cache.get(oldest).size;
          cache.delete(oldest);
        }
        cache.set(key, { messages, size });
        cacheSize += size;
      }
      return messages;
    }).finally(() => { if (!signal && key !== null) loading.delete(key); });
    if (!signal && key !== null) loading.set(key, request);
    return request;
  }

  return {
    async search(threads, input, signal, client) {
      const query = cleanQuery(input);
      const limit = Number.isInteger(input.limit) ? Math.min(Math.max(input.limit, 1), 50) : 30;
      if (input.titlesOnly === true) return { matches: [] };
      const projectIds = Array.isArray(input.projectIds) ? new Set(input.projectIds) : null;
      const candidates = threads.filter((thread) => !thread.deletedAt && (!projectIds || projectIds.has(thread.projectId)));
      const matches = [];
      let successful = 0;
      let failedThreads = 0;
      let lastError;
      for (let index = 0; index < candidates.length && matches.length < limit && !signal.aborted; index += 4) {
        const batch = await Promise.allSettled(candidates.slice(index, index + 4).map(async (thread) => {
          if (signal.aborted) return null;
          const messages = await read(thread, client, signal);
          let hits = 0;
          let best;
          for (const message of messages) {
            const position = message.lowerText.indexOf(query);
            if (position < 0) continue;
            hits++;
            best = { message, position };
          }
          if (!best) return null;
          const { message, position } = best;
          const start = Math.max(0, position - 70);
          const end = start + 238;
          const snippet = (start > 0 ? "…" : "") + message.text.slice(start, end) + (end < message.text.length ? "…" : "");
          return { threadId: thread.id, projectId: thread.projectId, source: message.source, snippet,
            messageId: message.id, messageCreatedAt: message.createdAt, hits };
        }));
        for (const item of batch) {
          if (item.status === "rejected") { failedThreads++; lastError = item.reason; continue; }
          successful++;
          if (item.value) matches.push(item.value);
        }
      }
      if (signal.aborted) return { matches: [] };
      if (lastError && successful === 0) throw lastError;
      return { matches: matches.slice(0, limit), ...(failedThreads ? { failedThreads } : {}) };
    },
    async find(thread, input, snapshotSequence, client) {
      const query = cleanQuery(input);
      const groups = [];
      let totalMatches = 0;
      for (const message of await read(thread, client)) {
        const text = message.lowerText;
        let count = 0;
        for (let offset = text.indexOf(query); offset !== -1; offset = text.indexOf(query, offset + query.length)) {
          count++;
        }
        if (count === 0) continue;
        groups.push({ entryId: message.id, runId: message.runId, startIndex: totalMatches, count });
        totalMatches += count;
      }
      if (totalMatches === 0) return { complete: true, snapshotSequence, totalMatches, activeIndex: 0, match: null };
      const start = input.start && groups.find((group) => group.entryId === input.start.entryId);
      const index = Number.isInteger(input.index) ? input.index :
        start ? start.startIndex + Math.min(start.count - 1, Math.max(0, input.start.occurrence ?? 0)) : 0;
      const requestedIndex = index + (Number.isInteger(input.offset) ? input.offset : 0);
      const activeIndex = ((requestedIndex % totalMatches) + totalMatches) % totalMatches;
      const groupIndex = groups.findIndex((group) => activeIndex < group.startIndex + group.count);
      const { entryId, runId, startIndex } = groups[groupIndex];
      return { complete: true, snapshotSequence, totalMatches, activeIndex,
        match: { entryId, runId, occurrence: activeIndex - startIndex },
        navigation: groups.slice(Math.max(0, groupIndex - 8), groupIndex + 9) };
    },
  };
}

function cleanQuery(input) {
  const query = typeof input?.query === "string" ? input.query.trim().toLowerCase() : "";
  if (!query) throw Error("A search query is required");
  return query;
}
