import React from 'react'
import MarkdownIt from './vendor/markdown-it.esm.min.mjs'
import {inlineCodeFilePathCandidate,parseMarkdownFileLink} from '../upstream/t3code/packages/shared/src/markdownLinks.ts'
import {filePreviewKind} from '../upstream/t3code/packages/shared/src/filePreview.ts'
import {resolveWorkspaceFilePath} from '../upstream/t3code/packages/shared/src/path.ts'
import './vendor/t3-markdown.css'
import {WorkLogButton,WorkLogDetails} from './vendor/WorkLog'

const md = new MarkdownIt({html:false, breaks:true})
const validateLink = md.validateLink
md.validateLink = href => validateLink(href) || parseMarkdownFileLink(href) !== null
function mediaUrl(threadId, query) {
  return `/api/mobilecodex/thread-media/${encodeURIComponent(threadId)}?${new URLSearchParams(query)}`
}
function mediaKind(path) {
  const kind = filePreviewKind({name:path})
  return ['image','video','audio','pdf'].includes(kind) ? kind : null
}
function previewLink(path, line) {
  return `href="#" data-file-path="${md.utils.escapeHtml(path)}"${line ? ` data-file-line="${line}"` : ''}`
}
md.renderer.rules.link_open = (tokens,index,options,env,renderer) => {
  env.inLink = true
  const token = tokens[index]
  const file = parseMarkdownFileLink(token.attrGet('href') ?? '')
  if (file) return `<a ${previewLink(file.path,file.line)}>`
  token.attrSet('target', '_blank')
  token.attrSet('rel', 'noopener noreferrer')
  return renderer.renderToken(tokens,index,options)
}
md.renderer.rules.table_open = (tokens,index,options,env,renderer) =>
  `<div class="chat-markdown-table-container">${renderer.renderToken(tokens,index,options)}`
md.renderer.rules.table_close = (tokens,index,options,env,renderer) =>
  `${renderer.renderToken(tokens,index,options)}</div>`
md.renderer.rules.link_close = (tokens,index,options,env,renderer) => {
  env.inLink = false
  return renderer.renderToken(tokens,index,options)
}
const renderCode = md.renderer.rules.code_inline
md.renderer.rules.code_inline = (tokens,index,options,env,renderer) => {
  const code = renderCode(tokens,index,options,env,renderer)
  const candidate = !env.inLink && inlineCodeFilePathCandidate(tokens[index].content)
  const file = candidate && parseMarkdownFileLink(candidate)
  return file ? `<a ${previewLink(file.path,file.line)}>${code}</a>` : code
}
const renderImage = md.renderer.rules.image
md.renderer.rules.image = (tokens,index,options,env,renderer) => {
  const token = tokens[index]
  const src = token.attrGet('src') ?? ''
  const file = parseMarkdownFileLink(src)
  if (env.threadId && file && !file.line && !/^(?:https?:)?\/\//i.test(src)) {
    token.attrSet('src',mediaUrl(env.threadId,{path:env.resolvePath(file.path)}))
  }
  return renderImage(tokens,index,options,env,renderer)
}
const Markdown = React.memo(function Markdown({text,threadId,onOpenFile,resolvePath = path=>path}) {
  const html = React.useMemo(() => md.render(text || '',{threadId,resolvePath}), [text,threadId,resolvePath])
  return <div className="chat-markdown" onClick={event=>{
    const link = event.target.closest('a[data-file-path]')
    if(!link) return
    event.preventDefault()
    onOpenFile({path:link.dataset.filePath,line:Number(link.dataset.fileLine)||undefined})
  }} dangerouslySetInnerHTML={{__html:html}}/>
})
export function ThreadFilePreview({threadId,target,onOpen,onClose}) {
  const dialog = React.useRef(null), lineRef = React.useRef(null)
  const [result,setResult] = React.useState(null), [error,setError] = React.useState('')
  const [mediaError,setMediaError] = React.useState(false)
  const [source,setSource] = React.useState(Boolean(target.line)), [attempt,retry] = React.useState(0)
  React.useEffect(()=>{if(dialog.current && !dialog.current.open) dialog.current.showModal()},[])
  const kind = target.line ? null : mediaKind(target.path)
  React.useEffect(()=>{
    if(kind) return
    const controller = new AbortController()
    const query = new URLSearchParams({path:target.path})
    fetch(`/api/mobilecodex/thread-file/${encodeURIComponent(threadId)}?${query}`,{signal:controller.signal}).then(async response=>{
      if(!response.ok) throw Error(({401:'请先配对。',403:'文件位于会话工作区之外。',404:'找不到文件，文件可能已移动或删除。',415:'该文件无法作为文本预览。'})[response.status] || '无法读取文件，请重试。')
      const preview = await response.json()
      if(!controller.signal.aborted) setResult(preview)
    }).catch(error=>{if(!controller.signal.aborted) setError(error.message)})
    return ()=>controller.abort()
  },[threadId,target.path,attempt,kind])
  React.useLayoutEffect(()=>{lineRef.current?.scrollIntoView({block:'center'})},[result,source])
  const markdown = result && filePreviewKind({name:result.name}) === 'markdown'
  const media = kind ? mediaUrl(threadId,{path:target.path}) : null
  const directory = target.path.includes('/') ? target.path.slice(0,target.path.lastIndexOf('/')) || '/' : ''
  const resolvePath = React.useCallback(path=>directory ? resolveWorkspaceFilePath(path,directory) : path, [directory])
  const sourceLines = React.useMemo(
    () => (target.line && result && (source || !markdown) ? result.text.split('\n') : null),
    [target.line, result, source, markdown],
  )
  const line = sourceLines && Math.min(target.line,sourceLines.length)-1
  return <dialog ref={dialog} className="file-preview" onClose={onClose} aria-labelledby="file-preview-title"
    onClick={e => { if (e.target === e.currentTarget) e.currentTarget.close() }}>
    <header><strong id="file-preview-title">{result?.name ?? target.path.split('/').at(-1)}</strong>
      {markdown&&<button onClick={()=>setSource(!source)}>{source?'预览':'查看源码'}</button>}
      <form method="dialog"><button>关闭</button></form>
    </header>
    {result?.truncated&&<p>预览仅显示前 1 MB。</p>}
    <div className="file-preview-body">
      {mediaError?<div role="alert">无法加载媒体文件，文件可能已移动或无权访问。</div>
        :kind==='image'?<img alt={target.path} src={media} onError={()=>setMediaError(true)}/>
        :kind==='video'?<video controls playsInline src={media} onError={()=>setMediaError(true)}/>
        :kind==='audio'?<audio controls src={media} onError={()=>setMediaError(true)}/>
        :kind==='pdf'?<a href={media} target="_blank" rel="noopener noreferrer">打开 PDF</a>
        :error?<div role="alert">{error} <button onClick={()=>{setError('');retry(attempt+1)}}>重试</button></div>
        :!result?<p role="status">正在读取文件…</p>
        :markdown&&!source?<Markdown text={result.text} threadId={threadId} resolvePath={resolvePath}
          onOpenFile={file=>onOpen({...file,path:resolvePath(file.path)})}/>
        :<pre>{sourceLines?<>{sourceLines.slice(0,line).join('\n')}{line>0?'\n':''}<mark ref={lineRef}>{sourceLines[line] || ' '}</mark>{line+1<sourceLines.length?'\n':''}{sourceLines.slice(line+1).join('\n')}</>:result.text}</pre>}
    </div>
  </dialog>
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
export const Turn = React.memo(function Turn({threadId,turn,onOpenFile}){
  const itemMedia = (item,index) => mediaUrl(threadId,{turnId:turn.id,itemId:item.id,index})
  return <section>{turn.items.map(item=>{
    if(item.type==='userMessage') return <article className="user" key={item.id}><h3 className="sr-only">你</h3>{item.content.map((p,i)=>p.type==='text'?<div key={i}>{p.text}</div>:p.type==='image'||p.type==='localImage'?<img key={i} loading="lazy" alt="消息附件" src={p.type==='image' && /^(?:data:image\/|https:\/\/)/i.test(p.url) ? p.url : itemMedia(item,i)}/>:<pre key={i}>{JSON.stringify(p,null,2)}</pre>)}</article>
    if(item.type==='imageGeneration' && item.status==='completed' && (item.savedPath||item.result)) {
      return <article key={item.id}><img loading="lazy" alt="生成的图片" src={itemMedia(item,0)}/></article>
    }
    if(item.type==='imageView' && item.path) {
      return <article key={item.id}><button onClick={()=>onOpenFile({path:item.path})}>{item.path.split('/').at(-1)}</button></article>
    }
    if(item.type==='agentMessage') return <article key={item.id}><h3 className="sr-only">Codex</h3><Markdown text={item.text} threadId={threadId} onOpenFile={onOpenFile}/></article>
    return <ToolItem key={item.id} item={item}/>
  })}{turn.error && <pre>{JSON.stringify(turn.error,null,2)}</pre>}<Divider label={{completed:'已完成',inProgress:'正在执行',failed:'执行失败',interrupted:'已停止'}[turn.status] || turn.status}/></section>
})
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
