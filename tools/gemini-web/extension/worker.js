// MV3, isolated world. Use only our own background tab on the official site.
const origin = 'https://gemini.google.com'
const route = /^\/(?:u\/\d+\/)?app\/[a-f0-9]{16}$/
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
let port, task

// This function runs inside the isolated world of the extension, never the page's JS world.
function page(op, data) {
  if (location.origin !== 'https://gemini.google.com') return null
  const clean = s => (s || '').normalize('NFC').replace(/[\uFFFC\uFEFF\u200B]/g,'').replace(/\s+/g,' ').trim()
  if (op === 'discover') {
    const paths = new Set()
    for (const a of document.querySelectorAll('a[href]')) {
      const url = new URL(a.href, location.href)
      if (url.origin !== location.origin || !/^\/(?:u\/\d+\/)?app\/[a-f0-9]{16}$/.test(url.pathname)) continue
      if ([a.innerText, a.getAttribute('aria-label'), a.querySelector('.conversation-title')?.textContent]
        .some(x => clean(x) === clean(data.title))) paths.add(url.pathname)
    }
    return [...paths]
  }
  if (location.pathname !== data.path) return null
  const questions = [...document.querySelectorAll('user-query')]
  const answers = [...document.querySelectorAll('model-response')]
  const q = questions.at(-1), a = answers.at(-1)
  const editor = document.querySelector('rich-textarea [contenteditable="true"],.ql-editor[contenteditable="true"]')
  const query = clean((q?.querySelector('.query-text') ?? q?.querySelector('.query-content') ?? q)?.innerText).replace(/^(?:你说|You said)\s*/i,'')
  const response = a?.querySelector('message-content .markdown, .markdown, message-content')
  const answer = response?.innerText?.trim() || ''
  const busy = !!document.querySelector('button[aria-label*="Stop response"],button[aria-label*="停止回答"],button[aria-label*="停止生成"],button.stop-button,.response-streaming')
  const ordered = !!(q && a && (q.compareDocumentPosition(a) & Node.DOCUMENT_POSITION_FOLLOWING))
  const ready = !!editor && !busy && !document.querySelector('[role="dialog"], [aria-modal="true"]')
  if (op === 'read') return {
    query:query.slice(0,64000), answer:answer.slice(0,160000), ordered, ready, busy,
    empty:!clean(editor?.innerText), count:questions.length, responses:answers.length,
    complete:!!a?.querySelector('button[aria-label*="Copy"],button[aria-label*="复制"],copy-button, message-actions'),
  }
  if (!ready || !ordered || query !== data.query || answer !== data.answer ||
      questions.length !== data.count || answers.length !== data.responses ||
      editor.querySelector('img, video, [contenteditable="false"]')) return false
  if (op === 'fill') {
    if (clean(editor.innerText)) return false
    editor.focus()
    if (!document.execCommand('insertText',false,data.text)) return false
    return clean(editor.innerText) === clean(data.text)
  }
  if (op === 'submit') {
    if (clean(editor.innerText) !== clean(data.text)) return false
    const buttons = [...document.querySelectorAll('button')].filter(b => !b.disabled &&
      b.getAttribute('aria-disabled') !== 'true' && b.getClientRects().length &&
      /^(?:发送|发送消息|发送提示|发送提示词|提交|Send|Send message|Send prompt|Submit)$/i.test(clean(b.getAttribute('aria-label'))))
    if (buttons.length !== 1) return false
    buttons[0].click()
    return true
  }
  return false
}

async function inspect(t, op, data) {
  if (task !== t) throw Error('cancelled')
  const tab = await chrome.tabs.get(t.tab)
  if (tab.active || tab.status !== 'complete' || !tab.url?.startsWith(origin + '/')) return null
  const [frame] = await chrome.scripting.executeScript({target:{tabId:t.tab},func:page,args:[op,data]})
  return frame?.result
}
function send(t, type, extra = {}) {
  if (task === t) t.port.postMessage({id:t.id,type,...extra})
}
async function finish(t, type, extra) {
  if (task !== t) return
  task = null
  if (type) t.port.postMessage({id:t.id,type,...extra})
  if (t.tab != null) {
    const tab = await chrome.tabs.get(t.tab).catch(()=>null)
    if (tab && !tab.active && tab.url?.startsWith(origin+'/')) await chrome.tabs.remove(t.tab).catch(()=>{})
  }
}
// Read only the labelled quota rows. Never navigate or interact with a chat.
function quotaRows() {
  if (location.origin !== 'https://gemini.google.com' || location.pathname !== '/usage') return null
  const text = (document.querySelector('main') || document.body).innerText.replace(/\s+/g,' ')
  const start = text.indexOf('当前用量', text.indexOf('用量限额'))
  const weekly = text.indexOf('每周限额', start)
  if (start < 0 || weekly < start) return null
  const fields = str => {
    const percent = str.match(/已使用\s*\d{1,3}(?:\.\d+)?\s*%/)?.[0]
    const reset = str.match(/重置时间[：:]\s*(?:\d{1,2}月\s*\d{1,2}日\s*)?\d{1,2}:\d{2}/)?.[0]
    return percent ? [percent,reset].filter(Boolean).join(' ') : ''
  }
  const rows = {session:fields(text.slice(start,weekly)),weekly:fields(text.slice(weekly,weekly+140))}
  return rows.session && rows.weekly ? rows : null
}
async function readUsage(t) {
  const tab = await chrome.tabs.create({url:origin+'/usage?hl=zh-CN',active:false})
  if (task !== t) { await chrome.tabs.remove(tab.id); return }
  t.tab = tab.id
  for(let i=0;i<30 && task===t;i++) {
    const current = await chrome.tabs.get(t.tab)
    if (current.active) break
    if (current.status==='complete' && current.url?.startsWith(origin+'/usage')) {
      const [frame] = await chrome.scripting.executeScript({target:{tabId:t.tab},func:quotaRows})
      if (frame?.result) return finish(t,'usage',{rows:frame.result})
    }
    await sleep(350)
  }
  return finish(t,'blocked',{reason:'usage-unavailable'})
}
async function prepare(t, msg) {
  const known = route.test(msg.path) ? msg.path : null
  const tab = await chrome.tabs.create({url: origin+(known || '/app'), active:false})
  if (task !== t) { await chrome.tabs.remove(tab.id); return }
  t.tab = tab.id
  t.path = known
  if (!known) {
    for (let i=0; i<30; i++) {
      const paths = await inspect(t,'discover',{title:msg.title})
      if (paths?.length > 1) return finish(t,'blocked',{reason:'ambiguous'})
      if (paths?.length === 1 && route.test(paths[0])) {
        t.path = paths[0]
        await chrome.tabs.update(t.tab,{url:origin+t.path})
        break
      }
      await sleep(400)
    }
  }
  if (!t.path) return finish(t,'blocked',{reason:'not-found'})
  for(let i=0;i<38;i++){
    const state=await inspect(t,'read',{path:t.path})
    if (state?.ordered && state.ready && state.empty && state.query && state.answer) {
      t.before=state
      return send(t,'proof',{path:t.path,query:state.query,answer:state.answer})
    }
    await sleep(400)
  }
  return finish(t,'blocked',{reason:'not-ready'})
}
async function submit(t, msg) {
  if (!t.before || t.started || msg.path!==t.path || !msg.text?.trim()) return
  t.started=true
  const data={...t.before,path:t.path,text:msg.text}
  if (!await inspect(t,'fill',data)) return finish(t,'blocked',{reason:'input'})
  await sleep(500)
  t.clickAttempted=true
  if (!await inspect(t,'submit',data)) return finish(t,'blocked',{reason:'send-control'})
  send(t,'submitted')
  const clean = s => s.normalize('NFC').replace(/[\uFFFC\uFEFF\u200B]/g,'').replace(/\s+/g,' ').trim()
  const expected = clean(msg.text)
  let previous='', stable=0
  for (let i=0;i<540;i++) {
    await sleep(900)
    const state=await inspect(t,'read',{path:t.path})
    if(!state || state.count <= t.before.count) continue
    if(state.count !== t.before.count+1 || (state.query !== expected && state.query !== expected+' '+expected)) return finish(t,'unknown')
    if(!state.ordered || state.responses !== t.before.responses+1 || !state.answer) continue
    if(state.answer!==previous) {
      previous=state.answer
      stable=0
      send(t,'snapshot',{text:previous})
    }
    if (state.ready && state.empty && state.complete && !state.busy) {
      if (++stable>=2) return finish(t,'result',{markdown:previous,path:t.path})
    } else stable=0
  }
  return finish(t,'unknown')
}
function connect() {
  if (port) return
  const p=port=chrome.runtime.connectNative('com.mobilelink.gemini')
  p.onDisconnect.addListener(()=>{
    void chrome.runtime.lastError
    if (port===p) port=null
    if(task?.port===p) void finish(task)
  })
  p.onMessage.addListener(msg=>{
    if(msg.type==='cancel' && msg.id===task?.id) { void finish(task); return }
    if(msg.type==='usage' && !task) {
      const t=task={port:p,id:msg.id}
      void readUsage(t).catch(()=>finish(t,'blocked',{reason:'usage-unavailable'}))
    } else if(msg.type==='verify' && !task) {
      const t=task={port:p,id:msg.id}
      void prepare(t,msg).catch(()=>finish(t,'blocked',{reason:'verification'}))
    } else if(msg.type==='send' && task?.id===msg.id) {
      const t=task
      void submit(t,msg).catch(()=>finish(t,t.clickAttempted?'unknown':'blocked',{reason:'page'}))
    }
  })
}
chrome.alarms.onAlarm.addListener(connect)
chrome.alarms.create('reconnect',{periodInMinutes:1})
connect()
