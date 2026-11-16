const api = require('../../../../services/catledger-api')
const pending = require('../../../../services/pending-ledger-write')
const session = require('../../../../services/page-read-session')
const loginGuard = require('../../../../services/login-guard')
const theme = require('../../../../theme/service')
const model = require('./model')
const { splitDateTime } = require('../../utils/date-time-field')
const businessInitialData = {retainedCharges:[],pageTitle:'登记还款',managementOpen:false,hasUnallocated:false,sourceAccountId:'',simplePeriod:false,amountDetailsOpen:false,periodNumber:null,unallocatedYuan:'0',unallocatedText:'0.00', sourceLocked: false, sourceTransactionId: '', sourceEvidence: { items: [], hasMore: false }, entryModes: ['使用这笔已有账目，金额不变','更正已有账目的本息费'], loading: false, saving: false, errorMessage: '', savedMessage: '', hasPending: false, hasPayment: false, payment: null, transactions: [], allocations: [],
    accounts: [], accountIndex: -1, categories: [], choices: [], nextLoanCursor: null, kindIndex: 0, kinds: ['实际还款','新放款到账'],
    modes: ['还没记过，新记一笔','已经记过，选已有账目','更正已有账目的本息费'], modeIndex: 0, source: null, retainedRepayment:null, sourceTiming: null, sourceTransactions: [], sourceRows: [],
    sourceMonth: '', nextSourceCursor: null, sourceSelectedCount: 0, editingPayment: null, replacePayment: null,
    treatments: ['尚未入账，本次记支出','已计入负债，本次只清偿'], reviewText: '请填写总额与已确认本息费，未知分项不能提交。', totalYuan: '', date: '', time: '12:00', confirmed: false }

function createLoanPaymentPage(dependencies) {
  return Object.assign({}, require('./source'), require('./period-entry'), {
  data: businessInitialData,
  onLoad(query) { this._loanId = query && query.loanId; this._paymentId = query && query.paymentId; this._sourceTransactionId = query && query.sourceTransactionId || ''; const period=Number(query&&query.periodNumber);this.setData({ periodNumber:Number.isInteger(period)&&period>0&&period<=600?period:null,kindIndex:query&&query.kind==='drawdown'?1:0,hasPayment: Boolean(this._paymentId), sourceLocked: Boolean(this._sourceTransactionId), sourceTransactionId: this._sourceTransactionId, modeIndex: this._sourceTransactionId ? 1 : 0 });this.updatePageTitle() },
  onShow() { return loginGuard.run(this, () => this.load()) },
  onUnload() { session.end(this) },
  load() {
    const current = session.begin(this, Object.keys(businessInitialData), ['_load'])
    if (this._load) return this._load
    this.setData({ loading: true, errorMessage: '' })
    if (this._sourceTransactionId && !this._paymentId && !this.data.editingPayment && !this.data.replacePayment) this.setData({ source: null, retainedRepayment:null, retainedCharges:[],sourceTiming: null, sourceTransactions: [], sourceEvidence: { items: [], hasMore: false }, confirmed: false })
    this._load = api.callApi('catalog.get').then(async catalog => {
      if (!current()) return
      getApp().globalData.uid = catalog.uid
      const selectedAccount = this.data.accounts[this.data.accountIndex]
      const accounts = catalog.accounts.filter(a => !a.archived && ['cash','bank','wallet','other_asset'].includes(a.type))
      const categories = catalog.categories.filter(c => c.kind === 'expense' && !c.archived)
      const allocations = this.data.allocations.map(a => {
        const next = Object.assign({}, a)
        for (const field of ['interest','fee']) {
          const selected = this.data.categories[a[field + 'CategoryIndex']]
          next[field + 'CategoryIndex'] = selected ? categories.findIndex(c => c.id === selected.id) : -1
        }
        return next
      })
      this.setData({ accounts, categories, allocations, accountIndex: selectedAccount ? accounts.findIndex(a => a.accountId === selectedAccount.accountId) : -1,
        confirmed: false, hasPending: Boolean(pending.pending()) })
      if (this.data.hasPending) {
        try { const outcome = await pending.verify(); if (current() && outcome) this.accept(outcome) }
        catch (error) { if (current()) this.setData({ errorMessage: error.message, hasPending: Boolean(pending.pending()) }) }
      }
      if (!current()) return
      if (this._paymentId) {
        const value = await api.callApi('loans.payment', { paymentId: this._paymentId })
        if (current()) this.setData(model.paymentView(value))
      } else if (!this.data.allocations.length && this._loanId) {
        const value = await api.callApi('loans.get', { loanId: this._loanId })
        if (current()) this.setData({ allocations: [model.allocation(value.loan)], confirmed: false })
      } else {
        const previous = this.data.editingPayment || this.data.replacePayment
        const ids = [...new Set(this.data.allocations.map(a => a.loanId).concat(previous ? previous.loans.map(l => l.loanId) : []))]
        const selected = new Map((await Promise.all(ids.map(loanId => api.callApi('loans.get', { loanId })))).map(value => [value.loan.loanId, value.loan]))
        if (current()) {
          const patch = { allocations: this.data.allocations.map(a => Object.assign({}, a, { version: selected.get(a.loanId).version, loanName: selected.get(a.loanId).name, kind: selected.get(a.loanId).kind, hasHistoricalRepayments:model.allocation(selected.get(a.loanId)).hasHistoricalRepayments })), confirmed: false }
          if (previous) patch[this.data.editingPayment ? 'editingPayment' : 'replacePayment'] = Object.assign({}, previous, { loans: previous.loans.map(l => ({ loanId:l.loanId,version:selected.get(l.loanId).version })) })
          this.setData(patch)
        }
      }
      if(current())await this.loadPeriodEntry(current)
      if (current()){await this.loadEntrySource(current);if(current()&&!this._paymentId&&!model.simplePeriod(this.data))await this.loadAllocationCharges();if(current())this.review()}
    }).catch(error => { if (current()) this.setData({ errorMessage: error.message || '借还记录暂未读取' }) })
      .finally(() => { if (current()) { this._load = null; this.setData({ loading: false }) } })
    return this._load
  },
  toggleAmountDetails(){this.setData({amountDetailsOpen:!this.data.amountDetailsOpen})},
  input(event) { const key = event.currentTarget.dataset.field; if (['totalYuan','date','time','unallocatedYuan'].includes(key)) { this.setData({ [key]: event.detail.value, confirmed: false }); this.review() } },
  // 统一日期时间控件：一次选择写回 date + time。
  inputDateTime(event) { const next = splitDateTime(event.detail, this.data.time); this.setData({ date: next.date, time: next.time, confirmed: false }); this.review() },
  chooseKind(event) { if(this.data.periodNumber)return;this.setData({ kindIndex: Number(event.detail.value), confirmed: false }); this.review() },
  chooseAccount(event) { this.setData({ accountIndex: Number(event.detail.value), confirmed: false }); this.review() },
  editAllocation(event) {
    const { index, field } = event.currentTarget.dataset
    if (!this.data.allocations[index] || !['principalYuan','interestYuan','feeYuan','interestIndex','feeIndex','interestCategoryIndex','feeCategoryIndex'].includes(field)) return
    const value = field.endsWith('Index') ? Number(event.detail.value) : event.detail.value
    this.setData({ ['allocations[' + index + '].' + field]: value, confirmed: false }); this.review()
  },
  async loadAllocationCharges(event){
    if(!session.isCurrent(this))return
    const current=session.capture(this),token=this._chargeRead={}
    const selected=event&&event.currentTarget&&event.currentTarget.dataset.id
    try{
      await Promise.all(this.data.allocations.filter(a=>!selected||a.loanId===selected).map(async a=>{
        const result=await api.callApi('loans.chargePlan',{loanId:a.loanId,pageSize:20,...(a.period?{periodNumber:a.period.periodNumber}:{}),...(selected&&a.chargeNext?{cursor:a.chargeNext}:{})},{force:true})
        const covered=result.items.filter(c=>c.state==='covered').map(c=>c.coveredByChargeId)
        if(a.period&&covered.length){const once=await api.callApi('loans.chargePlan',{loanId:a.loanId,periodNumber:0,pageSize:40},{force:true});result.items=result.items.concat(once.items.filter(c=>covered.includes(c.chargeId)))}
        if(a.period)for(const source of result.candidates||[]){
          if(source.loanId!==a.loanId||source.periodNumber!==a.period.periodNumber||!source.canonical||!source.active||!source.transactionId||result.items.some(c=>c.chargeKey==='period:'+source.periodNumber+':'+source.component))continue
          result.items.push({chargeId:'source:'+source.transactionId,transactionId:source.transactionId,chargeKey:'period:'+source.periodNumber+':'+source.component,
            component:source.component,periodNumber:source.periodNumber,state:'recorded',outstandingMinor:source.amountMinor})
        }
        if(!current()||this._chargeRead!==token)return
        const index=this.data.allocations.findIndex(row=>row.loanId===a.loanId);if(index<0)return
        const live=this.data.allocations[index],previous=live.chargeChoices||[],proof=live.chargeAllocations||[]
        const defaults={}
        if(live.period&&!live.periodChargesInitialized){
          for(const field of ['interest','fee']){
            const planned=result.items.find(c=>c.chargeKey==='period:'+live.period.periodNumber+':'+field)
            const charge=planned&&result.items.find(c=>c.chargeId===(planned.coveredByChargeId||planned.chargeId))
            if(charge&&['planned','recorded','baseline'].includes(charge.state)&&Number(live[field+'Yuan'])>0){
              defaults[field]={chargeId:charge.chargeId,paidYuan:live[field+'Yuan']}
              this.setData({['allocations['+index+'].'+field+'Index']:charge.state==='planned'?0:1,
                ['allocations['+index+'].'+field+'CategoryIndex']:this.data.categories.findIndex(c=>c.id===charge.categoryId)})
            }
          }
        }
        const choices=result.items.filter(c=>['planned','recorded','baseline'].includes(c.state)).map(c=>{
          const saved=previous.find(p=>p.chargeId===c.chargeId),paid=proof.find(p=>p.chargeId===c.chargeId)
          const retained=(this.data.retainedCharges||[]).find(f=>f.chargeId===c.chargeId)
          const reusedExpense=retained&&this.data.sourceTransactions.some(t=>t.transactionId===retained.transactionId)
          const available=retained?retained.amountMinor:require('../../../../utils/minor-arithmetic').addMinor(c.outstandingMinor,live.period&&this.data.modeIndex===1?c.historicalCoveredMinor||'0':'0')
          if(retained&&!saved)this.setData({['allocations['+index+'].'+c.component+'Index']:reusedExpense?0:1,['allocations['+index+'].'+c.component+'CategoryIndex']:this.data.categories.findIndex(category=>category.id===c.categoryId)})
          const initial=defaults[c.component]&&defaults[c.component].chargeId===c.chargeId?defaults[c.component]:null
          return {chargeId:c.chargeId,transactionId:c.chargeId.startsWith('source:')?c.transactionId:null,component:c.component,state:c.state,selected:saved?saved.selected:!!paid||!!initial,paidYuan:saved?saved.paidYuan:initial?initial.paidYuan:require('../../../../utils/money').minorToYuan(paid?paid.amountMinor:available),
            label:(c.periodNumber?'第'+c.periodNumber+'期':'一次性')+(c.component==='interest'?'利息':'费用')+' · '+(retained?'复用原付款，不再扣款':c.state==='planned'?'本次首次记费':'清偿已记费用')+' · 可分配 '+require('../../../../utils/money').formatMinor(available)}
        })
        // 翻页保留已选项与金额草稿，不丢掉前页的付款分配。
        const kept=selected?previous.filter(p=>p.selected&&!choices.some(c=>c.chargeId===p.chargeId)):[]
        this.setData({['allocations['+index+'].chargeChoices']:kept.concat(choices),['allocations['+index+'].chargeNext']:result.nextCursor,['allocations['+index+'].originKind']:result.contract&&result.contract.originKind,['allocations['+index+'].periodChargesInitialized']:true})
      }))
    }catch(error){if(current()&&this._chargeRead===token)this.setData({errorMessage:error.message||'费用清偿依据未能读取'})}
  },
  selectPaymentCharges(event){const index=Number(event.currentTarget.dataset.index),a=this.data.allocations[index];if(!a)return;const ids=event.detail.value;this.setData({['allocations['+index+'].chargeChoices']:(a.chargeChoices||[]).map(c=>({...c,selected:ids.includes(c.chargeId)})),confirmed:false});this.review()},
  paymentChargeAmount(event){const {index,charge}=event.currentTarget.dataset;if(!this.data.allocations[index]||!this.data.allocations[index].chargeChoices[charge])return;this.setData({['allocations['+index+'].chargeChoices['+charge+'].paidYuan']:event.detail.value,confirmed:false});this.review()},
  review() { this.setData({ simplePeriod:model.simplePeriod(this.data),reviewText: model.review(this.data) });this.updatePageTitle() },
  updatePageTitle() { const title=model.pageTitle(this.data);this.setData({pageTitle:title});if(wx.setNavigationBarTitle)wx.setNavigationBarTitle({title}) },
  toggleManagement() { if(session.isCurrent(this)&&this.data.payment&&!this.data.saving&&!this.data.loading&&!this.data.hasPending)this.setData({managementOpen:!this.data.managementOpen}) },
  openLoan(event) {
    const loan=this.data.allocations.find(a=>a.loanId===event.currentTarget.dataset.id)
    if(session.isCurrent(this)&&loan&&this.data.payment&&!this.data.loading&&!this.data.saving&&!this.data.hasPending)require('../../../../shell/router').openSubpageUrl('/packages/loans/pages/loan-detail/index?loanId='+encodeURIComponent(loan.loanId))
  },
  allocatePlan(event) {
    const loan=this.data.allocations.find(a=>a.loanId===event.currentTarget.dataset.id)
    if(session.isCurrent(this)&&loan&&this.data.payment&&this.data.payment.kind==='repayment'&&this.data.payment.status==='active'&&!this.data.loading&&!this.data.saving&&!this.data.hasPending)require('../../../../shell/router').openSubpageUrl('/packages/loans/pages/loan-plan/index?loanId='+encodeURIComponent(loan.loanId)+'&paymentId='+encodeURIComponent(this.data.payment.paymentId))
  },
  confirm(event) { this.setData({ confirmed: event.detail.value.includes('confirmed') }) },
  async moreLoans(event) {
    if (this.data.loading || this.data.saving) return
    const current = session.capture(this)
    this.setData({ loading: true })
    try {
      const cursor = event && event.currentTarget && event.currentTarget.dataset.next ? this.data.nextLoanCursor : null
      const value = await api.callApi('loans.list', { pageSize: 40, ...(this.data.sourceAccountId?{accountId:this.data.sourceAccountId}:{}), ...(cursor ? { cursor } : {}) }, { force: true })
      if (current()) this.setData({ choices: value.items.filter(l=>!this.data.sourceAccountId||l.kind==='installment'), nextLoanCursor: value.nextCursor })
    } catch (error) { if (current()) this.setData({ errorMessage: error.message }) }
    finally { if (current()) this.setData({ loading: false }) }
  },
  addLoan(event) {
    const loan = this.data.choices.find(l => l.loanId === event.currentTarget.dataset.id)
    if (!loan || this.data.allocations.some(a => a.loanId === loan.loanId)) return
    if (this.data.allocations.length >= 20) { this.setData({ errorMessage: '一次最多分配 20 笔贷款' }); return }
    this.setData({ allocations: this.data.allocations.concat(model.allocation(loan)), choices: [], nextLoanCursor: null, confirmed: false })
    this.review();return this.loadAllocationCharges()
  },
  removeLoan(event) { if (this.data.allocations.length > 1) this.setData({ allocations: this.data.allocations.filter(a => a.loanId !== event.currentTarget.dataset.id), confirmed: false }); this.review() },
  accept(outcome) {
    this.setData({ hasPending: false, managementOpen: false, savedMessage: outcome.recovered ? '上次操作已确认成功' : '操作已完成' })
    if (/^loans\.(record|correct|reverse)$/.test(outcome.action)) { this._paymentId = outcome.result.paymentId; this.setData({ hasPayment: true, editingPayment: null, replacePayment: null }) }
  },
  async save() {
    if (this.data.loading || this.data.saving || (this._paymentId && !pending.pending())) return
    const current = session.capture(this)
    const returnToPeriod = model.simplePeriod(this.data)
    this.setData({ saving: true, errorMessage: '', savedMessage: '' })
    try {
      const data = pending.pending() ? {} : model.payload(this.data)
      const outcome = await pending.send('api', this.data.editingPayment ? 'loans.correct' : 'loans.record', data)
      if (current()) this.accept(outcome)
    } catch (error) { if (current()) this.setData({ errorMessage: error.message, hasPending: Boolean(pending.pending()) }) }
    finally { if (current()) this.setData({ saving: false }) }
    if (current() && this.data.savedMessage) {
      if (returnToPeriod) { wx.showToast({ title: '已记本期还款', icon: 'success' }); require('../../../../shell/router').back(); return }
      return this.load()
    }
  },
  reverse() {
    if (!session.isCurrent(this) || this.data.loading || this.data.saving || this.data.hasPending || !this.data.payment || this.data.payment.status !== 'active') return
    wx.showModal({ title: this.data.payment.kind === 'drawdown' ? '撤销这次放款' : '撤销这次还款', content: this.data.payment.mode === 'associate' ? '只解除贷款关联，保留原有账目，贷款本金同步恢复。' : this.data.payment.mode === 'correctExisting' ? '撤销本次拆分并恢复更正前的来源账目，贷款本金同步恢复。已经消除的重复手工付款不再恢复。' : '本次新增的全部账目将一起撤销，贷款本金同步恢复。请先确认没有需要保留的后续关联。',
      confirmText: '确认撤销', success: result => { if (result.confirm && session.isCurrent(this)) this.confirmReverse() } })
  },
  async confirmReverse() {
    if (this.data.saving || this.data.loading) return
    const current = session.capture(this)
    this.setData({ saving: true, errorMessage: '', savedMessage: '' })
    try {
      const outcome = await pending.send('api', 'loans.reverse', { paymentId: this.data.payment.paymentId, version: this.data.payment.version,
        loans: this.data.allocations.map(a => ({ loanId: a.loanId, version: a.version })), confirmed: true })
      if (current()) this.accept(outcome)
    } catch (error) { if (current()) this.setData({ errorMessage: error.message, hasPending: Boolean(pending.pending()) }) }
    finally { if (current()) this.setData({ saving: false }) }
    if (current() && this.data.savedMessage) return this.load()
  }
})
}

module.exports = { createLoanPaymentPage }
