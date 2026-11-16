// 账户合计的唯一真源。dashboard.get、accounts.list 与 statistics 都必须只走 accountTotals()，不得各自累加或拼字段。
//
// 口径（2026-11-16 修订）：
//   净资产 = 所有「未归档」账户的资产合计 − 负债合计
//   · 资产账户取展示余额（snapshot 优先，异常回退 bookBalance；含负余额，负余额即透支/待校正，照实相减）
//   · 负债账户取欠款 debtMinor（未知时不计入金额，但增加 pendingDebtCount）
//   · 归档（archived）账户历史账目仍保留，但钱已不在账上，不计入净资产
//   · liabilitiesInterestMinor：所有未归档负债账户的全期分期总利息合计（含已还），只作展示，不参与净资产
//   · pendingDebtCount / pendingAssetCount / netWorthComplete 表示合计是否完整；pending 时不能把净资产当成精确值展示。
//
// 返回结构（accountTotals）就是前端 totals 的契约，字段固定、含义稳定：
//   { assetsMinor, liabilitiesMinor, netWorthMinor, liabilitiesInterestMinor,
//     liabilitiesRatioBasisPoints, pendingDebtCount, pendingAssetCount, netWorthComplete }
// 金额一律 BigInt/字符串，避免浮点误差。

function accountTotals(accounts) {
  let assets = 0n
  let liabilities = 0n
  let liabilitiesInterest = 0n
  let pendingDebtCount = 0
  let pendingAssetCount = 0
  for (const account of Array.isArray(accounts) ? accounts : []) {
    if (!account || account.archived) continue
    if (account.nature === 'liability') {
      if (account.debtMinor == null) pendingDebtCount += 1
      else liabilities += BigInt(account.debtMinor)
      // 全期总利息（含已还）由账户装配层的 installmentTotalInterestMinor 提供；缺失按 0。
      if (account.installmentTotalInterestMinor != null) liabilitiesInterest += BigInt(account.installmentTotalInterestMinor)
    } else {
      const displayBalance = account.displayBalanceMinor != null ? account.displayBalanceMinor : account.bookBalanceMinor
      if (displayBalance == null) pendingAssetCount += 1
      else assets += BigInt(displayBalance)
    }
  }
  // 负债率 = 负债 ÷ 资产（basis points，万分比）。资产为 0 或存在待补充时无法给出完整比率，返回 null。
  const liabilitiesRatioBasisPoints = assets > 0n && pendingDebtCount === 0
    ? Number((liabilities * 10000n) / assets)
    : null
  return {
    assetsMinor: assets.toString(),
    liabilitiesMinor: liabilities.toString(),
    netWorthMinor: (assets - liabilities).toString(),
    liabilitiesInterestMinor: liabilitiesInterest.toString(),
    liabilitiesRatioBasisPoints,
    pendingDebtCount,
    pendingAssetCount,
    netWorthComplete: pendingDebtCount === 0 && pendingAssetCount === 0
  }
}

// 兼容旧调用：只取净资产三项时用（保留原函数签名，内部走 accountTotals，杜绝第二套算法）。
function netWorthTotals(accounts) {
  const totals = accountTotals(accounts)
  return { assetsMinor: totals.assetsMinor, liabilitiesMinor: totals.liabilitiesMinor, netWorthMinor: totals.netWorthMinor }
}

module.exports = { accountTotals, netWorthTotals }
