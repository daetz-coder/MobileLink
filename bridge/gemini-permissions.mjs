import { mobileRequests } from './t3-requests.mjs'

export function geminiPermissionRequests(threadId, turnId) {
  const projection = mobileRequests()
  const pending = new Map()

  return {
    summary: () => projection.summaries()[0]?.request ?? null,
    project: snapshot => projection.project(snapshot),
    observe(event, write) {
      if (!event || typeof event !== 'object') return false
      const id = event.requestId
      if (typeof id !== 'string' || !id) return false
      if (event.type === 'approval_resolved') {
        if (!pending.delete(id)) return false
        projection.observe({ method: 'serverRequest/resolved', params: { requestId: id } })
        return true
      }
      if (event.type !== 'approval' || pending.has(id)) return false
      pending.set(id, { write })
      const title = typeof event.title === 'string' && event.title.trim()
        ? event.title.trim()
        : 'Gemini Desktop 确认请求'
      const detail = typeof event.detail === 'string' ? event.detail.trim() : ''
      const buttons = Array.isArray(event.buttons)
        ? event.buttons.filter(item => typeof item === 'string' && item.trim()).map(item => item.trim())
        : []
      const reasonParts = []
      if (detail) reasonParts.push(detail)
      if (buttons.length) reasonParts.push(`桌面按钮：${buttons.join(' / ')}`)
      const params = {
        threadId,
        turnId,
        command: title.slice(0, 8000),
        ...(reasonParts.length ? { reason: reasonParts.join('\n').slice(0, 2000) } : {}),
      }
      projection.observe({ id, method: 'item/commandExecution/requestApproval', params })
      return true
    },
    respond(command) {
      const entry = pending.get(command.requestId)
      if (!entry) throw Error('This Gemini Desktop request has already closed.')
      if (typeof entry.write !== 'function') throw Error('This Gemini Desktop request cannot be answered.')
      projection.respond({
        respond(id, response) {
          const decision = response?.decision === 'accept' ? 'allow' : 'deny'
          entry.write({ type: 'approval_response', requestId: id, decision })
        },
      }, command)
      pending.delete(command.requestId)
    },
    clear() {
      for (const id of [...pending.keys()]) {
        pending.delete(id)
        projection.observe({ method: 'serverRequest/resolved', params: { requestId: id } })
      }
    },
  }
}
