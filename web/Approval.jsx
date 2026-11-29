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
  return <div className="panel"><b>{labels[method]||method}</b><pre>{JSON.stringify(p,null,2)}</pre>
    {questions?.map(q=><label key={q.id}>{q.question}{q.options?.map(o=><button key={o.label} onClick={()=>setValues({...values,[q.id]:o.label})}>{o.label}</button>)}<input type={q.isSecret?'password':'text'} value={values[q.id]||''} onChange={e=>setValues({...values,[q.id]:e.target.value})}/></label>)}
    {method==='mcpServer/elicitation/request'&&p.mode!=='url'&&<label>表单回复（JSON）<textarea value={content} onChange={e=>setContent(e.target.value)}/></label>}
    {labels[method]?<><button disabled={questions?.some(q=>!values[q.id]?.trim())} onClick={()=>submit(true)}>{questions?'提交回答':'允许本次'}</button>{!questions&&<button onClick={()=>submit(false)}>拒绝</button>}</>:<p>请在电脑处理此请求</p>}{error&&<p role="alert">{error}</p>}
    </div>
}
