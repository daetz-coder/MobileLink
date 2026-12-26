const { test } = require('node:test')
const assert = require('node:assert/strict')
const { mkdtempSync, mkdirSync, rmSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { randomUUID } = require('node:crypto')
const { createServer } = require('node:net')
const { createInterface } = require('node:readline')
const { setImmediate: tick } = require('node:timers/promises')
const path = '/app/abcdef0123456789'
const anchor = { title:'Original', query:'A unique question with an identifiable marker 123456', answer:'Ready' }

async function fakeChrome(t, handle) {
  const { geminiWeb } = await import('../bridge/gemini-web.mjs')
  const state = mkdtempSync(join(tmpdir(),'ml-'))
  const directory = join(state,'gemini','web')
  mkdirSync(directory,{recursive:true})
  const server = createServer(socket => {
    socket.on('error', () => {})
    const send = msg => socket.write(JSON.stringify(msg)+'\n')
    createInterface({input:socket}).on('line',line=>handle(JSON.parse(line),send,socket))
  })
  await new Promise((resolve,reject)=>server.once('error',reject).listen(join(directory,'chrome.sock'),resolve))
  t.after(()=>{server.close();rmSync(state,{recursive:true,force:true})})
  return geminiWeb(state,{readbackDelay:40,pollDelay:2})
}

test('Gemini web requires an exact exchange and never derives a URL from the AX identifier',async()=>{
  const { matchesGeminiWebTurn: matches } = await import('../bridge/gemini-web.mjs')
  const proof = { ...anchor, path }
  assert.ok(matches(anchor,proof))
  assert.ok(matches(anchor,{...proof,query:anchor.query+' '+anchor.query}))
  for (const bad of [{ query:'other' }, {answer:'unrelated'}, {path:'https://example.com/app/abcdef0123456789'}, {path:'/app/new'}]) {
    assert.equal(matches(anchor,{...proof,...bad}),false)
  }
  assert.equal(matches({...anchor,path:'/app/1111111111111111'},proof),false)
  assert.equal(matches({ query:'ok',answer:'yes' },{ query:'ok',answer:'yes',path }),false)
})

test('the extension does not receive any prompt when history differs',async t=>{
  const requests=[]
  const web=await fakeChrome(t,(request,send)=>{
    requests.push(request)
    send({type:'proof',path,query:anchor.query,answer:'other'})
  })
  await assert.rejects(web.send(anchor,'not for this tab',()=>{},new AbortController().signal),{code:'GEMINI_LOCKED_BEFORE_SEND'})
  assert.deepEqual(requests,[{type:'verify',title:anchor.title}])
})

test('a stalled submitted tab is verified through two read-only connections without replay',async t=>{
  const requests=[]
  const web=await fakeChrome(t,(request,send)=>{
    requests.push(request.type)
    if(request.type==='send') return send({type:'submitted'})
    if(request.path) return send({type:'proof',path,query:'next',answer:'saved answer'})
    send({...anchor,path,type:'proof'})
  })
  const events=[]
  const result=await web.send(anchor,'next',e=>events.push(e.type),AbortSignal.timeout(4000))
  assert.deepEqual(result,{webPath:path,markdown:'saved answer'})
  assert.deepEqual(requests,['verify','send','verify','verify'])
  assert.deepEqual(events,['submitted','snapshot'])
})

test('Gemini web cancellation after handoff cannot be classified as safe to replay',async t=>{
  const controller=new AbortController()
  const web=await fakeChrome(t,(request,send)=>{
    if(request.type==='send') return controller.abort()
    send({...anchor,path,type:'proof'})
  })
  await assert.rejects(web.send(anchor,'next',()=>{},controller.signal),e=>e.code!=='GEMINI_LOCKED_BEFORE_SEND')
})

test('Gemini web only runs after a locked preflight for a bound text thread; a new chat cannot starve it',async t=>{
  const { loadGeminiConversations }=await import('../bridge/gemini-conversations.mjs')
  const state=mkdtempSync(join(tmpdir(),'ml-web-'))
  const desktopId='sidebar.conversation.c_a'
  let locked=false
  const sent=[]
  const engine=await loadGeminiConversations(state,{
    run: async command=>{
      if(command==='list')return {chats:[{id:desktopId,title:anchor.title}]}
      if(command==='history')return {desktopId,turns:[{text:anchor.query,answer:anchor.answer}]}
      if(command==='probe')return {locked}
      assert.equal(command,'send')
      throw Object.assign(Error('locked'),{code:'GEMINI_LOCKED_BEFORE_SEND'})
    },
    web:{connected:()=>true,async send(proof,text,emit){
      sent.push({proof,text})
      emit({type:'submitted'})
      return {markdown:'answer two',webPath:path}
    }},
  })
  t.after(async()=>{await engine.close();rmSync(state,{recursive:true,force:true})})
  const id=await engine.create(state,randomUUID(),{desktopId})
  const fresh=await engine.create(state,randomUUID())
  locked=true
  await engine.probe()
  await engine.prompt(fresh,randomUUID(),'unbound')
  await engine.prompt(id,randomUUID(),'second')
  await tick()
  assert.deepEqual(sent,[{proof:{...anchor,path:undefined},text:'second'}])
  await engine.prompt(id,randomUUID(),'third')
  await tick()
  assert.equal(sent[1].proof.path,path)
  assert.equal(sent[1].proof.answer,'answer two')
  assert.equal((await engine.detail(fresh)).projection.thread.waitingForMacUnlock,true)
  await engine.prompt(id,randomUUID(),'image',[{path:'/local/file.png'}])
  await tick()
  assert.equal(sent.length,2)
  assert.equal((await engine.detail(id)).projection.thread.waitingForMacUnlock,true)
})

test('usage probes request no conversation and have no send capability', async t => {
  const requests = []
  const client = await fakeChrome(t, (request, send) => {
    requests.push(request)
    send({ type: 'usage', rows: { session: '已使用 10%', weekly: '已使用 20%' } })
  })
  assert.deepEqual(await client.usage(new AbortController().signal), { usage: { session: 10, weekly: 20 } })
  assert.deepEqual(requests, [{ type: 'usage' }])
})
