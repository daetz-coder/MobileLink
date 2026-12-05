import {useEffect, useMemo, useRef, useState} from 'react'

const providers = [['codex', 'Codex'], ['claude', 'Claude Code'], ['dsh', 'DeepSeek Harness'], ['antigravity', 'Antigravity']]
const accountIds = {codex: 'codex', claude: 'claudeAgent', dsh: 'dsh', antigravity: 'antigravity'}
const locale = 'zh-CN'
const count = new Intl.NumberFormat(locale)
const date = new Intl.DateTimeFormat('en-CA', {year:'numeric',month:'2-digit',day:'2-digit'})
const dateTime = new Intl.DateTimeFormat(locale, {year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit'})
const number = value => count.format(value)
const tokens = t => t.uncachedInputTokens + t.cachedInputTokens + t.cacheCreationTokens + t.outputTokens
const moneyFormatters = new Map()
const money = (amount, currency = 'USD') => {
  try {
    let fmt = moneyFormatters.get(currency)
    if (!fmt) {
      fmt = new Intl.NumberFormat(locale,{style:'currency',currency})
      moneyFormatters.set(currency, fmt)
    }
    return fmt.format(amount)
  }
  catch { return `${amount} ${currency}` }
}
const clampPercent = value => Math.max(0, Math.min(100, Number.isFinite(value) ? value : 0))

async function read(path, signal) {
  const response = await fetch(path, {signal})
  if (!response.ok) throw Error('无法读取电脑上的用量，请重试。')
  return response.json()
}

export function Usage({onClose}) {
  const dialog = useRef(null)
  const forceRefresh = useRef(false)
  const [days,setDays] = useState(7)
  const [refresh,requestRefresh] = useState(0)
  const [history,setHistory] = useState({data:null,pending:true,error:null})
  const [accounts,setAccounts] = useState({data:null,pending:true,error:null})
  useEffect(() => {
    if (dialog.current && !dialog.current.open) dialog.current.showModal()
  }, [])
  useEffect(() => {
    const controller = new AbortController()
    const now = new Date()
    const start = new Date(now)
    start.setDate(now.getDate() - days + 1)
    const shouldRefresh = forceRefresh.current
    forceRefresh.current = false
    const query = new URLSearchParams({sinceDay:date.format(start),untilDay:date.format(now),
      timeZone:date.resolvedOptions().timeZone || 'UTC',refresh:shouldRefresh?'1':'0'})
    setHistory({data:null,pending:true,error:null})
    read('/api/mobilecodex/usage?' + query,controller.signal).then(
      data => setHistory({data,pending:false,error:null}),
      error => {if (!controller.signal.aborted) setHistory({data:null,pending:false,error:error.message})},
    )
    return () => controller.abort()
  }, [days,refresh])
  useEffect(() => {
    const controller = new AbortController()
    setAccounts(prev => ({...prev,pending:true,error:null}))
    read('/api/mobilecodex/usage/accounts',controller.signal).then(
      data => setAccounts({data,pending:false,error:null}),
      error => {if (!controller.signal.aborted) setAccounts({data:null,pending:false,error:error.message})},
    )
    return () => controller.abort()
  }, [refresh])
  return (
    <dialog ref={dialog} className="file-preview usage-dialog" onClose={onClose} aria-labelledby="usage-title"
      onClick={e => { if (e.target === e.currentTarget) e.currentTarget.close() }}>
      <header><strong id="usage-title">用量统计</strong><button onClick={() => { forceRefresh.current = true; requestRefresh(value => value + 1) }} disabled={history.pending || accounts.pending}>刷新</button><button onClick={() => dialog.current.close()}>关闭</button></header>
      <div className="usage-body">
        <nav aria-label="统计时间范围">
          {[[1,'今天'],[7,'最近 7 天'],[30,'最近 30 天']].map(([value,label]) =>
            <button aria-pressed={days===value} key={value} onClick={() => setDays(value)}>{label}</button>)}
        </nav>
        <UsageCards history={history} accounts={accounts}/>
      </div>
    </dialog>
  )
}

export function UsageCards({history, accounts}) {
  const data = history.data
  const { total, incomplete, byProvider, availableProviders } = useMemo(() => {
    const providerTotals = new Map()
    let sum = 0
    for (const row of data?.buckets ?? []) {
      const value = tokens(row.totals)
      sum += value
      providerTotals.set(row.provider, (providerTotals.get(row.provider) ?? 0) + value)
    }
    let hasIncomplete = false
    const available = new Set()
    for (const source of data?.sources ?? []) {
      if (source.status === 'partial' || source.status === 'failed') hasIncomplete = true
      if (source.fingerprint?.provider && (source.status === 'ok' || source.status === 'partial')) {
        available.add(source.fingerprint.provider)
      }
    }
    return { total: sum, incomplete: hasIncomplete, byProvider: providerTotals, availableProviders: available }
  }, [data])
  return (
    <>
    <section className="usage-card" aria-label="Token 用量">
      <small>Token 用量</small>
      <strong className="usage-total" aria-live="polite">{history.pending ? '正在读取…' : data ? number(total) : '—'}</strong>
      {history.error ? <p role="alert">{history.error}</p> : null}
      {data && !total ? <p>此时段没有用量记录</p> : null}
      {incomplete ? <p>部分用量数据不可用</p> : null}
      {providers.map(([id,label]) => {
        const hasTotal = byProvider.has(id)
        const available = availableProviders.has(id)
        return <div className="usage-provider" key={id}><b>{label}</b>
          <strong>{hasTotal || available ? number(byProvider.get(id) ?? 0) : '—'}</strong></div>
      })}
    </section>
    <section className="usage-card" aria-label="用量额度">
      <small>用量额度</small>
      {accounts.error ? <p role="alert">{accounts.error}</p> : !accounts.data ? <p role="status">正在查询额度…</p> :
        providers.filter(([id]) => Object.hasOwn(accountIds, id)).map(([id,label]) => {
          const account=accounts.data[accountIds[id]]
          return <div className="usage-account" key={id}><b>{label}{account?.externalUsage?.label === 'OpenCode Go' ? ' · OpenCode Go' : ''}</b>
            {account?.windows?.length ? account.windows.map(window => {
              const remaining = clampPercent(100 - window.usedPercent)
              return <div key={window.id}>
                <div className="usage-window"><span>{window.label}</span><span>剩余 {Math.round(remaining)}%</span></div>
                <progress aria-label={window.label} max="100" value={remaining}/>
                {window.resetsAt ? <small>{dateTime.format(new Date(window.resetsAt))} 重置</small> : null}
              </div>
            }) : null}
            {account?.balances?.length ? account.balances.map(({currency,amount}) =>
              <div className="usage-window" key={currency}><span>API 余额</span><span>{money(amount,currency)}</span></div>) :
              !account?.windows?.length ? <small>{account?.sharedWith === 'dsh' ? '与 DeepSeek Harness 共用 OpenCode Go 额度。' :
                account?.unavailable?.reason === 'probeFailed' ? '暂时无法读取额度' :
                id === 'dsh' && !account?.externalUsage ? '未检测到已配置的用量账户' : '当前登录未提供额度'}</small> : null}
            {account?.externalUsage ? <a href={account.externalUsage.url} target="_blank" rel="noopener noreferrer">查看账户用量</a> : null}
          </div>
        })}
    </section>
    </>
  )
}
