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
      if (event.type === 'approval_error') {
        pending.get(id)?.ack?.reject(Error(event.message || '未确认审批结果，请在 Mac 上核对'))
        return false
      }
      if (event.type === 'approval_resolved' || event.type === 'approval_closed') {
        const entry = pending.get(id)
        if (!entry) return false
        if (event.type === 'approval_resolved') entry.ack?.resolve()
        else entry.ack?.reject(Error(event.message || '桌面审批已变化，请在 Mac 上核对'))
        pending.delete(id)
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
    async respond(command) {
      const entry = pending.get(command.requestId)
      if (!entry || command.threadId !== threadId) throw Error('This Gemini Desktop request has already closed.')
      if (entry.ack) throw Error('请等待 Mac 确认审批结果')
      const decision = command.decision === 'accept' ? 'allow' : command.decision === 'decline' ? 'deny' : null
      if (!decision) throw Error('Choose allow once or decline.')
      const ack = entry.ack = Promise.withResolvers()
      const timer = setTimeout(() => ack.reject(Error('未确认审批结果，请在 Mac 上核对')), 15000)
      try {
        entry.write({ type: 'approval_response', requestId: command.requestId, decision })
        await ack.promise
      } finally {
        clearTimeout(timer)
        entry.ack = null
      }
    },
    clear() {
      for (const [id, entry] of pending) {
        entry.ack?.reject(Error('Gemini 任务已结束，请在 Mac 上核对审批结果'))
        pending.delete(id)
        projection.observe({ method: 'serverRequest/resolved', params: { requestId: id } })
      }
    },
  }
}
