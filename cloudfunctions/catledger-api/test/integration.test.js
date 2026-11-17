const assert = require('node:assert/strict')
const path = require('node:path')
const { after, before, beforeEach, test } = require('node:test')

const mysql = require('mysql2/promise')

const { readFileSync } = require('node:fs')
const { runMigrations, splitSqlStatements } = require('../../../migrations/runner')
const { createAccountService } = require('../src/account-service')
const { createCatalogService } = require('../src/catalog-service')
const { createCategoryService } = require('../src/category-service')
const { createProfileService } = require('../src/profile-service')
const { DEFAULT_CATEGORIES } = require('../src/default-categories')
const { hashWechatSubject } = require('../src/handler')
const { createTransactionService } = require('../src/transaction-service')
const { createUserRepository } = require('../src/user-repository')

const requiredEnvironment = [
  'CATLEDGER_TEST_DB_HOST',
  'CATLEDGER_TEST_DB_USER',
  'CATLEDGER_TEST_DB_PASSWORD',
  'CATLEDGER_TEST_DB_NAME'
]
const hasDatabase = requiredEnvironment.every((key) => process.env[key])

let pool
let repository
let accountService
let categoryService
let profileService
let transactionService

before(async () => {
  if (!hasDatabase) {
    return
  }

  pool = mysql.createPool({
    host: process.env.CATLEDGER_TEST_DB_HOST,
    port: Number(process.env.CATLEDGER_TEST_DB_PORT || 3306),
    user: process.env.CATLEDGER_TEST_DB_USER,
    password: process.env.CATLEDGER_TEST_DB_PASSWORD,
    database: process.env.CATLEDGER_TEST_DB_NAME,
    charset: 'utf8mb4',
    dateStrings: true,
    supportBigNumbers: true,
    bigNumberStrings: true,
    connectionLimit: 10
  })
  repository = createUserRepository({ getPool: () => pool })
  accountService = createAccountService({ getPool: () => pool })
  categoryService = createCategoryService({ getPool: () => pool })
  profileService = createProfileService({ getPool: () => pool })
  transactionService = createTransactionService({ getPool: () => pool })
  await runMigrations({
    pool,
    migrationsDirectory: path.resolve(__dirname, '../../../migrations')
  })
})

beforeEach(async () => {
  if (pool) {
    await pool.execute('DELETE FROM catledger_review_issue_members')
    await pool.execute('DELETE FROM catledger_review_issues')
    await pool.execute('DELETE FROM catledger_economic_event_transactions')
    await pool.execute('DELETE FROM catledger_economic_event_relations')
    await pool.execute('DELETE FROM catledger_finance_update_postings')
    await pool.execute('DELETE FROM catledger_finance_update_account_mapping_drafts')
    await pool.execute('DELETE FROM catledger_finance_update_account_drafts')
    await pool.execute('DELETE FROM catledger_finance_actions')
    await pool.execute('DELETE FROM catledger_event_evidence')
    await pool.execute('DELETE FROM catledger_import_category_mappings')
    await pool.execute('DELETE FROM catledger_import_account_mappings')
    await pool.execute('DELETE FROM catledger_economic_events')
    await pool.execute('DELETE FROM catledger_finance_update_sources')
    await pool.execute('DELETE FROM catledger_finance_updates')
    await pool.execute('DELETE FROM catledger_import_rows')
    await pool.execute('DELETE FROM catledger_source_identities')
    await pool.execute('DELETE FROM catledger_import_batches')
    await pool.execute('DELETE FROM catledger_import_source_profiles')
    await pool.execute('DELETE FROM catledger_import_files')
    await pool.execute('DELETE FROM catledger_mutation_receipts')
    await pool.execute("DELETE FROM catledger_transactions WHERE type = 'refund'")
    await pool.execute('DELETE FROM catledger_transactions')
    await pool.execute('DELETE FROM catledger_accounts')
    await pool.execute('DELETE FROM catledger_categories WHERE parent_id IS NOT NULL')
    await pool.execute('DELETE FROM catledger_users')
  }
})

after(async () => {
  if (pool) {
    await pool.end()
  }
})

test('0027历史余额关系可重入，空旧记录保持为空且不生成账目', { skip: !hasDatabase }, async () => {
  const connection=await pool.getConnection()
  try {
    const sql=readFileSync(path.resolve(__dirname,'../../../migrations/0027_installment_history_balance.sql'),'utf8')
    for(let i=0;i<2;i++)for(const statement of splitSqlStatements(sql))await connection.query(statement)
    const [columns]=await connection.query("SELECT IS_NULLABLE AS nullable FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='catledger_loan_charges' AND COLUMN_NAME='balance_adjustment_id'")
    assert.equal(columns.length,1);assert.equal(columns[0].nullable,'YES')
    const [[transactions]]=await connection.query('SELECT COUNT(*) AS n FROM catledger_transactions');assert.equal(Number(transactions.n),0)
  }finally{connection.release()}
})

test('语义迁移在 DDL 已执行但记账中断时可重入，历史行字段保持可空', { skip: !hasDatabase }, async () => {
  const connection = await pool.getConnection()
  try {
    const sql = readFileSync(path.resolve(__dirname, '../../../migrations/0009_bill_semantic_analysis.sql'), 'utf8')
    for (const statement of splitSqlStatements(sql)) await connection.query(statement)
    const [columns] = await connection.execute(
      `SELECT COLUMN_NAME AS name, IS_NULLABLE AS nullable, DATA_TYPE AS type
         FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND
         ((TABLE_NAME = 'catledger_import_batches' AND COLUMN_NAME = 'analysis_json') OR
          (TABLE_NAME = 'catledger_import_rows' AND COLUMN_NAME IN ('semantic_json', 'observations_json')))`)
    assert.equal(columns.length, 3)
    assert.ok(columns.every((column) => column.nullable === 'YES' && column.type === 'json'))
  } finally {
    connection.release()
  }
})

test('维护审计迁移重复执行保持历史记录可空', { skip: !hasDatabase }, async () => {
  const connection = await pool.getConnection()
  try {
    const sql = readFileSync(path.resolve(__dirname, '../../../migrations/0010_import_maintenance_audit.sql'), 'utf8')
    for (const statement of splitSqlStatements(sql)) await connection.query(statement)
    const [columns] = await connection.execute(`SELECT IS_NULLABLE AS nullable FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND ((TABLE_NAME = 'catledger_finance_updates' AND COLUMN_NAME = 'side_effects_json')
      OR (TABLE_NAME = 'catledger_economic_event_transactions' AND COLUMN_NAME = 'superseded_at')
      OR (TABLE_NAME = 'catledger_finance_update_account_drafts' AND COLUMN_NAME = 'superseded_at')
      OR (TABLE_NAME = 'catledger_import_category_mappings' AND COLUMN_NAME = 'disabled_at'))`)
    assert.equal(columns.length, 4)
    assert.ok(columns.every((row) => row.nullable === 'YES'))
  } finally { connection.release() }
})

test('migration is repeatable and checksum-protected', { skip: !hasDatabase }, async () => {
  const migrationsDirectory = path.resolve(__dirname, '../../../migrations')
  const applied = await runMigrations({ pool, migrationsDirectory })
  const [rows] = await pool.execute(
    'SELECT version, checksum FROM catledger_schema_migrations ORDER BY version'
  )

  assert.deepEqual(applied, [])
  assert.equal(rows.length, 47)
  assert.equal(rows[25].version, '0026_loan_charge_lifecycle.sql')
  assert.equal(rows[26].version, '0027_installment_history_balance.sql')
  assert.equal(rows[27].version, '0028_installment_confirmation_facts.sql')
  assert.equal(rows[28].version, '0029_loan_group_deletion.sql')
  assert.equal(rows[29].version, '0030_user_initialization_version.sql')
  assert.equal(rows[30].version, '0031_bank_channel_decisions.sql')
  assert.equal(rows[31].version, '0032_category_meal_name.sql')
  assert.equal(rows[32].version, '0033_import_file_display_name.sql')
  assert.equal(rows[33].version, '0034_local_import_review.sql')
  assert.equal(rows[34].version, '0035_import_cleanup_retry.sql')
  assert.equal(rows[35].version, '0036_transaction_shape_constraints.sql')
  assert.equal(rows[36].version, '0037_installment_source_plan_label.sql')
  assert.equal(rows[37].version, '0038_scoped_account_bindings.sql')
  assert.equal(rows[38].version, '0039_liability_statement_debt.sql')
  assert.equal(rows[39].version, '0040_relax_loan_baseline_date.sql')
  assert.equal(rows[40].version, '0041_loan_principal_rounding.sql')
  assert.equal(rows[41].version, '0042_account_sort_order.sql')
  assert.equal(rows[42].version, '0043_account_open_date.sql')
  assert.equal(rows[43].version, '0044_account_open_date_granularity.sql')
  assert.equal(rows[44].version, '0045_account_snapshot_fields.sql')
  assert.equal(rows[45].version, '0046_liability_type_split.sql')
  assert.equal(rows[46].version, '0047_asset_snapshot_backfill.sql')
  const connection = await pool.getConnection()
  try {
    const statements = splitSqlStatements(require('node:fs').readFileSync(path.join(migrationsDirectory, rows[28].version), 'utf8'))
    for (let repeat = 0; repeat < 2; repeat++) for (const statement of statements) await connection.query(statement)
    const [columns] = await connection.query(`SELECT TABLE_NAME AS tableName,COLUMN_NAME AS name,IS_NULLABLE AS nullable
      FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND
      ((TABLE_NAME='catledger_transactions' AND COLUMN_NAME='creation_provenance_json') OR
       (TABLE_NAME='catledger_loans' AND COLUMN_NAME IN ('deleted_at','deletion_snapshot_json')) OR
       (TABLE_NAME='catledger_loan_charges' AND COLUMN_NAME='plan_removed_at'))`)
    assert.equal(columns.length, 4)
    assert.ok(columns.every(column => column.nullable === 'YES'))
  } finally { connection.release() }
  assert.equal(rows[0].version, '0001_identity_and_categories.sql')
  assert.equal(rows[1].version, '0002_accounts_and_transactions.sql')
  assert.equal(rows[2].version, '0003_category_management_and_refunds.sql')
  assert.equal(rows[3].version, '0004_single_file_import.sql')
  assert.equal(rows[4].version, '0005_import_payment_rules.sql')
  assert.equal(rows[5].version, '0006_unified_finance_updates.sql')
  assert.equal(rows[6].version, '0007_finance_update_write_barrier.sql')
  assert.equal(rows[7].version, '0008_finance_update_payment_rules.sql')
  assert.equal(rows[8].version, '0009_bill_semantic_analysis.sql')
  assert.equal(rows[9].version, '0010_import_maintenance_audit.sql')
  assert.equal(rows[10].version, '0011_short_user_ids.sql')
  assert.equal(rows[17].version, '0018_loan_schedule_params.sql')
  assert.equal(rows[18].version, '0019_user_nickname.sql')
  assert.match(rows[0].checksum, /^[a-f0-9]{64}$/)
  assert.match(rows[1].checksum, /^[a-f0-9]{64}$/)
  assert.match(rows[2].checksum, /^[a-f0-9]{64}$/)
  assert.match(rows[3].checksum, /^[a-f0-9]{64}$/)
  assert.match(rows[4].checksum, /^[a-f0-9]{64}$/)
  assert.match(rows[5].checksum, /^[a-f0-9]{64}$/)
  assert.match(rows[6].checksum, /^[a-f0-9]{64}$/)
  assert.match(rows[7].checksum, /^[a-f0-9]{64}$/)
})

test('账号昵称迁移在字段已存在时可重跑且保留昵称', { skip: !hasDatabase }, async () => {
  const identity = { provider: 'wechat-mini', subjectHash: hashWechatSubject('profile-migration-repeat') }
  const user = await repository.bootstrap(identity)
  await profileService.update({ ...identity, data: {
    requestId: '00000000-0000-4000-8000-000000000194', nickname: '保留昵称', previousNickname: ''
  } })
  const connection = await pool.getConnection()
  try {
    const sql = readFileSync(path.resolve(__dirname, '../../../migrations/0019_user_nickname.sql'), 'utf8')
    for (const statement of splitSqlStatements(sql)) await connection.query(statement)
    const [[row]] = await connection.execute('SELECT nickname FROM catledger_users WHERE uid=?', [user.uid])
    assert.equal(row.nickname, '保留昵称')
  } finally { connection.release() }
})

test('payment tool rule schema supports account mapping, permanent ignore and soft disable', { skip: !hasDatabase }, async () => {
  const [columns] = await pool.execute(
    `SELECT column_name AS columnName, is_nullable AS isNullable,
            column_default AS columnDefault
       FROM information_schema.columns
      WHERE table_schema = DATABASE()
        AND table_name = 'catledger_import_account_mappings'
        AND column_name IN ('account_id', 'mapping_action', 'disabled_at')
      ORDER BY column_name`
  )
  assert.deepEqual(columns.map((row) => ({
    columnName: row.columnName,
    isNullable: row.isNullable,
    columnDefault: row.columnDefault
  })), [
    { columnName: 'account_id', isNullable: 'YES', columnDefault: null },
    { columnName: 'disabled_at', isNullable: 'YES', columnDefault: null },
    { columnName: 'mapping_action', isNullable: 'NO', columnDefault: 'account' }
  ])
  const [[constraint]] = await pool.execute(
    `SELECT COUNT(*) AS count
       FROM information_schema.table_constraints
      WHERE constraint_schema = DATABASE()
        AND table_name = 'catledger_import_account_mappings'
        AND constraint_name = 'chk_catledger_import_account_mapping_action'
        AND constraint_type = 'CHECK'`
  )
  assert.equal(Number(constraint.count), 1)
})

test('ledger schema keeps account, transaction and idempotency keys inside uid scope', { skip: !hasDatabase }, async () => {
  const [tables] = await pool.execute(
    `SELECT table_name AS tableName
       FROM information_schema.tables
      WHERE table_schema = DATABASE()
        AND table_name IN ('catledger_accounts', 'catledger_transactions', 'catledger_mutation_receipts')
      ORDER BY table_name`
  )
  assert.deepEqual(tables.map((row) => row.tableName), [
    'catledger_accounts',
    'catledger_mutation_receipts',
    'catledger_transactions'
  ])

  const [indexes] = await pool.execute(
    `SELECT table_name AS tableName, index_name AS indexName, column_name AS columnName, seq_in_index AS position
       FROM information_schema.statistics
      WHERE table_schema = DATABASE()
        AND index_name IN ('uk_catledger_category_scope', 'uk_catledger_account_active_name', 'PRIMARY')
        AND table_name IN ('catledger_categories', 'catledger_accounts', 'catledger_transactions', 'catledger_mutation_receipts')
      ORDER BY table_name, index_name, seq_in_index`
  )
  const scopedIndexes = new Map()
  for (const row of indexes) {
    const key = `${row.tableName}:${row.indexName}`
    scopedIndexes.set(key, [...(scopedIndexes.get(key) || []), row.columnName])
  }
  assert.deepEqual(scopedIndexes.get('catledger_categories:uk_catledger_category_scope'), ['uid', 'category_id'])
  assert.deepEqual(scopedIndexes.get('catledger_accounts:PRIMARY'), ['uid', 'account_id'])
  assert.deepEqual(scopedIndexes.get('catledger_accounts:uk_catledger_account_active_name'), ['uid', 'active_name_key'])
  assert.deepEqual(scopedIndexes.get('catledger_transactions:PRIMARY'), ['uid', 'transaction_id'])
  assert.deepEqual(scopedIndexes.get('catledger_mutation_receipts:PRIMARY'), ['uid', 'idempotency_key_digest'])
})

test('same identity bootstraps once and remains idempotent', { skip: !hasDatabase }, async () => {
  const subjectHash = hashWechatSubject('integration-user-one')
  const first = await repository.bootstrap({ provider: 'wechat-mini', subjectHash })
  const second = await repository.bootstrap({ provider: 'wechat-mini', subjectHash })

  assert.equal(first.isNewUser, true)
  assert.equal(second.isNewUser, false)
  assert.match(first.uid, /^[1-9][0-9]{9}$/)
  assert.equal(first.uid, second.uid)
  const [[storedIdentity]] = await pool.execute(
    'SELECT uid FROM catledger_user_identities WHERE provider = ? AND subject_hash = ?',
    ['wechat-mini', subjectHash]
  )
  assert.equal(first.uid, storedIdentity.uid)
  assert.equal(first.categories.length, DEFAULT_CATEGORIES.length)
  assert.equal(second.categories.length, DEFAULT_CATEGORIES.length)

  const [[counts]] = await pool.query(`
    SELECT
      (SELECT COUNT(*) FROM catledger_users) AS users,
      (SELECT COUNT(*) FROM catledger_user_identities) AS identities,
      (SELECT COUNT(*) FROM catledger_categories) AS categories
  `)
  assert.deepEqual(
    { users: Number(counts.users), identities: Number(counts.identities), categories: Number(counts.categories) },
    { users: 1, identities: 1, categories: DEFAULT_CATEGORIES.length }
  )
})

test('昵称首次保存后重登沿用，跨用户隔离并拒绝过期修改', { skip: !hasDatabase }, async () => {
  const firstIdentity = { provider: 'wechat-mini', subjectHash: hashWechatSubject('profile-owner') }
  const otherIdentity = { provider: 'wechat-mini', subjectHash: hashWechatSubject('profile-other') }
  const first = await repository.bootstrap(firstIdentity)
  await repository.bootstrap(otherIdentity)
  assert.equal(first.nickname, '')
  const requestId = '00000000-0000-4000-8000-000000000191'
  const data = { requestId, nickname: '  老用户昵称  ', previousNickname: '' }
  assert.deepEqual(await profileService.update({ ...firstIdentity, data }), { nickname: '老用户昵称' })
  assert.deepEqual(await profileService.update({ ...firstIdentity, data }), { nickname: '老用户昵称' })
  assert.equal((await repository.bootstrap(firstIdentity)).nickname, '老用户昵称')
  assert.deepEqual(await profileService.get({ ...otherIdentity, data: {} }), { nickname: '' })
  await assert.rejects(profileService.update({ ...firstIdentity, data: {
    requestId: '00000000-0000-4000-8000-000000000192', nickname: '过期修改', previousNickname: ''
  } }), error => error.publicCode === 'CONFLICT')
  assert.equal((await profileService.get({ ...firstIdentity, data: {} })).nickname, '老用户昵称')
  await assert.rejects(profileService.update({ ...firstIdentity, data: {
    requestId: '00000000-0000-4000-8000-000000000193', nickname: '  ', previousNickname: '老用户昵称'
  } }), error => error.publicCode === 'VALIDATION_ERROR')
})

test('concurrent bootstrap is resolved by the identity unique constraint', { skip: !hasDatabase }, async () => {
  const subjectHash = hashWechatSubject('integration-concurrent-user')
  const results = await Promise.all(
    Array.from({ length: 8 }, () => repository.bootstrap({ provider: 'wechat-mini', subjectHash }))
  )

  assert.equal(results.filter((result) => result.isNewUser).length, 1)
  assert.equal(new Set(results.map((result) => result.uid)).size, 1)
  assert.ok(results.every((result) => result.uid))
  const [[counts]] = await pool.query(`
    SELECT
      (SELECT COUNT(*) FROM catledger_users) AS users,
      (SELECT COUNT(*) FROM catledger_user_identities) AS identities,
      (SELECT COUNT(*) FROM catledger_categories) AS categories
  `)
  assert.equal(Number(counts.users), 1)
  assert.equal(Number(counts.identities), 1)
  assert.equal(Number(counts.categories), DEFAULT_CATEGORIES.length)
})

test('different identities stay isolated and raw OpenID is never stored', { skip: !hasDatabase }, async () => {
  const subjects = ['raw-openid-alpha', 'raw-openid-beta']
  const results = await Promise.all(subjects.map((openid) => repository.bootstrap({
    provider: 'wechat-mini',
    subjectHash: hashWechatSubject(openid)
  })))

  const [identities] = await pool.query(
    'SELECT uid, subject_hash AS subjectHash FROM catledger_user_identities ORDER BY subject_hash'
  )
  const [[counts]] = await pool.query(`
    SELECT
      (SELECT COUNT(*) FROM catledger_users) AS users,
      (SELECT COUNT(*) FROM catledger_categories) AS categories
  `)

  assert.equal(identities.length, 2)
  assert.notEqual(results[0].uid, results[1].uid)
  results.forEach((result, index) => {
    assert.equal(result.uid, identities.find((identity) => identity.subjectHash === hashWechatSubject(subjects[index])).uid)
  })
  assert.notEqual(identities[0].uid, identities[1].uid)
  assert.equal(Number(counts.users), 2)
  assert.equal(Number(counts.categories), DEFAULT_CATEGORIES.length * 2)
  assert.equal(identities.some((identity) => subjects.includes(identity.subjectHash)), false)
})

test('failed default-category creation rolls back user and identity', { skip: !hasDatabase }, async () => {
  const invalidRepository = createUserRepository({
    getPool: () => pool,
    defaultCategories: [
      ...DEFAULT_CATEGORIES,
      { kind: 'expense', systemKey: 'invalid', name: null, sortOrder: 999 }
    ]
  })

  await assert.rejects(invalidRepository.bootstrap({
    provider: 'wechat-mini',
    subjectHash: hashWechatSubject('integration-rollback-user')
  }))

  const [[counts]] = await pool.query(`
    SELECT
      (SELECT COUNT(*) FROM catledger_users) AS users,
      (SELECT COUNT(*) FROM catledger_user_identities) AS identities,
      (SELECT COUNT(*) FROM catledger_categories) AS categories
  `)
  assert.equal(Number(counts.users), 0)
  assert.equal(Number(counts.identities), 0)
  assert.equal(Number(counts.categories), 0)
})

test('account creation is atomic, idempotent and writes asset opening balances as snapshots', { skip: !hasDatabase }, async () => {
  const subjectHash = hashWechatSubject('integration-account-user')
  await repository.bootstrap({ provider: 'wechat-mini', subjectHash })
  const request = {
    provider: 'wechat-mini',
    subjectHash,
    data: {
      requestId: '0fca5d4b-bbf7-495c-8141-a26fbdb705a2',
      type: 'bank',
      name: '日常银行卡',
      currency: 'CNY',
      openingDisplayBalanceMinor: '12345',
      occurredLocalAt: '2026-08-29T12:00:00',
      timezoneOffsetMinutes: -480
    }
  }

  const first = await accountService.create(request)
  const replay = await accountService.create(request)
  assert.deepEqual(replay, first)
  assert.equal(first.bookBalanceMinor, '0', '期初余额直接写快照，不再生成期初调整流水')
  assert.equal(first.snapshotBalanceMinor, '12345')
  assert.equal(first.displayBalanceMinor, '12345')
  assert.equal(first.snapshotSource, 'user')

  const credit = await accountService.create({
    ...request,
    data: {
      ...request.data,
      requestId: 'f87b2f5e-800b-4b57-a687-ece46f552599',
      type: 'credit',
      name: '信用卡',
      openingDisplayBalanceMinor: '5000'
    }
  })
  assert.equal(credit.bookBalanceMinor, '0')
  assert.equal(credit.statementDueMinor, '5000')
  assert.equal(credit.debtMinor, '5000')
  assert.equal(credit.debtDirection, 'debt')

  const result = await accountService.list({ provider: 'wechat-mini', subjectHash })
  assert.equal(result.accounts.length, 2)
  const [[counts]] = await pool.execute(
    `SELECT
       (SELECT COUNT(*) FROM catledger_accounts) AS accounts,
       (SELECT COUNT(*) FROM catledger_transactions WHERE type = 'balance_adjustment') AS adjustments,
       (SELECT COUNT(*) FROM catledger_mutation_receipts) AS receipts`
  )
  assert.deepEqual(
    {
      accounts: Number(counts.accounts),
      adjustments: Number(counts.adjustments),
      receipts: Number(counts.receipts)
    },
    { accounts: 2, adjustments: 0, receipts: 2 }
  )
})

test('account batch creation is atomic, zero-balance and idempotent', { skip: !hasDatabase }, async () => {
  const subjectHash = hashWechatSubject('integration-account-batch-user')
  await repository.bootstrap({ provider: 'wechat-mini', subjectHash })
  const request = {
    provider: 'wechat-mini',
    subjectHash,
    data: {
      requestId: '5fbd3e89-7e4f-4504-9659-b8fe0bb7af94',
      accounts: [
        { type: 'bank', name: '工资卡', currency: 'CNY' },
        { type: 'wallet', name: '支付宝余额', currency: 'CNY' },
        { type: 'credit', name: '信用卡', currency: 'CNY' }
      ]
    }
  }

  const first = await accountService.createBatch(request)
  const replay = await accountService.createBatch(request)
  assert.deepEqual(replay, first)
  assert.deepEqual(first.accounts.map((account) => account.bookBalanceMinor), ['0', '0', '0'])

  const [[counts]] = await pool.execute(
    `SELECT
       (SELECT COUNT(*) FROM catledger_accounts) AS accounts,
       (SELECT COUNT(*) FROM catledger_transactions) AS transactions,
       (SELECT COUNT(*) FROM catledger_mutation_receipts) AS receipts`
  )
  assert.deepEqual({
    accounts: Number(counts.accounts),
    transactions: Number(counts.transactions),
    receipts: Number(counts.receipts)
  }, { accounts: 3, transactions: 0, receipts: 1 })
})

test('invalid account batch rolls back every account and its receipt', { skip: !hasDatabase }, async () => {
  const subjectHash = hashWechatSubject('integration-account-batch-rollback')
  await repository.bootstrap({ provider: 'wechat-mini', subjectHash })

  await assert.rejects(accountService.createBatch({
    provider: 'wechat-mini',
    subjectHash,
    data: {
      requestId: 'f7550e7d-0b7d-460c-ad2d-606fb15c6666',
      accounts: [
        { type: 'bank', name: '同名账户', currency: 'CNY' },
        { type: 'wallet', name: ' 同名账户 ', currency: 'CNY' }
      ]
    }
  }), { publicCode: 'CONFLICT' })

  const [[counts]] = await pool.execute(
    `SELECT
       (SELECT COUNT(*) FROM catledger_accounts) AS accounts,
       (SELECT COUNT(*) FROM catledger_mutation_receipts) AS receipts`
  )
  assert.deepEqual({
    accounts: Number(counts.accounts),
    receipts: Number(counts.receipts)
  }, { accounts: 0, receipts: 0 })
})

test('account names and idempotency conflicts are isolated per user', { skip: !hasDatabase }, async () => {
  const firstSubject = hashWechatSubject('integration-account-isolation-one')
  const secondSubject = hashWechatSubject('integration-account-isolation-two')
  await repository.bootstrap({ provider: 'wechat-mini', subjectHash: firstSubject })
  await repository.bootstrap({ provider: 'wechat-mini', subjectHash: secondSubject })
  const data = {
    requestId: '031a7347-a10b-49dc-81cc-ad7c82220c5a',
    type: 'cash',
    name: '现金',
    openingDisplayBalanceMinor: '0',
    occurredLocalAt: '2026-08-29T12:00:00',
    timezoneOffsetMinutes: -480
  }

  await accountService.create({ provider: 'wechat-mini', subjectHash: firstSubject, data })
  await assert.rejects(
    accountService.create({
      provider: 'wechat-mini',
      subjectHash: firstSubject,
      data: { ...data, name: '备用现金' }
    }),
    { publicCode: 'IDEMPOTENCY_CONFLICT' }
  )
  await assert.rejects(
    accountService.create({
      provider: 'wechat-mini',
      subjectHash: firstSubject,
      data: { ...data, requestId: '2e41cc9c-c244-47cb-8d8c-664f2fdc4f84' }
    }),
    { publicCode: 'CONFLICT' }
  )
  const second = await accountService.create({
    provider: 'wechat-mini',
    subjectHash: secondSubject,
    data
  })
  assert.equal(second.name, '现金')
})

test('invalid opening balance time rolls back account and idempotency receipt', { skip: !hasDatabase }, async () => {
  const subjectHash = hashWechatSubject('integration-account-rollback')
  await repository.bootstrap({ provider: 'wechat-mini', subjectHash })
  const requestId = '7ea66a94-ce16-41c4-bf28-b82eaaf048cb'

  await assert.rejects(accountService.create({
    provider: 'wechat-mini',
    subjectHash,
    data: {
      requestId,
      type: 'bank',
      name: '工资卡',
      openingDisplayBalanceMinor: '1',
      occurredLocalAt: '2026-02-30T12:00:00',
      timezoneOffsetMinutes: -480
    }
  }), { publicCode: 'VALIDATION_ERROR' })

  const [[counts]] = await pool.execute(
    `SELECT
       (SELECT COUNT(*) FROM catledger_accounts) AS accounts,
       (SELECT COUNT(*) FROM catledger_transactions) AS transactions,
       (SELECT COUNT(*) FROM catledger_mutation_receipts) AS receipts`
  )
  assert.deepEqual(
    {
      accounts: Number(counts.accounts),
      transactions: Number(counts.transactions),
      receipts: Number(counts.receipts)
    },
    { accounts: 0, transactions: 0, receipts: 0 }
  )
})

test('account rename, snapshot correction and archive preserve formal history', { skip: !hasDatabase }, async () => {
  const subjectHash = hashWechatSubject('integration-account-lifecycle')
  await repository.bootstrap({ provider: 'wechat-mini', subjectHash })
  const created = await accountService.create({
    provider: 'wechat-mini',
    subjectHash,
    data: {
      requestId: '8f205d08-df7e-4aaa-9902-3526e0d7ff96',
      type: 'bank',
      name: '银行卡',
      openingDisplayBalanceMinor: '1000',
      occurredLocalAt: '2026-08-29T08:00:00',
      timezoneOffsetMinutes: -480
    }
  })
  const renamed = await accountService.update({
    provider: 'wechat-mini',
    subjectHash,
    data: {
      requestId: '2a3ce6d3-214e-4d02-8afd-e015012404db',
      accountId: created.accountId,
      version: created.version,
      name: '生活银行卡'
    }
  })
  assert.equal(renamed.version, 2)
  assert.equal(renamed.name, '生活银行卡')

  const corrected = await accountService.correctBalance({
    provider: 'wechat-mini',
    subjectHash,
    data: {
      requestId: 'f95f4c26-2c1a-4f30-8daa-11e74d31a474',
      accountId: created.accountId,
      displayBalanceMinor: '2500',
      occurredLocalAt: '2026-08-29T09:00:00',
      timezoneOffsetMinutes: -480
    }
  })
  assert.equal(corrected.bookBalanceMinor, '0')
  assert.equal(corrected.snapshotBalanceMinor, '2500')
  assert.equal(corrected.displayBalanceMinor, '2500')

  const archived = await accountService.archive({
    provider: 'wechat-mini',
    subjectHash,
    data: {
      requestId: '415d461f-c674-4536-87e5-28103ba1b15c',
      accountId: created.accountId,
      version: corrected.version
    }
  })
  assert.equal(archived.archived, true)
  const listed = await accountService.list({ provider: 'wechat-mini', subjectHash })
  assert.equal(listed.accounts[0].bookBalanceMinor, '0')
  assert.equal(listed.accounts[0].displayBalanceMinor, '2500')
  assert.equal(listed.accounts[0].archived, true)

  const [[adjustments]] = await pool.execute(
    `SELECT COUNT(*) AS count
       FROM catledger_transactions
      WHERE type = 'balance_adjustment' AND deleted_at IS NULL`
  )
  assert.equal(Number(adjustments.count), 0, '快照校正不写期初调整流水')
})

async function bootstrapLedgerUser(openid) {
  const subjectHash = hashWechatSubject(openid)
  const bootstrap = await repository.bootstrap({ provider: 'wechat-mini', subjectHash })
  return {
    subjectHash,
    expenseCategory: bootstrap.categories.find((category) => category.kind === 'expense'),
    incomeCategory: bootstrap.categories.find((category) => category.kind === 'income')
  }
}

async function createTestAccount(subjectHash, overrides = {}) {
  return accountService.create({
    provider: 'wechat-mini',
    subjectHash,
    data: {
      requestId: randomTestUuid(),
      type: 'bank',
      name: `测试账户-${Math.random().toString(16).slice(2, 10)}`,
      openingDisplayBalanceMinor: '0',
      occurredLocalAt: '2026-08-01T08:00:00',
      timezoneOffsetMinutes: -480,
      ...overrides
    }
  })
}

let uuidCounter = 1
function randomTestUuid() {
  const suffix = String(uuidCounter).padStart(12, '0')
  uuidCounter += 1
  return `10000000-0000-4000-8000-${suffix}`
}

test('停用账户历史手工账目可删除且保持隔离、版本、幂等与账户状态', { skip: !hasDatabase }, async () => {
  const foreign = await bootstrapLedgerUser('archived-delete-foreign')
  for (const type of ['expense', 'income', 'transfer', 'refund']) {
    const { subjectHash, expenseCategory, incomeCategory } = await bootstrapLedgerUser('archived-delete-' + type)
    const context = { provider: 'wechat-mini', subjectHash }
    const source = await createTestAccount(subjectHash)
    const destination = await createTestAccount(subjectHash)
    const fields = { type, amountMinor: '100', occurredLocalAt: '2026-09-01T12:00:00', timezoneOffsetMinutes: -480 }
    if (type === 'expense' || type === 'transfer') fields.sourceAccountId = source.accountId
    if (type !== 'expense') fields.destinationAccountId = destination.accountId
    if (type === 'expense') fields.categoryId = expenseCategory.id
    if (type === 'income') fields.categoryId = incomeCategory.id
    if (type === 'refund') {
      const original = await transactionService.create({ ...context, data: { ...fields, type: 'expense', amountMinor: '500',
        destinationAccountId: undefined, sourceAccountId: source.accountId, categoryId: expenseCategory.id,
        requestId: randomTestUuid() } })
      fields.originalTransactionId = original.transactionId
    }
    const created = await transactionService.create({ ...context, data: { ...fields, requestId: randomTestUuid() } })
    for (const account of [source, destination]) {
      await accountService.archive({ ...context, data: { requestId: randomTestUuid(), accountId: account.accountId, version: account.version } })
    }
    const before = await accountService.list(context)
    const deletion = { ...context, data: { requestId: randomTestUuid(), transactionId: created.transactionId, version: created.version } }
    await assert.rejects(transactionService.remove({ ...deletion, subjectHash: foreign.subjectHash }), { publicCode: 'NOT_FOUND' })
    await assert.rejects(transactionService.remove({ ...deletion, data: { ...deletion.data, version: created.version + 1 } }), { publicCode: 'CONFLICT' })
    await assert.rejects(transactionService.create({ ...context, data: { ...fields, requestId: randomTestUuid() } }), { publicCode: 'ACCOUNT_INACTIVE' })
    await assert.rejects(transactionService.update({ ...context, data: { ...fields, ...deletion.data, requestId: randomTestUuid() } }), { publicCode: 'ACCOUNT_INACTIVE' })
    const removed = await transactionService.remove(deletion)
    assert.equal(removed.deleted, true)
    assert.deepEqual(await transactionService.remove(deletion), removed)
    const after = await accountService.list(context)
    for (const account of after.accounts) {
      const old = before.accounts.find(row => row.accountId === account.accountId)
      const reversal = (fields.sourceAccountId === account.accountId ? 100n : 0n) - (fields.destinationAccountId === account.accountId ? 100n : 0n)
      assert.equal(account.bookBalanceMinor, String(BigInt(old.bookBalanceMinor) + reversal))
      assert.equal(account.archived, true)
      assert.equal(account.version, old.version)
    }
    const listed = await transactionService.list({ ...context, data: { month: '2026-09' } })
    assert.equal(listed.transactions.some(row => row.transactionId === created.transactionId), false)
    const [[stored]] = await pool.execute('SELECT deleted_at, version FROM catledger_transactions WHERE transaction_id = ?', [created.transactionId])
    assert.equal(stored, undefined)
  }
})

test('停用现金账户删除收入或转入不再被防透支拦截，删除结果与账本一致', { skip: !hasDatabase }, async () => {
  for (const type of ['income', 'transfer']) {
    const { subjectHash, expenseCategory, incomeCategory } = await bootstrapLedgerUser('archived-cash-delete-' + type)
    const context = { provider: 'wechat-mini', subjectHash }
    const cash = await createTestAccount(subjectHash, { type: 'cash' })
    const bank = await createTestAccount(subjectHash)
    const common = { occurredLocalAt: '2026-09-01T12:00:00', timezoneOffsetMinutes: -480 }
    const incoming = await transactionService.create({ ...context, data: { ...common, requestId: randomTestUuid(), type,
      amountMinor: '500', destinationAccountId: cash.accountId,
      ...(type === 'transfer' ? { sourceAccountId: bank.accountId } : { categoryId: incomeCategory.id }) } })
    const expense = await transactionService.create({ ...context, data: { ...common, requestId: randomTestUuid(), type: 'expense',
      amountMinor: '400', sourceAccountId: cash.accountId, categoryId: expenseCategory.id } })
    await accountService.archive({ ...context, data: { requestId: randomTestUuid(), accountId: cash.accountId, version: cash.version } })
    const deletion = { ...context, data: { requestId: randomTestUuid(), transactionId: incoming.transactionId, version: incoming.version } }
    const [[before]] = await pool.execute('SELECT COUNT(*) AS count FROM catledger_mutation_receipts')
    const removedExpense = await transactionService.remove({ ...context, data: { requestId: randomTestUuid(), transactionId: expense.transactionId, version: expense.version } })
    assert.equal(removedExpense.deleted, true)
    const removedIncoming = await transactionService.remove(deletion)
    assert.equal(removedIncoming.deleted, true)
    assert.deepEqual(await transactionService.remove(deletion), removedIncoming)
    const [[after]] = await pool.execute('SELECT COUNT(*) AS count FROM catledger_mutation_receipts')
    assert.equal(Number(after.count), Number(before.count) + 2)
    const listed = await accountService.list(context)
    assert.equal(listed.accounts.find(row => row.accountId === cash.accountId).bookBalanceMinor, '0')
  }
})

test('停用账户原支出仍受退款保护，删除退款后才能删除原支出', { skip: !hasDatabase }, async () => {
  const { subjectHash, expenseCategory } = await bootstrapLedgerUser('archived-refund-delete')
  const context = { provider: 'wechat-mini', subjectHash }
  const account = await createTestAccount(subjectHash)
  const common = { amountMinor: '100', occurredLocalAt: '2026-09-01T12:00:00', timezoneOffsetMinutes: -480 }
  const expense = await transactionService.create({ ...context, data: { ...common, requestId: randomTestUuid(), type: 'expense',
    sourceAccountId: account.accountId, categoryId: expenseCategory.id } })
  const refund = await transactionService.create({ ...context, data: { ...common, requestId: randomTestUuid(), type: 'refund',
    destinationAccountId: account.accountId, originalTransactionId: expense.transactionId } })
  await accountService.archive({ ...context, data: { requestId: randomTestUuid(), accountId: account.accountId, version: account.version } })
  const deletion = { ...context, data: { requestId: randomTestUuid(), transactionId: expense.transactionId, version: expense.version } }
  await assert.rejects(transactionService.remove(deletion), { publicCode: 'REFUNDED_TRANSACTION_LOCKED' })
  await transactionService.remove({ ...context, data: { requestId: randomTestUuid(), transactionId: refund.transactionId, version: refund.version } })
  await transactionService.remove(deletion)
  const listed = await accountService.list(context)
  assert.equal(listed.accounts[0].bookBalanceMinor, '0')
  assert.equal(listed.accounts[0].archived, true)
})

test('expense, income and one-row transfer update balances without double-counting cashflow', { skip: !hasDatabase }, async () => {
  const { subjectHash, expenseCategory, incomeCategory } = await bootstrapLedgerUser('integration-transactions')
  const bank = await createTestAccount(subjectHash, {
    name: '主银行卡',
    openingDisplayBalanceMinor: '10000',
    occurredLocalAt: '2026-08-01T08:00:00',
    timezoneOffsetMinutes: -480
  })
  const wallet = await createTestAccount(subjectHash, {
    type: 'wallet',
    name: '微信余额',
    openingDisplayBalanceMinor: '1000',
    occurredLocalAt: '2026-08-01T08:00:00',
    timezoneOffsetMinutes: -480
  })

  const expenseRequest = {
    provider: 'wechat-mini',
    subjectHash,
    data: {
      requestId: randomTestUuid(),
      type: 'expense',
      sourceAccountId: bank.accountId,
      categoryId: expenseCategory.id,
      amountMinor: '2500',
      occurredLocalAt: '2026-08-10T12:00:00',
      timezoneOffsetMinutes: -480,
      note: '午餐'
    }
  }
  const expense = await transactionService.create(expenseRequest)
  assert.deepEqual(await transactionService.create(expenseRequest), expense)

  await transactionService.create({
    provider: 'wechat-mini',
    subjectHash,
    data: {
      requestId: randomTestUuid(),
      type: 'income',
      destinationAccountId: bank.accountId,
      categoryId: incomeCategory.id,
      amountMinor: '5000',
      occurredLocalAt: '2026-08-11T09:00:00',
      timezoneOffsetMinutes: -480
    }
  })
  await transactionService.create({
    provider: 'wechat-mini',
    subjectHash,
    data: {
      requestId: randomTestUuid(),
      type: 'transfer',
      sourceAccountId: bank.accountId,
      destinationAccountId: wallet.accountId,
      amountMinor: '2000',
      occurredLocalAt: '2026-08-12T10:00:00',
      timezoneOffsetMinutes: -480
    }
  })

  const accounts = await accountService.list({ provider: 'wechat-mini', subjectHash })
  const balances = Object.fromEntries(accounts.accounts.map((account) => [account.name, account.bookBalanceMinor]))
  assert.deepEqual(balances, { 主银行卡: '500', 微信余额: '2000' }, '资产期初不再进入 bookBalance，流水只累计明细净变动')
  const displays = Object.fromEntries(accounts.accounts.map((account) => [account.name, account.displayBalanceMinor]))
  assert.deepEqual(displays, { 主银行卡: '10000', 微信余额: '1000' }, '资产显示余额保持创建时快照')

  const page = await transactionService.list({
    provider: 'wechat-mini',
    subjectHash,
    data: { month: '2026-08' }
  })
  assert.deepEqual(page.summary, {
    incomeMinor: '5000',
    expenseMinor: '2500',
    netIncomeMinor: '2500'
  })
  assert.equal(page.transactions.filter((transaction) => transaction.type === 'transfer').length, 1)
  assert.equal(page.transactions.length, 3, '快照期初不再生成 balance_adjustment 交易')

  const [[transferCount]] = await pool.execute(
    `SELECT COUNT(*) AS count FROM catledger_transactions WHERE type = 'transfer'`
  )
  assert.equal(Number(transferCount.count), 1)
})

test('现金账户允许负余额：新增支出、删除收入与并发支出不再被防透支拦截', { skip: !hasDatabase }, async () => {
  const { subjectHash, expenseCategory, incomeCategory } = await bootstrapLedgerUser('integration-cash-balance-guard')
  const cash = await createTestAccount(subjectHash, {
    type: 'cash',
    name: '现金余额约束',
    openingDisplayBalanceMinor: '1000',
    occurredLocalAt: '2026-08-01T08:00:00',
    timezoneOffsetMinutes: -480
  })

  await transactionService.create({
    provider: 'wechat-mini',
    subjectHash,
    data: {
      requestId: randomTestUuid(),
      type: 'expense',
      sourceAccountId: cash.accountId,
      categoryId: expenseCategory.id,
      amountMinor: '1001',
      occurredLocalAt: '2026-08-20T12:00:00',
      timezoneOffsetMinutes: -480
    }
  })

  const income = await transactionService.create({
    provider: 'wechat-mini',
    subjectHash,
    data: {
      requestId: randomTestUuid(),
      type: 'income',
      destinationAccountId: cash.accountId,
      categoryId: incomeCategory.id,
      amountMinor: '500',
      occurredLocalAt: '2026-08-21T12:00:00',
      timezoneOffsetMinutes: -480
    }
  })
  await transactionService.create({
    provider: 'wechat-mini',
    subjectHash,
    data: {
      requestId: randomTestUuid(),
      type: 'expense',
      sourceAccountId: cash.accountId,
      categoryId: expenseCategory.id,
      amountMinor: '1200',
      occurredLocalAt: '2026-08-22T12:00:00',
      timezoneOffsetMinutes: -480
    }
  })
  const removed = await transactionService.remove({
    provider: 'wechat-mini',
    subjectHash,
    data: {
      requestId: randomTestUuid(),
      transactionId: income.transactionId,
      version: income.version
    }
  })
  assert.equal(removed.deleted, true)

  const concurrent = await Promise.allSettled([1, 2].map(() => transactionService.create({
    provider: 'wechat-mini', subjectHash, data: { requestId: randomTestUuid(), type: 'expense', sourceAccountId: cash.accountId,
      categoryId: expenseCategory.id, amountMinor: '200', occurredLocalAt: '2026-08-23T12:00:00', timezoneOffsetMinutes: -480 }
  })))
  assert.equal(concurrent.filter((result) => result.status === 'fulfilled').length, 2)

  const listed = await accountService.list({ provider: 'wechat-mini', subjectHash })
  const current = listed.accounts.find((account) => account.accountId === cash.accountId)
  assert.equal(current.bookBalanceMinor, '-2601')
  assert.equal(current.displayBalanceMinor, '1000', '资产显示余额取快照，不随流水变化')
})

test('manual transaction update and permanent delete recalculate balances and statistics', { skip: !hasDatabase }, async () => {
  const { subjectHash, expenseCategory } = await bootstrapLedgerUser('integration-transaction-edit')
  const first = await createTestAccount(subjectHash, { name: '账户甲' })
  const second = await createTestAccount(subjectHash, { type: 'wallet', name: '账户乙' })
  const created = await transactionService.create({
    provider: 'wechat-mini',
    subjectHash,
    data: {
      requestId: randomTestUuid(),
      type: 'expense',
      sourceAccountId: first.accountId,
      categoryId: expenseCategory.id,
      amountMinor: '100',
      occurredLocalAt: '2026-08-15T10:00:00',
      timezoneOffsetMinutes: -480
    }
  })
  const updated = await transactionService.update({
    provider: 'wechat-mini',
    subjectHash,
    data: {
      requestId: randomTestUuid(),
      transactionId: created.transactionId,
      version: created.version,
      type: 'transfer',
      sourceAccountId: first.accountId,
      destinationAccountId: second.accountId,
      amountMinor: '350',
      occurredLocalAt: '2026-08-16T10:00:00',
      timezoneOffsetMinutes: -480
    }
  })
  assert.equal(updated.type, 'transfer')
  assert.equal(updated.version, 2)

  await assert.rejects(transactionService.update({
    provider: 'wechat-mini',
    subjectHash,
    data: {
      requestId: randomTestUuid(),
      transactionId: created.transactionId,
      version: 1,
      type: 'transfer',
      sourceAccountId: first.accountId,
      destinationAccountId: second.accountId,
      amountMinor: '400',
      occurredLocalAt: '2026-08-16T10:00:00',
      timezoneOffsetMinutes: -480
    }
  }), { publicCode: 'CONFLICT' })

  const removed = await transactionService.remove({
    provider: 'wechat-mini',
    subjectHash,
    data: {
      requestId: randomTestUuid(),
      transactionId: created.transactionId,
      version: updated.version
    }
  })
  assert.equal(removed.deleted, true)

  const page = await transactionService.list({
    provider: 'wechat-mini',
    subjectHash,
    data: { month: '2026-08' }
  })
  assert.deepEqual(page.summary, {
    incomeMinor: '0',
    expenseMinor: '0',
    netIncomeMinor: '0'
  })
  assert.equal(page.transactions.length, 0)
  const accounts = await accountService.list({ provider: 'wechat-mini', subjectHash })
  assert.equal(accounts.accounts.every((account) => account.bookBalanceMinor === '0'), true)
})

test('category management is isolated, versioned, reorderable and history-safe', { skip: !hasDatabase }, async () => {
  const first = await bootstrapLedgerUser('integration-category-one')
  const second = await bootstrapLedgerUser('integration-category-two')
  const created = await categoryService.create({
    provider: 'wechat-mini', subjectHash: first.subjectHash,
    data: { requestId: randomTestUuid(), kind: 'expense', name: '合成自定义分类' }
  })
  assert.equal(created.name, '合成自定义分类')
  await assert.rejects(categoryService.create({
    provider: 'wechat-mini', subjectHash: first.subjectHash,
    data: { requestId: randomTestUuid(), kind: 'expense', name: '  合成自定义分类 ' }
  }), { publicCode: 'CONFLICT' })
  const renamed = await categoryService.update({
    provider: 'wechat-mini', subjectHash: first.subjectHash,
    data: { requestId: randomTestUuid(), categoryId: created.id, version: created.version, name: '毛孩子' }
  })
  const listed = await categoryService.list({ provider: 'wechat-mini', subjectHash: first.subjectHash, data: {} })
  const activeExpense = listed.categories.filter((item) => item.kind === 'expense' && !item.archived && !item.parentId)
  const reordered = await categoryService.reorder({
    provider: 'wechat-mini', subjectHash: first.subjectHash,
    data: {
      requestId: randomTestUuid(), kind: 'expense',
      items: [activeExpense.find((item) => item.id === renamed.id)]
        .concat(activeExpense.filter((item) => item.id !== renamed.id))
        .map((item) => ({ categoryId: item.id, version: item.version }))
    }
  })
  assert.equal(reordered.categories[0].id, renamed.id)
  const archived = await categoryService.archive({
    provider: 'wechat-mini', subjectHash: first.subjectHash,
    data: { requestId: randomTestUuid(), categoryId: renamed.id, version: reordered.categories[0].version }
  })
  assert.equal(archived.archived, true)
  const restored = await categoryService.restore({
    provider: 'wechat-mini', subjectHash: first.subjectHash,
    data: { requestId: randomTestUuid(), categoryId: renamed.id, version: archived.version }
  })
  assert.equal(restored.archived, false)
  await assert.rejects(categoryService.update({
    provider: 'wechat-mini', subjectHash: second.subjectHash,
    data: { requestId: randomTestUuid(), categoryId: renamed.id, version: restored.version, name: '越权' }
  }), { publicCode: 'NOT_FOUND' })
})

test('已入账未分类交易可按月原子补全且立即进入分类统计', { skip: !hasDatabase }, async () => {
  const first = await bootstrapLedgerUser('integration-category-completion-one')
  const second = await bootstrapLedgerUser('integration-category-completion-two')
  const account = await createTestAccount(first.subjectHash, {
    name: '待分类账户', openingDisplayBalanceMinor: '1000',
    occurredLocalAt: '2026-08-01T08:00:00', timezoneOffsetMinutes: -480
  })
  const [[identity]] = await pool.execute(
    'SELECT uid FROM catledger_user_identities WHERE provider = ? AND subject_hash = ?',
    ['wechat-mini', first.subjectHash]
  )
  const transactionId = randomTestUuid()
  await pool.execute(
    `INSERT INTO catledger_transactions
       (uid, transaction_id, type, source_account_id, destination_account_id,
        category_id, amount_minor, occurred_local_date, occurred_local_at,
        timezone_offset_minutes, occurred_at_utc, note, origin)
     VALUES (?, ?, 'expense', ?, NULL, NULL, 250, '2026-08-18',
             '2026-08-18 12:00:00.000', -480, '2026-08-18 04:00:00.000', '历史未分类', 'import')`,
    [identity.uid, transactionId, account.accountId]
  )

  const snapshot = await categoryService.unclassified({
    provider: 'wechat-mini', subjectHash: first.subjectHash, data: { month: '2026-08' }
  })
  assert.equal(snapshot.groups.length, 1)
  assert.deepEqual(snapshot.groups[0].members, [{ transactionId, version: 1 }])
  await assert.rejects(categoryService.assignTransactions({
    provider: 'wechat-mini', subjectHash: first.subjectHash,
    data: { requestId: randomTestUuid(), categoryId: second.expenseCategory.id, items: snapshot.groups[0].members }
  }), { publicCode: 'NOT_FOUND' })

  const request = {
    provider: 'wechat-mini', subjectHash: first.subjectHash,
    data: { requestId: randomTestUuid(), categoryId: first.expenseCategory.id, items: snapshot.groups[0].members }
  }
  assert.deepEqual(await categoryService.assignTransactions(request), { updatedCount: 1 })
  assert.deepEqual(await categoryService.assignTransactions(request), { updatedCount: 1 })
  const after = await categoryService.unclassified({
    provider: 'wechat-mini', subjectHash: first.subjectHash, data: { month: '2026-08' }
  })
  assert.deepEqual(after.groups, [])
  const statistics = await transactionService.statistics({
    provider: 'wechat-mini', subjectHash: first.subjectHash, data: { month: '2026-08' }
  })
  assert.equal(statistics.uncategorized.transactionCount, 0)
  assert.equal(statistics.expenseCategories[0].categoryId, first.expenseCategory.id)
  assert.equal(statistics.expenseCategories[0].amountMinor, '250')
})

test('原消费后移与并发退款维持双向时间和累计金额约束', { skip: !hasDatabase }, async () => {
  const { subjectHash, expenseCategory } = await bootstrapLedgerUser('refund-invariant')
  const account = await createTestAccount(subjectHash, { name: '合成退款账户', openingDisplayBalanceMinor: '10000',
    occurredLocalAt: '2026-09-01T00:00:00', timezoneOffsetMinutes: -480 })
  const context = data => ({ provider: 'wechat-mini', subjectHash, data: { requestId: randomTestUuid(), ...data } })
  const expenseData = { type: 'expense', sourceAccountId: account.accountId, categoryId: expenseCategory.id,
    amountMinor: '1000', occurredLocalAt: '2026-09-01T10:00:00', timezoneOffsetMinutes: -480 }
  const expense = await transactionService.create(context(expenseData))
  const refundData = { type: 'refund', destinationAccountId: account.accountId,
    originalTransactionId: expense.transactionId, amountMinor: '300',
    occurredLocalAt: '2026-09-03T10:00:00', timezoneOffsetMinutes: -480 }
  const refund = await transactionService.create(context(refundData))
  await assert.rejects(transactionService.update(context({ ...expenseData, transactionId: expense.transactionId,
    version: expense.version, occurredLocalAt: '2026-09-05T10:00:00' })), { publicCode: 'REFUNDED_TRANSACTION_LOCKED' })
  await assert.rejects(transactionService.update(context({ ...refundData, transactionId: refund.transactionId,
    version: refund.version, occurredLocalAt: '2026-08-30T10:00:00' })), { publicCode: 'VALIDATION_ERROR' })
  const results = await Promise.allSettled([
    transactionService.create(context({ ...refundData, amountMinor: '400' })),
    transactionService.update(context({ ...expenseData, transactionId: expense.transactionId,
      version: expense.version, amountMinor: '500' }))
  ])
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1)
  const rejected = results.find(result => result.status === 'rejected').reason
  assert.ok(['REFUND_EXCEEDS_ORIGINAL', 'REFUNDED_TRANSACTION_LOCKED'].includes(rejected.publicCode))
})

test('并发原消费后移与首次退款只允许满足最终时间关系的一方成功', { skip: !hasDatabase }, async () => {
  const { subjectHash, expenseCategory } = await bootstrapLedgerUser('refund-first-race')
  const account = await createTestAccount(subjectHash, { name: '合成并发账户', openingDisplayBalanceMinor: '10000',
    occurredLocalAt: '2026-09-01T00:00:00', timezoneOffsetMinutes: -480 })
  const context = data => ({ provider: 'wechat-mini', subjectHash, data: { requestId: randomTestUuid(), ...data } })
  const expenseData = { type: 'expense', sourceAccountId: account.accountId, categoryId: expenseCategory.id,
    amountMinor: '1000', occurredLocalAt: '2026-09-01T10:00:00', timezoneOffsetMinutes: -480 }
  const expense = await transactionService.create(context(expenseData))
  const results = await Promise.allSettled([
    transactionService.create(context({ type: 'refund', destinationAccountId: account.accountId,
      originalTransactionId: expense.transactionId, amountMinor: '300',
      occurredLocalAt: '2026-09-03T10:00:00', timezoneOffsetMinutes: -480 })),
    transactionService.update(context({ ...expenseData, transactionId: expense.transactionId,
      version: expense.version, occurredLocalAt: '2026-09-05T10:00:00' }))
  ])
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1)
})

test('catalog.get在同一只读快照隔离用户并且不初始化缺失分类', { skip: !hasDatabase }, async () => {
  const subjectHash = hashWechatSubject('catalog-snapshot-user')
  const user = await repository.bootstrap({ provider: 'wechat-mini', subjectHash })
  const other = await repository.bootstrap({ provider: 'wechat-mini', subjectHash: hashWechatSubject('catalog-other-user') })
  const account = await createTestAccount(subjectHash, { name: '合成目录账户' })
  const statements = []
  const wrapped = { async getConnection() {
    const connection = await pool.getConnection(), execute = connection.execute.bind(connection), release = connection.release.bind(connection)
    connection.execute = async (sql, values) => {
      statements.push(sql)
      const result = await execute(sql, values)
      if (sql.includes('FROM catledger_accounts')) await pool.execute(
        'UPDATE catledger_categories SET archived_at = CURRENT_TIMESTAMP(3) WHERE uid = ? AND category_id = ?',
        [user.uid, user.categories[0].id])
      return result
    }
    connection.release = () => { connection.execute = execute; connection.release = release; release() }
    return connection
  } }
  const context = { provider: 'wechat-mini', subjectHash, data: {} }
  const snapshot = await createCatalogService({ getPool: () => wrapped }).get(context)
  assert.equal(snapshot.uid, user.uid)
  assert.equal(snapshot.accounts[0].accountId, account.accountId)
  assert.equal(snapshot.categories.length, user.categories.length)
  assert.ok(snapshot.categories.every(category => !other.categories.some(foreign => foreign.id === category.id)))
  assert.doesNotMatch(statements.join('\n'), /catledger_transactions|INSERT|UPDATE|DELETE|SUM\(/)
  const catalog = createCatalogService({ getPool: () => pool })
  assert.equal((await catalog.get(context)).categories.length, user.categories.length - 1)
  await pool.execute('DELETE FROM catledger_categories WHERE uid = ? AND parent_id IS NOT NULL', [user.uid])
  await pool.execute('DELETE FROM catledger_categories WHERE uid = ?', [user.uid])
  assert.deepEqual((await catalog.get(context)).categories, [])
  const [[count]] = await pool.execute('SELECT COUNT(*) AS count FROM catledger_categories WHERE uid = ?', [user.uid])
  assert.equal(Number(count.count), 0)
})

test('refunds credit accounts and reduce expense statistics without becoming income', { skip: !hasDatabase }, async () => {
  const { subjectHash, expenseCategory } = await bootstrapLedgerUser('integration-refund')
  const account = await createTestAccount(subjectHash, {
    name: '退款测试账户', openingDisplayBalanceMinor: '2000',
    occurredLocalAt: '2026-08-01T08:00:00', timezoneOffsetMinutes: -480
  })
  const expense = await transactionService.create({
    provider: 'wechat-mini', subjectHash,
    data: {
      requestId: randomTestUuid(), type: 'expense', sourceAccountId: account.accountId,
      categoryId: expenseCategory.id, amountMinor: '1000',
      occurredLocalAt: '2026-08-10T10:00:00', timezoneOffsetMinutes: -480, note: '原消费'
    }
  })
  const refund = await transactionService.create({
    provider: 'wechat-mini', subjectHash,
    data: {
      requestId: randomTestUuid(), type: 'refund', destinationAccountId: account.accountId,
      originalTransactionId: expense.transactionId, amountMinor: '300',
      occurredLocalAt: '2026-08-20T10:00:00', timezoneOffsetMinutes: -480, note: '部分退款'
    }
  })
  assert.equal(refund.originalTransaction.transactionId, expense.transactionId)
  const firstPage = await transactionService.list({ provider: 'wechat-mini', subjectHash, data: { month: '2026-08' } })
  assert.deepEqual(firstPage.summary, { incomeMinor: '0', expenseMinor: '700', netIncomeMinor: '-700' })
  const firstStats = await transactionService.statistics({ provider: 'wechat-mini', subjectHash, data: { month: '2026-08' } })
  assert.equal(firstStats.expenseCategories[0].amountMinor, '700')
  assert.equal((await accountService.list({ provider: 'wechat-mini', subjectHash })).accounts[0].bookBalanceMinor, '-700')
  await assert.rejects(transactionService.create({
    provider: 'wechat-mini', subjectHash,
    data: {
      requestId: randomTestUuid(), type: 'refund', destinationAccountId: account.accountId,
      originalTransactionId: expense.transactionId, amountMinor: '701',
      occurredLocalAt: '2026-08-21T10:00:00', timezoneOffsetMinutes: -480
    }
  }), { publicCode: 'REFUND_EXCEEDS_ORIGINAL' })
  const updatedRefund = await transactionService.update({
    provider: 'wechat-mini', subjectHash,
    data: {
      requestId: randomTestUuid(), transactionId: refund.transactionId, version: refund.version,
      type: 'refund', destinationAccountId: account.accountId,
      originalTransactionId: expense.transactionId, amountMinor: '200',
      occurredLocalAt: '2026-08-20T10:00:00', timezoneOffsetMinutes: -480
    }
  })
  await assert.rejects(transactionService.update({
    provider: 'wechat-mini', subjectHash,
    data: {
      requestId: randomTestUuid(), transactionId: expense.transactionId, version: expense.version,
      type: 'expense', sourceAccountId: account.accountId, categoryId: expenseCategory.id,
      amountMinor: '100', occurredLocalAt: '2026-08-10T10:00:00', timezoneOffsetMinutes: -480
    }
  }), { publicCode: 'REFUNDED_TRANSACTION_LOCKED' })
  await assert.rejects(transactionService.remove({
    provider: 'wechat-mini', subjectHash,
    data: { requestId: randomTestUuid(), transactionId: expense.transactionId, version: expense.version }
  }), { publicCode: 'REFUNDED_TRANSACTION_LOCKED' })
  await transactionService.remove({
    provider: 'wechat-mini', subjectHash,
    data: { requestId: randomTestUuid(), transactionId: refund.transactionId, version: updatedRefund.version }
  })
  const finalPage = await transactionService.list({ provider: 'wechat-mini', subjectHash, data: { month: '2026-08' } })
  assert.equal(finalPage.summary.expenseMinor, '1000')
})

test('transaction validation rejects foreign, inactive and semantically invalid relations atomically', { skip: !hasDatabase }, async () => {
  const firstUser = await bootstrapLedgerUser('integration-transaction-validation-one')
  const secondUser = await bootstrapLedgerUser('integration-transaction-validation-two')
  const firstAccount = await createTestAccount(firstUser.subjectHash, { name: '本人账户' })
  const foreignAccount = await createTestAccount(secondUser.subjectHash, { name: '他人账户' })

  const base = {
    requestId: randomTestUuid(),
    type: 'expense',
    sourceAccountId: firstAccount.accountId,
    categoryId: firstUser.expenseCategory.id,
    amountMinor: '100',
    occurredLocalAt: '2026-08-20T10:00:00',
    timezoneOffsetMinutes: -480
  }
  await assert.rejects(transactionService.create({
    provider: 'wechat-mini',
    subjectHash: firstUser.subjectHash,
    data: { ...base, requestId: randomTestUuid(), sourceAccountId: foreignAccount.accountId }
  }), { publicCode: 'NOT_FOUND' })
  await assert.rejects(transactionService.create({
    provider: 'wechat-mini',
    subjectHash: firstUser.subjectHash,
    data: { ...base, requestId: randomTestUuid(), categoryId: firstUser.incomeCategory.id }
  }), { publicCode: 'VALIDATION_ERROR' })
  await assert.rejects(transactionService.create({
    provider: 'wechat-mini',
    subjectHash: firstUser.subjectHash,
    data: {
      ...base,
      requestId: randomTestUuid(),
      type: 'transfer',
      categoryId: null,
      sourceAccountId: firstAccount.accountId,
      destinationAccountId: firstAccount.accountId
    }
  }), { publicCode: 'VALIDATION_ERROR' })

  const archived = await accountService.archive({
    provider: 'wechat-mini',
    subjectHash: firstUser.subjectHash,
    data: { requestId: randomTestUuid(), accountId: firstAccount.accountId, version: firstAccount.version }
  })
  assert.equal(archived.archived, true)
  await assert.rejects(transactionService.create({
    provider: 'wechat-mini',
    subjectHash: firstUser.subjectHash,
    data: { ...base, requestId: randomTestUuid() }
  }), { publicCode: 'ACCOUNT_INACTIVE' })

  const [[transactions]] = await pool.execute(
    `SELECT COUNT(*) AS count FROM catledger_transactions WHERE origin = 'manual'`
  )
  assert.equal(Number(transactions.count), 0)
})

test('month list uses stable filtered cursors and rejects cursor tampering', { skip: !hasDatabase }, async () => {
  const { subjectHash, expenseCategory } = await bootstrapLedgerUser('integration-transaction-pagination')
  const account = await createTestAccount(subjectHash, { name: '分页账户' })
  for (let index = 0; index < 5; index += 1) {
    await transactionService.create({
      provider: 'wechat-mini',
      subjectHash,
      data: {
        requestId: randomTestUuid(),
        type: 'expense',
        sourceAccountId: account.accountId,
        categoryId: expenseCategory.id,
        amountMinor: String(index + 1),
        occurredLocalAt: `2026-08-2${index}T10:00:00`,
        timezoneOffsetMinutes: -480,
        note: index === 3 ? '咖啡_100%' : '日常'
      }
    })
  }

  const first = await transactionService.list({
    provider: 'wechat-mini',
    subjectHash,
    data: { month: '2026-08', pageSize: 2 }
  })
  const second = await transactionService.list({
    provider: 'wechat-mini',
    subjectHash,
    data: { month: '2026-08', pageSize: 2, cursor: first.nextCursor }
  })
  const ids = [...first.transactions, ...second.transactions].map((transaction) => transaction.transactionId)
  assert.equal(new Set(ids).size, ids.length)
  assert.equal(first.nextCursor != null, true)

  await assert.rejects(transactionService.list({
    provider: 'wechat-mini',
    subjectHash,
    data: { month: '2026-07', pageSize: 2, cursor: first.nextCursor }
  }), { publicCode: 'VALIDATION_ERROR' })
  await assert.rejects(transactionService.list({
    provider: 'wechat-mini',
    subjectHash,
    data: { month: '2026-08', pageSize: 2, cursor: `${first.nextCursor}x` }
  }), { publicCode: 'VALIDATION_ERROR' })

  const searched = await transactionService.list({
    provider: 'wechat-mini',
    subjectHash,
    data: { month: '2026-08', search: '_100%' }
  })
  assert.equal(searched.transactions.length, 1)

  const selectedDate = await transactionService.list({
    provider: 'wechat-mini',
    subjectHash,
    data: { month: '2026-08', date: '2026-08-23' }
  })
  assert.equal(selectedDate.date, '2026-08-23')
  assert.equal(selectedDate.transactions.length, 1)
  assert.equal(selectedDate.summary.expenseMinor, '4')
  await assert.rejects(transactionService.list({
    provider: 'wechat-mini',
    subjectHash,
    data: { month: '2026-08', date: '2026-07-23' }
  }), { publicCode: 'VALIDATION_ERROR' })
})

test('dashboard returns net worth, month summary, cash-flow trend and recent formal transactions', { skip: !hasDatabase }, async () => {
  const { subjectHash, expenseCategory, incomeCategory } = await bootstrapLedgerUser('integration-dashboard')
  const account = await createTestAccount(subjectHash, {
    name: '首页账户',
    openingDisplayBalanceMinor: '900',
    occurredLocalAt: '2026-08-01T08:00:00',
    timezoneOffsetMinutes: -480
  })
  await transactionService.create({
    provider: 'wechat-mini',
    subjectHash,
    data: {
      requestId: randomTestUuid(),
      type: 'income',
      destinationAccountId: account.accountId,
      categoryId: incomeCategory.id,
      amountMinor: '100',
      occurredLocalAt: '2026-08-29T08:00:00',
      timezoneOffsetMinutes: -480
    }
  })
  await transactionService.create({
    provider: 'wechat-mini',
    subjectHash,
    data: {
      requestId: randomTestUuid(),
      type: 'expense',
      sourceAccountId: account.accountId,
      categoryId: expenseCategory.id,
      amountMinor: '40',
      occurredLocalAt: '2026-08-29T09:00:00',
      timezoneOffsetMinutes: -480
    }
  })

  const dashboard = await transactionService.dashboard({
    provider: 'wechat-mini',
    subjectHash,
    data: { month: '2026-08' }
  })
  assert.equal(dashboard.netWorthMinor, '900', '资产净资产取快照余额，流水只作明细')
  assert.equal(dashboard.accounts[0].bookBalanceMinor, '60')
  assert.equal(dashboard.summaryScope, 'month')
  assert.equal(dashboard.summary.incomeMinor, '100')
  assert.equal(dashboard.summary.expenseMinor, '40')
  assert.equal(dashboard.cashFlowTrend.length, 6)
  assert.equal(dashboard.cashFlowTrend[0].month, '2026-03')
  assert.equal(dashboard.cashFlowTrend[5].month, '2026-08')
  assert.equal(dashboard.cashFlowTrend[5].incomeMinor, '100')
  assert.equal(dashboard.cashFlowTrend[5].expenseMinor, '40')
  assert.equal(dashboard.cashFlowTrend[5].incomeHeightPermille, 1000)
  assert.equal(dashboard.cashFlowTrend[5].expenseHeightPermille, 400)
  assert.equal(dashboard.accounts.length, 1)
  assert.equal(dashboard.recentTransactions.length, 2)

  const statistics = await transactionService.statistics({
    provider: 'wechat-mini',
    subjectHash,
    data: { month: '2026-08' }
  })
  assert.equal(statistics.summary.incomeMinor, '100')
  assert.equal(statistics.summary.expenseMinor, '40')
  assert.equal(statistics.expenseCategories[0].amountMinor, '40')
  assert.equal(statistics.incomeCategories.length, 1)
  assert.equal(statistics.incomeCategories[0].amountMinor, '100')
  assert.equal(statistics.incomeCategories[0].shareBasisPoints, 10000)
  assert.equal(statistics.daily.length, 31)
  assert.equal(statistics.daily[28].incomeMinor, '100')
})

test('首页累计收支跨年份且独立于趋势月份，退款、转账、期初、删除和用户隔离保持', { skip: !hasDatabase }, async () => {
  const user = await bootstrapLedgerUser('home-all-time'), other = await bootstrapLedgerUser('home-all-time-other')
  const context = { provider: 'wechat-mini', subjectHash: user.subjectHash }
  const account = await createTestAccount(user.subjectHash, { openingDisplayBalanceMinor: '900',
    occurredLocalAt: '2024-01-01T00:00:00', timezoneOffsetMinutes: -480 })
  const destination = await createTestAccount(user.subjectHash)
  const dashboard = month => transactionService.dashboard({ ...context, data: { month, summaryScope: 'all' } })
  const empty = await dashboard('2026-08')
  assert.deepEqual(empty.summary, { incomeMinor: '0', expenseMinor: '0', netIncomeMinor: '0' })
  assert.equal(empty.netWorthMinor, '900', '期初余额只影响当前净资产')
  const create = data => transactionService.create({ ...context, data: { requestId: randomTestUuid(),
    timezoneOffsetMinutes: -480, occurredLocalAt: '2026-08-29T12:00:00', ...data } })
  await create({ type: 'income', destinationAccountId: account.accountId, categoryId: user.incomeCategory.id,
    amountMinor: '500', occurredLocalAt: '2024-01-01T12:00:00' })
  const oldExpense = await create({ type: 'expense', sourceAccountId: account.accountId, categoryId: user.expenseCategory.id,
    amountMinor: '200', occurredLocalAt: '2024-02-01T12:00:00' })
  await create({ type: 'refund', destinationAccountId: account.accountId, originalTransactionId: oldExpense.transactionId,
    amountMinor: '50', occurredLocalAt: '2025-03-01T12:00:00' })
  await create({ type: 'income', destinationAccountId: account.accountId, categoryId: user.incomeCategory.id, amountMinor: '100' })
  await create({ type: 'expense', sourceAccountId: account.accountId, categoryId: user.expenseCategory.id, amountMinor: '40' })
  const unlinked = await create({ type: 'refund', destinationAccountId: account.accountId,
    originalTransactionId: oldExpense.transactionId, amountMinor: '70' })
  // 导入的待关联退款已到账，但尚不冲减统计；手工新增退款必须关联原消费。
  await pool.execute("UPDATE catledger_transactions SET original_transaction_id = NULL, origin = 'import' WHERE transaction_id = ?", [unlinked.transactionId])
  await create({ type: 'transfer', sourceAccountId: account.accountId, destinationAccountId: destination.accountId, amountMinor: '30' })
  const removed = await create({ type: 'expense', sourceAccountId: account.accountId, categoryId: user.expenseCategory.id, amountMinor: '80' })
  await transactionService.remove({ ...context, data: { requestId: randomTestUuid(), transactionId: removed.transactionId, version: removed.version } })
  const otherAccount = await createTestAccount(other.subjectHash)
  await transactionService.create({ provider: 'wechat-mini', subjectHash: other.subjectHash, data: {
    requestId: randomTestUuid(), type: 'income', destinationAccountId: otherAccount.accountId,
    categoryId: other.incomeCategory.id, amountMinor: '999999', occurredLocalAt: '2026-08-01T12:00:00', timezoneOffsetMinutes: -480 } })
  const before = await repository.bootstrap(context)
  const all = await dashboard('2026-08'), differentMonth = await dashboard('2024-02')
  assert.equal(all.summaryScope, 'all')
  assert.deepEqual(all.summary, { incomeMinor: '600', expenseMinor: '190', netIncomeMinor: '410' })
  assert.deepEqual(differentMonth.summary, all.summary, '累计不随月份或最近六个月窗口缩小')
  assert.equal(all.netWorthMinor, '900', '资产净资产取创建时快照，不随流水变化')
  assert.equal(differentMonth.netWorthMinor, all.netWorthMinor)
  assert.equal(all.cashFlowTrend.at(-1).month, '2026-08')
  assert.equal(all.cashFlowTrend.at(-1).incomeMinor, '100')
  assert.equal(all.cashFlowTrend.at(-1).expenseMinor, '40')
  const monthly = await transactionService.dashboard({ ...context, data: { month: '2026-08' } })
  const statistics = await transactionService.statistics({ ...context, data: { month: '2026-08' } })
  assert.deepEqual(monthly.summary, { incomeMinor: '100', expenseMinor: '40', netIncomeMinor: '60' })
  assert.deepEqual(statistics.summary, monthly.summary)
  assert.equal((await repository.bootstrap(context)).dataRevision, before.dataRevision, '读取不生成账目或推进修订')
  await assert.rejects(transactionService.dashboard({ ...context, data: { month: '2026-08', summaryScope: 'unknown' } }), { publicCode: 'VALIDATION_ERROR' })
})

 test('单笔分类编辑与未分类分页：真实MySQL隔离、幂等、并发和余额不变', { skip: !hasDatabase }, async () => {
  const user = await bootstrapLedgerUser('category-edit-043-user')
  const other = await bootstrapLedgerUser('category-edit-043-other')
  const account = await createTestAccount(user.subjectHash)
  const destination = await createTestAccount(user.subjectHash)
  const ctx = data => ({ provider: 'wechat-mini', subjectHash: user.subjectHash, data })
  const entries = []
  for (const type of ['expense', 'expense', 'income']) {
    const entry = await transactionService.create(ctx({ requestId: randomTestUuid(), type,
      ...(type === 'expense' ? { sourceAccountId: account.accountId } : { destinationAccountId: account.accountId }),
      categoryId: type === 'expense' ? user.expenseCategory.id : user.incomeCategory.id,
      amountMinor: '100', occurredLocalAt: '2026-07-18T12:00:00', timezoneOffsetMinutes: -480, note: '分类测试' }))
    await pool.execute("UPDATE catledger_transactions SET origin = 'import' WHERE transaction_id = ?", [entry.transactionId])
    const result = await transactionService.setCategory(ctx({ requestId: randomTestUuid(), transactionId: entry.transactionId, version: entry.version, categoryId: null }))
    entries.push({ ...entry, version: result.version })
  }
  await transactionService.create(ctx({ requestId: randomTestUuid(), type: 'transfer', sourceAccountId: account.accountId,
    destinationAccountId: destination.accountId, amountMinor: '50', occurredLocalAt: '2026-07-18T12:00:00', timezoneOffsetMinutes: -480 }))
  const found = []
  let cursor
  do {
    const page = await transactionService.list(ctx({ month: '2026-07', uncategorized: true, pageSize: 1, ...(cursor ? { cursor } : {}) }))
    found.push(...page.transactions.map(row => row.transactionId))
    cursor = page.nextCursor
  } while (cursor)
  assert.deepEqual(found.sort(), entries.map(row => row.transactionId).sort())
  const before = await accountService.list(ctx({}))
  const entry = entries[0]
  await assert.rejects(transactionService.setCategory({ provider: 'wechat-mini', subjectHash: other.subjectHash,
    data: { requestId: randomTestUuid(), transactionId: entry.transactionId, version: entry.version, categoryId: other.expenseCategory.id } }), { publicCode: 'NOT_FOUND' })
  await assert.rejects(transactionService.setCategory(ctx({ requestId: randomTestUuid(), transactionId: entry.transactionId,
    version: entry.version, categoryId: other.expenseCategory.id })), { publicCode: 'NOT_FOUND' })
  const requests = [1, 2].map(() => ({ requestId: randomTestUuid(), transactionId: entry.transactionId, version: entry.version, categoryId: user.expenseCategory.id }))
  const results = await Promise.allSettled(requests.map(body => transactionService.setCategory(ctx(body))))
  assert.equal(results.filter(row => row.status === 'fulfilled').length, 1)
  assert.equal(results.find(row => row.status === 'rejected').reason.publicCode, 'CONFLICT')
  const winner = results.findIndex(row => row.status === 'fulfilled')
  assert.deepEqual(await transactionService.setCategory(ctx(requests[winner])), results[winner].value)
  const after = await accountService.list(ctx({}))
  assert.deepEqual(after.accounts.map(row => row.bookBalanceMinor), before.accounts.map(row => row.bookBalanceMinor))
  const remaining = await transactionService.list(ctx({ month: '2026-07', uncategorized: true }))
  assert.equal(remaining.transactions.length, 2)
  assert.equal(remaining.transactions.some(row => row.transactionId === entry.transactionId), false)
  const filtered = await transactionService.list(ctx({ month: '2026-07', uncategorized: true, accountId: account.accountId, date: '2026-07-18', search: '分类测试' }))
  assert.equal(filtered.transactions.length, 2)
})

require('./helpers/short-user-id-migration').registerShortUserIdMigrationTests({
  getPool: () => pool,
  hasDatabase
})

test('独立趋势终点与历史月统计使用同一MySQL快照并隔离其他用户', { skip: !hasDatabase }, async () => {
  const { subjectHash, incomeCategory } = await bootstrapLedgerUser('statistics-endpoint')
  const account = await createTestAccount(subjectHash, { name: '合成趋势账户' })
  const income = async amountMinor => transactionService.create({ provider: 'wechat-mini', subjectHash, data: {
    requestId: randomTestUuid(), type: 'income', destinationAccountId: account.accountId,
    categoryId: incomeCategory.id,
    amountMinor, occurredLocalAt: '2026-09-01T12:00:00', timezoneOffsetMinutes: -480
  } })
  await income('100')
  const foreign = await bootstrapLedgerUser('statistics-foreign')
  const foreignAccount = await createTestAccount(foreign.subjectHash, { name: '其他用户合成账户' })
  await transactionService.create({ provider: 'wechat-mini', subjectHash: foreign.subjectHash, data: {
    requestId: randomTestUuid(), type: 'income', destinationAccountId: foreignAccount.accountId,
    categoryId: foreign.incomeCategory.id, amountMinor: '50000', occurredLocalAt: '2026-09-01T12:00:00', timezoneOffsetMinutes: -480
  } })
  let injected = false
  const statements = []
  const wrapped = { async getConnection() {
    const connection = await pool.getConnection(), execute = connection.execute.bind(connection), release = connection.release.bind(connection)
    connection.execute = async (sql, values) => {
      statements.push(sql)
      const result = await execute(sql, values)
      if (!injected && sql.includes('catledger_transactions')) { injected = true; await income('200') }
      return result
    }
    connection.release = () => { connection.execute = execute; connection.release = release; release() }
    return connection
  } }
  const context = { provider: 'wechat-mini', subjectHash, data: { month: '2025-01', trendEndMonth: '2026-09' } }
  const result = await createTransactionService({ getPool: () => wrapped }).statistics(context)
  assert.equal(result.summary.incomeMinor, '0')
  assert.equal(result.cashFlowTrend.at(-1).incomeMinor, '100')
  assert.equal(result.trendEndMonth, '2026-09')
  assert.ok(statements.some(sql => typeof sql === 'string' && sql.includes('FROM catledger_accounts')), '统计页负债卡与账户列表共用同一只读快照')
  const fresh = await transactionService.statistics(context)
  assert.equal(fresh.cashFlowTrend.at(-1).incomeMinor, '300')
})
