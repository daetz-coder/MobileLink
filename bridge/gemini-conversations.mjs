import { createHash, randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, rename, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { geminiWeb } from './gemini-web.mjs'
import { geminiDesktop } from './gemini-desktop.mjs'
import { geminiPermissionRequests } from './gemini-permissions.mjs'
import { queueRunId, threadShell } from './t3-desktop.mjs'
import { withAttachmentPaths } from './thread-uploads.mjs'
import {
  applyRunSummary, bridgeProject, chatSeconds, chatTimestamp, chatUuid,
  conversationTurn, createBridgeSubscriptions, createBridgeThread, createSessionStore,
  dispatchBridgeCommand, paginateDetail, queuePrompt, saveBridgeRow, selectBridgeModel,
} from './chat-bridge-core.mjs'

const prefix = 'gemini:'
const driver = 'gemini'
const label = 'Gemini Desktop'
const defaultModelSlug = 'gemini-desktop'
const runtimeModes = ['approval-required', 'full-access']
const defaultRuntimeMode = 'approval-required'
const emptyWorkspaceTtlMs = 5 * 60_000
const sidebarSyncIntervalMs = 30_000
const desktopListIntervalMs = 5_000
const idleDesktopListIntervalMs = 30_000
const autoSyncIntervalMs = 6_000
const detailPollIntervalMs = 5_000
const turnDedupeWindow = 30
export const isGeminiThread = id => typeof id === 'string' && id.startsWith(prefix) && chatUuid.test(id.slice(prefix.length))

function deterministicUuid(seed) {
  const hex = createHash('sha256').update(seed).digest('hex').slice(0, 32)
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`
}

function matchProjectRoot(workspaceName, projectRoots) {
  const target = typeof workspaceName === 'string' ? workspaceName.trim() : ''
  if (!target || !Array.isArray(projectRoots) || projectRoots.length === 0) return null
  const uniqueRoots = [...new Set(projectRoots.filter(root => typeof root === 'string' && root.trim()))]
  const exactPath = uniqueRoots.find(root => root === target)
  if (exactPath) return exactPath
  const matches = uniqueRoots.filter(root => basename(root).toLowerCase() === target.toLowerCase())
  return matches.length === 1 ? matches[0] : null
}

function createWorkspaceCache(filePath) {
  const entries = new Map()
  try {
    const raw = JSON.parse(readFileSync(filePath, 'utf8'))
    if (raw && typeof raw === 'object') {
      for (const [id, entry] of Object.entries(raw)) {
        if (entry && typeof entry.workspace === 'string') entries.set(id, entry)
      }
    }
  } catch {}
  let writeChain = Promise.resolve()
  let saveScheduled = false
  let stopped = false
  function save() {
    if (stopped || saveScheduled) return
    saveScheduled = true
    writeChain = writeChain.then(async () => {
      saveScheduled = false
      try {
        await mkdir(join(filePath, '..'), { recursive: true, mode: 0o700 })
        const temp = filePath + '.tmp'
        await writeFile(temp, JSON.stringify(Object.fromEntries(entries)), { mode: 0o600 })
        await rename(temp, filePath)
      } catch {}
    })
  }
  function set(id, workspace, title) {
    const prev = entries.get(id)
    const nextWorkspace = typeof workspace === 'string' ? workspace.trim() : ''
    const nextTitle = typeof title === 'string' ? title : (prev?.title ?? '')
    const changed = !prev || prev.workspace !== nextWorkspace || prev.title !== nextTitle
    entries.set(id, { workspace: nextWorkspace, title: nextTitle, checkedAt: Date.now() })
    return changed
  }
  return { entries, set, save, close() { stopped = true; return writeChain } }
}

function buildModels(discoveredNames) {
  const seen = new Set([defaultModelSlug])
  const entries = [{
    slug: defaultModelSlug,
    name: 'Desktop (Follow Mac)',
    isCustom: false,
    isDefault: true,
    supportedRuntimeModes: runtimeModes,
    capabilities: null,
  }]
  const configured = [
    ...(process.env.MOBILELINK_GEMINI_MODELS ?? '').split(','),
    process.env.MOBILELINK_GEMINI_MODEL ?? '',
    ...discoveredNames,
  ]
  for (const raw of configured) {
    const name = typeof raw === 'string' ? raw.trim() : ''
    if (!name || seen.has(name)) continue
    seen.add(name)
    entries.push({
      slug: name,
      name,
      isCustom: false,
      isDefault: false,
      supportedRuntimeModes: runtimeModes,
      capabilities: null,
    })
  }
  return entries
}

function turnPromptText(turn) {
  const user = turn?.items?.find(item => item.type === 'userMessage')
  if (!user) return ''
  return (user.content ?? [])
    .filter(part => part?.type === 'text' && typeof part.text === 'string')
    .map(part => part.text)
    .join('\n')
    .trim()
}

function turnAnswerText(turn) {
  return (turn?.items ?? [])
    .filter(item => item.type === 'agentMessage' && typeof item.text === 'string')
    .map(item => item.text)
    .join('\n\n')
    .trim()
}

const sanitizeGeminiText = value => typeof value === 'string'
  ? value.replace(/[\uFFFC\uFEFF]/g, '')
  : ''

// Desktop activity rows: a thinking headline plus Gemini's plan/activity steps.
function applyProcessStatus(current, event) {
  const summary = sanitizeGeminiText(event.summary).trim().slice(0, 500)
  const steps = (Array.isArray(event.steps) ? event.steps : [])
    .map(step => sanitizeGeminiText(step).trim())
    .filter(Boolean)
    .map(step => step.slice(0, 300)).slice(0, 20)
  const key = summary + '\u0000' + steps.join('\u0001')
  if (key === current.statusKey) return false
  current.statusKey = key
  const items = current.turn.items
  const reasoningId = current.turn.id + ':reasoning'
  const existing = items.find(item => item.id === reasoningId)
  if (summary) {
    if (existing) existing.content = [summary]
    else items.push({
      type: 'reasoning', id: reasoningId, summary: [], content: [summary],
      status: 'inProgress', at: current.job.at,
    })
  }
  const stepPrefix = current.turn.id + ':step:'
  if (steps.length) {
    for (let index = items.length - 1; index >= 0; index--) {
      if (String(items[index].id).startsWith(stepPrefix)) items.splice(index, 1)
    }
    steps.forEach((text, index) => items.push({
      type: 'claudeTool', id: stepPrefix + index, tool: text, arguments: {}, output: '',
      status: 'inProgress', at: current.job.at,
    }))
  }
  return true
}

// A stored in-progress desktop turn keeps the thread running even when an older
// phone job is still the last recorded job.
function applyGeminiSummary(thread, row) {
  applyRunSummary(thread, row)
  if (!thread.pendingRuntimeRequest && row.desktopApproval) {
    thread.pendingRuntimeRequest = row.desktopApproval.summary()
  }
  const waiting = row.waitingForMacUnlock && row.data.queue[0]
  if (waiting) {
    thread.waitingForMacUnlock = true
    thread.status = 'queued'
    thread.latestRunId = queueRunId(waiting)
    thread.latestRunRequestedAt = waiting.requestedAt
    thread.latestRunStartedAt = null
    thread.latestRunCompletedAt = null
    thread.lastError = null
    return
  }
  const last = row.data?.turns?.at(-1)
  if (!row.running && (row.desktopRunning || last?.status === 'inProgress' || thread.pendingRuntimeRequest)) {
    thread.status = 'running'
    if (!thread.activeRunId) {
      thread.activeRunId = last?.status === 'inProgress'
        ? last.id
        : (row.data?.last?.status === 'running' ? conversationTurn(row.id, row.data.last.id, '', row.data.last.at).id : (row.id + ':run:' + row.id + ':desktop'))
    }
    if (!thread.latestRunId) {
      thread.latestRunId = thread.activeRunId
      thread.latestRunStartedAt = row.data?.last?.at ?? new Date(row.updatedAt * 1000).toISOString()
      thread.latestRunCompletedAt = null
    }
  }
}

function buildImportedTurn(id, entry, previous = null) {
  const text = sanitizeGeminiText(entry?.text).trim()
  const answer = sanitizeGeminiText(entry?.answer).trim()
  const summary = sanitizeGeminiText(entry?.summary).trim().slice(0, 500)
  const steps = (Array.isArray(entry?.steps) ? entry.steps : [])
    .map(step => sanitizeGeminiText(step).trim())
    .filter(Boolean)
    .map(step => step.slice(0, 300)).slice(0, 20)
  const inProgress = entry?.status === 'inProgress'
  const now = chatTimestamp()
  const base = previous
    ? { ...previous, items: previous.items.filter(item => item.type === 'userMessage') }
    : conversationTurn(id, randomUUID(), text, now)
  const at = previous ? new Date(previous.startedAt * 1000).toISOString() : now
  const itemStatus = inProgress ? 'inProgress' : 'completed'
  if (summary) {
    base.items.push({
      type: 'reasoning', id: base.id + ':reasoning', summary: [], content: [summary],
      status: itemStatus, at,
    })
  }
  steps.forEach((stepText, index) => {
    base.items.push({
      type: 'claudeTool', id: base.id + ':step:' + index, tool: stepText,
      arguments: {}, output: '', status: itemStatus, at,
    })
  })
  if (answer) {
    base.items.push({
      type: 'agentMessage', id: base.id + ':answer', text: answer, streaming: inProgress,
    })
  }
  base.status = inProgress ? 'inProgress' : 'completed'
  base.completedAt = inProgress ? null : chatSeconds(now)
  return base
}

function turnFingerprint(turn) {
  const normalized = value => String(value ?? '').replace(/\s+/g, ' ').trim()
  const reasoning = (turn?.items ?? [])
    .filter(item => item.type === 'reasoning')
    .flatMap(item => item.content ?? [])
    .map(normalized).join('\u0001')
  const steps = (turn?.items ?? [])
    .filter(item => item.type === 'claudeTool')
    .map(item => normalized(item.tool)).join('\u0001')
  return [
    normalized(turnPromptText(turn)),
    normalized(turnAnswerText(turn)),
    turn?.status ?? 'completed',
    reasoning,
    steps,
  ].join('\u0000')
}

const normalizeText = value => String(value ?? '').replace(/\s+/g, ' ').trim()

function answersOverlap(a, b) {
  if (!a || !b) return false
  if (a === b) return true
  const shorter = a.length <= b.length ? a : b
  const longer = a.length <= b.length ? b : a
  if (shorter.length < 16) return false
  return longer.includes(shorter)
}

function sanitizeTurn(turn) {
  if (!turn || !Array.isArray(turn.items)) return { turn, changed: false }
  let changed = false
  const items = turn.items.map(item => {
    if (!item || typeof item !== 'object') return item
    if (item.type === 'agentMessage' && typeof item.text === 'string') {
      const next = sanitizeGeminiText(item.text)
      if (next !== item.text) { changed = true; return { ...item, text: next } }
    } else if (item.type === 'reasoning') {
      let rChanged = false
      const nextItem = { ...item }
      if (Array.isArray(item.content)) {
        nextItem.content = item.content.map(part => {
          if (typeof part !== 'string') return part
          const next = sanitizeGeminiText(part)
          if (next !== part) rChanged = true
          return next
        })
      }
      if (Array.isArray(item.summary)) {
        nextItem.summary = item.summary.map(part => {
          if (typeof part !== 'string') return part
          const next = sanitizeGeminiText(part)
          if (next !== part) rChanged = true
          return next
        })
      }
      if (typeof item.text === 'string') {
        const next = sanitizeGeminiText(item.text)
        if (next !== item.text) { rChanged = true; nextItem.text = next }
      }
      if (rChanged) { changed = true; return nextItem }
    } else if (item.type === 'claudeTool' && typeof item.tool === 'string') {
      const next = sanitizeGeminiText(item.tool)
      if (next !== item.tool) { changed = true; return { ...item, tool: next } }
    } else if (item.type === 'userMessage' && Array.isArray(item.content)) {
      let uChanged = false
      const content = item.content.map(part => {
        if (part?.type !== 'text' || typeof part.text !== 'string') return part
        const next = sanitizeGeminiText(part.text)
        if (next !== part.text) { uChanged = true; return { ...part, text: next } }
        return part
      })
      if (uChanged) { changed = true; return { ...item, content } }
    }
    return item
  })
  return changed ? { turn: { ...turn, items }, changed: true } : { turn, changed: false }
}

function compactTurns(turns, accepted = []) {
  if (!Array.isArray(turns) || turns.length === 0) {
    return { turns: [], removed: 0, cleaned: 0 }
  }
  // Phone submissions have distinct identities even if both question and answer repeat.
  const phoneIds = new Set(accepted)
  const isPhone = turn => turn.origin === 'phone' ||
    turn.items?.some(item => item.type === 'userMessage' && phoneIds.has(item.id))
  const result = []
  let removed = 0
  let cleaned = 0
  for (const rawTurn of turns) {
    const sanitized = sanitizeTurn(rawTurn)
    const turn = sanitized.turn
    if (sanitized.changed) cleaned++
    if (isPhone(turn)) {
      result.push(turn)
      continue
    }
    const normText = normalizeText(turnPromptText(turn))
    const normAns = normalizeText(turnAnswerText(turn))
    const hasActivity = (turn?.items ?? []).some(item => item.type === 'reasoning' || item.type === 'claudeTool')
    if (!normText && !normAns && !hasActivity) {
      removed++
      continue
    }
    const start = Math.max(0, result.length - turnDedupeWindow)
    let matchedIdx = -1
    for (let i = result.length - 1; i >= start; i--) {
      const prev = result[i]
      const prevText = normalizeText(turnPromptText(prev))
      const prevAns = normalizeText(turnAnswerText(prev))
      if (!normText) {
        if ((normAns && answersOverlap(prevAns, normAns)) || (!normAns && !prevText && prev.status === turn.status)) {
          matchedIdx = i
          break
        }
      } else if (prevText === normText) {
        if (normAns === prevAns || answersOverlap(prevAns, normAns) || !normAns || !prevAns) {
          matchedIdx = i
          break
        }
      } else if (!prevText && normAns && answersOverlap(prevAns, normAns)) {
        matchedIdx = i
        break
      }
    }
    if (matchedIdx >= 0) {
      const prev = result[matchedIdx]
      const prevText = normalizeText(turnPromptText(prev))
      const prevAns = normalizeText(turnAnswerText(prev))
      const preferNext = (!prevText && Boolean(normText)) ||
        (normText === prevText && normAns.length > prevAns.length) ||
        (normText === prevText && prev.status === 'inProgress' && turn.status !== 'inProgress')
      if (preferNext && !isPhone(prev)) result[matchedIdx] = turn
      removed++
      continue
    }
    result.push(turn)
  }
  return { turns: result, removed, cleaned }
}

function mergeImportedTurns(id, existingTurns, desktopTurns) {
  const existing = Array.isArray(existingTurns) ? [...existingTurns] : []
  if (!Array.isArray(desktopTurns) || desktopTurns.length === 0) {
    return { turns: existing, added: 0, updated: 0 }
  }
  const known = new Set(existing.map(turn => `${normalizeText(turnPromptText(turn))}\u0000${normalizeText(turnAnswerText(turn))}`))
  let added = 0, updated = 0
  for (const entry of desktopTurns) {
    const text = sanitizeGeminiText(entry?.text).trim()
    const answer = sanitizeGeminiText(entry?.answer).trim()
    const summary = sanitizeGeminiText(entry?.summary).trim()
    const hasSteps = Array.isArray(entry?.steps) && entry.steps.length > 0
    if (!text && !answer && !summary && !hasSteps) continue
    const normText = normalizeText(text)
    const normAns = normalizeText(answer)
    const windowStart = Math.max(0, existing.length - turnDedupeWindow)

    // Never append prompt-less scrollback fragments that overlap an existing turn.
    if (!normText) {
      let matchedIdx = -1
      for (let i = existing.length - 1; i >= windowStart; i--) {
        const prevAns = normalizeText(turnAnswerText(existing[i]))
        if (normAns && answersOverlap(prevAns, normAns)) {
          matchedIdx = i
          break
        }
      }
      if (matchedIdx >= 0) {
        const prev = existing[matchedIdx]
        const prevAns = normalizeText(turnAnswerText(prev))
        if (normAns.length > prevAns.length) {
          const nextTurn = buildImportedTurn(id, entry, prev)
          if (turnFingerprint(nextTurn) !== turnFingerprint(prev)) {
            existing[matchedIdx] = nextTurn
            known.add(`${normalizeText(turnPromptText(prev))}\u0000${normAns}`)
            updated++
          }
        }
        continue
      }
      if (!normAns) continue
    }

    let inProgressIdx = -1
    for (let i = existing.length - 1; i >= windowStart; i--) {
      const turn = existing[i]
      if (normalizeText(turnPromptText(turn)) === normText &&
          (turn.status === 'inProgress' || (!turnAnswerText(turn) && answer))) {
        inProgressIdx = i
        break
      }
    }
    if (inProgressIdx >= 0) {
      const nextTurn = buildImportedTurn(id, entry, existing[inProgressIdx])
      if (turnFingerprint(nextTurn) !== turnFingerprint(existing[inProgressIdx])) {
        existing[inProgressIdx] = nextTurn
        known.add(`${normText}\u0000${normAns}`)
        updated++
      }
      continue
    }

    let recentMatchIdx = -1
    for (let i = existing.length - 1; i >= windowStart; i--) {
      const prev = existing[i]
      if (normalizeText(turnPromptText(prev)) !== normText) continue
      const prevAns = normalizeText(turnAnswerText(prev))
      if (!normAns && prevAns) {
        recentMatchIdx = i
        break
      }
      if (prevAns && normAns && answersOverlap(prevAns, normAns)) {
        recentMatchIdx = i
        break
      }
    }
    if (recentMatchIdx >= 0) {
      const prev = existing[recentMatchIdx]
      const prevAns = normalizeText(turnAnswerText(prev))
      if (normAns.length > prevAns.length) {
        const nextTurn = buildImportedTurn(id, entry, prev)
        if (turnFingerprint(nextTurn) !== turnFingerprint(prev)) {
          existing[recentMatchIdx] = nextTurn
          known.add(`${normText}\u0000${normAns}`)
          updated++
        }
      }
      continue
    }

    const key = `${normText}\u0000${normAns}`
    if (known.has(key)) continue
    known.add(key)
    existing.push(buildImportedTurn(id, entry))
    added++
  }
  return { turns: existing, added, updated }
}

export async function loadGeminiConversations(state, { run, web = geminiWeb(state) } = {}) {
  if (!run && (process.platform !== 'darwin' || !existsSync('/Applications/Gemini.app'))) return
  run ??= geminiDesktop(state)
  let revision = 0, closed = false, importing = false, scanning = false, active, approving
  let available = false, macLocked = false, unlockTimer, lockRevision = 0
  // A blocked new chat must not starve an unrelated, already-bound conversation.
  const deferredUntilUnlock = new Set()
  function webAnchor(data) {
    // Legacy locked sends never reached Gemini. Match the preceding real exchange,
    // but never replay the failed message itself or skip a partial reply.
    const last = data.turns?.findLast(turn => turn.status !== 'failed' || turnAnswerText(turn))
    if (!data.desktopId || last?.status !== 'completed' || !web.connected() ||
        (data.model && data.model !== defaultModelSlug) || process.env.MOBILELINK_GEMINI_MODEL) return null
    const next = data.queue[0]
    if (next?.images?.length || next?.text?.includes('Files attached from MobileLink:')) return null
    const query = turnPromptText(last), answer = turnAnswerText(last)
    if (!query || !answer) return null
    const title = workspaceCache.entries.get(data.desktopId)?.title || data.title
    if (!data.webPath && !title) return null
    return { query, answer, title, path: data.webPath }
  }
  function needsUnlock(id, data) {
    return macLocked && (deferredUntilUnlock.has(id) || !webAnchor(data))
  }
  const discoveredModels = new Set()
  let lastDesktopInfo = null
  let lastDesktopInfoAt = 0
  let lastDesktopInfoHasUsage = false
  let lastUsage = null
  let lastUsageAt = 0
  let lastActiveUsageAt = 0
  let usageInFlight = null
  let lastDesktopListAt = 0
  function hasUsageValues(value) {
    return Boolean(value && typeof value === 'object' &&
      (Number.isFinite(value.session) || Number.isFinite(value.weekly)))
  }
  let lastSidebarSyncAt = 0
  let sidebarSyncPromise = null
  let listInFlight = null
  let listInFlightIncludesUsage = false
  const bgControllers = new Set()
  const bgWaiters = new Set()
  function notifyBgIdle() {
    if (bgControllers.size > 0) return
    for (const resolve of bgWaiters) resolve()
    bgWaiters.clear()
  }
  function startBackground() {
    const controller = new AbortController()
    bgControllers.add(controller)
    return {
      signal: controller.signal,
      done() {
        bgControllers.delete(controller)
        notifyBgIdle()
      },
    }
  }
  function abortBackground() {
    for (const controller of bgControllers) controller.abort()
  }
  function waitBackground(timeoutMs = 300) {
    if (bgControllers.size === 0 && !importing && !scanning && !listInFlight) return Promise.resolve()
    return new Promise(resolve => {
      const finish = () => {
        clearTimeout(timer)
        bgWaiters.delete(finish)
        resolve()
      }
      const timer = setTimeout(finish, timeoutMs)
      timer.unref?.()
      bgWaiters.add(finish)
    })
  }
  const autoSyncedHistory = new Map()
  const desktopRunning = new Set()
  const pendingHistorySync = new Set()
  const desktopApprovals = new Map()
  function clearDesktopApproval(id) {
    const existing = desktopApprovals.get(id)
    if (!existing) return false
    existing.permissions.clear()
    desktopApprovals.delete(id)
    return true
  }
  function syncDesktopApproval(id, desktopId, approval, turnId) {
    if (!approval || typeof approval !== 'object' || typeof approval.fingerprint !== 'string' || !approval.fingerprint) {
      return clearDesktopApproval(id)
    }
    const current = desktopApprovals.get(id)
    if (current && current.fingerprint === approval.fingerprint) return false
    clearDesktopApproval(id)
    const requestId = randomUUID()
    const permissions = geminiPermissionRequests(id, turnId ?? null)
    permissions.observe({
      type: 'approval',
      requestId,
      title: approval.title,
      detail: approval.detail,
      buttons: approval.buttons,
    }, () => {})
    desktopApprovals.set(id, { fingerprint: approval.fingerprint, requestId, permissions, desktopId })
    return true
  }
  const workspaceCache = createWorkspaceCache(join(state, 'gemini', 'workspace-cache.json'))
  const store = createSessionStore({
    directory: join(state, 'gemini', 'sessions'), prefix, isId: id => chatUuid.test(id),
    onSave: () => { revision++ },
  })
  const { overrides } = store
  const { follow: baseFollow, notify, onCatalogChange } = createBridgeSubscriptions()
  const watchedThreads = new Map()
  let detailPollTimer = null
  let detailPollRunning = false
  function scheduleDetailPoll() {
    if (watchedThreads.size === 0 || closed || detailPollTimer || detailPollRunning) return
    detailPollTimer = setTimeout(() => {
      detailPollTimer = null
      if (watchedThreads.size === 0 || closed) return
      if (active || importing || scanning || listInFlight) {
        scheduleDetailPoll()
        return
      }
      detailPollRunning = true
      void (async () => {
        try {
          const info = await desktopInfo().catch(() => null)
          if (!info || active || importing || scanning || closed) return
          for (const id of watchedThreads.keys()) {
            const data = overrides.get(id)
            if (!data?.desktopId) continue
            const isPending = pendingHistorySync.has(id)
            if (data.desktopId !== info.selected) continue
            const isSelectedActive = desktopRunning.has(data.desktopId) ||
              data.turns?.at(-1)?.status === 'inProgress' || desktopApprovals.has(id)
            if (!isPending && !(isSelectedActive && Date.now() - (autoSyncedHistory.get(id) ?? 0) >= autoSyncIntervalMs)) continue
            autoSyncedHistory.set(id, Date.now())
            const synced = await syncHistory(id, { onlyIfSelected: true }).catch(() => null)
            if (synced && !synced.skipped) pendingHistorySync.delete(id)
          }
        } finally {
          detailPollRunning = false
          scheduleDetailPoll()
        }
      })()
    }, detailPollIntervalMs)
    detailPollTimer.unref?.()
  }
  function syncDetailPolling() {
    if (watchedThreads.size > 0 && !closed) {
      scheduleDetailPoll()
    } else if (detailPollTimer) {
      clearTimeout(detailPollTimer)
      detailPollTimer = null
    }
  }
  function follow(id, listener) {
    watchedThreads.set(id, (watchedThreads.get(id) ?? 0) + 1)
    const sub = baseFollow(id, listener)
    syncDetailPolling()
    return {
      connect() { sub.connect() },
      stop() {
        sub.stop()
        const next = (watchedThreads.get(id) ?? 0) - 1
        if (next > 0) watchedThreads.set(id, next)
        else watchedThreads.delete(id)
        syncDetailPolling()
      },
    }
  }
  function currentModels() {
    return buildModels(discoveredModels)
  }
  function session(id) {
    const data = overrides.get(id)
    if (!data) return null
    const lastTurn = data.turns?.at(-1)
    const isDesktopRunning = Boolean(data.desktopId && desktopRunning.has(data.desktopId))
    const desktopApproval = desktopApprovals.get(id)?.permissions ?? null
    return {
      id, data, cwd: data.cwd, name: data.title || data.last?.text?.slice(0, 100) || label,
      preview: '', providerInstanceId: driver, model: data.model || defaultModelSlug, gitInfo: {},
      runtimeMode: data.runtimeMode ?? defaultRuntimeMode,
      desktopRunning: isDesktopRunning,
      desktopApproval,
      waitingForMacUnlock: needsUnlock(id, data) && active?.id !== id && !data.held && !data.archivedAt &&
        !desktopApproval && !isDesktopRunning && data.queue.length > 0,
      // Desktop runs imported into the thread keep it marked running until a sync
      // resolves the last in-progress turn.
      status: isDesktopRunning || lastTurn?.status === 'inProgress' || desktopApproval ? { type: 'active' } : { type: 'idle' },
      createdAt: chatSeconds(data.createdAt), updatedAt: chatSeconds(data.updatedAt),
      latestUserMessageAt: data.last?.at ?? null, running: active?.id === id ? active : undefined,
    }
  }
  function lookup(id) {
    const row = session(id)
    if (!row) throw Error('Gemini conversation unavailable')
    return row
  }
  function update(id, row, changes) {
    saveBridgeRow({ store, overrides, notify, timestamp: chatTimestamp }, id, row, changes)
  }
  function liveTurn(current) {
    const { turn, partial } = current
    const items = [...turn.items]
    if (partial) items.push({ type: 'agentMessage', id: turn.id + ':answer', text: partial, streaming: true })
    return { ...turn, items, status: 'inProgress', completedAt: null }
  }
  for (const [id, data] of overrides) {
    const compacted = compactTurns(data.turns, data.accepted)
    const changes = compacted.removed > 0 || compacted.cleaned > 0 ? { turns: compacted.turns } : null
    if (data.last?.status === 'running') {
      const endedAt = chatTimestamp()
      if (data.last.delegated) {
        update(id, session(id), {
          ...changes,
          held: false,
          last: { ...data.last, status: 'completed', endedAt },
        })
        continue
      }
      const last = { ...data.last, status: 'interrupted', endedAt, error: '请在 Mac 确认上次发送状态' }
      const turn = { ...conversationTurn(id, last.id, last.text, last.at), origin: 'phone' }
      const baseTurns = compacted.turns
      update(id, session(id), { held: true, last, turns: [...baseTurns, { ...turn, status: last.status, completedAt: chatSeconds(endedAt) }] })
    } else if (changes) {
      update(id, session(id), changes)
    }
  }
  async function start(id, direct = null) {
    const row = direct?.row ?? lookup(id)
    const [next, ...queue] = direct ? [direct.next, ...(row.data.queue ?? [])] : row.data.queue
    if (!next) return
    clearDesktopApproval(id)
    abortBackground()
    const job = { ...next, at: chatTimestamp(), status: 'running' }
    const turn = { ...conversationTurn(id, job.id, job.text, job.at), origin: 'phone' }
    const controller = new AbortController()
    const permissions = geminiPermissionRequests(id, turn.id)
    const current = active = { id, job, turn, permissions, terminate: () => controller.abort() }
    try {
      update(id, row, {
        queue,
        ...(direct ? { accepted: direct.accepted } : {}),
        last: job,
        title: row.data.title || job.text.trim().slice(0, 100),
      })
    } catch (cause) {
      active = null
      throw cause
    }
    let error = null, submitted = false, deferUntilUnlock = false
    try {
      const imagePaths = (job.images ?? []).map(({ path }) => path).filter(Boolean)
      const promptText = imagePaths.length
        ? [job.text, ...imagePaths.map(path => `Attached image: ${path}`)].filter(Boolean).join('\n\n')
        : job.text
      const requestedModel = row.data.model && row.data.model !== defaultModelSlug ? row.data.model : undefined
      const observe = (event, control) => {
        if (event.type === 'submitted' || event.type === 'binding') submitted = true
        if (event.type === 'binding') update(id, row, { desktopId: event.desktopId })
        if (event.type === 'submitted') update(id, row, { submitted: true })
        if (permissions.observe(event, control?.write)) notify(id, true)
        if (event.type === 'status' && applyProcessStatus(current, event)) notify(id, false)
        if (event.type === 'snapshot') {
          current.partial = sanitizeGeminiText(event.text)
          notify(id, false)
        }
      }
      let result
      try {
        result = await run('send', {
          text: promptText,
          desktopId: row.data.desktopId,
          mode: row.data.runtimeMode ?? defaultRuntimeMode,
          ...(requestedModel ? { model: requestedModel } : {}),
        }, observe, controller.signal)
      } catch (cause) {
        if (submitted || cause.code !== 'GEMINI_LOCKED_BEFORE_SEND' || current.stopping ||
            imagePaths.length || job.text.includes('Files attached from MobileLink:')) throw cause
        const anchor = webAnchor(row.data)
        if (!anchor) throw cause
        setLocked(true)
        current.web = true
        notify(id, true)
        result = await web.send(anchor, job.text, observe, controller.signal)
        if (result.webPath) update(id, row, { webPath: result.webPath })
      }
      const cleanedMarkdown = sanitizeGeminiText(result.markdown).trim()
      if (!overrides.get(id).desktopId || !cleanedMarkdown) throw Error('Gemini 未确认会话或回复')
      current.partial = cleanedMarkdown
    } catch (cause) {
      // Only a pre-submit refusal from our helper is safe to replay. Never infer it
      // from a timeout, loss of the window or the lack of a submitted event.
      if (!current.stopping && !submitted && cause.code === 'GEMINI_LOCKED_BEFORE_SEND') deferUntilUnlock = true
      else if (!current.stopping) error = cause.message || 'Gemini Desktop unavailable'
    } finally {
      permissions.clear()
      active = null
    }
    if (deferUntilUnlock) {
      deferredUntilUnlock.add(id)
      setLocked(true)
      const latest = overrides.get(id)
      update(id, row, { last: row.data.last ?? null, queue: [next, ...latest.queue] })
      kick()
      return
    }
    const endedAt = chatTimestamp()
    const status = current.stopping ? 'interrupted' : error ? 'failed' : 'completed'
    for (const item of current.turn.items) {
      if (item.type === 'reasoning' || item.type === 'claudeTool') {
        item.status = status === 'completed' ? 'completed' : status === 'failed' ? 'failed' : 'interrupted'
      }
    }
    const last = { ...job, status, error, endedAt }
    const settled = { ...liveTurn(current), status, completedAt: chatSeconds(endedAt) }
    for (const item of settled.items) if (item.type === 'agentMessage') item.streaming = false
    const latest = overrides.get(id)
    const baseTurns = Array.isArray(latest?.turns) ? latest.turns : (Array.isArray(row.data.turns) ? row.data.turns : [])
    update(id, row, {
      last,
      turns: [...baseTurns, settled],
      held: status !== 'completed' && !current.promoteQueued && (latest?.queue?.length ?? 0) > 0,
    })
    kick()
  }
  function nextQueuedThread(includeBlocked = false) {
    return [...overrides].filter(([id, data]) =>
      data.queue.length && (includeBlocked || !needsUnlock(id, data)) &&
      !data.archivedAt && !data.held &&
      !desktopApprovals.has(id) &&
      !(data.submitted && !data.desktopId) &&
      !(data.desktopId && desktopRunning.has(data.desktopId))
    ).sort((a, b) => a[1].queue[0].requestedAt.localeCompare(b[1].queue[0].requestedAt))[0]
  }
  function suspendThread(id, error) {
    console.error('Gemini queue suspended:', id, error.message)
    const row = session(id)
    if (row) {
      try {
        update(id, row, { held: true })
      } catch {
        // A write failure must still stop automatic retries in this process.
        const data = overrides.get(id)
        if (data) data.held = true
        revision++
      }
    }
    kick()
  }
  function kick() {
    if (closed || active || approving) return
    const next = nextQueuedThread()
    if (!next) {
      if (!macLocked || !nextQueuedThread(true)) {
        clearTimeout(unlockTimer)
        unlockTimer = undefined
      } else if (!unlockTimer) {
        unlockTimer = setTimeout(() => {
          unlockTimer = undefined
          void probe()
        }, 5000)
        unlockTimer.unref?.()
      }
      return
    }
    if (importing || scanning || listInFlight) {
      // Preempt in-flight background list/history/scan so user messages never wait on locks.
      abortBackground()
      return
    }
    void start(next[0]).catch(error => suspendThread(next[0], error))
  }
  async function startNow(id, row, next, accepted) {
    if (closed || needsUnlock(id, row.data) || active || approving || desktopApprovals.has(id)) return false
    if (row.data.submitted && !row.data.desktopId) return false
    if (row.data.desktopId && desktopRunning.has(row.data.desktopId)) return false
    if (importing || scanning || listInFlight) {
      abortBackground()
      await waitBackground(300)
    }
    if (closed || active || approving || importing || scanning || listInFlight || desktopApprovals.has(id)) return false
    const fresh = session(id)
    if (!fresh || needsUnlock(id, fresh.data) || fresh.data.archivedAt || fresh.data.held || fresh.data.queue.length > 0) return false
    if (fresh.data.desktopId && desktopRunning.has(fresh.data.desktopId)) return false
    void start(id, { row: fresh, next, accepted }).catch(error => suspendThread(id, error))
    return active?.id === id
  }
  function prompt(id, requestId, text, images = []) {
    const data = lookup(id).data
    const hasImages = Array.isArray(images) && images.length > 0
    if (!chatUuid.test(requestId) || typeof text !== 'string' || (!text.trim() && !hasImages))
      throw Error('Gemini Desktop requires a message or attachment')
    if (data.accepted?.includes(requestId)) return
    if (data.submitted && !data.desktopId) throw Error('请先确认 Mac 上未绑定的 Gemini 对话')
    return queuePrompt({ lookup, session, update, kick, startNow }, id, requestId, text, images)
  }
  function setLocked(value) {
    lockRevision++
    if (value) available = false
    if (macLocked === value) return
    macLocked = value
    if (!value) {
      deferredUntilUnlock.clear()
      clearTimeout(unlockTimer)
      unlockTimer = undefined
    }
    revision++
    for (const [id, data] of overrides) if (data.queue.length) notify(id, true)
  }
  async function probe() {
    const before = lockRevision
    const state = await run('probe').catch(() => null)
    if (closed || before !== lockRevision) return
    if (typeof state?.locked === 'boolean') setLocked(state.locked)
    available = Boolean(!macLocked && state?.trusted && state.running && !state.hidden && state.windows === 1 && state.displayAvailable)
    kick()
  }
  async function desktopInfo({ includeUsage = false } = {}) {
    if (approving) throw Error('请等待 Gemini 审批完成')
    if (listInFlight) {
      const inflightIncludesUsage = listInFlightIncludesUsage
      const result = await listInFlight
      if (!includeUsage || inflightIncludesUsage || (result?.usage && Object.keys(result.usage).length > 0)) {
        return result
      }
    }
    const bg = startBackground()
    listInFlightIncludesUsage = includeUsage
    listInFlight = (async () => {
      const listPayload = includeUsage ? {} : { skipUsage: true }
      const { chats = [], usage, model, models, busy, selected, workspace } = await run('list', listPayload, () => {}, bg.signal)
      if (typeof model === 'string' && model.trim()) discoveredModels.add(model.trim())
      if (Array.isArray(models)) {
        for (const entry of models) {
          if (typeof entry === 'string' && entry.trim()) discoveredModels.add(entry.trim())
        }
      }
      const ids = new Map()
      for (const { id } of chats) ids.set(id, (ids.get(id) ?? 0) + 1)
      const uniqueChats = chats.filter(chat => chat.id && chat.title && ids.get(chat.id) === 1)
      if (typeof selected === 'string' && selected && typeof workspace === 'string') {
        const chat = uniqueChats.find(item => item.id === selected)
        if (workspaceCache.set(selected, workspace, chat?.title)) {
          workspaceCache.save()
        }
      }
      const nextRunning = new Set()
      for (const chat of uniqueChats) {
        if (chat.running) nextRunning.add(chat.id)
      }
      if (busy && typeof selected === 'string' && selected) nextRunning.add(selected)
      const prevRunning = new Set(desktopRunning)
      desktopRunning.clear()
      for (const id of nextRunning) desktopRunning.add(id)
      let anyCompleted = false
      for (const [id, data] of overrides) {
        if (!data.desktopId || active?.id === id) continue
        const wasRunning = prevRunning.has(data.desktopId)
        const isNowRunning = desktopRunning.has(data.desktopId)
        if (wasRunning && !isNowRunning) {
          anyCompleted = true
          pendingHistorySync.add(id)
          if (data.last?.status === 'running') {
            update(id, session(id), {
              last: { ...data.last, status: 'completed', endedAt: chatTimestamp() },
              ...(data.last.delegated ? { held: false } : {}),
            })
          } else {
            notify(id, true)
          }
        } else if (!wasRunning && isNowRunning) {
          if (data.last?.status !== 'running') {
            update(id, session(id), {
              last: { id: randomUUID(), at: chatTimestamp(), text: '', status: 'running', delegated: true },
            })
          } else {
            notify(id, true)
          }
        }
      }
      const hasUsage = hasUsageValues(usage)
      if (hasUsage) {
        lastUsage = usage
        lastUsageAt = Date.now()
      }
      const info = {
        chats: uniqueChats,
        model,
        usage: hasUsage ? usage : lastUsage,
        busy,
        selected,
        workspace,
      }
      lastDesktopInfo = info
      lastDesktopInfoAt = Date.now()
      if (hasUsage) lastDesktopInfoHasUsage = true
      lastDesktopListAt = lastDesktopInfoAt
      return info
    })()
    try {
      return await listInFlight
    } finally {
      bg.done()
      listInFlight = null
      listInFlightIncludesUsage = false
      kick()
    }
  }
  async function syncHistory(id, { onlyIfSelected = false } = {}) {
    const row = lookup(id)
    const desktopId = row.data.desktopId
    if (!desktopId) throw Error('该 Gemini 会话尚未绑定桌面对话')
    if (active || approving || importing || scanning) throw Error('请等待当前 Gemini 任务结束')
    importing = true
    const bg = startBackground()
    try {
      const history = await run('history', { desktopId, text: '', ...(onlyIfSelected ? { onlyIfSelected: '1' } : {}) }, () => {}, bg.signal)
      if (history.desktopId !== desktopId) throw Error('Gemini 会话已切换')
      if (history.skipped)
        return { synced: 0, total: row.data.turns?.length ?? 0, partial: true, skipped: true }
      if (typeof history.workspace === 'string') {
        if (workspaceCache.set(desktopId, history.workspace, row.data.title ?? '')) {
          workspaceCache.save()
        }
      }
      const { turns, added, updated } = mergeImportedTurns(id, row.data.turns, history.turns)
      const approvalChanged = syncDesktopApproval(id, desktopId, history.approval, turns.at(-1)?.id)
      if (added > 0 || updated > 0 || !row.data.partialHistory) update(id, row, { turns, partialHistory: true })
      else if (approvalChanged) notify(id, true)
      else notify(id, false)
      return { synced: added + updated, total: turns.length, partial: Boolean(history.partial) }
    } finally {
      bg.done()
      importing = false
      kick()
    }
  }
  async function syncSidebarWorkspaces(projectRoots = [], { force = false, scan = process.env.MOBILELINK_GEMINI_AUTO_SCAN === '1' } = {}) {
    if (closed || active || approving || importing || scanning || !Array.isArray(projectRoots) || projectRoots.length === 0) return
    const now = Date.now()
    const listInterval = (watchedThreads.size > 0 || desktopRunning.size > 0 || pendingHistorySync.size > 0)
      ? desktopListIntervalMs
      : idleDesktopListIntervalMs
    if (!force && now - lastDesktopListAt < listInterval) return
    if (sidebarSyncPromise) return await sidebarSyncPromise
    const shouldScan = scan && (force || now - lastSidebarSyncAt >= sidebarSyncIntervalMs)
    if (shouldScan) lastSidebarSyncAt = now
    sidebarSyncPromise = (async () => {
      try {
        const info = await desktopInfo()
        if (active || approving || importing || closed) return
        const boundByDesktopId = new Map()
        for (const [id, data] of overrides) {
          if (data.desktopId) boundByDesktopId.set(data.desktopId, { id, data })
        }
        const unseen = []
        if (shouldScan && !info.busy) {
          for (const chat of info.chats) {
            if (boundByDesktopId.has(chat.id)) continue
            const cached = workspaceCache.entries.get(chat.id)
            if (!cached) {
              unseen.push(chat.id)
              continue
            }
            if (!cached.workspace && (cached.title !== chat.title || now - (cached.checkedAt ?? 0) >= emptyWorkspaceTtlMs)) {
              unseen.push(chat.id)
            }
          }
        }
        if (shouldScan && !info.busy && unseen.length > 0 && !active && !approving && !importing && !closed) {
          scanning = true
          const bg = startBackground()
          try {
            let cacheDirty = false
            await run('scan', { desktopIds: unseen, limit: 10 }, event => {
              if (event.type === 'chat' && typeof event.id === 'string') {
                if (workspaceCache.set(event.id, event.workspace, event.title)) {
                  cacheDirty = true
                }
              }
            }, bg.signal)
            if (cacheDirty) workspaceCache.save()
          } catch {
          } finally {
            bg.done()
            scanning = false
            kick()
          }
        }
        const baseMs = Date.now()
        let createdAny = false
        for (let index = 0; index < info.chats.length; index++) {
          const chat = info.chats[index]
          const cached = workspaceCache.entries.get(chat.id)
          const workspaceName = cached?.workspace?.trim() ?? ''
          if (!workspaceName) continue
          const matchedCwd = matchProjectRoot(workspaceName, projectRoots)
          if (!matchedCwd) continue
          const existing = boundByDesktopId.get(chat.id)
          if (existing) {
            if (chat.title && existing.data.title !== chat.title) {
              update(existing.id, session(existing.id), { title: chat.title })
            }
            continue
          }
          const uuid = deterministicUuid('gemini-sidebar:' + chat.id)
          const threadId = prefix + uuid
          if (overrides.has(threadId)) continue
          const timestamp = new Date(baseMs - index * 1000).toISOString()
          store.save(threadId, {
            cwd: matchedCwd,
            createdAt: timestamp,
            updatedAt: timestamp,
            queue: [],
            desktopId: chat.id,
            importId: chat.id,
            title: chat.title,
            turns: [],
            partialHistory: false,
          })
          notify(threadId, true)
          createdAny = true
        }
        if (!active && !importing && !scanning && !closed) {
          for (const id of [...pendingHistorySync]) {
            const data = overrides.get(id)
            if (!data?.desktopId) {
              pendingHistorySync.delete(id)
              continue
            }
            if (data.desktopId !== info.selected) continue
            autoSyncedHistory.set(id, Date.now())
            const synced = await syncHistory(id, { onlyIfSelected: true }).catch(() => null)
            if (synced && !synced.skipped) pendingHistorySync.delete(id)
          }
        }
        // Poll the currently selected chat when it is running on desktop or has an unresolved in-progress turn or approval.
        if (info.selected && !active && !importing && !scanning && !closed) {
          for (const [id, data] of overrides) {
            if (data.desktopId !== info.selected) continue
            const isRunningOrInProgress = desktopRunning.has(info.selected) || data.turns?.at(-1)?.status === 'inProgress' || desktopApprovals.has(id)
            if (!isRunningOrInProgress) continue
            const lastSync = autoSyncedHistory.get(id) ?? 0
            if (Date.now() - lastSync >= autoSyncIntervalMs) {
              autoSyncedHistory.set(id, Date.now())
              await syncHistory(id, { onlyIfSelected: true }).catch(() => {})
            }
            break
          }
        }
        if (createdAny) lastDesktopInfoAt = Date.now()
      } finally {
        sidebarSyncPromise = null
      }
    })()
    return await sidebarSyncPromise
  }
  kick()
  return {
    probe,
    follow, onCatalogChange, prompt, syncHistory, syncSidebarWorkspaces, revision: () => revision,
    close() {
      closed = true
      clearTimeout(unlockTimer)
      syncDetailPolling()
      abortBackground()
      for (const id of [...desktopApprovals.keys()]) clearDesktopApproval(id)
      active?.terminate()
      approving?.abort()
      run.close?.()
      return workspaceCache.close()
    },
    async workspaceForThread(id) { return lookup(id).cwd },
    providerInfo: () => ({
      instanceId: driver, driver, displayName: label, enabled: true, installed: true,
      version: null, status: available ? 'ready' : 'warning', auth: { status: 'unknown' }, checkedAt: chatTimestamp(),
      models: currentModels(),
    }),
    desktopInfo,
    async usageReport({ force = false } = {}) {
      const cached = stale => ({
        usage: lastUsage ?? {}, stale,
        ...(lastUsage ? { checkedAt: new Date(lastUsageAt).toISOString() } : {}),
      })
      if (!force && lastUsage && Date.now() - lastUsageAt < 30_000) return cached(false)
      if (usageInFlight) return await usageInFlight
      if (active || approving || importing || scanning) return cached(true)
      const bg = startBackground()
      usageInFlight = (async () => {
        const allowActive = force || Date.now() - lastActiveUsageAt >= 60_000
        let result
        try {
          if (allowActive) lastActiveUsageAt = Date.now()
          result = await run('usage', { active: allowActive, reload: true }, () => {}, bg.signal)
        } catch {}
        // A locked desktop cannot read Settings. Only the installed local
        // extension can query the signed-in Gemini usage page in that case.
        if (!hasUsageValues(result?.usage) && !bg.signal.aborted && web.connected() && web.usage) {
          try { result = await web.usage(bg.signal) } catch {}
        }
        if (!bg.signal.aborted && hasUsageValues(result?.usage)) {
          lastUsage = result.usage
          lastUsageAt = Date.now()
          return cached(false)
        }
        return cached(true)
      })()
      try {
        return await usageInFlight
      } finally {
        bg.done()
        usageInFlight = null
      }
    },
    async create(cwd, requestId, { desktopId, model } = {}) {
      if (!chatUuid.test(requestId)) throw Error('Invalid Gemini request')
      const existing = session(prefix + requestId)
      if (existing && existing.cwd !== cwd) throw Error('Gemini project mismatch')
      if (existing && existing.data.importId !== desktopId) throw Error('Gemini request changed')
      if (existing) return existing.id
      const selection = model && model !== defaultModelSlug ? { model } : {}
      const create = extra => createBridgeThread({
        cwd, requestId, selection, prefix, label, session, save: store.save, defaultSlug: defaultModelSlug, extra,
      })
      if (!desktopId) return create({ turns: [] })
      if (active || approving || importing || scanning) throw Error('请等待当前 Gemini 任务结束')
      importing = true
      try {
        const chat = (await desktopInfo()).chats.find(item => item.id === desktopId)
        if (!chat) throw Error('请刷新 Gemini 会话列表')
        const bound = [...overrides].find(([, data]) => data.desktopId === desktopId)
        if (bound) {
          if (bound[1].cwd !== cwd || bound[1].archivedAt) throw Error('该对话已关联其他项目或已归档')
          return bound[0]
        }
        const history = await run('history', { desktopId, text: '' })
        if (history.desktopId !== desktopId) throw Error('Gemini 会话已切换')
        const turns = history.turns.map(entry => buildImportedTurn(prefix + requestId, entry))
        const id = await create({ desktopId, importId: desktopId, title: chat.title, turns, partialHistory: true })
        syncDesktopApproval(id, desktopId, history.approval, turns.at(-1)?.id)
        notify(id, true)
        return id
      } finally {
        importing = false
        kick()
      }
    },
    async catalog(archived = false) {
      const projects = new Map(), threads = []
      for (const id of overrides.keys()) {
        const row = session(id)
        if (Boolean(row.data.archivedAt) !== archived) continue
        const thread = threadShell(row)
        applyGeminiSummary(thread, row)
        threads.push(thread)
        bridgeProject(projects, thread, row.cwd)
      }
      return { threads, projects: [...projects.values()] }
    },
    async detail(id, { bounded, cursor } = {}) {
      const row = lookup(id)
      // Turns started on the Mac never raise bridge events, so refresh bound chats on
      // every detail read (throttled) to surface new or in-progress desktop turns.
      const needsAutoSync = Boolean(row.data.desktopId) && !row.data.archivedAt
      const lastAutoSync = autoSyncedHistory.get(id) ?? 0
      const hasPendingQueue = Boolean(row.data.queue?.length && !row.data.held)
      if (needsAutoSync && !hasPendingQueue && Date.now() - lastAutoSync >= autoSyncIntervalMs && !active && !importing && !scanning && !listInFlight) {
        autoSyncedHistory.set(id, Date.now())
        // Only a thread with no local turns may switch the desktop once to fill itself;
        // every later refresh stays read-only unless that chat is already selected.
        const storedTurns = row.data.turns ?? []
        const onlyIfSelected = storedTurns.length > 0
        void syncHistory(id, { onlyIfSelected }).catch(() => {
          autoSyncedHistory.delete(id)
        })
      }
      const turns = Array.isArray(row.data.turns) ? [...row.data.turns] : []
      if (row.running) turns.push(liveTurn(row.running))
      else if (row.desktopRunning && turns.at(-1)?.status !== 'inProgress') {
        const at = row.data.last?.at || chatTimestamp()
        const runId = row.data.last?.id || (id + ':desktop')
        turns.push({
          id: id + ':run:' + runId,
          startedAt: chatSeconds(at),
          completedAt: null,
          status: 'inProgress',
          items: [{
            type: 'reasoning',
            id: id + ':run:' + runId + ':reasoning',
            summary: [],
            content: ['Gemini 正在桌面端运行…'],
            status: 'inProgress',
            at,
          }],
        })
      }
      const snapshot = paginateDetail({ id, row, turns, running: row.running, job: row.data.last,
        modelSlug: defaultModelSlug, bounded, cursor, label, applySummary: applyGeminiSummary })
      for (const run of snapshot.projection.runs) {
        if (run.status === 'queued') run.queueCanSteer = Boolean(row.running && !row.running.stopping && !row.running.web)
      }
      return !cursor && !row.running && row.desktopApproval ? row.desktopApproval.project(snapshot) : snapshot
    },
    async dispatch(command, attachments) {
      const id = command.threadId
      const row = lookup(id)
      if (command.type === 'runtime-request.respond' && row.running?.permissions) {
        await row.running.permissions.respond(command)
        return true
      }
      if (command.type === 'runtime-request.respond' && desktopApprovals.has(id)) {
        const entry = desktopApprovals.get(id)
        if (!entry || entry.requestId !== command.requestId) {
          throw Error('This Gemini Desktop request has already closed.')
        }
        const decision = command.decision === 'accept' ? 'allow' : command.decision === 'decline' ? 'deny' : null
        if (!decision) throw Error('Choose allow once or decline.')
        if (closed || active || approving) throw Error('请等待当前 Gemini 任务结束')
        approving = new AbortController()
        try {
          abortBackground()
          await waitBackground(300)
          approving.signal.throwIfAborted()
          if (importing || scanning || listInFlight || bgControllers.size) throw Error('请等待当前 Gemini 任务结束')
          if (desktopApprovals.get(id) !== entry) throw Error('This Gemini Desktop request has already closed.')
          await run('approve', { desktopId: entry.desktopId, decision, fingerprint: entry.fingerprint }, () => {}, approving.signal)
          clearDesktopApproval(id)
          pendingHistorySync.add(id)
          if (decision === 'allow') desktopRunning.add(entry.desktopId)
          notify(id, true)
        } finally {
          approving = null
          kick()
        }
        return true
      }
      if (command.type === 'queued-message.promote-to-steer' && row.running?.web)
        throw Error('请等待 Gemini 网页回复，无法中断网页端任务')
      if (command.type === 'message.dispatch') {
        if ((command.attachments?.length && !attachments) || command.context?.records?.length || command.freshContext ||
            command.deliveryIntent === 'restart' || typeof command.text !== 'string' ||
            (!command.text.trim() && !attachments?.files?.length && !attachments?.images?.length)) {
          throw Error('Gemini Desktop 无法发送此消息')
        }
        if (command.deliveryIntent === 'steer' || command.dispatchMode?.type === 'steer_active') {
          throw Error('请将追问加入队列，或使用队列插队发送')
        }
        if (command.runtimeMode !== undefined) {
          if (!runtimeModes.includes(command.runtimeMode))
            throw Error('That Gemini Desktop runtime mode is unavailable')
          if (command.runtimeMode !== row.runtimeMode) update(id, row, { runtimeMode: command.runtimeMode })
        }
        return prompt(id, command.messageId, withAttachmentPaths(command.text, attachments?.files), attachments?.images)
      }
      if (command.type === 'thread.runtime-mode.set') {
        if (!runtimeModes.includes(command.runtimeMode))
          throw Error('That Gemini Desktop runtime mode is unavailable')
        return update(id, row, { runtimeMode: command.runtimeMode })
      }
      if (command.type === 'thread.model-selection.set') {
        const { chosen } = selectBridgeModel({
          models: currentModels(),
          selection: command.modelSelection,
          driver,
          label,
        })
        return update(id, row, { model: chosen.isDefault ? null : chosen.slug })
      }
      if (dispatchBridgeCommand(command, { id, row, update, kick, label, touch: () => notify(id, true) })) {
        if (command.type === 'queued-run.cancel' && !overrides.get(id)?.queue.length) deferredUntilUnlock.delete(id)
        if (['thread.unarchive', 'thread.archive', 'queued-run.cancel'].includes(command.type)) kick()
        return
      }
      throw Error('Gemini Desktop 不支持此操作')
    },
  }
}
