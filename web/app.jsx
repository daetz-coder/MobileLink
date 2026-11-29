import React,{useEffect,useLayoutEffect,useRef,useState} from 'react'
import {createRoot} from 'react-dom/client'
import {connect} from './rpc'
import {Approval} from './Approval'
import {Turn,updateTurn} from './timeline'
import './style.css'

async function http(path,method='GET',body){
  const res=await fetch(path,{method,headers:body?{'Content-Type':'application/json'}:undefined,body:body?JSON.stringify(body):undefined})
  const data=await res.json()
  if(!res.ok) throw Error(data.error || res.statusText)
  return data
}
function App(){
  const [paired,pair]=useState(null),[key,setKey]=useState(''),[error,fail]=useState('')
  useEffect(()=>{http('/api/session').then(()=>pair(true),()=>pair(false))},[])
  if(paired===null)return null
  if(paired)return <Workspace/>
  return <main className="pair"><h1>连接电脑上的 Codex</h1><form onSubmit={async e=>{e.preventDefault();try{await http('/api/pair','POST',{key:key.trim()});pair(true)}catch(e){fail(e.message)}}}><label>电脑配对码<input required type="password" autoComplete="current-password" value={key} onChange={e=>setKey(e.target.value)}/></label><button>连接</button></form><p role="alert">{error}</p></main>
}
function Workspace(){
  const [harness,setHarness]=useState(null)
  useEffect(()=>{http('/api/mobilecodex/harness').then(setHarness,()=>{})},[])
  const [online,setOnline]=useState(false),[threads,setThreads]=useState([]),[cursor,page]=useState(null),[archived,archive]=useState(false)
  const [thread,select]=useState(null),[rows,render]=useState([]),[older,more]=useState(null),[menu,showMenu]=useState(true)
  const [error,fail]=useState(''),[draft,compose]=useState(''),[queue,setQueue]=useState([]),[panel,showQueue]=useState(false)
  const [asks,setAsks]=useState([]),[busy,lock]=useState(false),[loading,hydrate]=useState(false)
  const rpc=useRef(null),active=useRef(null),version=useRef(0),buffer=useRef(null),archiveRef=useRef(false),listSeq=useRef(0),drafts=useRef({}),queuedKey=useRef(null)
  const historyRef=useRef(null),followEnd=useRef(true)
  useLayoutEffect(()=>{const el=historyRef.current;if(el && followEnd.current)el.scrollTop=el.scrollHeight},[rows])
  const act=fn=>async()=>{try{fail('');await fn()}catch(e){fail(e.message)}}
  async function list(next=null){
    const seq=++listSeq.current
    const data=await rpc.current.call('thread/list',{limit:40,cursor:next,sortKey:'updated_at',archived:archiveRef.current})
    if(seq!==listSeq.current)return
    setThreads(old=>next?[...new Map([...old,...data.data].map(t=>[t.id,t])).values()]:data.data);page(data.nextCursor)
  }
  const queueUrl=id=>'/api/mobilecodex/desktop-queue/'+encodeURIComponent(id)
  async function refreshQueue(id){
    const data=await http(queueUrl(id));if(id===active.current?.id)setQueue(data.messages)
  }
  async function open(t){
    const seq=++version.current
    followEnd.current=true;active.current=t;select(t);showMenu(false);hydrate(true);render([]);more(null);setQueue([]);showQueue(false);compose(drafts.current[t.id]||'');fail('')
    buffer.current=[]
    try{
      if(!t.mobileArchived) await rpc.current.call('thread/resume',{threadId:t.id,excludeTurns:true})
      const data=await rpc.current.call('thread/turns/list',{threadId:t.id,itemsView:'full',limit:3})
      if(seq!==version.current)return
      let history=data.data.reverse()
      // Completed records are authoritative. Only replay activity for live turns.
      const done=new Set(history.filter(x=>x.status!=='inProgress').map(x=>x.id))
      for(const event of buffer.current){if(!done.has(event.params.turnId||event.params.turn?.id))history=updateTurn(history,event)}
      render(history);more(data.nextCursor);await refreshQueue(t.id)
    }finally{if(seq===version.current){buffer.current=null;hydrate(false)}}
  }
  useEffect(()=>{
    let stopped=false,timer
    function dial(){
      rpc.current=connect(msg=>{
        const p=msg.params||{}
        if(msg.method==='mobile/connected'){
          setOnline(true);act(()=>list())();if(active.current)act(()=>open(active.current))();return
        }
        if(msg.id!=null){setAsks(old=>[...old.filter(x=>x.id!==msg.id),msg]);return}
        if(msg.method==='serverRequest/resolved'){setAsks(old=>old.filter(x=>x.id!==p.requestId));return}
        if(p.threadId!==active.current?.id || !p.threadId)return
        if(msg.method==='thread/queue/changed'){act(()=>refreshQueue(p.threadId))();return}
        if(buffer.current)buffer.current.push(msg);else render(old=>updateTurn(old,msg))
      },()=>{if(stopped)return;setOnline(false);setAsks([]);version.current++;timer=setTimeout(dial,1800)})
    }
    dial();return()=>{stopped=true;clearTimeout(timer);rpc.current.close()}
  },[])
  const running=rows.findLast(t=>t.status==='inProgress')
  async function submit(enqueue){
    if(busy || !draft.trim())return
    const id=thread.id,text=draft
    lock(true)
    try{
      if(enqueue){
        if(queuedKey.current?.id!==id || queuedKey.current.text!==text)queuedKey.current={id,text,key:crypto.randomUUID()}
        await http(queueUrl(id),'POST',{text,clientUserMessageId:queuedKey.current.key})
        queuedKey.current=null;await refreshQueue(id)
      }else{
        await rpc.current.call(running?'turn/steer':'turn/start',{threadId:id,input:[{type:'text',text}],...(running?{expectedTurnId:running.id}:{clientUserMessageId:crypto.randomUUID()})})
      }
      if(drafts.current[id]===text){delete drafts.current[id];if(active.current?.id===id)compose('')}
    }finally{lock(false)}
  }
  return <div className={'layout '+(menu?'menu':'')}>
    <aside><header><strong>Codex</strong>{harness&&<a href={harness.origin} target="_blank" rel="noopener noreferrer">DeepSeek Harness ↗</a>}<button disabled={!online} onClick={act(async()=>{const cwd=prompt('新会话的电脑工作目录',thread?.cwd||threads[0]?.cwd||'');if(!cwd?.trim())return;let r=await rpc.current.call('thread/start',{cwd:cwd.trim()});archiveRef.current=false;archive(false);await open(r.thread);await list()})}>＋ 新会话</button></header>
    {asks.length>0&&<button onClick={()=>showMenu(false)}>等待审核 {asks.length}</button>}{error&&menu&&<div role="alert">{error}</div>}<nav><button aria-pressed={!archived} onClick={act(()=>{archive(false);archiveRef.current=false;return list()})}>最近会话</button><button aria-pressed={archived} onClick={act(()=>{archive(true);archiveRef.current=true;return list()})}>已归档</button><button onClick={act(()=>list())}>刷新</button></nav>
    {threads.map(t=><button className={'thread '+(thread?.id===t.id?'chosen':'')} key={t.id} onClick={act(()=>open({...t,mobileArchived:archived}))}><b>{t.name||t.preview||t.id}</b><small>{t.cwd?.split('/').pop()} · {new Date(t.updatedAt*1000).toLocaleDateString()}</small></button>)}{cursor&&<button onClick={act(()=>list(cursor))}>更多会话</button>}</aside>
    <main><header><button className="mobile" onClick={()=>showMenu(true)}>‹ 会话</button><strong>{thread?.name||thread?.preview||'工作区'}</strong><small>{online?'已连接':'重新连接中'}</small>{thread&&<button onClick={act(async()=>{showQueue(!panel);await refreshQueue(thread.id)})}>队列 {queue.length}</button>}</header>
    {error&&<div role="alert">{error} <button onClick={()=>fail('')}>关闭</button></div>}
    <div className="history" ref={historyRef} onScroll={e=>{const el=e.currentTarget;followEnd.current=el.scrollHeight-el.scrollTop-el.clientHeight<40}}>{older&&<button onClick={act(async()=>{followEnd.current=false;const seq=version.current,r=await rpc.current.call('thread/turns/list',{threadId:thread.id,itemsView:'full',limit:3,cursor:older});if(seq===version.current){render(old=>[...new Map([...r.data.reverse(),...old].map(t=>[t.id,t])).values()]);more(r.nextCursor)}})}>加载更早记录</button>}{!thread&&<p>选择电脑上的会话</p>}{loading&&<p>正在读取会话…</p>}{rows.map(t=><Turn key={t.id} turn={t}/>)}</div>
    {panel&&thread&&<div className="panel"><strong>待发队列</strong>{!queue.length&&<p>队列为空</p>}{queue.map(q=><div key={q.id}><p>{q.text}</p>{['编辑','移除'].map((label,i)=><button key={label} disabled={i?!q.deletable:!q.editable} onClick={act(async()=>{const id=thread.id,text=i?null:prompt('编辑待发消息',q.text);if(!i&&!text?.trim())return;await http(queueUrl(id),'PATCH',{id:q.id,revision:q.revision,text});await refreshQueue(id)})}>{label}</button>)}</div>)}</div>}
    {asks.map(a=><Approval key={a.id} request={a} respond={result=>{rpc.current.send({id:a.id,result});setAsks(old=>old.filter(x=>x!==a))}}/>)}
    {thread&&!thread.mobileArchived&&<footer><textarea aria-label="消息" placeholder="给 Codex 发消息…" value={draft} onChange={e=>{drafts.current[thread.id]=e.target.value;compose(e.target.value)}}/><div>{running&&<button onClick={act(()=>rpc.current.call('turn/interrupt',{threadId:thread.id,turnId:running.id}))}>停止</button>}<button disabled={!online||loading||busy||!draft.trim()} onClick={act(()=>submit(true))}>加入队列</button><button className="send" disabled={!online||loading||busy||!draft.trim()} onClick={act(()=>submit(false))}>{running?'补充指令':'发送'}</button></div></footer>}</main></div>
}
createRoot(document.querySelector('#root')).render(<App/>)
