const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const { runtime } = require('./helpers/read-runtime')

function instance(definition, component) {
  const target = Object.assign({}, component ? definition.methods : definition, {
    data: JSON.parse(JSON.stringify(definition.data)), patches: [],
    setData(patch, done) {
      this.patches.push(JSON.parse(JSON.stringify(patch)))
      for (const [key, value] of Object.entries(patch)) {
        const keys = key.split('.'); let current = this.data
        for (const part of keys.slice(0, -1)) current = current[part] || (current[part] = {})
        current[keys[keys.length - 1]] = value
      }
      if (done) done.call(this)
    }
  })
  return target
}

function fixture() {
  const h = runtime(new Map([['catledger_theme_v1', 'navy-ledger']]), { realTheme: true })
  const host = instance(h.load('shell/host').createHost())
  host.route = 'shell/index'
  const nodes = new Map()
  const bar = { data: {}, setData(patch) { Object.assign(this.data, patch) }, closeEntry() {},
    requestLogin(options) { const after = options && options.afterLogin; if (typeof after === 'function') after() } }
  nodes.set('#main-tabs', bar)
  host.selectComponent = selector => nodes.get(selector)
  h.currentPages = [host]
  host.onLoad({})
  host.onShow()
  function mount(id, business) {
    const definition = h.load('shell/panel').panel(id, business)
    const component = instance(definition, true)
    component.triggerEvent = (event, detail) => host.registerPanel({ detail })
    nodes.set('#panel-' + id, component)
    definition.lifetimes.attached.call(component)
    return { component, definition }
  }
  return { h, host, bar, mount }
}

test('首次切四个主Tab复用同一宿主与底栏，已挂载面板状态保留且只激活当前面板', () => {
  const { host, bar, mount } = fixture()
  const log = []
  const business = id => ({ data: { filter: '' }, onLoad() { log.push(id + ':load') },
    onShow() { log.push(id + ':show') }, onHide() { log.push(id + ':hide') } })
  const home = mount('home', business('home')).component
  home.setData({ filter: 'preserve' })
  for (const id of ['transactions', 'statistics', 'profile']) {
    host.selectTab(id)
    mount(id, business(id))
    assert.equal(host.activePanel().route, 'pages/' + id + '/index')
    assert.equal(host.getTabBar(), bar)
    assert.equal(Object.values(host._panels).filter(panel => panel._panelActive).length, 1)
  }
  host.selectTab('home')
  assert.equal(host.activePanel(), home)
  assert.equal(home.data.filter, 'preserve')
  assert.equal(log.filter(item => item === 'home:load').length, 1)
  assert.equal(log.filter(item => item === 'home:show').length, 2)
})

// 标题跟 activeTab 一起进 data，由 <navigation-bar title> 声明：切 Tab 时标题与内容同帧。
// 用 wx.setNavigationBarTitle 补的话，切过去会先看到上一个 Tab 的标题一帧。
test('导航标题由 data 声明，与当前 Tab 同批更新', () => {
  const { h, host } = fixture()
  assert.equal(host.data.activeTab, 'home')
  assert.equal(host.data.navTitle, '招财猫记账本')
  const tabs = h.load('shell/tabs').tabs
  for (const tab of tabs) {
    host.selectTab(tab.id)
    assert.equal(host.data.activeTab, tab.id)
    assert.equal(host.data.navTitle, tab.title, tab.id + ' 的标题没有跟着 activeTab 走')
  }
  const markup = require('node:fs').readFileSync(require('node:path').join(__dirname, '../miniprogram/shell/index.wxml'), 'utf8')
  assert.match(markup, /<navigation-bar title="\{\{navTitle\}\}"/, '外壳没有声明式地绑定标题')
  assert.doesNotMatch(require('node:fs').readFileSync(require('node:path').join(__dirname, '../miniprogram/shell/host.js'), 'utf8'), /setNavigationBarTitle/, '宿主又调回运行时标题接口了')
})

test('从详情跳另一Tab只在返回后激活目标一次，宿主隐藏时新组件不读取业务', () => {
  const { h, host, mount } = fixture()
  const calls = []
  mount('home', { data: {}, onShow() { calls.push('home') } })
  host.selectTab('statistics')
  mount('statistics', { data: {}, onShow() { calls.push('statistics') } })
  host.selectTab('home')
  calls.length = 0
  host.onHide()
  h.currentPages = [host, { route: 'pages/theme/index' }]
  h.load('shell/router').openTab('statistics')
  assert.equal(host.pendingTab, 'statistics')
  assert.deepEqual(calls, [])
  h.currentPages = [host]
  host.onShow()
  assert.deepEqual(calls, ['statistics'])
  host.onHide()
  host.selectTab('profile')
  const hidden = mount('profile', { data: {}, onShow() { calls.push('hidden') } }).component
  hidden.onShow()
  assert.deepEqual(calls, ['statistics'])
})

test('注册后切主题再首挂载时，就绪门和当前主题同批提交；隐藏面板换色不触发业务show', () => {
  const { h, host, mount } = fixture()
  let shows = 0
  const definition = h.load('shell/panel').panel('home', { data: {}, onShow() { shows++ } })
  const service = h.load('theme/service')
  for (const theme of h.load('theme/registry').listThemes()) {
    service.selectTheme(theme.id)
    const component = instance(definition, true)
    component.triggerEvent = () => {}
    definition.lifetimes.attached.call(component)
    const ready = component.patches.find(patch => patch.panelReady)
    assert.equal(ready.themeId, theme.id)
    assert.equal(shows, 0)
    definition.lifetimes.detached.call(component)
  }
  const home = mount('home', { data: {}, onShow() { shows++ } }).component
  host.onHide()
  service.selectTheme('navy-ledger')
  home.onShow()
  assert.equal(shows, 1)
})

test('下拉刷新按所属面板结束，迟到结果不停止另一个面板的刷新；隐藏面板不触底加载', () => {
  const { host, mount } = fixture()
  let more = 0
  const business = { data: {}, onPullDownRefresh() {}, onReachBottom() { more++ } }
  const home = mount('home', business).component
  home.refreshPanel()
  host.selectTab('transactions')
  const transactions = mount('transactions', business).component
  transactions.refreshPanel()
  home.stopPullDownRefresh()
  assert.equal(home.data.panelRefreshing, false)
  assert.equal(transactions.data.panelRefreshing, true)
  home.reachPanelBottom()
  transactions.reachPanelBottom()
  assert.equal(more, 1)
})

test('主导航没有原生tab窗口；四旧路由只兼容跳转，滚动容器不会随切换销毁', () => {
  const app = JSON.parse(fs.readFileSync('miniprogram/app.json'))
  assert.equal(app.pages[0], 'shell/index')
  assert.equal(app.tabBar, undefined)
  const markup = fs.readFileSync('miniprogram/shell/index.wxml', 'utf8')
  for (const id of ['home', 'transactions', 'statistics', 'profile']) {
    assert.ok(markup.includes('wx:if="{{mounted.' + id + '}}"'))
    assert.ok(markup.includes("hidden=\"{{activeTab !== '" + id + "'}}\""))
  }
  assert.doesNotMatch(markup, /wx:if="{{activeTab/)
  const { h } = fixture()
  h.currentPages = [{ route: 'pages/profile/index' }]
  h.load('shell/router').legacyPage('profile').onLoad({})
  assert.deepEqual(h.navigation, ['/shell/index?tab=profile'])
})

test('自动登录迟到通知只刷新可见面板，不伪造宿主onShow', () => {
  const { h, host, mount } = fixture()
  let shows = 0
  const home = mount('home', { data: {}, onShow() { shows++ } }).component
  const sheet = h.load('components/login-sheet/index')
  const login = Object.assign({}, sheet.methods)
  host.onHide()
  login.notifyLoginChange()
  assert.equal(host._shellVisible, false)
  assert.equal(home._panelActive, false)
  assert.equal(shows, 1)
  host.onShow()
  sheet.pageLifetimes.hide.call(login)
  login.notifyLoginChange()
  assert.equal(shows, 2)
  login._pageVisible = true
  login.notifyLoginChange()
  assert.equal(shows, 3)
})

test('子组件先就绪再触发宿主onLoad时保留注册，卸载后忽略迟到就绪事件', () => {
  const h = runtime()
  const host = instance(h.load('shell/host').createHost())
  let active = 0
  const panel = { connectHost() {}, activate() { active++ }, deactivate() {} }
  host.selectComponent = selector => selector === '#panel-home' ? panel : null
  host.registerPanel({ detail: { id: 'home' } })
  host.onLoad({})
  host.onShow()
  assert.equal(host.activePanel(), panel)
  assert.equal(active, 1)
  host.onUnload()
  host.registerPanel({ detail: { id: 'home' } })
  assert.equal(host.activePanel(), undefined)
})

test('缓存面板先清理旧会话再开放显示，快速切走后迟到渲染回调不能重新开放', () => {
  const { h } = fixture()
  // 面板开门依赖渲染后回调（wx.nextTick 语义），这里把 nextTick 变成可手动驱动的队列，
  // 以便断言「同步清屏 → 渲染提交后开门」的真实时序；也顺带证明开门不依赖空 setData 回调。
  const pendingTicks = []
  h.wx.nextTick = fn => { pendingTicks.push(fn) }
  let owner = '甲'
  const definition = h.load('shell/panel').panel('profile', {
    data: { owner: '' }, onShow() { this.setData({ owner }) }
  })
  const component = instance(definition, true)
  component.triggerEvent = () => {}
  definition.lifetimes.attached.call(component)
  component.connectHost({ getTabBar: () => null })
  component.activate()
  pendingTicks.shift()()
  assert.equal(component.data.panelVisible, true)
  component.deactivate()
  owner = '乙'
  component.activate()
  // 业务同步 setData 已完成，但渲染后回调尚未执行：面板此刻必须先保持隐藏（清屏屏障）。
  assert.equal(component.data.owner, '乙')
  assert.equal(component.data.panelVisible, false, '业务同步清屏未确认渲染前不能显示')
  component.deactivate()
  pendingTicks.shift()()
  assert.equal(component.data.panelVisible, false, '迟到回调不能重新开放隐藏面板')
  component.activate()
  pendingTicks.shift()()
  assert.equal(component.data.panelVisible, true)
  assert.equal(component.data.owner, '乙')

  // 回归：开门动作绝不依赖空 setData({}) 回调——该回调在真实基础库可能不执行。
  // 若 onShow 仍走「空 setData 回调开门」，把空 setData 回调设为不触发时面板将永远空白。
  const realSetData = component.setData
  let emptyPatchCallbacks = 0
  component.setData = function (patch, done) {
    if (done && Object.keys(patch).length === 0) { emptyPatchCallbacks += 1; return }
    return realSetData.call(this, patch, done)
  }
  component.deactivate()
  component.activate()
  pendingTicks.shift()()
  assert.equal(component.data.panelVisible, true, '开门不能依赖空 setData 回调也能生效')
  assert.equal(emptyPatchCallbacks, 0, 'onShow 不应再用空 setData({}) 当渲染屏障')
})

test('账户详情面板：从列表进入后必须真的显示账户内容（不依赖空 setData 回调）', async () => {
  const { h, host, mount } = fixture()
  // 模拟真实基础库：空 patch 的 setData 回调不执行（曾导致 panelVisible 永远 false、整页空白）。
  const realNext = h.wx.nextTick
  h.wx.nextTick = fn => { fn() }
  h.accounts = () => [{ accountId: 'account-a', name: '合成账户', type: 'bank', nature: 'asset', archived: false, displayBalanceMinor: '10000', bookBalanceMinor: '10000' }]
  // 始终返回完整列表，避免测试夹具的读缓存「未变更」优化影响本用例关注的可见性断言。
  h.respond = (action) => action === 'accounts.list' ? { ok: true, data: { accounts: h.accounts() } } : undefined
  const business = h.load('pages/account-detail/page').createAccountDetailPage({
    app: h.app, wx: h.wx, api: h.api, themeService: h.load('theme/service')
  })
  // 进入方式与真实一致：宿主先有 accounts 面板并处于前台，再 openSubpage 到账户详情。
  host.selectTab('accounts')
  mount('accounts', h.load('pages/accounts/page'))
  host.selectTab('accounts')
  host.openSubpage('account-detail', { accountId: 'account-a' })
  const { component } = mount('account-detail', business)
  // 轮询等待业务读取完成（并行负载下固定 sleep 不可靠），最多 2s。
  const deadline = Date.now() + 2000
  while (Date.now() < deadline && !component.data.account && !component.data.errorMessage) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.equal(component.data.accountId, 'account-a')
  assert.equal(component.data.panelVisible, true, '账户详情面板必须可见，否则内容区整片空白')
  assert.ok(component.data.account && component.data.account.name === '合成账户', '账户内容必须加载出来')
  assert.equal(component.data.errorMessage, '')
  h.wx.nextTick = realNext
})

test('常驻二级面板再次进入时按最新参数重新同步，且换参数先离开以作废旧加载（不复用上一个账户）', () => {
  const { h } = fixture()
  const params = { accountId: 'acc-1' }
  const events = []
  // 业务：onLoad 落参数；onShow 按当前参数"加载"；onHide 结束读会话（真实 page 里 pageReadSession.end 使旧请求失效）
  const definition = h.load('shell/panel').panel('account-detail', {
    data: { accountId: '', panelVisible: false },
    onLoad(query) { events.push('load:' + (query && query.accountId)); this.setData({ accountId: String(query && query.accountId || '') }) },
    onShow() { events.push('show:' + this.data.accountId) },
    onHide() { events.push('hide:' + this.data.accountId) }
  })
  const component = instance(definition, true)
  component.triggerEvent = () => {}
  definition.lifetimes.attached.call(component)
  const host = { getTabBar: () => null, subpageParams: (id) => (id === 'account-detail' ? Object.assign({}, params) : {}) }
  component.connectHost(host)
  component.activate()
  assert.equal(component.data.accountId, 'acc-1')

  // 路径A：回列表再进（宿主 selectTab -> activate）换到 acc-2
  component.deactivate()
  params.accountId = 'acc-2'
  component.activate()
  assert.equal(component.data.accountId, 'acc-2', '再次进入必须切到新的 accountId')
  assert.ok(events.includes('hide:acc-1'), '换参数进入前必须先 onHide（结束旧读会话、作废旧加载）')
  assert.ok(events.includes('show:acc-2'), 'onShow 必须按新参数加载')

  // 路径B：面板被复用且参数已变时，activate 必须按新参数重入 onLoad（正常换参重进由宿主重建实例，这里是兜底路径）
  component.deactivate()
  params.accountId = 'acc-3'
  component.activate()
  assert.equal(component.data.accountId, 'acc-3', '参数变化后再次激活必须切到新 accountId')
  assert.equal(component.data.panelVisible, true, '重进后仍可见')

  // 参数不变时再次 activate 不应重复加载副作用
  component.deactivate()
  const before = events.length
  component.activate()
  assert.equal(component.data.accountId, 'acc-3')
  const extra = events.slice(before)
  assert.ok(!extra.some(e => e.startsWith('hide:')), '参数未变时不应重复 onHide')
  assert.ok(!extra.some(e => e.startsWith('load:')), '参数未变时不应重复 onLoad')
  assert.ok(extra.includes('show:acc-3'), '激活仍应 onShow 刷新')
})

test('面板每次进入都把入场动画开关 enterOn 由 true 翻到 false 再回 true（列表逐条入场可重播）', () => {
  const { h } = fixture()
  const ticks = []
  h.wx.nextTick = fn => ticks.push(fn)
  const definition = h.load('shell/panel').panel('profile', { data: {}, onShow() {} })
  const component = instance(definition, true)
  component.triggerEvent = () => {}
  definition.lifetimes.attached.call(component)
  component.connectHost({ getTabBar: () => null })
  component.activate()          // 首帧：同步设为 false
  assert.equal(component.data.enterOn, false, '进入瞬间应摘掉入场类')
  while (ticks.length) ticks.shift()()
  assert.equal(component.data.enterOn, true, '渲染后应挂回入场类以重播动画')

  // 再次进入（常驻面板复用的典型场景）
  component.deactivate()
  assert.equal(component.data.enterOn, true)
  component.activate()
  assert.equal(component.data.enterOn, false, '每次进入都必须重新翻到 false')
  while (ticks.length) ticks.shift()()
  assert.equal(component.data.enterOn, true)
})

test('二级页连续返回逐级退出且不来回切（返回出栈不能再把当前页压回栈）', () => {
  const { host, mount } = fixture()
  // 模拟：accounts(主) -> account-detail -> loan-form，再连续 back
  const tabs = { 'accounts': {}, 'account-detail': {}, 'loan-form': {} }
  host.selectTab('accounts')
  mount('accounts', tabs['accounts'])
  host.selectTab('accounts')
  // 进账户详情
  host.openSubpage('account-detail', { accountId: 'a1' })
  mount('account-detail', tabs['account-detail'])
  assert.equal(host.data.activeTab, 'account-detail')
  // 进贷款表单
  host.openSubpage('loan-form', { accountId: 'a1' })
  mount('loan-form', tabs['loan-form'])
  assert.equal(host.data.activeTab, 'loan-form')
  const seen = []
  // 逐级返回：loan-form -> account-detail -> accounts，不能来回切
  host.back(); seen.push(host.data.activeTab)
  host.back(); seen.push(host.data.activeTab)
  host.back(); seen.push(host.data.activeTab)
  assert.deepEqual(seen, ['account-detail', 'accounts', 'home'], '连续返回必须逐级退出到 home，不能在两页间来回切')
  assert.equal((host._backStack || []).length, 0, '返回后栈必须清空')
})

test('保存后以 replace+rebuild 打开详情：表单不入栈、详情用全新实例（不残留上一笔数据），返回回到表单来源', () => {
  const { h, host, mount } = fixture()
  const ticks = []; h.wx.nextTick = fn => ticks.push(fn)
  host.selectTab('accounts'); mount('accounts', {})
  host.selectTab('accounts')
  host.openSubpage('account-detail', { accountId: 'a1' }); mount('account-detail', {})
  // 先看过上一笔贷款详情（制造旧实例残留）
  host.openSubpage('loan-detail', { loanId: 'OLD' }); mount('loan-detail', {})
  const oldInstance = host._panels['loan-detail']
  // 回来源、进贷款表单
  host.back()
  host.openSubpage('loan-form', { accountId: 'a1' }); mount('loan-form', {})
  assert.equal(host.data.activeTab, 'loan-form')
  const stackBefore = JSON.stringify(host._backStack)
  // 保存成功：replace+rebuild 打开 loan-detail（不进栈 + 卸载重建，避免先闪旧详情）
  host.openSubpage('loan-detail', { loanId: 'L1' }, { replace: true, rebuild: true })
  assert.equal(host.data.mounted['loan-detail'], false, 'rebuild 必须卸载旧详情实例')
  while (ticks.length) ticks.shift()()
  assert.equal(host.data.activeTab, 'loan-detail')
  assert.equal(JSON.stringify(host._backStack), stackBefore, 'replace 不应把表单压回栈，栈保持其来源')
  assert.notEqual(host._panels['loan-detail'], oldInstance, '必须是全新详情实例，不复用上一笔的旧实例')
  // 详情返回应回到表单来源（账户详情），不是表单、不是首页
  host.back()
  assert.equal(host.data.activeTab, 'account-detail')
})

test('同一二级页换参数重进：宿主卸载并重建面板实例（不以旧实例就地复用，避免残留旧加载/数据）', () => {
  const { h, host, mount } = fixture()
  // 用手动驱动 nextTick 的队列
  const ticks = []
  h.wx.nextTick = fn => ticks.push(fn)
  host.selectTab('accounts'); mount('accounts', {})
  host.selectTab('accounts')
  host.openSubpage('loan-detail', { loanId: 'L1' }); const first = mount('loan-detail', {}).component
  assert.equal(host.data.activeTab, 'loan-detail')
  assert.equal(host.activePanel(), first)
  // 换参数重进同一页
  host.openSubpage('loan-detail', { loanId: 'L2' })
  assert.equal(host.data.mounted['loan-detail'], false, '换参重进应先把面板卸载（mounted=false）')
  assert.equal(host.activePanel(), undefined, '旧实例应被移出 _panels')
  // 驱动重建 tick
  while (ticks.length) ticks.shift()()
  assert.equal(host.data.mounted['loan-detail'], true, '下一帧重新挂载')
})

test('openSubpage({rebuild:true})：无论是否同页都强制卸载重建目标面板（新建贷款每次全新实例）', () => {
  const { h, host, mount } = fixture()
  const ticks = []
  h.wx.nextTick = fn => ticks.push(fn)
  host.selectTab('accounts'); mount('accounts', {})
  host.selectTab('accounts')
  // 先打开贷款详情（activeTab=loan-detail）
  host.openSubpage('loan-detail', { loanId: 'L1' }); mount('loan-detail', {})
  assert.equal(host.data.activeTab, 'loan-detail')
  // 从 loan-detail 打开 loan-form 并 rebuild（跨页，非同一 activeTab）
  host.openSubpage('loan-form', { accountId: 'a1' }, { rebuild: true })
  assert.equal(host.data.mounted['loan-form'], false, 'rebuild 必须先把目标面板卸载（即使目标不是当前页）')
  assert.equal(host._panels['loan-form'], undefined, '目标面板旧实例应移出 _panels')
  while (ticks.length) ticks.shift()()
  assert.equal(host.data.mounted['loan-form'], true, '下一帧重新挂载')
  assert.equal(host.data.activeTab, 'loan-form')
})
