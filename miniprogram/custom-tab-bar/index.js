const app = getApp()
const themeService = require('../theme/service')
const { visualKey } = require('../shell/tabs')

Component(themeService.component({
  data: {
    hidden: false,
    entryOpen: false,
    // activeKey：底栏高亮的唯一事实源（字符串 key，不是数组下标）。高亮 = item.key === activeKey。
    activeKey: 'dashboard',
    // 底部四个可视位左右各两位，纯静态定义（不含 active 状态）。
    // 左：看板(key=dashboard)、明细(key=records)；右：资产(key=assets)、我的(key=profile)。
    tabsLeft: [
      { key: 'dashboard', text: '看板', kind: 'single', tabId: 'home', iconPath: 'tab-home.svg', selectedIconPath: 'tab-home-active.svg' },
      { key: 'records', text: '明细', kind: 'single', tabId: 'transactions', iconPath: 'tab-list.svg', selectedIconPath: 'tab-list-active.svg' }
    ],
    tabsRight: [
      { key: 'assets', text: '资产', kind: 'single', tabId: 'accounts', iconPath: 'tab-wallet.svg', selectedIconPath: 'tab-wallet-active.svg' },
      { key: 'profile', text: '我的', kind: 'single', tabId: 'profile', iconPath: 'tab-user.svg', selectedIconPath: 'tab-user-active.svg' }
    ],
  },

  lifetimes: {
    attached: function () {
      this.syncSelected()
    }
  },

  pageLifetimes: {
    show: function () { this.syncSelected() },
    hide: function () { this.closeEntry(); this.closeOverlay() }
  },

  methods: {
    // 唯一高亮写入口：接受 key 或旧式数字下标（兼容），统一落到 activeKey。
    setActiveKey: function (keyOrIndex) {
      let key = keyOrIndex
      if (typeof keyOrIndex === 'number') {
        const all = this.data.tabsLeft.concat(this.data.tabsRight)
        const item = all[keyOrIndex]
        key = item ? item.key : ''
      }
      if (key !== this.data.activeKey) this.setData({ activeKey: key })
    },
    // 从宿主 activeTab 派生 activeKey（面板/宿主都不用再直写高亮）。
    syncSelected: function () {
      const pages = getCurrentPages()
      const currentPage = pages[pages.length - 1]
      if (!currentPage || currentPage.route !== 'shell/index') return
      const activeTab = currentPage.data.activeTab
      // 二级页沿用其 parent 的高亮 key；visualKey 一处决定，避免这里重复维护映射。
      const key = visualKey(activeTab)
      if (key && key !== this.data.activeKey) this.setData({ activeKey: key })
    },
    isLoggedIn: function () {
      return app.hasLoginApproval()
    },

    requestLogin: function (options) {
      const pages = getCurrentPages()
      const host = pages[pages.length - 1]
      const panel = host && host.activePanel && host.activePanel()
      const afterLogin = options && options.afterLogin
      const complete = () => {
        if (host && host._shellVisible && panel === host.activePanel()) {
          if (typeof afterLogin === 'function') afterLogin()
        }
      }
      if (this.isLoggedIn()) {
        complete()
        return
      }
      this.closeEntry()
      const sheet = this.selectComponent('#loginSheet')
      if (sheet && typeof sheet.show === 'function') sheet.show(Object.assign({}, options, { afterLogin: complete }))
    },

    switchTab: function (event) {
      const key = event.currentTarget.dataset.key
      const all = this.data.tabsLeft.concat(this.data.tabsRight)
      const tab = all.find(t => t.key === key)
      if (!tab || tab.kind !== 'single') return
      if (tab.key === this.data.activeKey) return
      this.closeEntry()
      this.triggerEvent('tabchange', { id: tab.tabId })
    },

    closeOverlay: function () {},

    openEntry: function () {
      if (!this._openingPage) this.setData({ entryOpen: true })
    },

    closeEntry: function () {
      this.setData({ entryOpen: false })
    },

    keepEntryOpen: function () {},

    chooseBill: function () {
      this.openEntryPage('/packages/finance/pages/import-workbench/index', '暂时无法打开导入，请重试')
    },

    openEditor: function () {
      this.openEntryPage('/pages/transaction-editor/index', '暂时无法打开记账，请重试')
    },

    openAccountBalance: function () {
      this.closeEntry()
      if (!this.isLoggedIn()) { this.requestLogin({ afterLogin: () => this.openAccountBalance() }); return }
      require('../shell/router').openTab('accounts')
    },

    openCreditLimit: function () {
      this.closeEntry()
      if (!this.isLoggedIn()) { this.requestLogin({ afterLogin: () => this.openCreditLimit() }); return }
      require('../shell/router').openTab('accounts')
    },

    openEntryPage: function (url, failureMessage) {
      if (this._openingPage) return
      this.closeEntry()
      if (!this.isLoggedIn()) {
        this.requestLogin({ afterLogin: () => this.openEntryPage(url, failureMessage) })
        return
      }
      this._openingPage = true
      wx.navigateTo({
        url,
        fail: () => wx.showToast({ title: failureMessage, icon: 'none' }),
        complete: () => { this._openingPage = false }
      })
    }
  }
}))
