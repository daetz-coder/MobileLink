import React from 'react'
import MarkdownIt from './vendor/markdown-it.esm.min.mjs'
import './vendor/t3-markdown.css'
import {WorkLogButton,WorkLogDetails} from './vendor/WorkLog'

const md = new MarkdownIt({html:false, breaks:true})
function Markdown({text}) {
  return <div className="chat-markdown" dangerouslySetInnerHTML={{__html:md.render(text || '')}}/>
}
// Adapted from T3 Code TimelineSystemDivider and TimelineRowParts (MIT).
function Divider({label}){
  return <div className="divider"><span aria-hidden="true"/><small>{label}</small><span aria-hidden="true"/></div>
}
function ToolItem({item}) {
  const [expanded, setExpanded] = React.useState(false)
  const label = {commandExecution:'运行命令',fileChange:'文件改动',reasoning:'思考',mcpToolCall:'工具调用'}[item.type] || item.type
  return <div className="work-log">
    <WorkLogButton aria-expanded={expanded} onClick={()=>setExpanded(!expanded)} label={label} trailing={expanded?'收起':'展开'} />
    {expanded && <WorkLogDetails followLive={item.status==='inProgress'}><pre>{JSON.stringify(item,null,2)}</pre></WorkLogDetails>}
  </div>
}
export function Turn({turn}){
  return <section>{turn.items.map(item=>{
    if(item.type==='userMessage') return <article className="user" key={item.id}><h3 className="sr-only">你</h3>{item.content.map((p,i)=>p.type==='text'?<div key={i}>{p.text}</div>:p.type==='image' && p.url?.startsWith('data:image/')?<img key={i} alt="消息附件" src={p.url}/>:<pre key={i}>{JSON.stringify(p,null,2)}</pre>)}</article>
    if(item.type==='agentMessage') return <article key={item.id}><h3 className="sr-only">Codex</h3><Markdown text={item.text}/></article>
    return <ToolItem key={item.id} item={item}/>
  })}{turn.error && <pre>{JSON.stringify(turn.error,null,2)}</pre>}<Divider label={{completed:'已完成',inProgress:'正在执行',failed:'执行失败',interrupted:'已停止'}[turn.status] || turn.status}/></section>
}
export function updateTurn(rows,{method,params:p}){
  if(method==='turn/started'||method==='turn/completed'){
    const prev=rows.find(t=>t.id===p.turn.id)
    const turn={...p.turn,items:p.turn.items?.length?p.turn.items:prev?.items||[]}
    return prev?rows.map(t=>t===prev?turn:t):[...rows,turn]
  }
  if(!p.turnId || !method.startsWith('item/'))return rows
  let turn=rows.find(t=>t.id===p.turnId) || {id:p.turnId,status:'inProgress',items:[]}
  let items=[...turn.items]
  let item=p.item
  if(!item && typeof p.delta==='string'){
    const old=items.find(i=>i.id===p.itemId)
    const textKinds={
      'item/agentMessage/delta':['agentMessage','text'],
      'item/plan/delta':['plan','text'],
      'item/commandExecution/outputDelta':['commandExecution','aggregatedOutput']
    }
    const kind=textKinds[method]
    if(kind){
      const [type,field]=kind
      item={...old,type,id:p.itemId,[field]:(old?.[field]||'')+p.delta}
    }
    if(method==='item/reasoning/summaryTextDelta'||method==='item/reasoning/textDelta'){
      const summary=method==='item/reasoning/summaryTextDelta'
      const field=summary?'summary':'content'
      const index=(summary?p.summaryIndex:p.contentIndex)??0
      const parts=[...(old?.[field]||[])]
      parts[index]=(parts[index]||'')+p.delta
      item={...old,type:'reasoning',id:p.itemId,[field]:parts}
    }
  }
  if(!item)return rows
  const pos=items.findIndex(i=>i.id===item.id)
  if(pos<0)items.push(item);else items[pos]=item
  turn={...turn,items}
  return rows.some(t=>t.id===turn.id)?rows.map(t=>t.id===turn.id?turn:t):[...rows,turn]
}
