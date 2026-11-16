const test = require('node:test')
const assert = require('node:assert/strict')
const registry = require('../cloudfunctions/catledger-import/src/account-type-registry')
const caps = require('../cloudfunctions/catledger-import/src/account-capabilities')
const typePolicy = require('../cloudfunctions/catledger-import/src/account-type-policy')
const draftPolicy = require('../cloudfunctions/catledger-import/src/account-draft-policy')

const account = (type, nature) => ({ type, nature })

test('account type registry keeps legacy creation types and reserves target types', () => {
  assert.deepEqual([...registry.CREATABLE_TYPES], ['cash', 'bank', 'wallet', 'credit', 'other_asset', 'other_liability'])
  assert.equal(registry.natureOf('loan'), 'liability')
  assert.equal(registry.natureOf('borrow'), 'liability')
  assert.equal(registry.natureOf('unknown'), null)
  assert.equal(registry.isKnownType('loan'), true)
  assert.equal(registry.isKnownType('unknown'), false)
  assert.deepEqual([...registry.ASSET_TYPES], ['cash', 'bank', 'wallet', 'other_asset'])
  assert.deepEqual([...registry.INSTALLMENT_CAPABLE_TYPES], ['credit', 'loan', 'other_liability'])
})

test('asset and liability predicates use nature', () => {
  assert.equal(caps.isAsset(account('cash', 'asset')), true)
  assert.equal(caps.isAsset(account('bank', 'liability')), false)
  assert.equal(caps.isLiability(account('credit', 'liability')), true)
  assert.equal(caps.isLiability(account('other_asset', 'asset')), false)
  // fall back to the registry when an account object has no nature
  assert.equal(caps.isAsset({ type: 'wallet' }), true)
  assert.equal(caps.isLiability({ type: 'borrow' }), true)
})

test('form-specific predicates distinguish credit card, loan and borrow', () => {
  assert.equal(caps.isCash(account('cash', 'asset')), true)
  assert.equal(caps.isCash(account('bank', 'asset')), false)
  assert.equal(caps.isCreditCard(account('credit', 'liability')), true)
  assert.equal(caps.isCreditCard(account('loan', 'liability')), false)
  assert.equal(caps.isLoan(account('loan', 'liability')), true)
  assert.equal(caps.isLoan(account('other_liability', 'liability')), true)
  assert.equal(caps.isLoan(account('credit', 'liability')), false)
  assert.equal(caps.isBorrow(account('borrow', 'liability')), true)
  assert.equal(caps.isBorrow(account('other_liability', 'liability')), false)
})

test('installment capability includes credit and loan, excludes borrow', () => {
  assert.equal(caps.canHoldInstallmentPlan(account('credit', 'liability')), true)
  assert.equal(caps.canHoldInstallmentPlan(account('loan', 'liability')), true)
  assert.equal(caps.canHoldInstallmentPlan(account('other_liability', 'liability')), true)
  assert.equal(caps.canHoldInstallmentPlan(account('borrow', 'liability')), false)
  assert.equal(caps.canHoldInstallmentPlan(account('bank', 'asset')), false)
  assert.equal(caps.canBookCardCosts(account('credit', 'liability')), true)
  assert.equal(caps.canBookCardCosts(account('loan', 'liability')), false)
  assert.equal(caps.isLoanPaymentTarget(account('loan', 'liability')), true)
  assert.equal(caps.isLoanPaymentTarget(account('borrow', 'liability')), false)
  assert.equal(caps.isLoanPaymentTarget(account('credit', 'liability')), false)
})


test('R1 keeps account creation and draft validation on the legacy six types', () => {
  assert.deepEqual([...typePolicy.TYPES], ['cash', 'bank', 'wallet', 'credit', 'other_asset', 'other_liability'])
  assert.equal(draftPolicy.NATURES.loan, undefined)
  assert.equal(draftPolicy.NATURES.borrow, undefined)
  assert.equal(draftPolicy.validate({ type: 'credit', name: '测试卡', currency: 'CNY' }).nature, 'liability')
  assert.throws(() => draftPolicy.validate({ type: 'loan', name: '测试贷款', currency: 'CNY' }), /VALIDATION_ERROR/)
})
