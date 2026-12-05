import React,{useEffect,useLayoutEffect,useRef,useState} from 'react'
import {createRoot} from 'react-dom/client'
import {connect} from './rpc'
import {Approval} from './Approval'
import {Usage} from './Usage'
import {ThreadFilePreview,Turn,updateTurn} from './timeline'
import './style.css'

const shortDate=new Intl.DateTimeFormat()
function sameCounts(a,b){
  const ak=Object.keys(a),bk=Object.keys(b)
  if(ak.length!==bk.length)return false
  for(const k of ak)if(a[k]!==b[k])return false
  return true
}
function makeId(){
  if (typeof crypto?.randomUUID === 'function') return crypto.randomUUID()
  const bytes = new Uint8Array(16)
  crypto.getRandomValues(bytes)
  bytes[6] = (bytes[6] & 0x0f) | 0x40
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = [...bytes].map(b => b.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0,8)}-${hex.slice(8,12)}-${hex.slice(12,16)}-${hex.slice(16,20)}-${hex.slice(20)}`
}
async function http(path,method='GET',body,onUnauthenticated){
  const res=await fetch(path,{method,headers:body?{'Content-Type':'application/json'}:undefined,body:body?JSON.stringify(body):undefined})
  const data=await res.json().catch(()=>({}))
  if(res.status===401) onUnauthenticated?.()
  if(!res.ok) throw Error(data.error || res.statusText || `HTTP ${res.status}`)
  return data
}
class ErrorBoundary extends React.Component{
  constructor(props){super(props);this.state={error:null}}
  static getDerivedStateFromError(error){return {error}}
  render(){
    if(this.state.error) return <main className="pair"><p role="alert">页面出现异常：{this.state.error.message}</p><button onClick={()=>location.reload()}>刷新页面</button></main>
    return this.props.children
  }
}
function App(){
  const [paired,pair]=useState(null),[key,setKey]=useState(''),[error,fail]=useState('')
  const [attempt,retry]=useState(0),[pairing,setPairing]=useState(false)
  useEffect(()=>{
    const controller=new AbortController()
    async function checkSession(){
      const response=await fetch('/api/session',{signal:controller.signal})
      if(response.status===401){pair(false);return}
      const data=await response.json().catch(()=>({}))
      if(!response.ok || !data.ok)throw Error('连接检查失败')
      pair(true)
    }
    checkSession().catch(()=>{if(!controller.signal.aborted)fail('无法连接电脑，请检查网络后重试。')})
    return ()=>controller.abort()
  },[attempt])
  if(paired===null&&error)return <main className="pair"><p role="alert">{error}</p><button onClick={()=>{fail('');retry(value=>value+1)}}>重试</button></main>
  if(paired===null)return <main className="pair" role="status">正在检查连接…</main>
  if(paired)return <Workspace onUnauthenticated={()=>{fail('登录状态已失效，请重新配对。');pair(false)}}/>
  return <main className="pair"><h1>连接电脑上的 Codex</h1><form onSubmit={async e=>{e.preventDefault();if(pairing)return;fail('');setPairing(true);try{await http('/api/pair','POST',{key:key.trim()});pair(true)}catch(e){fail(e.message)}finally{setPairing(false)}}}><label>电脑配对码<input required type="password" autoComplete="current-password" value={key} onChange={e=>setKey(e.target.value)}/></label><button disabled={pairing}>{pairing?'连接中…':'连接'}</button></form><p role="alert">{error}</p></main>
}
function Workspace({onUnauthenticated}){
  const [harness,setHarness]=useState(null)
  const [usage,showUsage]=useState(false)
  useEffect(()=>{http('/api/mobilecodex/harness','GET',undefined,onUnauthenticated).then(setHarness,()=>{})},[onUnauthenticated])
  const [online,setOnline]=useState(false),[threads,setThreads]=useState([]),[cursor,page]=useState(null),[archived,archive]=useState(false)
  const [listStatus,setListStatus]=useState('loading')
  const [activeSubagents,setActiveSubagents]=useState({})
  const [thread,select]=useState(null),[rows,render]=useState([]),[older,more]=useState(null),[menu,showMenu]=useState(true)
  const [error,fail]=useState(''),[draft,compose]=useState(''),[queue,setQueue]=useState([]),[panel,showQueue]=useState(false)
  const [asks,setAsks]=useState([]),[busy,lock]=useState(false),[loading,hydrate]=useState(false)
  const [loadingOlder,setLoadingOlder]=useState(false),[interrupting,setInterrupting]=useState(false),[queueBusy,setQueueBusy]=useState(false)
  const [editingQueue,setEditingQueue]=useState(null)
  const [file,openFile]=useState(null)
  const rpc=useRef(null),active=useRef(null),version=useRef(0),buffer=useRef(null),archiveRef=useRef(false),listSeq=useRef(0),drafts=useRef({}),queuedKey=useRef(null)
  const queueSeq=useRef(0),pendingDeltas=useRef([]),deltaRaf=useRef(0)
  const historyRef=useRef(null),followEnd=useRef(true),prependHeight=useRef(null)
  useLayoutEffect(()=>{
    const el=historyRef.current
    if(!el)return
    if(prependHeight.current!==null){
      el.scrollTop+=el.scrollHeight-prependHeight.current
      prependHeight.current=null
      return
    }
    if(followEnd.current)el.scrollTop=el.scrollHeight
  },[rows])
  const act=fn=>async()=>{try{fail('');await fn()}catch(e){fail(e.message)}}
  const silentAct=fn=>async()=>{try{await fn()}catch(e){fail(e.message)}}
  useEffect(()=>{
    if(!online||archived)return
    const controller=new AbortController()
    let pending=false
    async function refresh(){
      if(document.hidden||pending)return
      pending=true
      try{
        const response=await fetch('/api/mobilecodex/active-subagents',{signal:controller.signal})
        if(response.status===401){onUnauthenticated?.();return}
        if(!response.ok)return
        const counts=await response.json()
        if(!controller.signal.aborted)setActiveSubagents(prev=>sameCounts(prev,counts)?prev:counts)
      }catch{}finally{pending=false}
    }
    void refresh()
    const timer=setInterval(refresh,10000)
    document.addEventListener('visibilitychange',refresh)
    return ()=>{controller.abort();clearInterval(timer);document.removeEventListener('visibilitychange',refresh)}
  },[online,archived,onUnauthenticated])
  async function list(next=null){
    const seq=++listSeq.current
    setListStatus('loading')
    try{
      const data=await rpc.current.call('thread/list',{limit:40,cursor:next,sortKey:'updated_at',archived:archiveRef.current})
      if(seq!==listSeq.current)return
      setThreads(old=>next?[...new Map([...old,...data.data].map(t=>[t.id,t])).values()]:data.data)
      page(data.nextCursor)
      setListStatus('ready')
    }catch(error){
      if(seq!==listSeq.current)return
      setListStatus('error')
      throw error
    }
  }
  function selectList(nextArchived){
    if(nextArchived!==archiveRef.current){
      archiveRef.current=nextArchived
      archive(nextArchived)
      setThreads([])
      page(null)
    }
    return list()
  }
  const queueUrl=id=>'/api/mobilecodex/desktop-queue/'+encodeURIComponent(id)
  async function refreshQueue(id){
    if(id!==active.current?.id)return
    const seq=++queueSeq.current
    const openedAt=version.current
    const data=await http(queueUrl(id),'GET',undefined,onUnauthenticated)
    if(seq===queueSeq.current&&openedAt===version.current)setQueue(data.messages)
  }
  async function open(t){
    const prev=active.current
    if(prev && prev.id!==t.id && !prev.mobileArchived){
      rpc.current?.call('thread/unsubscribe',{threadId:prev.id}).catch(()=>{})
    }
    const seq=++version.current
    if(deltaRaf.current){cancelAnimationFrame(deltaRaf.current);deltaRaf.current=0}
    pendingDeltas.current=[]
    followEnd.current=true;active.current=t;select(t);showMenu(false);hydrate(true);render([]);more(null);setQueue([]);showQueue(false);setEditingQueue(null);compose(drafts.current[t.id]||'');fail('');openFile(null)
    buffer.current=[]
    try{
      const queuePromise=refreshQueue(t.id)
      if(!t.mobileArchived) await rpc.current.call('thread/resume',{threadId:t.id,excludeTurns:true})
      const data=await rpc.current.call('thread/turns/list',{threadId:t.id,itemsView:'full',limit:3})
      if(seq!==version.current)return
      let history=data.data.reverse()
      // Completed records are authoritative. Only replay activity for live turns.
      const done=new Set(history.filter(x=>x.status!=='inProgress').map(x=>x.id))
      for(const event of buffer.current){if(!done.has(event.params.turnId||event.params.turn?.id))history=updateTurn(history,event)}
      buffer.current=null
      render(history);more(data.nextCursor);await queuePromise
    }finally{if(seq===version.current){buffer.current=null;hydrate(false)}}
  }
  useEffect(()=>{
    let stopped=false,connected=false,dialing=false,timer,handshake,delay=1800
    function scheduleDial(){
      if(stopped||document.hidden)return
      clearTimeout(timer)
      const wait=delay
      delay=Math.min(30000,Math.round(delay*1.6))
      timer=setTimeout(dial,wait)
    }
    function dial(){
      if(stopped||dialing)return
      clearTimeout(timer)
      dialing=true
      rpc.current=connect(msg=>{
        const p=msg.params||{}
        if(msg.method==='mobile/connected'){
          connected=true;dialing=false;delay=1800
          clearTimeout(handshake)
          setOnline(true);silentAct(()=>list())();if(active.current)silentAct(()=>open(active.current))();return
        }
        if(msg.id!=null){setAsks(old=>[...old.filter(x=>x.id!==msg.id),msg]);return}
        if(msg.method==='serverRequest/resolved'){setAsks(old=>old.filter(x=>x.id!==p.requestId));return}
        if(p.threadId!==active.current?.id || !p.threadId)return
        if(msg.method==='thread/queue/changed'){silentAct(()=>refreshQueue(p.threadId))();return}
        if(buffer.current){buffer.current.push(msg);return}
        pendingDeltas.current.push(msg)
        if(!deltaRaf.current){
          deltaRaf.current=requestAnimationFrame(()=>{
            deltaRaf.current=0
            const batch=pendingDeltas.current
            if(!batch.length)return
            pendingDeltas.current=[]
            render(old=>{
              let next=old
              for(const item of batch)next=updateTurn(next,item)
              return next
            })
          })
        }
      },()=>{
        dialing=false
        clearTimeout(handshake)
        if(stopped)return
        connected=false;setOnline(false);setAsks([]);version.current++;buffer.current=null;hydrate(false)
        fetch('/api/session').then(r=>{if(r.status===401)onUnauthenticated?.()},()=>{})
        scheduleDial()
      })
      handshake=setTimeout(()=>{if(!connected)rpc.current?.close()},10000)
    }
    const resume=()=>{if(!stopped&&!document.hidden&&!connected&&!dialing){delay=1800;dial()}}
    document.addEventListener('visibilitychange',resume)
    window.addEventListener('online',resume)
    dial()
    return()=>{stopped=true;clearTimeout(timer);clearTimeout(handshake);document.removeEventListener('visibilitychange',resume);window.removeEventListener('online',resume);rpc.current?.close()}
  },[onUnauthenticated])
  const running=rows.findLast(t=>t.status==='inProgress')
  async function submit(enqueue){
    if(busy || !draft.trim() || !online || loading)return
    const id=thread.id,text=draft
    lock(true)
    try{
      if(enqueue){
        if(queuedKey.current?.id!==id || queuedKey.current.text!==text)queuedKey.current={id,text,key:makeId()}
        await http(queueUrl(id),'POST',{text,clientUserMessageId:queuedKey.current.key},onUnauthenticated)
        queuedKey.current=null
      }else{
        followEnd.current=true
        await rpc.current.call(running?'turn/steer':'turn/start',{threadId:id,input:[{type:'text',text}],...(running?{expectedTurnId:running.id}:{clientUserMessageId:makeId()})})
      }
      if(drafts.current[id]===text){delete drafts.current[id];if(active.current?.id===id)compose('')}
      if(enqueue)await refreshQueue(id).catch(()=>{if(active.current?.id===id)fail('消息已入队，暂时无法刷新队列。')})
    }finally{lock(false)}
  }
  return <div className={'layout '+(menu?'menu':'')}>
    {usage&&<Usage onClose={()=>showUsage(false)}/>}
    <aside><header><strong>Codex</strong>{harness&&<a href={harness.origin} target="_blank" rel="noopener noreferrer">DeepSeek Harness ↗</a>}<button disabled={!online} onClick={act(async()=>{const cwd=prompt('新会话的电脑工作目录',thread?.cwd||threads[0]?.cwd||'');if(!cwd?.trim())return;let r=await rpc.current.call('thread/start',{cwd:cwd.trim()});await Promise.all([open(r.thread),selectList(false)])})}>＋ 新会话</button></header>
    {asks.length>0&&<button onClick={()=>showMenu(false)}>等待审核 {asks.length}</button>}{error&&menu&&<div role="alert">{error}</div>}<nav><button aria-pressed={!archived} disabled={!online} onClick={act(()=>selectList(false))}>最近会话</button><button aria-pressed={archived} disabled={!online} onClick={act(()=>selectList(true))}>已归档</button><button disabled={!online} onClick={act(()=>list())}>刷新</button><button onClick={()=>showUsage(true)}>用量统计</button></nav>
    {!online ? <p className="list-status" role="status">正在连接电脑…</p> : listStatus==='loading' ? <p className="list-status" role="status">正在读取会话列表…</p> : listStatus==='error' && !threads.length ? <p className="list-status" role="alert">读取会话列表失败 <button onClick={act(()=>list())}>重试</button></p> : listStatus==='ready' && !threads.length && <p className="list-status">{archived?'暂无已归档会话':'暂无最近会话'}</p>}
    {threads.map(t=><button className={'thread '+(thread?.id===t.id?'chosen':'')} key={t.id} disabled={!online} onClick={act(()=>open({...t,mobileArchived:archived}))}>
      <span className="thread-title"><b>{t.name||t.preview||t.id}</b>
        {online&&!archived&&activeSubagents[t.id]>0&&<small className="thread-subagents">子代理 {activeSubagents[t.id]}</small>}
      </span><small>{t.cwd?.split('/').pop()} · {shortDate.format(t.updatedAt*1000)}</small>
    </button>)}{cursor&&<button disabled={!online||listStatus==='loading'} onClick={act(()=>list(cursor))}>更多会话</button>}</aside>
    <main><header><button className="mobile" onClick={()=>showMenu(true)}>‹ 会话</button><strong>{thread?.name||thread?.preview||'工作区'}</strong><small role="status">{online?'已连接':'重新连接中'}</small>{thread&&!thread.mobileArchived&&<button aria-expanded={panel} onClick={act(async()=>{const next=!panel;showQueue(next);if(next)await refreshQueue(thread.id)})}>队列 {queue.length}</button>}</header>
    {error&&<div role="alert">{error} <button onClick={()=>fail('')}>关闭</button></div>}
    <div className="history" ref={historyRef} onScroll={e=>{const el=e.currentTarget;followEnd.current=el.scrollHeight-el.scrollTop-el.clientHeight<40}}>{older&&<button disabled={!online||loadingOlder} onClick={act(async()=>{if(loadingOlder)return;setLoadingOlder(true);followEnd.current=false;const seq=version.current;try{const r=await rpc.current.call('thread/turns/list',{threadId:thread.id,itemsView:'full',limit:3,cursor:older});if(seq===version.current){prependHeight.current=historyRef.current?.scrollHeight??null;render(old=>[...new Map([...r.data.reverse(),...old].map(t=>[t.id,t])).values()]);more(r.nextCursor)}}finally{setLoadingOlder(false)}})}>{loadingOlder?'加载中…':'加载更早记录'}</button>}{!thread&&<p>选择电脑上的会话</p>}{loading&&<p role="status">正在读取会话…</p>}{rows.map(t=><Turn key={t.id} threadId={thread.id} turn={t} onOpenFile={openFile}/>)}</div>
    {thread&&file&&<ThreadFilePreview key={JSON.stringify([thread.id,file.path,file.line])} threadId={thread.id} target={file} onOpen={openFile} onClose={()=>openFile(null)}/>}
    {panel&&thread&&!thread.mobileArchived&&<div className="panel"><strong>待发队列</strong>{!queue.length&&<p>队列为空</p>}{queue.map(q=><div key={q.id}>{editingQueue?.id===q.id?<div className="queue-editor"><textarea value={editingQueue.text} onChange={e=>setEditingQueue({...editingQueue,text:e.target.value})}/><div><button disabled={queueBusy||!editingQueue.text.trim()} onClick={act(async()=>{setQueueBusy(true);try{await http(queueUrl(thread.id),'PATCH',{id:q.id,revision:q.revision,text:editingQueue.text},onUnauthenticated);setEditingQueue(null);await refreshQueue(thread.id)}finally{setQueueBusy(false)}})}>保存</button><button disabled={queueBusy} onClick={()=>setEditingQueue(null)}>取消</button></div></div>:<><p style={{whiteSpace:'pre-wrap'}}>{q.text}</p><button disabled={queueBusy||!q.editable} onClick={()=>setEditingQueue({id:q.id,text:q.text})}>编辑</button><button disabled={queueBusy||!q.deletable} onClick={act(async()=>{setQueueBusy(true);try{await http(queueUrl(thread.id),'PATCH',{id:q.id,revision:q.revision,text:null},onUnauthenticated);await refreshQueue(thread.id)}finally{setQueueBusy(false)}})}>移除</button></>}</div>)}</div>}
    {asks.map(a=><Approval key={a.id} request={a} respond={result=>{rpc.current.send({id:a.id,result});setAsks(old=>old.filter(x=>x!==a))}}/>)}
    {thread&&!thread.mobileArchived&&<footer><textarea aria-label="消息" placeholder="给 Codex 发消息…（Cmd/Ctrl + Enter 发送）" value={draft} onKeyDown={e=>{if((e.metaKey||e.ctrlKey)&&e.key==='Enter'&&!e.nativeEvent.isComposing){e.preventDefault();void act(()=>submit(false))()}}} onChange={e=>{drafts.current[thread.id]=e.target.value;compose(e.target.value)}}/><div>{running&&<button disabled={!online||interrupting} onClick={act(async()=>{setInterrupting(true);try{await rpc.current.call('turn/interrupt',{threadId:thread.id,turnId:running.id})}finally{setInterrupting(false)}})}>{interrupting?'停止中…':'停止'}</button>}<button disabled={!online||loading||busy||!draft.trim()} onClick={act(()=>submit(true))}>加入队列</button><button className="send" disabled={!online||loading||busy||!draft.trim()} onClick={act(()=>submit(false))}>{running?'补充指令':'发送'}</button></div></footer>}</main></div>
}
createRoot(document.querySelector('#root')).render(<ErrorBoundary><App/></ErrorBoundary>)
