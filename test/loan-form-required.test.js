const test = require('node:test')
const assert = require('node:assert/strict')
const model = require('../miniprogram/packages/loans/pages/loan-form/model')

function base(over) {
  return Object.assign({
    name: '装修分期', accounts: [{ accountId: 'a1', name: '某信用卡' }], accountIndex: 0,
    principalYuan: '12000', paidTerms: '0', typeIndex: 0, discountIndex: 0, discountValue: '', baselineMode: 0,
    schedule: { terms: '12', methodIndex: 0, measurementIndex: 0, quoteIndex: 0, ratePercent: '16.96',
      repaymentYuan: '', firstPaymentDate: '2026-01-05', feeUpfrontYuan: '', feePerTermYuan: '' }
  }, over)
}

test('全部必填齐全 → ready', () => {
  const st = model.formStatus(base({}))
  assert.equal(st.ready, true)
  assert.deepEqual(st.missing, [])
  assert.equal(st.hint, '')
})

test('缺名称/账户/本金/期数/利率/首期日 → 全部列出并给提示', () => {
  const st = model.formStatus(base({ name: '', accounts: [], accountIndex: -1, principalYuan: '',
    schedule: { terms: '', measurementIndex: 0, ratePercent: '', firstPaymentDate: '' } }))
  assert.equal(st.ready, false)
  const keys = st.missing.map(m => m.key)
  for (const k of ['name', 'account', 'principal', 'terms', 'rateOrRepayment', 'firstDate']) assert.ok(keys.includes(k), k)
  assert.match(st.hint, /还需填写/)
})

test('还款额/利率二选一：只填还款额即 ready', () => {
  const st = model.formStatus(base({ schedule: { terms: '12', measurementIndex: 1, ratePercent: '', repaymentYuan: '1100', firstPaymentDate: '2026-01-05' } }))
  assert.equal(st.ready, true)
})

test('还款额/利率二选一：只填利率也 ready（不因档位停还款额而拦）', () => {
  const st = model.formStatus(base({ schedule: { terms: '12', measurementIndex: 1, ratePercent: '16.96', repaymentYuan: '', firstPaymentDate: '2026-01-05' } }))
  assert.equal(st.ready, true)
})

test('两者都空：提示「每期还款额或利率」', () => {
  const st = model.formStatus(base({ schedule: { terms: '12', measurementIndex: 0, ratePercent: '', repaymentYuan: '', firstPaymentDate: '2026-01-05' } }))
  assert.equal(st.ready, false)
  assert.equal(st.missing.find(m => m.key === 'rateOrRepayment').label, '每期还款额或利率')
})

test('只填利率、档位停还款额：previewInput 自动按利率测算（按钮亮=能提交）', () => {
  const inp = model.previewInput(base({ schedule: { terms: '12', methodIndex: 0, measurementIndex: 1, quoteIndex: 0, ratePercent: '16.96', repaymentYuan: '', firstPaymentDate: '2026-01-05', feeUpfrontYuan: '', feePerTermYuan: '' } }))
  assert.equal(inp.measurementKind, 'rate')
})

test('createPayload 缺必填时按同一份清单报错', () => {
  assert.throws(() => model.createPayload(base({ name: '' }), null), /请先填写：贷款名称/)
})
