const { randomUUID } = require('node:crypto')
const { executeLedgerRead } = require('./ledger-read')
const { executeIdempotentMutation } = require('./ledger-transaction')
const { ledgerError } = require('./ledger-errors')
const { validateId, parseVersion } = require('./transaction-domain')
const { parseLocalDateTime } = require('./local-time')
const { decodeCursor,encodeCursor } = require('./cursor')
const { PERIOD_SQL,publicPeriod } = require('./loan-period-repository')
const { ITEM_SELECT,publicItem,canonicalItem,insertItem } = require('./installment-items')
const { buildView,updateProgress } = require('./installment-view')
const { attachSource } = require('./installment-link')
const { isCreditCard } = require('./account-capabilities')

async function loadView(c,uid,loan) {
  const [periods]=await c.execute(PERIOD_SQL+' WHERE p.uid=? AND p.loan_id=? GROUP BY p.uid,p.period_id ORDER BY p.period_number LIMIT 601',[uid,loan.loanId])
  const [items]=await c.execute(ITEM_SELECT+' WHERE i.uid=? AND i.loan_id=? AND i.active=1 ORDER BY i.period_number LIMIT 3601',[uid,loan.loanId])
  if (periods.length>600 || items.length>3600) throw ledgerError('LOAN_SOURCE_TOO_LARGE')
  return buildView(loan,periods.map(publicPeriod),items.map(publicItem),undefined,await require('./installment-prepaid').prepaidFees(c,uid,[loan.loanId]))
}
async function populateTracking(c,uid,loans) {
  const tracked=loans.filter(l=>l.kind==='installment'&&l.scheduleTerms&&l.scheduleMethod&&(l.installmentSetup||l.baselinePrincipalMinor&&String(l.baselinePrincipalMinor)!=='0'))
  if(!tracked.length)return loans
  const ids=tracked.map(l=>l.loanId),marks=ids.map(()=>'?').join(',')
  const [periods]=await c.execute(PERIOD_SQL+` WHERE p.uid=? AND p.loan_id IN (${marks}) GROUP BY p.uid,p.period_id`,[uid,...ids])
  const [items]=await c.execute(ITEM_SELECT+` WHERE i.uid=? AND i.loan_id IN (${marks}) AND i.active=1`,[uid,...ids])
  const prepaid=await require('./installment-prepaid').prepaidFees(c,uid,ids)
  const grouped=new Map(ids.map(id=>[id,{periods:[],items:[],prepaid:[]}]))
  for(const row of periods)grouped.get(row.loanId).periods.push(publicPeriod(row))
  for(const row of items)grouped.get(row.loanId).items.push(publicItem(row))
  for(const row of prepaid)grouped.get(row.loanId).prepaid.push(row)
  const summaries=new Map(tracked.map(loan=>{const value=grouped.get(loan.loanId);return [loan.loanId,buildView(loan,value.periods,value.items,undefined,value.prepaid).summary]}))
  return loans.map(loan=>({...loan,installmentSummary:summaries.get(loan.loanId)||null}))
}
// 账户欠款里的「各计划未还期次本息」——与贷款详情/逐期表同一口径（buildView 的未还汇总）。
// 按负债账户聚合：每个生效分期计划分别算「未还期次(本金+利息+费用)」，再加总到账户。
// 不使用独立的 SQL 边界判断，避免账户页与详情页两套算法打架（见定稿第七节）。
// 拉取用户所有「生效分期计划」并逐笔算出 buildView 的 summary；返回 (loanId -> {accountId, summary})。
// 账户欠款合计与账户总利息合计复用这一份口径，避免两处各写一套 SQL 边界得出不同数字。
async function loadLivePlanViews(c,uid) {
  const [rows]=await c.execute(`SELECT l.loan_id AS loanId,l.account_id AS accountId,l.name,l.institution,l.kind,
      l.baseline_principal_minor AS baselinePrincipalMinor,l.baseline_date AS baselineDate,l.start_date AS startDate,l.end_date AS endDate,
      l.repayment_method AS repaymentMethod,l.schedule_method AS scheduleMethod,l.schedule_terms AS scheduleTerms,
      l.measurement_kind AS measurementKind,l.quote_type AS quoteType,l.rate_ppm AS ratePpm,l.repayment_minor AS repaymentMinor,
      l.fee_per_term_minor AS feePerTermMinor,l.fee_upfront_minor AS feeUpfrontMinor,l.first_payment_date AS firstPaymentDate,
      l.principal_rounding AS principalRounding,
      l.installment_setup_json AS installmentSetup,l.progress_json AS progress,l.version
    FROM catledger_loans l JOIN catledger_accounts a ON a.uid=l.uid AND a.account_id=l.account_id
    WHERE l.uid=? AND l.kind='installment' AND l.archived_at IS NULL AND l.deleted_at IS NULL
      AND l.schedule_terms IS NOT NULL AND l.schedule_method IS NOT NULL
      AND (l.installment_setup_json IS NOT NULL OR (l.baseline_principal_minor IS NOT NULL AND l.baseline_principal_minor<>0))`,[uid])
  if(!rows.length)return []
  const ids=rows.map(r=>r.loanId),marks=ids.map(()=>'?').join(',')
  const [periods]=await c.execute(PERIOD_SQL+` WHERE p.uid=? AND p.loan_id IN (${marks}) GROUP BY p.uid,p.period_id`,[uid,...ids])
  const [items]=await c.execute(ITEM_SELECT+` WHERE i.uid=? AND i.loan_id IN (${marks}) AND i.active=1`,[uid,...ids])
  const prepaid=await require('./installment-prepaid').prepaidFees(c,uid,ids)
  const grouped=new Map(ids.map(id=>[id,{periods:[],items:[],prepaid:[]}]))
  for(const row of periods)grouped.get(row.loanId).periods.push(publicPeriod(row))
  for(const row of items)grouped.get(row.loanId).items.push(publicItem(row))
  for(const row of prepaid)grouped.get(row.loanId).prepaid.push(row)
  return rows.map(loan=>{
    const value=grouped.get(loan.loanId)
    return {accountId:loan.accountId, view:buildView(loan,value.periods,value.items,undefined,value.prepaid)}
  })
}
async function loadLivePlanSummaries(c,uid) {
  return (await loadLivePlanViews(c,uid)).map(({accountId,view})=>({accountId,summary:view.summary}))
}
async function borrowingRemainingByAccount(c,uid) {
  const [rows]=await c.execute(`SELECT l.loan_id AS loanId,l.account_id AS accountId,
      l.baseline_principal_minor AS baselinePrincipalMinor
    FROM catledger_loans l JOIN catledger_accounts a ON a.uid=l.uid AND a.account_id=l.account_id
    WHERE l.uid=? AND l.kind='borrowing' AND l.archived_at IS NULL AND l.deleted_at IS NULL
      AND a.nature='liability' AND a.archived_at IS NULL`,[uid])
  if(!rows.length)return new Map()
  const populated=await require('./loan-payment-repository').populatePrincipal(c,uid,rows)
  const totals=new Map()
  for(const loan of populated){
    const value=loan.remainingPrincipalMinor
    if(value!=null&&BigInt(value)>0n)totals.set(loan.accountId,(totals.get(loan.accountId)||0n)+BigInt(value))
  }
  return new Map([...totals].map(([accountId,minor])=>[accountId,minor.toString()]))
}
async function unbilledInterestFeeByAccount(c,uid,statementDueDateByAccount=new Map()) {
  const plans=await loadLivePlanViews(c,uid)
  const totals=new Map()
  for(const {accountId,view} of plans){
    const cutoff=statementDueDateByAccount.get(accountId)
    let amount=0n
    for(const row of view.rows){
      if(row.cancelled||row.complete)continue
      if(cutoff&&String(row.dueDate)<=String(cutoff))continue
      amount+=BigInt(row.unpaidInterestMinor||'0')+BigInt(row.unpaidFeeMinor||'0')
    }
    if(amount>0n)totals.set(accountId,(totals.get(accountId)||0n)+amount)
  }
  return new Map([...totals].map(([accountId,minor])=>[accountId,minor.toString()]))
}
async function unpaidDebtByAccount(c,uid) {
  const plans=await loadLivePlanSummaries(c,uid)
  const totals=new Map()
  for(const {accountId,s} of plans.map(p=>({accountId:p.accountId,s:p.summary}))){
    const unpaid=BigInt(s.unpaidPrincipalMinor)+BigInt(s.unpaidInterestMinor)+BigInt(s.unpaidFeeMinor)
    if(unpaid>0n)totals.set(accountId,(totals.get(accountId)||0n)+unpaid)
  }
  return new Map([...totals].map(([accountId,minor])=>[accountId,minor.toString()]))
}
// 各负债账户「所有生效分期计划的全期总利息」合计——含已还期次，口径等同贷款页"总利息"
// （buildView 的 summary.totalInterestMinor，按未取消期次求和）。只统计未归档/未删除的计划。
// 「已还」口径：期次完成以逐期视图的一致判断为准（complete = 已还/部分未还里已补齐），
// 与 unpaidDebtByAccount 的未还口径互补。已还利息 = 全期总利息 − 未还利息。
function paidInterestByAccount(c,uid) {
  return loadLivePlanSummaries(c,uid).then(plans=>{
    const totals=new Map()
    for(const {accountId,summary} of plans){
      const total=BigInt(summary.totalInterestMinor||'0')
      const unpaid=BigInt(summary.unpaidInterestMinor||'0')
      const paid=total>unpaid?total-unpaid:0n
      if(paid>0n)totals.set(accountId,(totals.get(accountId)||0n)+paid)
    }
    return new Map([...totals].map(([accountId,minor])=>[accountId,minor.toString()]))
  })
}
// 分期年化 IRR 排行：覆盖全部生效分期计划（含已结清），按银行/账户聚合（口径见 irr-ranking.js）。
// 与 liabilitySummary 解耦——这里不受「账户是否归档」影响地取计划本体，已结清计划也计入历史。
// 每笔用 buildView 拿全期 summary（判定 settled）+ fullPlan 全期现金流求 IRR。
async function planIrrRanking(c,uid) {
  const { planRates, groupRanking } = require('./irr-ranking')
  const [rows]=await c.execute(`SELECT l.loan_id AS loanId,l.account_id AS accountId,l.name,l.institution,l.kind,
      l.baseline_principal_minor AS baselinePrincipalMinor,l.schedule_method AS scheduleMethod,l.schedule_terms AS scheduleTerms,
      l.measurement_kind AS measurementKind,l.quote_type AS quoteType,l.rate_ppm AS ratePpm,l.repayment_minor AS repaymentMinor,
      l.fee_per_term_minor AS feePerTermMinor,l.fee_upfront_minor AS feeUpfrontMinor,l.first_payment_date AS firstPaymentDate,
      l.principal_rounding AS principalRounding,l.installment_setup_json AS installmentSetup,l.progress_json AS progress,l.version,
      a.name AS accountName
    FROM catledger_loans l JOIN catledger_accounts a ON a.uid=l.uid AND a.account_id=l.account_id
    WHERE l.uid=? AND l.kind='installment' AND l.deleted_at IS NULL
      AND l.schedule_terms IS NOT NULL AND l.schedule_method IS NOT NULL
      AND (l.installment_setup_json IS NOT NULL OR (l.baseline_principal_minor IS NOT NULL AND l.baseline_principal_minor<>0))`,[uid])
  if(!rows.length)return []
  const ids=rows.map(r=>r.loanId),marks=ids.map(()=>'?').join(',')
  const [periods]=await c.execute(PERIOD_SQL+` WHERE p.uid=? AND p.loan_id IN (${marks}) GROUP BY p.uid,p.period_id`,[uid,...ids])
  const [items]=await c.execute(ITEM_SELECT+` WHERE i.uid=? AND i.loan_id IN (${marks}) AND i.active=1`,[uid,...ids])
  const prepaid=await require('./installment-prepaid').prepaidFees(c,uid,ids)
  const grouped=new Map(ids.map(id=>[id,{periods:[],items:[],prepaid:[]}]))
  for(const row of periods)grouped.get(row.loanId).periods.push(publicPeriod(row))
  for(const row of items)grouped.get(row.loanId).items.push(publicItem(row))
  for(const row of prepaid)grouped.get(row.loanId).prepaid.push(row)
  const entries=[]
  for(const loan of rows){
    const value=grouped.get(loan.loanId)
    let view, rates
    try {
      view=buildView(loan,value.periods,value.items,undefined,value.prepaid)
      rates=planRates(loan,view.original)
    } catch (error) { continue } // 单笔历史/脏数据不能拖垮整张排行，跳过该笔。
    if(!rates)continue
    entries.push({accountId:loan.accountId,accountName:loan.accountName||loan.institution,loanId:loan.loanId,name:loan.name,
      terms:Number(loan.scheduleTerms),status:view.summary.remainingPrincipalMinor==='0'?'settled':'active',
      principalMinor:loan.installmentSetup?String((typeof loan.installmentSetup==='string'?JSON.parse(loan.installmentSetup):loan.installmentSetup).originalPrincipalMinor):String(loan.baselinePrincipalMinor),
      totalInterestMinor:String(view.summary.totalInterestMinor||'0'),rates})
  }
  return groupRanking(entries)
}
async function totalInterestByAccount(c,uid) {
  const plans=await loadLivePlanSummaries(c,uid)
  const totals=new Map()
  for(const {accountId,summary} of plans){
    const interest=BigInt(summary.totalInterestMinor||'0')
    if(interest>0n)totals.set(accountId,(totals.get(accountId)||0n)+interest)
  }
  return new Map([...totals].map(([accountId,minor])=>[accountId,minor.toString()]))
}
function size(data) { const n=data.pageSize==null?20:data.pageSize;if(!Number.isInteger(n)||n<1||n>40)throw ledgerError('VALIDATION_ERROR');return n }
function createInstallmentService({getPool,selectLoan}) {
  const read=(context,operation)=>executeLedgerRead({getPool,...context,consistentSnapshot:true,operation})
  const write=(context,action,operation)=>executeIdempotentMutation({getPool,...context,currentReads:true,action,operation})
  async function editable(c,uid,data) {
    const loan=await selectLoan(c,uid,data.loanId,true)
    if (Number(loan.version)!==parseVersion(data.version)) throw ledgerError('CONFLICT')
    if (loan.archivedAt!=null) throw ledgerError('NOT_FOUND')
    if (loan.kind!=='installment' || !loan.scheduleTerms) throw ledgerError('VALIDATION_ERROR')
    return loan
  }
  async function installments(context) {
    return read(context,async(c,uid,revision)=>{
      const data=context.data,loan=await selectLoan(c,uid,data.loanId),view=await loadView(c,uid,loan),limit=size(data)
      const cursor=data.cursor?decodeCursor(context.subjectHash,data.cursor):null
      if(data.detailSnapshot!==undefined&&typeof data.detailSnapshot!=='boolean'||data.detailSnapshot&&cursor)throw ledgerError('VALIDATION_ERROR')
      if (cursor && (cursor.action!=='loans.installments'||cursor.uid!==uid||cursor.loanId!==loan.loanId||cursor.version!==Number(loan.version)||cursor.revision!==revision)) throw ledgerError('CONFLICT')
      if(data.detailSnapshot)return {loanId:loan.loanId,loanVersion:Number(loan.version),archived:loan.archivedAt!=null,summary:view.summary,items:[],nextCursor:null,snapshot:require('./installment-snapshot').pack(view)}
      const offset=cursor?cursor.offset:0
      return {loanId:loan.loanId,loanVersion:Number(loan.version),archived:loan.archivedAt!=null,summary:view.summary,
        items:view.rows.slice(offset,offset+limit),nextCursor:offset+limit<view.rows.length?encodeCursor(context.subjectHash,
          {action:'loans.installments',uid,loanId:loan.loanId,version:Number(loan.version),revision,offset:offset+limit}):null}
    })
  }
  async function installment(context) {
    return read(context,async(c,uid)=>{
      const data=context.data,loan=await selectLoan(c,uid,data.loanId),view=await loadView(c,uid,loan)
      const row=view.rows.find(row=>row.periodNumber===data.periodNumber)
      if (!row) throw ledgerError('VALIDATION_ERROR')
      const [sources]=await c.execute(ITEM_SELECT+' WHERE i.uid=? AND i.loan_id=? AND i.period_number=? ORDER BY i.created_at DESC,i.item_id DESC LIMIT 41',[uid,loan.loanId,data.periodNumber])
      const [legacy]=await c.execute(`SELECT DISTINCT a.payment_id AS paymentId,p.status,p.total_minor AS totalMinor,p.occurred_local_at AS occurredLocalAt
        FROM catledger_loan_period_allocations a JOIN catledger_loan_periods t ON t.uid=a.uid AND t.period_id=a.period_id
        JOIN catledger_loan_payments p ON p.uid=a.uid AND p.payment_id=a.payment_id
        WHERE a.uid=? AND a.loan_id=? AND t.period_number=? AND a.active=1 ORDER BY p.occurred_local_at DESC LIMIT 20`,[uid,loan.loanId,data.periodNumber])
      const [[lastPayment]]=await c.execute(`SELECT p.asset_account_id AS accountId FROM catledger_loan_payments p
        JOIN catledger_loan_payment_allocations a ON a.uid=p.uid AND a.payment_id=p.payment_id
        WHERE p.uid=? AND a.loan_id=? AND p.kind='repayment' AND p.status='active' ORDER BY p.occurred_local_at DESC,p.payment_id DESC LIMIT 1`,[uid,loan.loanId])
      return {loanId:loan.loanId,loanVersion:Number(loan.version),archived:loan.archivedAt!=null,period:row,
        repaymentAccountId:lastPayment&&lastPayment.accountId||null,sources:sources.slice(0,40).map(publicItem),moreSources:sources.length>40,legacyPayments:legacy.map(p=>({...p,totalMinor:String(p.totalMinor)}))}
    })
  }
  async function setInstallmentProgress(context) {
    return write(context,'loans.setInstallmentProgress',async(c,uid,data)=>{
      const loan=await editable(c,uid,data),progress=updateProgress(loan,data)
      const contract=await require('./loan-charge-store').contract(c,uid,loan.loanId)
      if (progress.simpleRepayment || contract && contract.authorization.simpleRepayment) throw ledgerError('LOAN_TRANSACTION_LOCKED')
      if (data.completedThrough===undefined && data.periodNumber===undefined) throw ledgerError('VALIDATION_ERROR')
      if (data.bookCosts!==undefined && typeof data.bookCosts!=='boolean') throw ledgerError('VALIDATION_ERROR')
      if (data.bookCosts) {
        if (await require('./loan-charge-store').contract(c,uid,loan.loanId)) throw ledgerError('LOAN_TRANSACTION_LOCKED')
        if (data.status!=='completed' || !data.periodNumber) throw ledgerError('VALIDATION_ERROR')
        const view=await loadView(c,uid,loan),row=view.rows.find(row=>row.periodNumber===data.periodNumber)
        const [[account]]=await c.execute('SELECT type,archived_at AS archivedAt FROM catledger_accounts WHERE uid=? AND account_id=? FOR UPDATE',[uid,loan.accountId])
        if (!account || account.archivedAt!=null) throw ledgerError('ACCOUNT_INACTIVE')
        // 信用卡利息记在信用账户，随后整单转账清偿；不制造银行卡扣款。
        if (!isCreditCard(account)) throw ledgerError('VALIDATION_ERROR')
        const time=parseLocalDateTime(row.dueDate+'T12:00:00',-480)
        for (const component of ['interest','fee']) {
          const amount=row[component+'Minor']
          if (amount==='0' || await canonicalItem(c,uid,loan.loanId,row.periodNumber,component)) continue
          const transactionId=randomUUID()
          await c.execute(`INSERT INTO catledger_transactions
            (uid,transaction_id,type,source_account_id,amount_minor,occurred_local_date,occurred_local_at,timezone_offset_minutes,occurred_at_utc,note,origin,creation_provenance_json)
            VALUES (?,?,'expense',?,?,?,?,?,?,?,'manual',?)`,[uid,transactionId,loan.accountId,amount,time.localDate,time.localAt,time.timezoneOffsetMinutes,time.occurredAtUtc,
            `${loan.name} 第${row.periodNumber}期${component==='interest'?'利息':'手续费'}`,JSON.stringify({kind:'loan',loanIds:[loan.loanId]})])
          await insertItem(c,uid,{accountId:loan.accountId,loanId:loan.loanId,periodNumber:row.periodNumber,totalTerms:Number(loan.scheduleTerms),
            component,amountMinor:amount,occurredDate:row.dueDate,origin:'manual',transactionId})
        }
      }
      await c.execute('UPDATE catledger_loans SET progress_json=?,version=version+1 WHERE uid=? AND loan_id=?',[JSON.stringify(progress),uid,loan.loanId])
      return {loanId:loan.loanId,version:Number(loan.version)+1}
    })
  }
  async function confirmInstallments(context) {
    return write(context,'loans.confirmInstallments',async(c,uid,data)=>{
      const loan=await editable(c,uid,data),view=await loadView(c,uid,loan)
      await require('./installment-repayment').confirm(c,uid,loan,view,data.repayments,true,data)
      await c.execute('UPDATE catledger_loans SET version=version+1 WHERE uid=? AND loan_id=?',[uid,loan.loanId])
      return {loanId:loan.loanId,version:Number(loan.version)+1}
    })
  }
  async function installmentSources(context) {
    return read(context,async(c,uid,revision)=>{
      const data=context.data,limit=size(data),accountId=data.accountId?validateId(data.accountId):null
      const itemId=data.itemId?validateId(data.itemId):null,updateId=data.updateId?validateId(data.updateId):null
      const cursor=data.cursor?decodeCursor(context.subjectHash,data.cursor):null
      if(cursor&&(cursor.action!=='loans.installmentSources'||cursor.uid!==uid||cursor.accountId!==accountId||cursor.itemId!==itemId||cursor.updateId!==updateId||cursor.revision!==revision))throw ledgerError('CONFLICT')
      const [rows]=await c.execute(ITEM_SELECT+` WHERE i.uid=? AND i.active=1 AND i.loan_id IS NULL
        ${accountId?'AND i.account_id=?':''} ${itemId?'AND i.item_id=?':''} ${updateId?'AND e.update_id=?':''} ${cursor?'AND i.item_id>?':''}
        AND (i.source_event_id IS NULL OR e.status IN ('posted','corrected') OR (e.status='excluded' AND u.status='posted'
          AND EXISTS(SELECT 1 FROM catledger_economic_event_transactions h WHERE h.uid=i.uid AND h.event_id=i.source_event_id
            AND h.transaction_id=i.transaction_id AND h.role='historical_primary' AND h.superseded_at IS NULL AND h.transaction_version=t.version)))
        AND (i.component='principal' OR (t.deleted_at IS NULL AND t.transaction_id IS NOT NULL))
        ORDER BY i.item_id LIMIT ?`,[uid,...(accountId?[accountId]:[]),...(itemId?[itemId]:[]),...(updateId?[updateId]:[]),...(cursor?[cursor.last]:[]),limit+1])
      const items=rows.slice(0,limit).map(publicItem).filter(item=>item.active)
      return {items,nextCursor:rows.length>limit?encodeCursor(context.subjectHash,{action:'loans.installmentSources',uid,accountId,itemId,updateId,revision,last:rows[limit-1].itemId}):null}
    })
  }
  // 核对页「这笔分期」的候选：同一张卡上的分期计划。同名同总期数的两笔都会列出来，
  // 由本金和起始月区分；只有指纹唯一命中才标 matched，客户端据此预选，不替用户归并。
  async function planCandidates(context) {
    return read(context,async(c,uid)=>{
      const data=context.data||{},accountId=validateId(data.accountId),totalTerms=data.totalTerms == null ? null : Number(data.totalTerms)
      if (totalTerms != null && (!Number.isInteger(totalTerms)||totalTerms<1||totalTerms>600)) throw ledgerError('VALIDATION_ERROR')
      const fingerprint=require('./installment-plan-fingerprint').fingerprint({accountId,planLabel:data.planLabel,totalTerms,
        principalMinor:data.principalMinor==null?null:String(data.principalMinor),startMonth:data.startMonth})
      const [rows]=await c.execute(`SELECT l.loan_id AS loanId,l.account_id AS accountId,l.name,l.schedule_terms AS scheduleTerms,
        l.start_date AS startDate,l.baseline_date AS baselineDate,l.baseline_principal_minor AS baselinePrincipalMinor,
        l.installment_setup_json AS installmentSetup FROM catledger_loans l
        WHERE l.uid=? AND l.account_id=? AND l.kind='installment' AND l.archived_at IS NULL AND l.deleted_at IS NULL
        ORDER BY l.created_at DESC,l.loan_id DESC LIMIT 50`,[uid,accountId])
      const plan=require('./installment-plan-fingerprint'),parseSetup=require('./loan-installment').parseSetup
      return {items:rows.map(row=>{
        const setup=parseSetup(row.installmentSetup)
        return {loanId:row.loanId,name:row.name,scheduleTerms:Number(row.scheduleTerms),
          startMonth:String(row.startDate||row.baselineDate||'').slice(0,7)||null,
          originalPrincipalMinor:setup&&setup.originalPrincipalMinor!=null?String(setup.originalPrincipalMinor):null,
          matched:plan.matches(fingerprint,row)}
      }),nextCursor:null}
    })
  }
  async function linkInstallmentSource(context) {
    return write(context,'loans.linkInstallmentSource',async(c,uid,data)=>{
      const loan=await editable(c,uid,data),linked=await attachSource(c,uid,loan,data.itemId)
      await c.execute('UPDATE catledger_loans SET version=version+1 WHERE uid=? AND loan_id=?',[uid,loan.loanId])
      return {loanId:loan.loanId,version:Number(loan.version)+1,linked}
    })
  }
  // 自动补偿：把「同计划名 + 同期次」但漏归的未关联来源补进计划。
  // 起因：早期做计划时只按编号/交易归组（这两列常为空），只带上当行本金，利息/手续费被落下。
  // 判据：该卡上仍 active、loan_id IS NULL 的来源，若其 (plan_label, period_number) 与本计划已关联的
  // 某条来源相同，就视为同一笔分期的其余组件，逐个走 attachSource 归入（不改账户余额、不造交易）。
  // 幂等：无可补项时返回 linked=0，不推进版本；有补项才 +1 版本并回写。
  async function reconcileInstallmentSources(context) {
    return write(context,'loans.reconcileInstallmentSources',async(c,uid,data)=>{
      const loan=await editable(c,uid,data)
      const [linkedRows]=await c.execute(ITEM_SELECT+` WHERE i.uid=? AND i.loan_id=? AND i.active=1
        AND i.plan_label IS NOT NULL AND i.plan_label<>'' LIMIT 3601`,[uid,loan.loanId])
      if(linkedRows.length>3600)throw ledgerError('LOAN_SOURCE_TOO_LARGE')
      const keys=new Set(linkedRows.map(row=>row.planLabel+'|'+Number(row.periodNumber)))
      if(!keys.size)return {loanId:loan.loanId,version:Number(loan.version),linked:0}
      const [orphans]=await c.execute(ITEM_SELECT+` WHERE i.uid=? AND i.account_id=? AND i.active=1 AND i.loan_id IS NULL
        AND i.plan_label IS NOT NULL AND i.plan_label<>'' LIMIT 3601`,[uid,loan.accountId])
      if(orphans.length>3600)throw ledgerError('LOAN_SOURCE_TOO_LARGE')
      const targets=orphans.filter(row=>keys.has(row.planLabel+'|'+Number(row.periodNumber)))
      let linked=0
      for(const row of targets){
        try { linked+=await attachSource(c,uid,loan,row.itemId) }
        catch(error){ if(!error||!['LOAN_SOURCE_MISMATCH','NOT_FOUND'].includes(error.code))throw error }
      }
      if(!linked)return {loanId:loan.loanId,version:Number(loan.version),linked:0}
      await c.execute('UPDATE catledger_loans SET version=version+1 WHERE uid=? AND loan_id=?',[uid,loan.loanId])
      return {loanId:loan.loanId,version:Number(loan.version)+1,linked}
    })
  }
  async function archiveInstallment(context) {
    return write(context,'loans.archiveInstallment',async(c,uid,data)=>{
      const loan=await selectLoan(c,uid,data.loanId,true)
      if (Number(loan.version)!==parseVersion(data.version) || typeof data.archived!=='boolean') throw ledgerError('CONFLICT')
      if (loan.kind!=='installment') throw ledgerError('VALIDATION_ERROR')
      if (data.archived) {
        const store = require('./loan-charge-store'), contract = await store.contract(c,uid,loan.loanId)
        if (contract) {
          await c.execute('UPDATE catledger_loan_charge_contracts SET authorization_json=?,version=version+1 WHERE uid=? AND contract_id=?',
            [JSON.stringify({...contract.authorization,mode:'paused'}),uid,contract.contractId])
          await store.audit(c,uid,contract.contractId,null,'archive',{authorization:contract.authorization})
        }
        // 只释放管理关系；原始来源、费用交易及来源身份仍保留，重新关联不再次记账。
        await c.execute('UPDATE catledger_installment_items SET loan_id=NULL,version=version+1 WHERE uid=? AND loan_id=?',[uid,loan.loanId])
        await c.execute('DELETE FROM catledger_installment_bindings WHERE uid=? AND loan_id=?',[uid,loan.loanId])
      }
      await c.execute('UPDATE catledger_loans SET archived_at='+ (data.archived?'CURRENT_TIMESTAMP(3)':'NULL') +',version=version+1 WHERE uid=? AND loan_id=?',[uid,loan.loanId])
      return {loanId:loan.loanId,version:Number(loan.version)+1,archived:data.archived}
    })
  }
  async function removeInstallmentItem(context) {
    return write(context,'loans.removeInstallmentItem',async(c,uid,data)=>{
      const loan=await editable(c,uid,data)
      const [[raw]]=await c.execute(ITEM_SELECT+' WHERE i.uid=? AND i.item_id=?',[uid,validateId(data.itemId)])
      if (!raw || raw.loanId!==loan.loanId || raw.origin!=='manual') throw ledgerError('VALIDATION_ERROR')
      const item=publicItem(raw)
      await require('./loan-charge-store').assertNoCharges(c,uid,[item.transactionId].filter(Boolean))
      if (item.version!==parseVersion(data.itemVersion)) throw ledgerError('CONFLICT')
      const [[used]]=await c.execute(`SELECT
        EXISTS(SELECT 1 FROM catledger_economic_event_transactions WHERE uid=? AND transaction_id=? AND superseded_at IS NULL) AS imported,
        EXISTS(SELECT 1 FROM catledger_transactions WHERE uid=? AND original_transaction_id=? AND deleted_at IS NULL) AS refunded`,[uid,item.transactionId,uid,item.transactionId])
      if (Number(used.imported) || Number(used.refunded)) throw ledgerError('LOAN_TRANSACTION_LOCKED')
      if (item.transactionId) await c.execute('UPDATE catledger_transactions SET deleted_at=CURRENT_TIMESTAMP(3),version=version+1 WHERE uid=? AND transaction_id=? AND deleted_at IS NULL',[uid,item.transactionId])
      await c.execute('UPDATE catledger_installment_items SET active=0,version=version+1 WHERE uid=? AND item_id=?',[uid,item.itemId])
      await c.execute('UPDATE catledger_loans SET version=version+1 WHERE uid=? AND loan_id=?',[uid,loan.loanId])
      return {loanId:loan.loanId,version:Number(loan.version)+1}
    })
  }
  return {installments,installment,planCandidates,setInstallmentProgress,confirmInstallments,installmentSources,linkInstallmentSource,reconcileInstallmentSources,archiveInstallment,removeInstallmentItem}
}
module.exports={createInstallmentService,loadView,populateTracking,unpaidDebtByAccount,borrowingRemainingByAccount,unbilledInterestFeeByAccount,totalInterestByAccount,paidInterestByAccount,planIrrRanking}
