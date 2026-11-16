const test = require('node:test')
const assert = require('node:assert/strict')
const { createReadCache, stableKey } = require('../miniprogram/services/read-cache')
const { READ_POLICIES, mutationTags } = require('../miniprogram/services/read-policy')
const policy = { ttl: 100, tags: ['accounts'] }
function deferred() { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b }); return { promise, resolve, reject } }

test('目录独立失效：普通交易和余额校正复用，结构与导入写入刷新', async () => {
  const cache = createReadCache(), key = stableKey('catalog.get'), policy = READ_POLICIES['catalog.get']
  const load = () => cache.read(key, policy, async () => ({ accounts: ['a'], categories: ['c'] }))
  await load()
  for (const action of ['transactions.create', 'transactions.update', 'transactions.delete', 'transactions.linkRefund', 'transactions.setCategory', 'accounts.correctBalance']) {
    await cache.mutate(mutationTags(action), async () => {})
    assert.ok(cache.peek(key), action)
  }
  for (const action of ['accounts.create', 'accounts.createBatch', 'accounts.update', 'accounts.archive', 'categories.create', 'categories.archive', 'categories.restore', 'categories.update', 'categories.reorder', 'financeUpdates.post', 'financeUpdates.undo', 'economicEvents.correct']) {
    await load()
    await cache.mutate(mutationTags(action), async () => {})
    assert.equal(cache.peek(key), null, action)
  }
})

test('目录peek在相关写入时不可用，过期和reset后不返回旧数据', async () => {
  let now = 0
  const cache = createReadCache({ now: () => now }), key = stableKey('catalog.get'), policy = READ_POLICIES['catalog.get']
  await cache.read(key, policy, async () => ({ accounts: ['a'] }))
  const copy = cache.peek(key); copy.accounts.push('local')
  assert.deepEqual(cache.peek(key), { accounts: ['a'] })
  const write = deferred()
  const writing = cache.mutate(['accountDirectory'], () => write.promise)
  assert.equal(cache.peek(key), null)
  let loaded = false
  const reading = cache.read(key, policy, async () => { loaded = true; return 'fresh' })
  await Promise.resolve()
  assert.equal(loaded, false)
  write.resolve(); await writing; await reading
  assert.equal(cache.peek(key), 'fresh')
  now = 300000
  assert.equal(cache.peek(key), null)
  await cache.read(key, policy, async () => 'next')
  cache.reset()
  assert.equal(cache.peek(key), null)
})

test('相同参数合并并发读取，缓存命中不联网且调用方修改不污染缓存', async () => {
  const cache = createReadCache()
  const pending = deferred()
  let calls = 0
  const load = () => { calls++; return pending.promise }
  const first = cache.read('accounts', policy, load)
  const second = cache.read('accounts', policy, load)
  pending.resolve({ accounts: [{ name: '合成账户' }] })
  const [a, b] = await Promise.all([first, second])
  a.accounts[0].name = '已修改'
  assert.equal(b.accounts[0].name, '合成账户')
  assert.equal((await cache.read('accounts', policy, load)).accounts[0].name, '合成账户')
  assert.equal(calls, 1)
  assert.equal(stableKey('list', { b: 2, a: 1 }), stableKey('list', { a: 1, b: 2 }))
  assert.notEqual(stableKey('list', { month: '2026-08' }), stableKey('list', { month: '2026-09' }))
})

test('有效期和主动刷新控制联网，失败不缓存且可重试', async () => {
  let now = 0, calls = 0
  const cache = createReadCache({ now: () => now })
  const load = async () => ++calls
  await cache.read('a', policy, load)
  now = 99
  assert.equal(await cache.read('a', policy, load), 1)
  now = 100
  assert.equal(cache.token('a'), null)
  assert.equal(await cache.read('a', policy, load), 2)
  assert.equal(await cache.read('a', policy, load, { force: true }), 3)
  await assert.rejects(cache.read('b', policy, () => Promise.reject(new Error('合成失败'))))
  assert.equal(await cache.read('b', policy, load), 4)
})

test('写入期间等待相关读取，旧响应不会覆盖写入后结果；无关分类缓存保留', async () => {
  const cache = createReadCache()
  await cache.read('categories', { ttl: 100, tags: ['categories'] }, async () => '分类')
  const old = deferred(), write = deferred()
  let calls = 0
  const load = () => ++calls === 1 ? old.promise : Promise.resolve('新余额')
  const reading = cache.read('accounts', policy, load)
  await Promise.resolve()
  const writing = cache.mutate(['accounts'], () => write.promise)
  const during = cache.read('accounts', policy, load)
  old.resolve('旧余额')
  await Promise.resolve()
  assert.ok(cache.token('categories'))
  write.resolve('已写入')
  await writing
  assert.deepEqual(await Promise.all([reading, during]), ['新余额', '新余额'])
  assert.equal(calls, 2)
})

test('写入失败也失效缓存，退出后旧请求不能进入新会话', async () => {
  const cache = createReadCache()
  await cache.read('a', policy, async () => 1)
  await assert.rejects(cache.mutate(['accounts'], async () => { throw new Error('写入结果未知') }))
  assert.equal(cache.token('a'), null)
  const old = deferred()
  const reading = cache.read('a', policy, () => old.promise)
  cache.reset()
  const fresh = await cache.read('a', policy, async () => 2)
  old.resolve(1)
  await assert.rejects(reading, { code: 'SESSION_CHANGED' })
  assert.equal(fresh, 2)
  assert.equal(await cache.read('a', policy, async () => 3), 2)
})

test('缓存有数量上限，首页账户复用不延长原结果有效期', async () => {
  let now = 0
  const cache = createReadCache({ now: () => now, maxEntries: 2 })
  await cache.read('dashboard', policy, async () => ({ accounts: [1] }))
  now = 90
  cache.seedFrom('dashboard', 'accounts', policy, result => ({ accounts: result.accounts }))
  assert.deepEqual(await cache.read('accounts', policy, async () => null), { accounts: [1] })
  now = 100
  assert.equal(cache.token('accounts'), null)
  await cache.read('a', policy, async () => 1)
  await cache.read('b', policy, async () => 2)
  await cache.read('c', policy, async () => 3)
  assert.equal(cache.token('a'), null)
})

test('普通失效保留独立可展示快照，但新鲜读取、写屏障与会话门禁不变', async () => {
  const cache=createReadCache(), key='same-query'
  await cache.read(key,policy,async()=>({value:'old'}))
  cache.invalidate(['accounts'])
  assert.equal(cache.peek(key),null);assert.equal(cache.token(key),null)
  assert.equal(cache.snapshot(key).value.value,'old');assert.equal(cache.snapshot(key).fresh,false)
  const writing=deferred(), saving=cache.mutate(['accounts'],()=>writing.promise)
  let reads=0
  const loading=cache.read(key,policy,async()=>{reads++;throw new Error('synthetic offline')})
  await Promise.resolve();assert.equal(reads,0)
  cache.snapshot(key).value.value='edited'
  writing.resolve();await saving;await assert.rejects(loading)
  assert.equal(cache.snapshot(key).value.value,'old')
  assert.equal(cache.snapshot('other-query'),null)
  cache.reset();assert.equal(cache.snapshot(key),null)
})

test('统计旧结构缓存（缺 repaymentPressure/负债率）不命中 fresh，强制重拉新结构', async () => {
  const cache = createReadCache(), key = stableKey('statistics.get', { month: '2026-09' }), policy = READ_POLICIES['statistics.get']
  // 第一次加载返回旧结构（liabilities 缺新字段）
  const oldValue = { summary: { incomeMinor: '0', expenseMinor: '0' }, cashFlowTrend: [], liabilities: { debtTotalMinor: '1000', accounts: [] } }
  let calls = 0
  await cache.read(key, policy, async () => { calls++; return oldValue })
  // TTL Infinity，但结构不完整 -> peek 不返回、isFresh 为 false
  assert.equal(cache.peek(key), null, '旧结构不应命中')
  // 再读应触发第二次加载（重拉），返回完整结构
  const full = { summary: { incomeMinor: '0', expenseMinor: '0' }, cashFlowTrend: [], liabilityIrrRanking: [], liabilities: { debtTotalMinor: '1000', liabilitiesRatioBasisPoints: 5000, repaymentPressure: { monthDueMinor: '0' }, accounts: [] } }
  await cache.read(key, policy, async () => { calls++; return full })
  assert.equal(calls, 2, '旧结构未命中，触发了重拉')
  assert.ok(cache.peek(key), '完整结构可命中')
})

test('统计旧缓存：IRR 排行行缺 principalSumMinor/interestSumMinor 视为旧结构，强制重拉', async () => {
  const cache = createReadCache(), key = stableKey('statistics.get', { month: '2026-11' }), policy = READ_POLICIES['statistics.get']
  const base = { summary: { incomeMinor: '0', expenseMinor: '0' }, cashFlowTrend: [], liabilities: { debtTotalMinor: '1000', liabilitiesRatioBasisPoints: 5000, repaymentPressure: { monthDueMinor: '0' }, accounts: [] } }
  // 旧数据：有排行，但行上没有汇总字段（前端会兜底成 ¥0.00）。
  const stale = Object.assign({}, base, { liabilityIrrRanking: [{ accountId: 'a', accountName: '微粒贷', planCount: 9, plans: [] }] })
  let calls = 0
  await cache.read(key, policy, async () => { calls++; return stale })
  assert.equal(cache.peek(key), null, '缺汇总字段的旧排行不应命中 fresh')
  // 新数据：行上带汇总字段。
  const freshValue = Object.assign({}, base, { liabilityIrrRanking: [{ accountId: 'a', accountName: '微粒贷', planCount: 9, principalSumMinor: '1000000', interestSumMinor: '86220', plans: [] }] })
  await cache.read(key, policy, async () => { calls++; return freshValue })
  assert.equal(calls, 2, '旧排行未命中，触发重拉')
  assert.ok(cache.peek(key), '新结构可命中')
  // 空排行不受影响（无行可缺）。
  const emptyCache = createReadCache()
  const empty = Object.assign({}, base, { liabilityIrrRanking: [] })
  await emptyCache.read(key, policy, async () => empty)
  assert.ok(emptyCache.peek(key), '空排行视为结构完整')
})
