import React,{useState} from 'react'
const labels={
  'item/commandExecution/requestApproval':'运行命令',
  'item/fileChange/requestApproval':'修改文件',
  'item/permissions/requestApproval':'授予权限',
  execCommandApproval:'运行命令',applyPatchApproval:'应用补丁',
  'item/tool/requestUserInput':'回答 Codex',
  'mcpServer/elicitation/request':'工具请求'
}
export function Approval({request,respond}){
  const {method,params:p}=request
  const [values,setValues]=useState({}),[content,setContent]=useState('{}'),[error,setError]=useState('')
  const questions=method==='item/tool/requestUserInput'?p.questions:null
  function submit(allow){
    try{
      let result
      if(questions) result={answers:Object.fromEntries(questions.map(q=>[q.id,{answers:[values[q.id]]}]))}
      else if(method==='item/permissions/requestApproval')result={permissions:allow?p.permissions:{},scope:'turn'}
      else if(method==='mcpServer/elicitation/request')result={action:allow?'accept':'decline',content:allow && p.mode!=='url'?JSON.parse(content):null}
      else if(method==='execCommandApproval'||method==='applyPatchApproval')result={decision:allow?'approved':{denied:{rejection:'用户已拒绝本次请求'}}}
      else result={decision:allow?'accept':'decline'}
      respond(result)
    }catch(e){setError(e.message)}
  }
  const summary = p?.command || p?.message || (Array.isArray(p?.filePaths) ? p.filePaths.join(', ') : '')
  return <div className="panel">
    <b>{labels[method]||method}</b>
    {summary&&<p>{summary}</p>}
    {method==='mcpServer/elicitation/request'&&p?.mode==='url'&&typeof p?.url==='string'&&<p><a href={p.url} target="_blank" rel="noopener noreferrer">{p.url}</a></p>}
    <details><summary>查看请求详情</summary><pre>{JSON.stringify(p,null,2)}</pre></details>
    {questions?.map(q=>{
      const inputId=`ask-${request.id}-${q.id}`
      return <div className="approval-q" key={q.id}>
        <label htmlFor={inputId}>{q.question}</label>
        {q.options?.length?<div className="approval-opts">{q.options.map(o=><button type="button" aria-pressed={values[q.id]===o.label} key={o.label} onClick={()=>setValues({...values,[q.id]:o.label})}>{o.label}</button>)}</div>:null}
        <input id={inputId} type={q.isSecret?'password':'text'} value={values[q.id]||''} onChange={e=>setValues({...values,[q.id]:e.target.value})}/>
      </div>
    })}
    {method==='mcpServer/elicitation/request'&&p.mode!=='url'&&<div className="approval-q"><label htmlFor={`elicit-${request.id}`}>表单回复（JSON）</label><textarea id={`elicit-${request.id}`} value={content} onChange={e=>setContent(e.target.value)}/></div>}
    {labels[method]?<><button disabled={questions?.some(q=>!values[q.id]?.trim())} onClick={()=>submit(true)}>{questions?'提交回答':'允许本次'}</button>{!questions&&<button onClick={()=>submit(false)}>拒绝</button>}</>:<p>请在电脑处理此请求</p>}{error&&<p role="alert">{error}</p>}
  </div>
}
