const readCache = require('../../services/read-cache')
const batchDelete = require('./batch-delete')
const deleteFeedback = require('./delete-feedback')
const pageReadSession = require('../../services/page-read-session')
const money = require('../../utils/money')
const time = require('../../utils/time')
const viewModel = require('../../utils/view-model')

function beginRead(page) {
  return pageReadSession.begin(page, ['loading', 'loadingMore', 'hasLoaded', 'catalogError', 'errorMessage', 'transactions', 'nextCursor', 'incomeText', 'expenseText', 'netText', 'netClass', 'accountFilters', 'categoryFilters', 'accountFilterIndex', 'returnAccountId', 'categoryFilterIndex', 'sourceFilterIndex', 'search', 'appliedSearch', 'selectionMode', 'selectedCount', 'allSelected', 'selectingAll', 'deleting', 'deleteRetryCount'], ['_prepareLoad', '_transactionsLoad', '_listCacheToken', '_transactionsKey', '_transactionsGeneration', '_listQueryKey', '_listRevision', '_deleteRefreshRevision'])
}

function shiftDay(date, delta) {
  const parts = date.split('-').map(Number)
  const next = new Date(parts[0], parts[1] - 1, parts[2] + delta)
  return next.getFullYear() + '-' + String(next.getMonth() + 1).padStart(2, '0') + '-' + String(next.getDate()).padStart(2, '0')
}

function dayLabel(day, today, yesterday) {
  if (day === today) return '今天'
  if (day === yesterday) return '昨天'
  const sameYear = day.slice(0, 4) === today.slice(0, 4)
  const monthDay = Number(day.slice(5, 7)) + '月' + Number(day.slice(8, 10)) + '日'
  return sameYear ? monthDay : day.slice(0, 4) + '年' + monthDay
}

function attachDayLabels(rows, previousDay) {
  const today = time.today()
  const yesterday = shiftDay(today, -1)
  let prev = previousDay || null
  return rows.map(function (row) {
    const day = String(row.occurredLocalAt || '').slice(0, 10)
    const label = day && day !== prev ? dayLabel(day, today, yesterday) : ''
    if (day) prev = day
    return Object.assign({}, row, { dayLabel: label })
  })
}

function createTransactionsPage(accountMode, dependencies) {
const { app, api, themeService, wx } = dependencies
return Object.assign({
  data: {
    loggedIn: false,
    importFilter: null,
    selectionMode: false, selectedCount: 0, allSelected: false, selectingAll: false, deleting: false, deleteRetryCount: 0,
    month: time.currentMonth(),
    monthLabel: '',
    pickerDate: time.today(),
    selectedDate: '',
    selectedDateLabel: '',
    loading: false,
    hasLoaded: false,
    loadingMore: false,
    errorMessage: '',
    catalogError: '',
    search: '',
    appliedSearch: '',
    searchOpen: false,
    incomeText: '¥0.00',
    expenseText: '¥0.00',
    netText: '¥0.00',
    netClass: 'amount-neutral',
    transactions: [],
    nextCursor: null,
    accountFilterIndex: 0,
    returnAccountId: '',
    categoryFilterIndex: 0,
    sourceFilterIndex: 0,
    sourceFilters: [{ value: '', name: '全部来源' }, { value: 'manual', name: '记一笔' }, { value: 'import', name: '账单导入' }],
    accountFilters: [{ accountId: '', name: '全部账户' }],
    categoryFilters: [{ categoryId: '', name: '全部分类', iconKind: 'all_categories' }, { categoryId: '__uncategorized__', name: '未分类', uncategorized: true, iconKind: 'uncategorized' }]
  },

  onLoad: function (query) {
    this.setData({ monthLabel: time.monthLabel(this.data.month) })
    if (accountMode) {
      const accountId = String(query && query.accountId || '').trim()
      if (accountId) {
        this._accountEntrySession = readCache.getSession()
        this.setData({ accountFilters: [{ accountId: '', name: '全部账户' }, { accountId, name: '当前账户' }], accountFilterIndex: 1, returnAccountId: accountId })
      }
      else this.setData({ errorMessage: '账户参数无效' })
    }
  },

  onShow: function () {
    this._returningToAccount = false
    if (this._readSession !== undefined && this._readSession !== readCache.getSession()) this.setData({ importFilter: null })
    beginRead(this)
    if (accountMode && this._accountEntrySession !== readCache.getSession()) {
      this.setData({ returnAccountId: '', accountFilters: [{ accountId: '', name: '全部账户' }], accountFilterIndex: 0, transactions: [], hasLoaded: false, loggedIn: app.hasLoginApproval(), errorMessage: '登录状态已变化，请返回账户列表重新进入' })
      return
    }
    const incoming = accountMode ? null : app.globalData.transactionsImportFilter
    if (!accountMode) app.globalData.transactionsImportFilter = null
    if (incoming && incoming.session === readCache.getSession() && app.hasLoginApproval()) {
      this.setData({ importFilter: incoming, accountFilterIndex: 0, returnAccountId: '', categoryFilterIndex: 0, sourceFilterIndex: 0, search: '', appliedSearch: '', searchOpen: false, selectedDate: '', selectedDateLabel: '', transactions: [], nextCursor: null, hasLoaded: false })
    }
    this.resetSelection()
    this.setData({ selectionMode: false, deleteRetryCount: 0 })
    this._batchRequest = null
    const loggedIn = app.hasLoginApproval()
    this.setData({ loggedIn: loggedIn })
    if (loggedIn && (!accountMode || this.data.returnAccountId)) {
      this.prepareAndLoad()
      return
    }
    this.setData({
      loading: false,
      hasLoaded: false,
      loadingMore: false,
      returnAccountId: '',
      errorMessage: '',
      transactions: [],
      nextCursor: null
    })
  },

  stopPullDownRefresh: function () { wx.stopPullDownRefresh() },

  onPullDownRefresh: function () {
    if (this.data.deleting || this.data.selectingAll) { this.stopPullDownRefresh(); return }
    if (!app.hasLoginApproval()) {
      this.stopPullDownRefresh()
      return
    }
    this.prepareAndLoad({ force: true }).finally(() => {
      this.stopPullDownRefresh()
    })
  },

  onReachBottom: function () {
    if (!this.data.selectingAll && app.hasLoginApproval() && this.data.nextCursor) {
      this.loadTransactions(true)
    }
  },

  onHide: function(){pageReadSession.end(this)},
  onUnload: function () { pageReadSession.end(this) },

  openCategories: function () {
    if (!app.hasLoginApproval()) {
      this.promptWechatLogin(this.openCategories.bind(this))
      return
    }
    require('../../shell/router').openTab('categories')
  },

  prepareAndLoad: function (options) {
    if (this.data.deleting || this.data.selectingAll) return Promise.resolve()
    if (accountMode && !this.data.returnAccountId) return Promise.resolve()
    const isCurrent = beginRead(this)
    if (!app.hasLoginApproval()) return Promise.resolve()
    if (this._prepareLoad) return this._prepareLoad
    const self = this
    const force = Boolean(options && options.force)
    // 两个读模型独立完成；目录失败只影响筛选项，不清空已成功的列表。
    const sync=require('../../services/loan-charge-sync').beforePage(this,isCurrent,{force})
    const catalog = sync.then(()=>api.callApi('catalog.get', {}, { force })).then(function (result) {
      if (!isCurrent()) return
      const selectedAccount = self.data.accountFilters[self.data.accountFilterIndex]
      const selectedCategory = self.data.categoryFilters[self.data.categoryFilterIndex]
      const requested = self.requestData(null)
      const accountFilters = [{ accountId: '', name: '全部账户' }].concat((result.accounts || []).filter(account => !account.archived || selectedAccount && account.accountId === selectedAccount.accountId))
      // An account entry must never silently widen to all accounts if the directory is stale or unavailable.
      if (selectedAccount && selectedAccount.accountId && !accountFilters.some(account => account.accountId === selectedAccount.accountId)) accountFilters.push(selectedAccount)
      const categoryFilters = [{ categoryId: '', name: '全部分类', iconKind: 'all_categories' }, { categoryId: '__uncategorized__', name: '未分类', uncategorized: true, iconKind: 'uncategorized' }]
        .concat((result.categories || []).map(category => Object.assign({}, category, { categoryId: category.id })))
      self.setData({ accountFilters, categoryFilters,
        accountFilterIndex: Math.max(0, accountFilters.findIndex(item => selectedAccount && item.accountId === selectedAccount.accountId)),
        categoryFilterIndex: Math.max(0, categoryFilters.findIndex(item => selectedCategory && item.categoryId === selectedCategory.categoryId)) })
      self.recoverBatchDelete().catch(function (error) { if (isCurrent()) self.setData({ errorMessage: error.message }) })
      const current = self.requestData(null)
      if (requested.accountId !== current.accountId || requested.categoryId !== current.categoryId || requested.uncategorized !== current.uncategorized) {
        return self.loadTransactions(false)
      }
    }).catch(function () {
      if (isCurrent()) self.setData({ catalogError: '筛选项暂未同步，下拉可重试' })
    })
    this.setData({ catalogError: '' })
    this._prepareLoad = sync.then(()=>Promise.all([catalog,this.loadTransactions(false,{force,reuse:true})]))
      .catch(function(error){if(isCurrent()&&error.code!=='READ_CANCELLED')self.setData({errorMessage:error.message})})
      .finally(() => { if (isCurrent()) self._prepareLoad = null })
    return this._prepareLoad
  },

  requestData: function (cursor) {
    const account = this.data.accountFilters[this.data.accountFilterIndex]
    const category = this.data.categoryFilters[this.data.categoryFilterIndex]
    const data = {
      month: this.data.month,
      pageSize: 30,
      search: this.data.appliedSearch
    }
    if (this.data.importFilter) {
      delete data.month
      data.importUpdateId = this.data.importFilter.updateId
    }
    if (this.data.selectedDate && !this.data.importFilter) {
      data.date = this.data.selectedDate
    }
    if (account && account.accountId) {
      data.accountId = account.accountId
    }
    if (category && category.uncategorized) {
      data.uncategorized = true
    } else if (category && category.categoryId) {
      data.categoryId = category.categoryId
    }
    const source = this.data.sourceFilters[this.data.sourceFilterIndex]
    if (source && source.value) data.source = source.value
    if (cursor) {
      data.cursor = cursor
    }
    return data
  },

  loadTransactions: function (append, options) {
    if (accountMode && !this.data.returnAccountId) return Promise.resolve()
    const isCurrent = beginRead(this)
    if (!app.hasLoginApproval()) return Promise.resolve()
    if (!append) this.resetSelection()
    const data = this.requestData(append ? this.data.nextCursor : null)
    const requestKey = JSON.stringify(data)
    if (this._transactionsLoad && this._transactionsKey === requestKey) return this._transactionsLoad
    if (append && this._transactionsLoad) return this._transactionsLoad
    const queryKey = JSON.stringify(this.requestData(null))
    const baseToken = api.cacheToken('transactions.list', this.requestData(null))
    const deleteRevision = deleteFeedback.revision(app)
    const force = Boolean(options && options.force) || deleteFeedback.needsRefresh(this, app)
    if (append && (!baseToken || baseToken !== this._listCacheToken)) return this.loadTransactions(false, { force: true })
    if (options && options.reuse && !force && !this._transactionsLoad && this.data.hasLoaded && baseToken && baseToken === this._listCacheToken) return Promise.resolve()
    const generation = (this._transactionsGeneration || 0) + 1
    this._transactionsGeneration = generation
    this._transactionsKey = requestKey
    const isLatest = () => isCurrent() && this._transactionsGeneration === generation
    const self = this
    if (!append && queryKey !== this._listQueryKey) this.setData({ hasLoaded: false, transactions: [], nextCursor: null })
    const needsNetwork = force || !api.isFresh('transactions.list', data)
    this.setData(append ? { loadingMore: needsNetwork } : { loading: needsNetwork, errorMessage: deleteFeedback.needsRefresh(this, app) ? deleteFeedback.refreshMessage : '' })
    const applyTransactions = function (result, snapshot) {
        if (!isLatest()) return
        if (snapshot && self.data.hasLoaded && self._listQueryKey === queryKey) { self.setData({ errorMessage: deleteFeedback.needsRefresh(self, app) ? deleteFeedback.refreshMessage : '正在更新，当前显示上次结果' }); return }
        if (!append && !snapshot && options && options.reuse && !force && self.data.hasLoaded &&
            self._listQueryKey === queryKey && api.cacheToken('transactions.list', data) === self._listCacheToken) { self.setData({ errorMessage: '' }); return }
        if (!snapshot && append && (api.cacheToken('transactions.list', self.requestData(null)) !== baseToken || result.dataRevision !== self._listRevision)) {
          self._transactionsLoad = null
          return self.loadTransactions(false, { force: true })
        }
        if (!append && !snapshot) { self._listCacheToken = api.cacheToken('transactions.list', data); self._listQueryKey = queryKey; self._listRevision = result.dataRevision }
        const rows = result.transactions.map(viewModel.transactionView).map(row => Object.assign({}, row, { deletable: batchDelete.canSelect(row) }))
        const lastDay = append && self.data.transactions.length
          ? String(self.data.transactions[self.data.transactions.length - 1].occurredLocalAt || '').slice(0, 10)
          : null
        const labeled = attachDayLabels(rows, lastDay)
        const refreshed = !append && !snapshot ? deleteRevision : self._deleteRefreshRevision
        const patch = { hasLoaded: true, nextCursor: result.nextCursor, errorMessage: deleteFeedback.needsRefresh(self, app, refreshed) ? deleteFeedback.refreshMessage : snapshot ? '正在更新，当前显示上次结果' : '' }
        if (append) labeled.forEach((row, index) => { patch['transactions[' + (self.data.transactions.length + index) + ']'] = row })
        else {
          patch.transactions = labeled
          patch.incomeText = money.formatMinor(result.summary.incomeMinor)
          patch.expenseText = money.formatMinor(result.summary.expenseMinor)
          patch.netText = money.formatMinor(result.summary.netIncomeMinor)
          patch.netClass = String(result.summary.netIncomeMinor).charAt(0) === '-' ? 'amount-expense'
            : String(result.summary.netIncomeMinor) === '0' ? 'amount-neutral' : 'amount-income'
        }
        self.setData(patch)
        if (!append && !snapshot) self._deleteRefreshRevision = deleteRevision
    }
    this._transactionsLoad = api.callApi('transactions.list', data, { force, onSnapshot: append ? null : result => applyTransactions(result, true) })
      .then(result => applyTransactions(result, false))
      .catch(function (error) {
        if (!isLatest()) return
        if (append && error.code === 'READ_SNAPSHOT_CHANGED') {
          self._transactionsLoad = null
          return self.loadTransactions(false, { force: true })
        }
        self.setData({ errorMessage: deleteFeedback.needsRefresh(self, app) ? deleteFeedback.refreshMessage : self.data.hasLoaded ? '更新未成功，当前显示上次结果' : error.message || '明细加载失败' })
      })
      .finally(() => {
        if (!isLatest()) return
        self.setData({ loading: false, loadingMore: false })
        self._transactionsLoad = null
      })
    return this._transactionsLoad
  },

  clearImportFilter: function () {
    if (this.data.deleting || this.data.selectingAll) return
    this.setData({ importFilter: null, sourceFilterIndex: 0, hasLoaded: false, transactions: [], nextCursor: null })
    return this.loadTransactions(false)
  },

  previousMonth: function () {
    this.changeMonth(-1)
  },

  nextMonth: function () {
    this.changeMonth(1)
  },

  changeMonth: function (delta) {
    if (this.data.deleting || this.data.selectingAll) return
    const month = time.shiftMonth(this.data.month, delta)
    this.setData({
      month: month,
      monthLabel: time.monthLabel(month),
      pickerDate: month + '-01',
      selectedDate: '',
      selectedDateLabel: '',
      nextCursor: null, hasLoaded: false, transactions: []
    })
    return this.loadTransactions(false)
  },

  changeDate: function (event) {
    if (this.data.deleting || this.data.selectingAll) return
    const date = event.detail.value
    const month = date.slice(0, 7)
    const parts = date.split('-')
    this.setData({
      month: month,
      monthLabel: time.monthLabel(month),
      pickerDate: date,
      selectedDate: date,
      selectedDateLabel: parts[0] + '年' + Number(parts[1]) + '月' + Number(parts[2]) + '日',
      nextCursor: null, hasLoaded: false, transactions: []
    })
    return this.loadTransactions(false)
  },

  clearDate: function () {
    if (this.data.deleting || this.data.selectingAll) return
    this.setData({ selectedDate: '', selectedDateLabel: '', nextCursor: null, hasLoaded: false, transactions: [] })
    return this.loadTransactions(false)
  },

  bindSearch: function (event) {
    if (this.data.deleting || this.data.selectingAll) return
    this.setData({ search: event.detail.value })
  },

  toggleSearch: function () {
    if (this.data.deleting || this.data.selectingAll) return
    this.setData({ searchOpen: !this.data.searchOpen })
  },

  applySearch: function () {
    if (this.data.deleting || this.data.selectingAll) return
    this.setData({ appliedSearch: this.data.search.trim() })
    return this.loadTransactions(false)
  },

  clearSearch: function () {
    if (this.data.deleting || this.data.selectingAll) return
    const hadSearch = Boolean(this.data.appliedSearch)
    this.setData({ search: '', appliedSearch: '' })
    if (hadSearch) {
      return this.loadTransactions(false)
    }
  },

  changeAccountFilter: function (event) {
    if (this.data.deleting || this.data.selectingAll) return
    const index = Number(event.detail.value)
    this.setData({ accountFilterIndex: index, returnAccountId: accountMode ? this.data.returnAccountId : '', hasLoaded: false, transactions: [] })
    return this.loadTransactions(false)
  },

  returnToAccountDetail: function () {
    if (!accountMode || !this.data.returnAccountId || this.data.importFilter ||
        this.data.deleting || this.data.selectingAll || this._returningToAccount || !app.hasLoginApproval()) return
    this._returningToAccount = true
    this._returningToAccount = true
    require('../../shell/router').back()
  },

  changeCategoryFilter: function (event) {
    if (this.data.deleting || this.data.selectingAll) return
    this.setData({ categoryFilterIndex: Number(event.detail.value), hasLoaded: false, transactions: [] })
    return this.loadTransactions(false)
  },

  changeSourceFilter: function (event) {
    if (this.data.deleting || this.data.selectingAll) return
    this.setData({ sourceFilterIndex: Number(event.detail.value) })
    return this.loadTransactions(false)
  },

  editTransaction: function (event) {
    if (this.data.deleting || this.data.selectingAll) return
    if (this.data.selectionMode) return this.selectTransaction(Number(event.currentTarget.dataset.index))
    const index = Number(event.currentTarget.dataset.index)
    const transaction = this.data.transactions[index]
    if (!transaction) return
    app.globalData.editingTransaction = transaction
    const imported = transaction.origin === 'import' || Boolean(transaction.importContext)
    const mode = imported ? 'import' : (transaction.editable ? 'edit' : 'view')
    wx.navigateTo({ url: '/pages/transaction-editor/index?mode=' + mode })
  },

  promptWechatLogin: function () {
    const tabBar = this.getTabBar()
    if (tabBar && typeof tabBar.requestLogin === 'function') {
      tabBar.requestLogin({ afterLogin: this.onWechatLoginSuccess.bind(this) })
    }
  },

  onWechatLoginSuccess: function () {
    this.setData({ loggedIn: true, returnAccountId: '' })
    this.prepareAndLoad()
  }
}, batchDelete)
}

module.exports = { createTransactionsPage }
