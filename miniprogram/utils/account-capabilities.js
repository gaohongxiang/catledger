// 账户能力谓词：所有业务代码只从这里判断“资产/负债/现金/信用卡/贷款/借款”。
//
// 说明：
// - isAsset / isLiability 只按 nature 判断（type 的形态语义由专门谓词表达）；
// - isLoan 目前把旧 other_liability 视为贷款兼容，迁移完成后由 0046 审计/确认流程收口；
// - canHoldInstallmentPlan 包含信用卡与贷款（旧 other_liability），不包含 borrow；
// - isCreditCard / canBookCardCosts 只用于真正的信用卡专属规则。
const registry = require('./account-type-registry')

function accountNature(account) {
  if (!account) return null
  if (account.nature != null) return account.nature
  return registry.natureOf(account.type)
}

function accountType(account) {
  return account && account.type != null ? account.type : null
}

function isAsset(account) {
  return accountNature(account) === 'asset'
}

function isLiability(account) {
  return accountNature(account) === 'liability'
}

function isCash(account) {
  return accountType(account) === 'cash'
}

function isCreditCard(account) {
  return accountType(account) === 'credit'
}

function isLoan(account) {
  const type = accountType(account)
  return type === 'loan' || type === 'other_liability'
}

function isBorrow(account) {
  return accountType(account) === 'borrow'
}

function canHoldInstallmentPlan(account) {
  return isCreditCard(account) || isLoan(account)
}

function canBookCardCosts(account) {
  return isCreditCard(account)
}

function isLoanPaymentTarget(account) {
  return isLoan(account)
}

module.exports = {
  accountNature,
  accountType,
  isAsset,
  isLiability,
  isCash,
  isCreditCard,
  isLoan,
  isBorrow,
  canHoldInstallmentPlan,
  canBookCardCosts,
  isLoanPaymentTarget
}
