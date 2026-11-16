const theme = require('../theme/service')
const { resolveTab } = require('./tabs')

// onReachBottom 既可能是滚动触底（由 reachPanelBottom 调），也可能是内容里的“加载更多”按钮 tap；
// 两者都应可调用，故不排除，作为普通 method 保留。
const lifecycleKeys = new Set(['onLoad', 'onShow', 'onHide', 'onUnload', 'onReady', 'onPullDownRefresh', 'onPageScroll'])
function call(definition, name, instance, argument) {
  if (typeof definition[name] === 'function') return definition[name].call(instance, argument)
}

// 组件只拥有内容和业务状态。宿主独占可见生命周期、窗口与导航。
function panel(id, definition) {
  const methods = {}
  Object.keys(definition).forEach(key => {
    if (typeof definition[key] === 'function' && !lifecycleKeys.has(key)) methods[key] = definition[key]
  })
  return theme.component({
    options: { styleIsolation: 'apply-shared' },
    data: Object.assign({}, definition.data, { panelReady: false, panelVisible: false, panelRefreshing: false, panelRefreshEnabled: typeof definition.onPullDownRefresh === 'function', enterOn: true }),
    lifetimes: {
      attached: function () {
        this._panelActive = false
        // 就绪门与当前主题在同一次渲染更新提交，注册时的旧主题不进入可见内容。
        this.setData(Object.assign({}, theme.currentPresentation(), { panelReady: true }), () => {
          if (!this._panelDisposed) this.triggerEvent('panelready', { id })
        })
      },
      detached: function () {
        this.deactivate()
        this._panelDisposed = true
        call(definition, 'onUnload', this)
        this._host = null
      }
    },
    methods: Object.assign(methods, {
      connectHost: function (host) {
        if (this._host || this._panelDisposed) return
        this._host = host
        this.route = resolveTab(id).route
        // 传入宿主为该二级面板保存的进入参数（如 loanId/accountId），否则空对象。
        this._enterParams = (this._host.subpageParams && this._host.subpageParams(id)) || {}
        call(definition, 'onLoad', this, this._enterParams)
        this._hasEntered = true
        call(definition, 'onReady', this)
      },
      // 兜底：若面板实例被复用且进入参数已变化（正常换参重进由宿主重建实例），以新参数重入 onLoad。
      _applyEnterParams: function () {
        if (!this._host) return
        const next = (this._host.subpageParams && this._host.subpageParams(id)) || {}
        const changed = !this._hasEntered || JSON.stringify(this._enterParams || {}) !== JSON.stringify(next)
        if (!changed) return
        this._enterParams = next
        call(definition, 'onLoad', this, next)
        this._hasEntered = true
      },
      activate: function () {
        if (this._panelActive || this._panelDisposed || !this._host) return
        this._applyEnterParams()
        this._panelActive = true
        return this.onShow()
      },
      deactivate: function () {
        if (!this._panelActive) return
        this._panelActive = false
        this._panelActivation = null
        this.setData({ panelVisible: false })
        call(definition, 'onHide', this)
      },
      // 渲染后回调：优先 wx.nextTick（小程序组件环境），其后退兜，二者皆无则同步执行。
      _nextFrame: function (fn) {
        if (typeof wx !== 'undefined' && wx && typeof wx.nextTick === 'function') wx.nextTick(fn)
        else if (typeof setTimeout === 'function') setTimeout(fn, 0)
        else fn()
      },
      onShow: function () {
        if (!this._panelActive || this._panelDisposed) return
        const activation = {}
        this._panelActivation = activation
        // 先同步清屏并摘下入场动画类：同一批次内旧会话内容立即让位，避免换会话/刷新时闪现上一份数据。
        this.setData({ panelVisible: false, enterOn: false })
        const result = call(definition, 'onShow', this)
        const stillCurrent = () => this._panelActive && !this._panelDisposed && this._panelActivation === activation
        // 渲染后一次性开门并挂回入场动画类：本帧之前已渲染过 panelVisible:false / enterOn:false，
        // 此处把它们翻成 true，class 从无到有被渲染层重新提交，列表逐条入场动画即可重播。
        // 每次进入（activate）都会走到这里，因此「每次进入列表都错落滑入」是面板框架的统一能力，业务零感知。
        // 同时开门不依赖空 setData({}) 回调（空 patch 会被基础库跳过渲染、回调不保证执行，会使面板永久空白）。
        this._nextFrame(() => {
          if (!stillCurrent()) return
          const patch = {}
          if (!this.data.panelVisible) patch.panelVisible = true
          if (!this.data.enterOn) patch.enterOn = true
          if (Object.keys(patch).length) this.setData(patch)
        })
        return result
      },
      getTabBar: function () { return this._host && this._host.getTabBar() },
      requestLogin: function (afterLogin) {
        const app = typeof getApp === 'function' ? getApp() : null
        // 已登录：直接放行 afterLogin（不能让 _panelActive 的短暂 false 或 tab bar 的 activePanel 判等把业务加载吞掉，
        // 否则常驻面板快速切换参数时，最后一次 onShow 的加载可能永远不执行，页面停在旧数据或加载中）。
        if (app && typeof app.hasLoginApproval === 'function' && app.hasLoginApproval()) {
          if (typeof afterLogin === 'function') afterLogin()
          return
        }
        const bar = this.getTabBar()
        if (bar) bar.requestLogin({ afterLogin })
      },
      refreshPanel: function () {
        if (!this._panelActive || this.data.panelRefreshing) return
        this.setData({ panelRefreshing: true })
        return call(definition, 'onPullDownRefresh', this)
      },
      stopPullDownRefresh: function () { this.setData({ panelRefreshing: false }) },
      reachPanelBottom: function () {
        if (this._panelActive) return call(definition, 'onReachBottom', this)
      }
    })
  })
}

module.exports = { panel }
