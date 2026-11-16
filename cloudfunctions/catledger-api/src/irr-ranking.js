// 分期年化 IRR 排行：把「每笔生效分期计划」的复利年化 IRR 聚合到「银行/账户」维度。
//
// 口径（与 loan-schedule/cashflow.js 的 monthlyIrr、贷款详情页一致）：
//   · IRR 求的是月度内部收益率，年化用复利口径 annual = (1 + monthly)^12 − 1。这就是详情页「年化」那个数。
//   · 现金流：以净到账（原分期本金 − 一次性费用）为第 0 期正流，各期「本金+利息+费用」为负流。
//     零付款月份保留真实时间间隔，不压缩期号。
//   · 一行 = 一个银行/账户（按账户名归并），排序用「本金加权平均年化」：
//       加权平均 = Σ(每笔年化 × 该笔原始本金) / Σ原始本金。
//     不用算术平均——小额高息会凭空拉高、大额低息会凭空拉低，加权才对得上「我在这家一共借了多少、
//     平均一年被收多少息」。
//   · 同时给出该行「峰值年化」= 组内单笔最高年化，避免被加权平均稀释掉最坑的那一笔。
//   · 覆盖全部计划，含已结清（status='settled'）：已还完的同样用全期现金流求 IRR，历史被收多少一并可见。
//
// 只读派生，不生成交易、不伪造流水（见 AGENTS.md）。金额用整数分字符串，浮点仅用于展示利率。

function annualFromMonthly(monthly) {
  return (Math.pow(1 + monthly, 12) - 1) * 100
}

// loan: 已加载的分期计划行（含 scheduleMethod / scheduleTerms / installmentSetup / 现金流所需字段）
// periods: 该计划全期期次（fullPlan 输出，含 principalMinor/interestMinor/feeMinor/paymentMinor）
// 返回 { effective, simple }（百分比数值）或 null（无法求解，如本金为零/无期次/现金流非负）
function planRates(loan, periods) {
  const setupPrincipal = loan.installmentSetup ? (typeof loan.installmentSetup === 'string' ? JSON.parse(loan.installmentSetup) : loan.installmentSetup).originalPrincipalMinor : null
  const principal = setupPrincipal != null ? setupPrincipal : loan.baselinePrincipalMinor
  if (principal == null) return null
  const upfront = loan.feeUpfrontMinor == null ? 0 : Number(loan.feeUpfrontMinor)
  const receipt = Number(principal) - upfront
  const terms = Number(loan.scheduleTerms)
  if (!Number.isSafeInteger(receipt) || receipt <= 0 || !Number.isInteger(terms) || terms < 1) return null
  if (!Array.isArray(periods) || !periods.length) return null
  const flows = new Array(terms + 1).fill(0)
  flows[0] = 1
  for (const row of periods) {
    const payment = Number(row.principalMinor) + Number(row.interestMinor) + Number(row.feeMinor)
    const n = Number(row.periodNumber)
    if (!Number.isSafeInteger(payment) || !Number.isInteger(n) || n < 1 || n > terms) return null
    flows[n] = -payment / receipt
  }
  const npv = rate => flows.reduce((sum, cash, index) => sum + cash / Math.pow(1 + rate, index), 0)
  if (Math.abs(npv(0)) < 1e-12) return { effective: 0, simple: 0 }
  if (npv(0) > 0) return null
  let low = 0, high = 1
  while (npv(high) < 0 && high < 1024) high *= 2
  if (npv(high) < 0) return null
  for (let i = 0; i < 120; i++) {
    const mid = (low + high) / 2
    if (npv(mid) > 0) high = mid
    else low = mid
  }
  const monthly = (low + high) / 2
  return { effective: annualFromMonthly(monthly), simple: monthly * 1200 }
}

// entries: [{ accountId, accountName, institution, loanId, name, terms, status, principalMinor, totalInterestMinor, rates }]
// 返回按加权平均年化降序的银行行数组。
function groupRanking(entries) {
  const groups = new Map()
  for (const entry of Array.isArray(entries) ? entries : []) {
    if (!entry || !entry.rates || !Number.isFinite(entry.rates.effective)) continue
    const key = String(entry.accountId)
    if (!groups.has(key)) groups.set(key, { accountId: entry.accountId, accountName: entry.accountName || entry.institution || '未命名账户', plans: [] })
    groups.get(key).plans.push(entry)
  }
  const rows = []
  for (const group of groups.values()) {
    let weightedSum = 0, principalSum = 0, interestSum = 0n, peak = null
    for (const plan of group.plans) {
      const principal = Number(plan.principalMinor)
      const weight = Number.isFinite(principal) && principal > 0 ? principal : 0
      weightedSum += plan.rates.effective * weight
      principalSum += weight
      // 汇总条只给「比较用总量」：本行全部计划（含已结清）的原始本金与全期总利息，金额用整数分。
      const interest = plan.totalInterestMinor == null ? 0n : BigInt(plan.totalInterestMinor)
      interestSum += interest
      if (peak == null || plan.rates.effective > peak.rates.effective) peak = plan
    }
    const weighted = principalSum > 0 ? weightedSum / principalSum : group.plans[0].rates.effective
    const activeCount = group.plans.filter(p => p.status !== 'settled').length
    const settledCount = group.plans.filter(p => p.status === 'settled').length
    rows.push({
      accountId: group.accountId,
      accountName: group.accountName,
      weightedEffectiveBp: Math.round(weighted * 100),
      peakEffectiveBp: Math.round(peak.rates.effective * 100),
      peakLoanId: peak.loanId,
      peakName: peak.name,
      planCount: group.plans.length,
      activeCount,
      settledCount,
      // 汇总条用：本行原始本金合计（分，字符串）与全期总利息合计（分，字符串）。
      principalSumMinor: String(principalSum),
      interestSumMinor: String(interestSum),
      plans: group.plans
        .slice()
        .sort((a, b) => b.rates.effective - a.rates.effective)
        .map(p => ({
          loanId: p.loanId, name: p.name, terms: p.terms, status: p.status,
          principalMinor: String(p.principalMinor), totalInterestMinor: String(p.totalInterestMinor),
          effectiveBp: Math.round(p.rates.effective * 100), simpleBp: Math.round(p.rates.simple * 100)
        }))
    })
  }
  rows.sort((a, b) => b.weightedEffectiveBp - a.weightedEffectiveBp || String(a.accountId).localeCompare(String(b.accountId)))
  return rows
}

module.exports = { planRates, annualFromMonthly, groupRanking }
