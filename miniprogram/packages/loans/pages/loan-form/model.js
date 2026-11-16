// 从 loan-cost-calculator 的 loan-form 适配；账户和本金核对使用本账本契约。
const money = require('../../../../utils/money')
const scheduleForm = require('../../../../services/loan-schedule-form')
const TYPE_OPTIONS = [{value:'',label:'不选择'},{value:'credit_card',label:'信用卡分期'},{value:'bank_loan',label:'银行借款'},{value:'online_loan',label:'网络借款'},{value:'other',label:'其他'}]
const DISCOUNT_OPTIONS = [{value:'interest_rate',label:'利息打折'},{value:'per_period',label:'每期减免'},{value:'total',label:'总额减免'}]
function today() { const d=new Date(),pad=n=>String(n).padStart(2,'0'); return d.getFullYear()+'-'+pad(d.getMonth()+1)+'-'+pad(d.getDate()) }
// 由「第 N 期落款日 + 每期间隔（整月）」反推第 1 期日期。账单只给到第 N 期的发生日，
// 首期日期不另行收集，用它反推；算不出返回空串。
function firstPaymentFromPeriod(occurredDate, periodNumber) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(occurredDate == null ? '' : occurredDate))
  const n = Number(periodNumber)
  if (!m || !Number.isInteger(n) || n < 1) return ''
  let index = Number(m[1]) * 12 + (Number(m[2]) - 1) - (n - 1)
  const year = Math.floor(index / 12), month = index % 12 + 1
  const day = Number(m[3]), last = new Date(year, month, 0).getDate()
  const pad = v => String(v).padStart(2, '0')
  return year + '-' + pad(month) + '-' + pad(Math.min(day, last))
}
// 已还期数：0 ~ 总期数的整数。空串按 0；非法抛错。
function paidTermsOf(data, terms) {
  const text = String(data.paidTerms == null ? '' : data.paidTerms).trim()
  if (text === '') return 0
  const n = Number(text)
  if (!/^\d+$/.test(text) || !Number.isInteger(n) || n < 0 || n > terms) throw new Error('已还期数应为 0 至总期数，没有请填 0')
  return n
}
// 测算依据「还款额 / 利率」二选一：以实际填了哪个为准（对应字段有值就切到该档），
// 使按钮判定（requiredStatus 二选一）与提交校验（payload 按档位）自动一致：
// 用户只填利率、即使档位停在“还款额”，这里也会按利率测算，不再因档位不符而报错。
function normalizeMeasurement(schedule) {
  const s = Object.assign({}, schedule || {})
  const hasRate = String(s.ratePercent == null ? '' : s.ratePercent).trim() !== ''
  const hasRepayment = String(s.repaymentYuan == null ? '' : s.repaymentYuan).trim() !== ''
  if (!hasRepayment && hasRate) s.measurementIndex = 0
  else if (hasRepayment) s.measurementIndex = 1
  return s
}
function previewInput(data) {
  const principalMinor = money.yuanToMinor(data.principalYuan)
  const schedule = scheduleForm.payload(normalizeMeasurement(data.schedule),data.principalYuan)
  if (!schedule) throw new Error('请填写总期数及还款额或利率')
  if (!schedule.firstPaymentDate) throw new Error('请选择首期还款日，用于安排后续期次')
  const historicalPaidTerms = paidTermsOf(data, schedule.scheduleTerms)
  const type=TYPE_OPTIONS[data.typeIndex] || TYPE_OPTIONS[0],discountText=String(data.discountValue || '').trim()
  let discountKind=null,discountValue=null
  if (discountText) {
    discountKind=DISCOUNT_OPTIONS[data.discountIndex].value
    if (discountKind==='interest_rate') {
      if (!/^\d+(\.\d{1,5})?$/.test(discountText) || Number(discountText)<=0 || Number(discountText)>10) throw new Error('利息折扣应大于 0 且不超过 10 折')
      discountValue=String(Math.round(Number(discountText)*100000))
    } else discountValue=money.yuanToMinor(discountText)
  }
  // 起息日随分期配置一并持久化（仅日利率口径下发），供引擎按实际天数算首期利息。
  // 只放进 installmentSetup；不得平铺到顶层——loans.create/update 的 loanMetadata 白名单不含该键，平铺会被判 VALIDATION_ERROR。
  const interestStartDate = schedule.interestStartDate || null
  // 还款额模式的可选日利率（等额本息精确口径）同样随分期配置持久化，放 installmentSetup，不平铺到顶层。
  const dailyRatePpm = schedule.dailyRatePpm || null
  const scheduleFields = Object.assign({}, schedule)
  delete scheduleFields.interestStartDate
  delete scheduleFields.dailyRatePpm
  return Object.assign({},scheduleFields,{ principalMinor,installmentSetup:{ schema:1,originalPrincipalMinor:principalMinor,historicalPaidTerms,
    recordType:type.value,customRecordType:type.value==='other' ? String(data.customRecordType || '').trim() : '',discountKind,discountValue,
    ...(interestStartDate ? { interestStartDate } : {}),
    ...(dailyRatePpm ? { dailyRatePpm } : {}) } })
}
function fields(loan) {
  const setup=loan.installmentSetup
  return { name:loan.name,principalYuan:money.minorToYuan(setup.originalPrincipalMinor),schedule:scheduleForm.fromLoan(loan),paidTerms:String(setup.historicalPaidTerms),
    typeIndex:Math.max(0,TYPE_OPTIONS.findIndex(t=>t.value===setup.recordType)),customRecordType:setup.customRecordType,
    discountIndex:Math.max(0,DISCOUNT_OPTIONS.findIndex(d=>d.value===setup.discountKind)),
    discountValue:setup.discountValue == null ? '' : setup.discountKind==='interest_rate' ? String(Number(setup.discountValue)/100000) : money.minorToYuan(setup.discountValue),
    baselineDate:loan.baselineDate,feeIndex:loan.feePerTermMinor && loan.feePerTermMinor!=='0' ? 1 : 0,
    advancedOpen:!!setup.discountKind || Number(loan.feePerTermMinor)>0 || Number(loan.feeUpfrontMinor)>0 }
}
function createPayload(data, preview) {
  // 必填统一走 requiredStatus 唯一真源，缺哪项就报哪项，避免规则散落漂移。
  const rs = requiredStatus(data)
  if (!rs.ready) throw new Error('请先填写：' + rs.missing.map(m => m.label).join('、'))
  const account=data.accounts[data.accountIndex]
  if (!preview || preview.summary.remainingPrincipalMinor == null) throw new Error('请先查看还款计划')
  const input=previewInput(data)
  // baseline_principal_minor 承载「原始借款本金」（借款金额），不是剩余本金。
  // 已还期数写进 installmentSetup.historicalPaidTerms，剩余本由后端按逐期未还本金动态算。
  const originalPrincipal = input.installmentSetup.originalPrincipalMinor
  delete input.principalMinor
  if(data.baselineMode===1&&input.installmentSetup.historicalPaidTerms!==0)throw new Error('新现金借款尚未到账，已还期数应为 0')
  return Object.assign(input,{ ...(data.baselineMode===1?{originKind:'cash_borrowing'}:{}),name:String(data.name).trim(),institution:null,kind:'installment',accountId:account.accountId,
    baselinePrincipalMinor:data.baselineMode===1?'0':originalPrincipal,baselineDate:null,startDate:null,endDate:null,
    repaymentMethod:scheduleForm.METHOD_LABELS[input.scheduleMethod],generatePlan:true,confirmed:true })
}
// 表单「必填是否齐全」的全局唯一真源。只做宽容判定，不抛错、无副作用。
// 返回 { ready, missing:[{key,label}], hint }：ready 驱动按钮可用；hint 给用户一句人话提示。
// previewInput / createPayload 的必填报错也复用同一份 missing 规则，避免多处规则漂移。
function requiredStatus(data) {
  const missing = []
  if (!String(data.name == null ? '' : data.name).trim()) missing.push({ key: 'name', label: '贷款名称' })
  if (!(data.accounts || [])[data.accountIndex]) missing.push({ key: 'account', label: '关联负债账户' })
  if (!String(data.principalYuan == null ? '' : data.principalYuan).trim()) missing.push({ key: 'principal', label: '借款金额' })
  const s = data.schedule || {}
  const terms = String(s.terms == null ? '' : s.terms).trim()
  if (!/^\d+$/.test(terms) || Number(terms) < 1) missing.push({ key: 'terms', label: '总期数' })
  // 「还款额」与「利率」二选一：任意一个有值即可（文案就是“还款额或利率”）。
  const hasRepayment = String(s.repaymentYuan == null ? '' : s.repaymentYuan).trim() !== ''
  const hasRate = String(s.ratePercent == null ? '' : s.ratePercent).trim() !== ''
  if (!hasRepayment && !hasRate) missing.push({ key: 'rateOrRepayment', label: '每期还款额或利率' })
  if (!String(s.firstPaymentDate == null ? '' : s.firstPaymentDate).trim()) missing.push({ key: 'firstDate', label: '首期还款日' })
  return { ready: missing.length === 0, missing }
}
// 供视图消费的状态：ready + 一句提示（缺哪些）。
function formStatus(data) {
  const r = requiredStatus(data)
  return { ready: r.ready, missing: r.missing, hint: r.ready ? '' : '还需填写：' + r.missing.map(m => m.label).join('、') }
}
module.exports={TYPE_OPTIONS,DISCOUNT_OPTIONS,today,previewInput,fields,createPayload,firstPaymentFromPeriod,paidTermsOf,requiredStatus,formStatus,normalizeMeasurement}
