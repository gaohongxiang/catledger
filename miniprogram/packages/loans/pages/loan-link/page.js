const api = require('../../../../services/catledger-api')
const session = require('../../../../services/page-read-session')
const loginGuard = require('../../../../services/login-guard')
const { canHoldInstallmentPlan, isLoan } = require('../../../../utils/account-capabilities')
const theme = require('../../../../theme/service')
const { candidateView, contextView, choiceView } = require('./model')
const businessInitialData = { accountLocked: false, transactionId: '', context: null, items: [], loans: [], accounts: [], accountIndex: 0, month: '',
    loading: false, hasLoaded: false, errorMessage: '', nextCursor: null, canPrevious: false }

function createLoanLinkPage(dependencies) {
  return {
  data: businessInitialData,
  onLoad(query) { this._accountId = query && query.accountId || ''; this.setData({ accountLocked: Boolean(this._accountId) }); this._transactionId = query && query.transactionId || ''; this.setData({ transactionId: this._transactionId }); },
  onShow() { return loginGuard.run(this, () => this.firstPage()) },
  onUnload() { session.end(this) },
  onPullDownRefresh() { return this.firstPage().finally(() => wx.stopPullDownRefresh()) },
  async load() {
    const current = session.begin(this, Object.keys(businessInitialData), ['_cursor','_previous','_query'])
    const token = this._query = {}, month = this.data.month
    const selected = this.data.accounts[this.data.accountIndex], accountId = this._accountId || selected && selected.accountId || null
    const cursor = this._cursor || null
    this.setData({ loading: true, errorMessage: '' })
    const valid = () => current() && this._query === token
    try {
      if (this._transactionId) {
        const context = contextView(await api.callApi('loans.transaction', { transactionId: this._transactionId }, { force: true }))
        if (!valid()) return
        this.setData({ context, loans: [], nextCursor: null, hasLoaded: true })
        if (!['candidate','allocatable'].includes(context.state) || context.targetAccount.inactive) return
        const result = await api.callApi('loans.list', { accountId: context.targetAccount.accountId, pageSize: 20, cursor }, { force: true })
        if (!valid()) return
        this.setData({ loans: result.items.filter(l=>context.state!=='allocatable'||l.kind==='installment').map(l => choiceView(l,context.transaction.occurredLocalAt.slice(0,10))), nextCursor: result.nextCursor })
      } else {
        const [result,catalog] = await Promise.all([
          api.callApi('loans.unassigned', { month: month || null, accountId, pageSize: 20, cursor }, { force: true }), api.callApi('catalog.get')])
        if (!valid()) return
        if (result.month !== (month || null) || result.accountId !== accountId || !Array.isArray(result.items)) throw new Error('还款筛选结果不完整，请重试')
        const target = this._accountId && catalog.accounts.find(a => a.accountId === this._accountId && canHoldInstallmentPlan(a))
        if (this._accountId && !target) throw new Error('此负债账户不可用，请返回账户管理')
        const accounts = target ? [target] : [{ accountId: null, name: '全部借款账户' }].concat(catalog.accounts.filter(a => isLoan(a)))
        this.setData({ accounts, accountIndex: Math.max(0,accounts.findIndex(a => a.accountId === accountId)), items: result.items.map(candidateView),
          nextCursor: result.nextCursor, hasLoaded: true })
      }
      if (valid()) this.setData({ canPrevious: Boolean(this._previous && this._previous.length) })
    } catch (error) { if (valid()) this.setData({ errorMessage: error.message || '还款暂未读取，请重试' }) }
    finally { if (valid()) this.setData({ loading: false }) }
  },
  firstPage() { this._cursor = null; this._previous = []; this.setData({ nextCursor: null, canPrevious: false }); return this.load() },
  nextPage() { if (this.data.loading || !this.data.nextCursor) return; this._previous = (this._previous || []).concat([this._cursor || null]).slice(-5); this._cursor = this.data.nextCursor; return this.load() },
  previousPage() { if (this.data.loading || !this._previous || !this._previous.length) return; this._cursor = this._previous.pop(); return this.load() },
  changeMonth(event) { this.setData({ month: event.detail.value, items: [], hasLoaded: false }); return this.firstPage() },
  clearMonth() { this.setData({ month: '', items: [], hasLoaded: false }); return this.firstPage() },
  changeAccount(event) { if (this.data.accountLocked) return; this.setData({ accountIndex: Number(event.detail.value), items: [], hasLoaded: false }); return this.firstPage() },
  selectTransaction(event) { if (!this.data.loading) require('../../../../shell/router').openSubpageUrl('/packages/loans/pages/loan-link/index?transactionId=' + encodeURIComponent(event.currentTarget.dataset.id)) },
  selectLoan(event) {
    if (this.data.loading || this.data.errorMessage || !this.data.context || !['candidate','allocatable'].includes(this.data.context.state)) return
    const loan = this.data.loans.find(l => l.loanId === event.currentTarget.dataset.id)
    if (!loan) return
    if((this.data.context.state==='allocatable'||this.data.context.retained)&&loan.canLink){require('../../../../shell/router').openSubpageUrl('/packages/loans/pages/loan-payment/index?loanId='+encodeURIComponent(loan.loanId)+'&sourceTransactionId='+encodeURIComponent(this._transactionId));return}
    const target = loan.canLink ? 'repayment-entry' : 'loan-detail'
    const params = { loanId: loan.loanId }
    if (loan.canLink) params.paymentId = this.data.context.payment.paymentId
    else params.sourceTransactionId = this._transactionId
    require('../../../../shell/router').openSubpage(target, params)
  },
  createLoan() {
    if (this.data.loading || this.data.errorMessage || !this.data.context || this.data.context.state !== 'candidate' || this.data.context.targetAccount.inactive) return
    require('../../../../shell/router').openSubpageUrl('/packages/loans/pages/loan-form/index?sourceTransactionId=' + encodeURIComponent(this._transactionId) + '&accountId=' + encodeURIComponent(this.data.context.targetAccount.accountId) + '&baselineDate=' + encodeURIComponent(this.data.context.transaction.occurredLocalAt.slice(0,10)), { rebuild: true })
  },
  managePending() { if (this.data.context && this.data.context.payment) require('../../../../shell/router').openSubpageUrl('/packages/loans/pages/repayment-entry/index?paymentId=' + encodeURIComponent(this.data.context.payment.paymentId)) },
  openPayment() { if (this.data.context && this.data.context.linked) require('../../../../shell/router').openSubpageUrl('/packages/loans/pages/loan-payment/index?paymentId=' + encodeURIComponent(this.data.context.payment.paymentId)) }
}
}

module.exports = { createLoanLinkPage }
