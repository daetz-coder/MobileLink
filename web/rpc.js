export function connect(onEvent, onClose) {
  const ws = new WebSocket(location.origin.replace(/^http/,'ws')+'/rpc')
  const calls = new Map()
  let seq = 0
  const send = msg => {
    if (ws.readyState !== WebSocket.OPEN) throw Error('与电脑的连接已断开')
    ws.send(JSON.stringify(msg))
  }
  function call(method,params){
    return new Promise((resolve,reject)=>{
      const id = ++seq
      const timer = setTimeout(()=>{ calls.delete(id); reject(Error('请求超时，请刷新会话核实状态')) },45000)
      calls.set(id,{resolve,reject,timer})
      try {send({id,method,params})} catch(error){clearTimeout(timer);calls.delete(id);reject(error)}
    })
  }
  ws.onmessage = async event=>{
    let msg
    try { msg = JSON.parse(event.data) } catch { return }
    if(msg.method==='mobile/ready'){
      try{
        await call('initialize',{clientInfo:{name:'mobilecodex',version:'0.1.0'},capabilities:{experimentalApi:true}})
        send({method:'initialized'})
        onEvent({method:'mobile/connected'})
      } catch {ws.close()}
    } else if(msg.method) onEvent(msg)
    else if(calls.has(msg.id)){
      const task=calls.get(msg.id)
      calls.delete(msg.id);clearTimeout(task.timer)
      if(msg.error) task.reject(Error(msg.error.message))
      else task.resolve(msg.result)
    }
  }
  ws.onclose=()=>{
    for(const task of calls.values()){clearTimeout(task.timer);task.reject(Error('与电脑的连接已断开'))}
    calls.clear()
    onClose()
  }
  return {call,send,close:()=>ws.close()}
}
