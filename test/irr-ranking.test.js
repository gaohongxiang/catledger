const test = require('node:test')
const assert = require('node:assert/strict')
const { planRates, annualFromMonthly, groupRanking } = require('../cloudfunctions/catledger-api/src/irr-ranking')
const model = require('../miniprogram/pages/statistics/model')

// 构造等额本息全期：本金 principalMinor，期数 terms，月利率 monthly，每期还款取整到分。
function equalPaymentPeriods(principalMinor, terms, monthly) {
  const principal = Number(principalMinor)
  const factor = Math.pow(1 + monthly, terms)
  const payment = factor === 1 ? principal / terms : principal * monthly * factor / (factor - 1)
  const periods = []
  let balance = principal
  for (let i = 1; i <= terms; i++) {
    const interest = Math.round(balance * monthly)
    let principalPart = Math.round(payment - interest)
    if (i === terms) principalPart = Math.round(balance)
    balance = Math.max(0, balance - principalPart)
    periods.push({ periodNumber: i, principalMinor: principalPart, interestMinor: interest, feeMinor: 0, paymentMinor: principalPart + interest })
  }
  return periods
}

const loan = (over) => Object.assign({ scheduleTerms: 12, feeUpfrontMinor: null, baselinePrincipalMinor: '1200000', installmentSetup: null }, over)

test('planRates：等额本息复利年化与月利率自洽', () => {
  const monthly = 0.01
  const periods = equalPaymentPeriods('1200000', 12, monthly)
  const rates = planRates(loan({}), periods)
  assert.ok(rates)
  assert.ok(Math.abs(rates.effective - annualFromMonthly(monthly)) < 0.05, '复利年化应≈' + annualFromMonthly(monthly).toFixed(2))
  assert.ok(Math.abs(rates.simple - monthly * 1200) < 0.05, '单利年化应≈' + (monthly * 1200).toFixed(2))
})

test('planRates：一次性费用从净到账扣除，抬高年化', () => {
  const monthly = 0.008
  const periods = equalPaymentPeriods('1200000', 12, monthly)
  const clean = planRates(loan({}), periods)
  const withFee = planRates(loan({ feeUpfrontMinor: '60000' }), periods) // 扣 600 元净到账
  assert.ok(withFee.effective > clean.effective, '扣费后年化必须更高（净到账更少）')
})

test('planRates：本金/期次非法返回 null', () => {
  assert.equal(planRates(loan({ baselinePrincipalMinor: '0' }), equalPaymentPeriods('0', 12, .01)), null)
  assert.equal(planRates(loan({}), []), null)
})

test('groupRanking：按本金加权（非算术平均），并给出组内峰值', () => {
  // 同一账户两笔：大额低息 + 小额高息。加权应贴近大额那笔，峰值取小额那笔。
  const entries = [
    { accountId: 'a', accountName: '光大银行信用卡', loanId: 'l1', name: '大额低息', terms: 12, status: 'active', principalMinor: '2000000', totalInterestMinor: '100000', rates: { effective: 8, simple: 7 } },
    { accountId: 'a', accountName: '光大银行信用卡', loanId: 'l2', name: '小额高息', terms: 6, status: 'active', principalMinor: '200000', totalInterestMinor: '20000', rates: { effective: 30, simple: 27 } }
  ]
  const rows = groupRanking(entries)
  assert.equal(rows.length, 1)
  const row = rows[0]
  // 加权 = (8*2000000 + 30*200000)/2200000 = (16000000+6000000)/2200000 ≈ 10.0
  assert.ok(Math.abs(row.weightedEffectiveBp - 1000) <= 5, '加权年化应≈10%，实际 ' + row.weightedEffectiveBp / 100 + '%')
  assert.equal(row.peakEffectiveBp, 3000, '峰值应为最高那笔 30%')
  assert.equal(row.planCount, 2)
  // 汇总条：本行原始本金合计与全期总利息合计（整数分字符串，含全部计划）
  assert.equal(row.principalSumMinor, '2200000')
  assert.equal(row.interestSumMinor, '120000')
  // 明细按年化降序
  assert.equal(row.plans[0].loanId, 'l2')
})

test('groupRanking：多银行按加权降序排列，含已结清计入历史', () => {
  const entries = [
    { accountId: 'a', accountName: 'A行', loanId: 'a1', name: 'p', terms: 12, status: 'settled', principalMinor: '1000000', totalInterestMinor: '300000', rates: { effective: 22, simple: 20 } },
    { accountId: 'b', accountName: 'B行', loanId: 'b1', name: 'q', terms: 12, status: 'active', principalMinor: '1000000', totalInterestMinor: '80000', rates: { effective: 8, simple: 7.5 } }
  ]
  const rows = groupRanking(entries)
  assert.equal(rows[0].accountId, 'a', '加权高者在前（即使已结清）')
  assert.equal(rows[0].settledCount, 1)
  assert.equal(rows[0].activeCount, 0)
  assert.equal(rows[1].accountId, 'b')
})

test('buildIrrRankingView：格式化与黑度分级（8/15/24 阈值）', () => {
  const ranking = [
    { accountId: 'a', accountName: '光大银行信用卡', weightedEffectiveBp: 2140, peakEffectiveBp: 3010, planCount: 3, activeCount: 2, settledCount: 1,
      principalSumMinor: '1000000', interestSumMinor: '84728',
      plans: [{ loanId: 'l1', name: '财智金分期', terms: 12, status: 'active', principalMinor: '200000', effectiveBp: 3010, totalInterestMinor: '84728', simpleBp: 2700 }] },
    { accountId: 'b', accountName: '网商银行', weightedEffectiveBp: 780, peakEffectiveBp: 780, planCount: 1, activeCount: 1, settledCount: 0,
      plans: [{ loanId: 'l2', name: '借呗分期', terms: 3, status: 'active', effectiveBp: 780, totalInterestMinor: '23300', simpleBp: 700 }] }
  ]
  const view = model.buildIrrRankingView(ranking)
  assert.equal(view.hasRanking, true)
  assert.equal(view.rows[0].weightedText, '21.4%')
  assert.equal(view.rows[0].weightedTone, 'high')
  assert.equal(view.rows[0].peakTone, 'very-high')
  assert.equal(view.rows[0].metaText, '在借2 · 结清1')
  assert.equal(view.rows[1].weightedTone, 'low')
  assert.equal(view.rows[0].principalSumText, '¥10,000.00')
  assert.equal(view.rows[0].interestSumText, '¥847.28')
  // 旧缓存没有汇总字段时给 ¥0.00，不渲染成空白。
  assert.equal(view.rows[1].principalSumText, '¥0.00')
  assert.equal(view.rows[0].plans[0].statusText, '在借')
  assert.equal(view.rows[0].plans[0].principalText, '¥2,000.00')
  assert.ok(view.rows[0].barWidth.endsWith('%'))
})

test('buildIrrRankingView：空排行不渲染', () => {
  assert.equal(model.buildIrrRankingView(undefined).hasRanking, false)
  assert.equal(model.buildIrrRankingView([]).hasRanking, false)
})
