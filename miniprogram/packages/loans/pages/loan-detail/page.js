const api = require('../../../../services/catledger-api')
const pending = require('../../../../services/pending-ledger-write')
const pageReadSession = require('../../../../services/page-read-session')
const loginGuard = require('../../../../services/login-guard')
const theme = require('../../../../theme/service')
const money = require('../../../../utils/money')
const { canHoldInstallmentPlan, isAsset } = require('../../../../utils/account-capabilities')
const { present, form } = require('../loans/model')
const scheduleForm = require('../../../../services/loan-schedule-form')
const detailReader = require('./detail-reader').create(api)
const installmentActions = require('./installment-actions')

function fieldErrorFor(message) {
  const text = String(message || '')
  if (/利率|费率|期数|费用|每期|首期|还款日/.test(text)) return 'schedule'
  if (/账户/.test(text)) return 'account'
  if (/金额|本金/.test(text)) return 'principal'
  return ''
}

const businessInitialData = require('./initial-data')

function createLoanDetailPage(dependencies) {
  return {
  ...detailReader,
  ...installmentActions,
  ...require('./delete-plan'),
  ...require('./retained-charge'),
  ...require('./charge-actions').methods,
  ...require('./upfront-fee').methods,
  data: businessInitialData,
  onLoad(query) { this._retainedChargeId=query&&query.chargeId||null;this.setData({retainedChargeMode:!!this._retainedChargeId});this._readClosed = false; this._loanId = query && query.loanId || null; this._sourceTransactionId = query && query.sourceTransactionId || ''; this.setData({ formOpen: false, sourceTransactionId: this._sourceTransactionId }); if(!this._loanId&&!this._retainedChargeId){this._redirecting=true;require('../../../../shell/router').openSubpage('loan-form',this._sourceTransactionId?{sourceTransactionId:this._sourceTransactionId}:{},{replace:true})} },
  onShow() { if(this._redirecting)return;return loginGuard.run(this, () => this.load()) },
  onHide(){pageReadSession.end(this)},
  onUnload() { pageReadSession.end(this); if (this._repaymentAlert && typeof wx.disableAlertBeforeUnload === 'function') wx.disableAlertBeforeUnload(); this._repaymentAlert = false },
  load() {
    if(this._retainedChargeId)return this.loadRetainedCharge()
    const current = pageReadSession.begin(this, Object.keys(require('./charge-actions').initial).concat(Object.keys(require('./upfront-fee').initial),[ 'deletedPlan','deletingPreview','deleteBlockers','chargeRefundAccounts','periodOpen','periodLoading','periodError','selectedPeriod','periodSources','periodLegacy','periodMoreSources','periodCanBook','periodEvidenceOpen','periodDraft','periodDraftTotal','progressOpen','progressThrough','repaymentRows','repaymentChoiceCount','repaymentSelectedCount','repaymentDirtyCount','detail','detailLoading','detailError','periodRows','scheduleMore','scheduleHistorical','guideOpen','costOpen','sourceContext','loan','loading','saving','errorMessage','savedMessage','formOpen','hasPending','accounts','accountIndex','name','institution','principalYuan','baselineDate','startDate','endDate','repaymentMethod','kindIndex','schedule']), ['_deletePreview','_upfrontRead','_chargeControlToken','_chargeChangeToken','_chargeReturnTerm','_chargePreviewToken','_chargePreviewInput','_chargeAuthorizing','_chargeView','_chargeRead','_chargeChange','_selectedInstallment','_periodToken','_load','_sourceInitialized','_detailKey','_detailReady','_detailView','_detailPreview','_detailHistory','_detailNext','_repaymentInitial','_repaymentAlert'])
    if(this.data.deletedPlan)return this.refreshDeletedList()
    if (this._load) return this._load
    const readOptions = { force: !!this._forceLoanRead }; this._forceLoanRead = false
    this.setData({ loading: true, deletingPreview:false,errorMessage: '' })
    const showLoan = (result, snapshot) => { if (current() && result) { this.setData({ loan: present(result.loan), errorMessage: snapshot ? '正在更新，当前显示上次结果' : '' }); this.applyDetailLoan(this.data.loan) } }
    const showSource = result => { if (current()) this.setData({ sourceContext: result && result.transaction ? Object.assign({}, result, { occurredText: String(result.transaction.occurredLocalAt || '').slice(5, 16).replace('T', ' ') }) : result }) }
    this._load = require('../../../../services/loan-charge-sync').beforePage(this,current).then(()=>Promise.all([api.callApi('catalog.get', {}, readOptions), this._loanId ? api.callApi('loans.get', { loanId: this._loanId }, { ...readOptions, onSnapshot: result => showLoan(result, true) }).then(result => { showLoan(result); return result }) : Promise.resolve(null), this._sourceTransactionId ? api.callApi('loans.transaction', { transactionId: this._sourceTransactionId }, { onSnapshot: showSource }).then(result => { showSource(result); return result }) : Promise.resolve(null)]))
      .then(async ([catalog, result, sourceContext]) => {
        if (!current()) return
        // 并行读取中观察到新全局修订时，补齐先返回的旧目录/来源，避免保存门禁停在旧快照。
        if (!api.isFresh('catalog.get')) catalog = await api.callApi('catalog.get')
        if (this._sourceTransactionId && !api.isFresh('loans.transaction', { transactionId: this._sourceTransactionId })) sourceContext = await api.callApi('loans.transaction', { transactionId: this._sourceTransactionId })
        if (this._loanId && !api.isFresh('loans.get', { loanId: this._loanId })) result = await api.callApi('loans.get', { loanId: this._loanId })
        if (!current()) return
        if (sourceContext && sourceContext.transaction) sourceContext = Object.assign({}, sourceContext, { occurredText: String(sourceContext.transaction.occurredLocalAt || '').slice(5, 16).replace('T', ' ') })
        getApp().globalData.uid = catalog.uid
        const accounts = catalog.accounts.filter(a => canHoldInstallmentPlan(a) && !a.archived)
        const selected = this.data.accounts[this.data.accountIndex]
        this.setData({ accounts,chargeCategories:catalog.categories.filter(c=>c.kind==='expense'&&!c.archived),chargeRefundAccounts:catalog.accounts.filter(a=>!a.archived&&(isAsset(a)||result&&a.accountId===result.loan.accountId)), sourceContext, accountIndex: selected ? accounts.findIndex(a => a.accountId === selected.accountId) : -1 })
        if (result && result.loan.deleted && !pending.pending()) {
          await this.acceptDeletedPlan({action:'loans.delete',result:{loanId:this._loanId,deleted:true}})
          return
        }
        if (result) {
          this.setData({ loan: present(result.loan) })
          this.applyDetailLoan(this.data.loan)
          if (!this.data.formOpen) this.fillForm(result.loan)
        } else if (this.data.accountIndex < 0 && accounts.length && !this._sourceTransactionId) this.setData({ accountIndex: 0 })
        if (sourceContext && !this._sourceInitialized) {
          this._sourceInitialized = true
          if (sourceContext.state === 'candidate') {
            if (!this._loanId) this.setData({ accountIndex: accounts.findIndex(a => a.accountId === sourceContext.targetAccount.accountId) })
            else if (result && (result.loan.baselinePrincipalMinor == null || result.loan.baselineDate > sourceContext.transaction.occurredLocalAt.slice(0,10))) this.setData({ formOpen: true })
          }
        }
        this.setData({ hasPending: Boolean(pending.pending()) })
        if (this.data.hasPending) {
          try {
            const recovered = await pending.verify()
            if (current() && recovered) {
              if(await this.acceptDeletedPlan(recovered))return
              this.showSaved(recovered)
              if (/^loans\./.test(recovered.action)) {
                const fresh = await api.callApi('loans.get', { loanId: this._loanId }, { force: true })
                if (current()) { this.setData({ loan: present(fresh.loan) }); this.applyDetailLoan(this.data.loan); this.fillForm(fresh.loan) }
              }
            }
          }
          catch (error) { if (current()) this.setData({ errorMessage: error.message || '上次操作仍待核实', hasPending: Boolean(pending.pending()) }) }
          if (current()) this.setData({ hasPending: Boolean(pending.pending()) })
        }
        if (current() && this.data.loan)await Promise.all([this.loadDetail(),this.loadCharges()])
      })
      .catch(error => { if (current()) this.setData({ errorMessage: this.data.loan ? '更新未成功，当前显示上次结果；' + (error.message || '请重试') : error.message || '贷款资料暂未加载' }) })
      .finally(() => { if (current()) { this._load = null; this.setData({ loading: false }) } })
    return this._load
  },
  // 兜底：服务端确认原操作从未生效、但本机仍残留"待核实"的僵尸请求时，一键清除并重读，
  // 避免永久卡住费用同步与后续写入。仅清除"查无回执(notApplied)"的包，不会误删真正在途的写。
  async discardStuckRequest(){
    if(this.data.saving)return
    this.setData({saving:true})
    try{
      let committed=false
      try{ committed=Boolean(await pending.verify()) }catch(_) { committed=false }
      if(!committed) pending.discard()
      this.setData({hasPending:Boolean(pending.pending()),errorMessage:''})
      this._forceLoanRead=true;this._detailReady=false
      await this.load()
    }finally{if(this.mounted!==false)this.setData({saving:false})}
  },
  recordPayment(event) {    if (this.data.loading || this.data.saving || !this._loanId) return
    if (!this.contextFresh()) { this.setData({ errorMessage: '请先重新读取与核实最新资料' }); return }
    const source = this.data.sourceContext
    if (this._sourceTransactionId && (!source || source.state !== 'candidate' || source.targetAccount.inactive || !this.data.loan || this.data.loan.accountId !== source.targetAccount.accountId)) { this.setData({ errorMessage: '原还款状态已改变，请返回重新核对' }); return }
    if (this._sourceTransactionId && (!this.data.loan || this.data.loan.baselinePrincipalMinor == null || this.data.loan.baselineDate > source.transaction.occurredLocalAt.slice(0,10))) {
      this.edit(); this.setData({ errorMessage: '请先确认还款日期日初或更早的本金基准，不能把本次扣款当贷款本金' }); return
    }
    if (this._sourceTransactionId && source.payment) { require('../../../../shell/router').openSubpageUrl('/packages/loans/pages/repayment-entry/index?paymentId=' + encodeURIComponent(source.payment.paymentId) + '&loanId=' + encodeURIComponent(this._loanId)); return }
    const options=event&&event.currentTarget&&event.currentTarget.dataset||{},period=Number(options.term)
    require('../../../../shell/router').openSubpageUrl('/packages/loans/pages/loan-payment/index?loanId=' + encodeURIComponent(this._loanId) + (this._sourceTransactionId ? '&sourceTransactionId=' + encodeURIComponent(this._sourceTransactionId) : '') + (Number.isInteger(period)&&period>0?'&periodNumber='+period:options.kind==='drawdown'?'&kind=drawdown':''))
  },
  openPayment(event) {
    if (!pageReadSession.isCurrent(this) || !this.data.periodOpen || this.data.periodLoading || this.data.saving) return
    const id = event.currentTarget.dataset.id
    if (!this.data.periodLegacy.some(payment => payment.paymentId === id)) return
    this.closeInstallment()
    require('../../../../shell/router').openSubpageUrl('/packages/loans/pages/loan-payment/index?paymentId=' + encodeURIComponent(id))
  },
  clearDate(event) { const field = event.currentTarget.dataset.field; if (['startDate','endDate'].includes(field)) this.setData({ [field]: '' }) },
  fillForm(loan) { const schedule = scheduleForm.fromLoan(loan); this.setData(Object.assign(form(loan), { accountIndex: this.data.accounts.findIndex(a => a.accountId === loan.accountId), schedule, scheduleOpen: scheduleForm.touched(schedule) })) },
  contextFresh() { return api.isFresh('loans.get', { loanId: this._loanId }) && api.isFresh('catalog.get') && (!this._sourceTransactionId || api.isFresh('loans.transaction', { transactionId: this._sourceTransactionId })) },
  edit() { if (!this.data.loan || this.data.saving || this.data.loading) return; if(!this.contextFresh()){this.setData({errorMessage:'请先重新读取与核实最新资料'});return} if(this.data.loan.installmentSetup){require('../../../../shell/router').openSubpageUrl('/packages/loans/pages/loan-form/index?loanId='+encodeURIComponent(this._loanId)+(this._sourceTransactionId?'&sourceTransactionId='+encodeURIComponent(this._sourceTransactionId):''), { rebuild: true });return} this.fillForm(this.data.loan); this.setData({ formOpen: true, savedMessage: '' }) },
  cancelEdit() { if (this.data.saving) return; if (this._loanId) this.setData({ formOpen: false }); else require('../../../../shell/router').back() },
  input(event) { const field = event.currentTarget.dataset.field; if (['name','institution','principalYuan','baselineDate','startDate','endDate','repaymentMethod'].includes(field)) this.setData({ [field]: event.detail.value, ...(this.data.fieldError === 'principal' ? { fieldError: '' } : {}) }) },
  scheduleInput(event) { const field = event.currentTarget.dataset.field; if (['terms','ratePercent','repaymentYuan','feePerTermYuan','feeUpfrontYuan','firstPaymentDate'].includes(field)) this.setData({ ['schedule.' + field]: event.detail.value, ...(this.data.fieldError === 'schedule' ? { fieldError: '' } : {}) }) },
  selectScheduleMethod(event) { this.setData({ schedule: scheduleForm.selectMethod(this.data.schedule, event.currentTarget.dataset.index) }) },
  selectScheduleMeasurement(event) { this.setData({ 'schedule.measurementIndex': Number(event.currentTarget.dataset.index) }) },
  selectScheduleQuote(event) { this.setData({ schedule: scheduleForm.selectQuote(this.data.schedule, event.currentTarget.dataset.index) }) },
  selectAccount(event) { this.setData({ accountIndex: Number(event.detail.value), ...(this.data.fieldError === 'account' ? { fieldError: '' } : {}) }) },
  selectKind(event) { this.setData({ kindIndex: Number(event.currentTarget.dataset.index) }) },
  toggleSchedule() { this.setData({ scheduleOpen: !this.data.scheduleOpen }) },
  toggleCostDetail() { this.setData({ costOpen: !this.data.costOpen }) },
  openAccounts() { require('../../../../shell/router').openTab('accounts') },
  // 调整期次金额与日期：打开计划编辑区（scheduleOpen）。
  openPlan() { if (this.data.saving || this.data.loading || this.data.hasPending) return; this.setData({ scheduleOpen: true }) },
  showSaved(outcome) {
    this.setData({ hasPending: false, savedMessage: (outcome.recovered ? '上次操作已确认成功' : '贷款资料已保存') + (this._savedWithSchedule ? '；分期参数已更新' : '') })
    wx.showToast({ title: outcome.recovered ? '已确认保存' : '已保存', icon: 'success', duration: 1500 })
    this._savedWithSchedule = false
    if (/^loans\.(create|update)$/.test(outcome.action)) {
      this._loanId = outcome.result.loanId
      this.setData({ formOpen: false })
    }
  },
  async save() {
    if (this.data.saving || this.data.loading) return
    const current = pageReadSession.capture(this)
    this.setData({ saving: true, errorMessage: '', fieldError: '', savedMessage: '' })
    try {
      let data = {}
      if (!pending.pending()) {
        if (this._loanId && !this.contextFresh()) throw new Error('请先重新读取与核实最新资料')
        if (this._sourceTransactionId && (!this.data.sourceContext || this.data.sourceContext.state !== 'candidate')) throw new Error('原还款已关联或不可用，请返回重新核对')
        const account = this.data.accounts[this.data.accountIndex]
        if (!account) throw new Error('请选择负债账户')
        if (this._sourceTransactionId && (this.data.sourceContext.targetAccount.inactive || account.accountId !== this.data.sourceContext.targetAccount.accountId)) throw new Error('请选择原还款对应的有效负债账户')
        const known = this.data.principalYuan.trim() !== ''
        data = { name: this.data.name, institution: this.data.institution, kind: this.data.kindIndex === 1 ? 'installment' : 'borrowing',
          accountId: account.accountId, baselinePrincipalMinor: known ? money.yuanToMinor(this.data.principalYuan, { allowZero: true }) : null,
          baselineDate: known ? this.data.baselineDate : null, startDate: this.data.startDate || null, endDate: this.data.endDate || null,
          repaymentMethod: this.data.repaymentMethod || null }
        const schedule = scheduleForm.payload(this.data.schedule, this.data.principalYuan)
        this._savedWithSchedule = Boolean(schedule)
        if (schedule) Object.assign(data, schedule)
        if (this._loanId) Object.assign(data, { loanId: this._loanId, version: this.data.loan.version })
      }
      const outcome = await pending.send('api', this._loanId ? 'loans.update' : 'loans.create', data)
      if (!current()) return
      if(await this.acceptDeletedPlan(outcome))return
      this.showSaved(outcome)
    } catch (error) { if (current()) this.setData({ errorMessage: error.message, fieldError: fieldErrorFor(error.message), hasPending: Boolean(pending.pending()) }) }
    finally { if (current()) this.setData({ saving: false }) }
    if (current() && this.data.savedMessage) return this.load()
  },
  // 历史费用覆盖选择（占位交互）：打开/关闭选择层，阻止穿透。
  openHistoricalCoverage(event) { if (this.data.saving) return; this.setData({ historyCoverageEditor: { term: (event && event.currentTarget && event.currentTarget.dataset && event.currentTarget.dataset.term) || null } }) },
  closeHistoricalCoverage() { if (this.data.historyCoverageEditor) this.setData({ historyCoverageEditor: null }) },
  stopHistoricalTap() {},
}
}

module.exports = { createLoanDetailPage }
