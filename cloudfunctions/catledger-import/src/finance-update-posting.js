const { effectiveText, accountRolesValid, funds } = require('./editor-fields')
const repaymentChannel = require('./repayment-channel')
const { assertNoLoanTransactions } = require('./loan-transaction-guard')
const { chunks, insertMany, updateEvents, loadEventContexts } = require('./sql-batch')
const { loadRefundPostingContext } = require('./refund-posting-context')
const { commandResult } = require('./command-result')
const { eventAllocation, allocationAccountsValid, allocationTransactionDrafts } = require('./funds-allocation')
const { paymentResolutionForEvent } = require('./payment-resolution')
const fundsEvidence = require('./funds-evidence')
const { queryCashBalances, assertCashBalancesNotWorsened } = require('./import-cash-guard')
const { readMapping } = require('./maintenance-side-effects')
const { MAINTENANCE_POLICY_VERSION } = require('./maintenance-policy')
const { PLAN_VERSION } = require('./domain-versions')
const { assertIdentityIntegrity } = require('./evidence-integrity')
const { randomUUID } = require('node:crypto')

const { importError } = require('./errors')
const { materializeAccountDrafts, reachableDraftIds } = require('./account-draft')
const {
  insertAction,
  parseJson,
  selectUpdate,
  selectSources,
  selectCoverageEvidence
} = require('./finance-update-repository')
const { buildCoverageReport } = require('./coverage-report')
const { executeIdempotentMutation } = require('./import-transaction')
const { EVENT_STATUS, evaluatePostability, hasPendingRefundRelation } = require('./organizer-model')
const { ECONOMIC_NATURE } = require('./organizer-values')
const { isAggregateRepayment, repaymentAllocationsForEvent } = require('./repayment-allocation')
const { validateUuid, validateVersion } = require('./validation')
const { CATEGORY_ALIAS_VERSION, categoryMemory } = require('./category-memory')

function categoryMappingCandidates(rows) {
  const categoriesByAlias = new Map()
  ;(rows || []).forEach((row) => {
    const evidence = categoryMemory(row.sourceType, row)
    ;(evidence.aliasKeys || []).forEach((aliasKey) => {
      const key = `${row.sourceType}:${aliasKey}`
      const current = categoriesByAlias.get(key) || {
        sourceType: row.sourceType,
        aliasKey,
        categoryIds: new Set()
      }
      if (row.categoryId) current.categoryIds.add(row.categoryId)
      categoriesByAlias.set(key, current)
    })
  })
  return [...categoriesByAlias.values()]
    .map((item) => ({
      sourceType: item.sourceType,
      aliasKey: item.aliasKey,
      categoryId: item.categoryIds.size === 1 ? [...item.categoryIds][0] : null
    }))
    .sort((left, right) => `${left.sourceType}:${left.aliasKey}`.localeCompare(`${right.sourceType}:${right.aliasKey}`))
}

function postingEvent(row) {
  return {
    eventId: row.eventId,
    updateId: row.updateId,
    status: row.status,
    version: Number(row.version),
    manualFieldMask: Number(row.manualFieldMask || 0),
    flowDirection: row.flowDirection,
    economicNature: row.economicNature,
    ledgerAccountId: row.ledgerAccountId || null,
    counterpartyLedgerAccountId: row.counterpartyLedgerAccountId || null,
    localDate: row.localDate,
    localAt: row.localAt,
    utcAt: row.utcAt,
    timezoneOffsetMinutes: row.timezoneOffsetMinutes == null ? null : Number(row.timezoneOffsetMinutes),
    amountMinor: row.amountMinor == null ? null : String(row.amountMinor),
    currency: row.currency,
    categoryId: row.categoryId || null,
    fieldSources: parseJson(row.fieldSources, {}),
    reasonCodes: parseJson(row.reasonCodes, []),
    sourceDirection: row.sourceDirection,
    counterparty: row.counterparty || '',
    item: row.item || '',
    sourceNote: row.sourceNote || ''
  }
}

async function selectPostingEvents(connection, uid, updateId) {
  const [rows] = await connection.execute(
    `SELECT e.event_id AS eventId, e.update_id AS updateId, e.status, e.version, e.manual_field_mask AS manualFieldMask,
            e.flow_direction AS flowDirection, e.economic_nature AS economicNature,
            e.ledger_account_id AS ledgerAccountId,
            e.counterparty_ledger_account_id AS counterpartyLedgerAccountId,
            e.event_local_date AS localDate, e.event_local_at AS localAt,
            e.event_utc_at AS utcAt, e.timezone_offset_minutes AS timezoneOffsetMinutes,
            e.amount_minor AS amountMinor, e.currency, e.category_id AS categoryId,
            e.field_sources_json AS fieldSources, e.reason_codes_json AS reasonCodes,
            r.normalized_direction AS sourceDirection,
            r.counterparty_raw AS counterparty, r.item_raw AS item, r.note_raw AS sourceNote
       FROM catledger_economic_events e
       LEFT JOIN catledger_event_evidence ee
         ON ee.uid = e.uid AND ee.update_id = e.update_id AND ee.event_id = e.event_id
        AND ee.evidence_role = 'primary'
       LEFT JOIN catledger_import_rows r ON r.uid = ee.uid AND r.row_id = ee.row_id
      WHERE e.uid = ? AND e.update_id = ?
      ORDER BY e.economic_nature = 'refund', e.event_local_at, e.event_id
      FOR UPDATE`,
    [uid, updateId]
  )
  return rows.map(postingEvent)
}

async function eventContext(connection, uid, updateId, eventId) {
  const [relations] = await connection.execute(
    `SELECT relation_type AS relationType, status,
            source_event_id AS sourceEventId, target_event_id AS targetEventId,
            amount_minor AS amountMinor, currency
       FROM catledger_economic_event_relations
      WHERE uid = ? AND update_id = ? AND (source_event_id = ? OR target_event_id = ?)`,
    [uid, updateId, eventId, eventId]
  )
  const [transactionLinks] = await connection.execute(
    `SELECT event_id AS eventId, transaction_id AS transactionId, role
       FROM catledger_economic_event_transactions
      WHERE uid = ? AND update_id = ? AND event_id = ?`,
    [uid, updateId, eventId]
  )
  return { relations, transactionLinks }
}

async function lockAccountsAndCategories(connection, uid, events) {
  const accountIds = [...new Set(events.flatMap((event) => {
    if (!eventAllocation(event).valid) throw importError('UNRESOLVED_IMPORT')
    const allocation = isAggregateRepayment(event) ? repaymentAllocationsForEvent(event) : null
    if (allocation && !allocation.valid) throw importError('UNRESOLVED_IMPORT')
    // 用户改回单账户后，旧的逐成分 paymentResolution 是过期证据，不再据它判未解决。
    const payment = event.fieldSources && event.fieldSources.paymentResolution && !fundsEvidence.single(event)
      ? paymentResolutionForEvent(event) : null
    if (payment && !payment.valid) throw importError('UNRESOLVED_IMPORT')
    return [
      ...(payment ? payment.resolution.allocations.map((item) => item.accountId) : []),
      event.ledgerAccountId,
      event.counterpartyLedgerAccountId,
      ...(allocation ? allocation.allocations.map((item) => item.accountId) : [])
    ]
  }).filter(Boolean))].sort()
  const accounts = new Map()
  for (const part of chunks(accountIds.map(id => [id]))) {
    const [rows] = await connection.execute(
      `SELECT account_id AS accountId, type, currency, archived_at AS archivedAt
         FROM catledger_accounts
        WHERE uid = ? AND account_id IN (${part.map(() => '?').join(', ')})
        ORDER BY account_id FOR UPDATE`,
      [uid, ...part.flat()]
    )
    if (rows.length !== part.length || rows.some((row) => row.archivedAt != null)) throw importError('UNRESOLVED_IMPORT')
    rows.forEach((row) => accounts.set(row.accountId, row))
  }
  const categoryIds = [...new Set(events.flatMap(event => [event.categoryId, repaymentChannel.resolutionFor(event)?.feeCategoryId]).filter(Boolean))].sort()
  const categories = new Map()
  for (const part of chunks(categoryIds.map(id => [id]))) {
    const [rows] = await connection.execute(
      `SELECT category_id AS categoryId, kind, archived_at AS archivedAt
         FROM catledger_categories
        WHERE uid = ? AND category_id IN (${part.map(() => '?').join(', ')})
        ORDER BY category_id FOR UPDATE`,
      [uid, ...part.flat()]
    )
    if (rows.length !== part.length || rows.some((row) => row.archivedAt != null)) throw importError('UNRESOLVED_IMPORT')
    rows.forEach((row) => categories.set(row.categoryId, row))
  }
  for (const event of events) {
    const plan = eventAllocation(event)
    const externalPayers = plan.valid && plan.kind === 'payment' && !plan.allocations.length && plan.externalAllocations?.length
    if (!externalPayers && (!accounts.has(event.ledgerAccountId) || accounts.get(event.ledgerAccountId).currency !== event.currency)) {
      throw importError('UNRESOLVED_IMPORT')
    }
    if (event.counterpartyLedgerAccountId && (!accounts.has(event.counterpartyLedgerAccountId) ||
        accounts.get(event.counterpartyLedgerAccountId).currency !== event.currency)) throw importError('UNRESOLVED_IMPORT')
    if (!allocationAccountsValid(event, plan, accounts)) throw importError('UNRESOLVED_IMPORT')
    if (!accountRolesValid(event, accounts)) throw importError('UNRESOLVED_IMPORT')
    const feeCategoryId = repaymentChannel.resolutionFor(event)?.feeCategoryId
    if (feeCategoryId && categories.get(feeCategoryId)?.kind !== 'expense') throw importError('UNRESOLVED_IMPORT')
    if (event.categoryId) {
      const expected = event.economicNature === ECONOMIC_NATURE.INCOME ? 'income' : 'expense'
      if (!categories.has(event.categoryId) || categories.get(event.categoryId).kind !== expected) {
        throw importError('UNRESOLVED_IMPORT')
      }
    }
  }
  return accounts
}

async function lockEvidenceIdentities(connection, uid, updateId) {
  const [rows] = await connection.execute(
    `SELECT DISTINCT ee.event_id AS eventId, r.identity_id AS identityId
       FROM catledger_event_evidence ee
       JOIN catledger_import_rows r ON r.uid = ee.uid AND r.row_id = ee.row_id
      WHERE ee.uid = ? AND ee.update_id = ? AND ee.evidence_role <> 'discarded'
        AND r.identity_id IS NOT NULL ORDER BY r.identity_id`,
    [uid, updateId]
  )
  const ids = [...new Set(rows.map(row => row.identityId))].sort()
  for (const part of chunks(ids.map(id => [id]))) {
    const [locked] = await connection.execute(
      `SELECT identity_id FROM catledger_source_identities
        WHERE uid = ? AND identity_id IN (${part.map(() => '?').join(', ')})
        ORDER BY identity_id FOR UPDATE`,
      [uid, ...part.flat()]
    )
    if (locked.length !== part.length) throw importError('IDENTITY_CONFLICT')
  }
  const identities = new Map()
  for (const row of rows) {
    if (!identities.has(row.eventId)) identities.set(row.eventId, [])
    identities.get(row.eventId).push(row.identityId)
  }
  return identities
}

async function promoteAccountMappings(connection, uid, updateId) {
  const [rows] = await connection.execute(
    `SELECT draft.source_type AS sourceType,
            draft.payment_method_key AS paymentMethodKey,
            draft.payment_method_hint AS paymentMethodHint,
            draft.mapping_action AS mappingAction, draft.account_id AS accountId,
            draft.binding_json AS binding, event_row.status AS eventStatus,
            account.type AS accountType, account.currency AS accountCurrency, account.archived_at AS accountArchivedAt
       FROM catledger_finance_update_account_mapping_drafts draft
       JOIN catledger_economic_events event_row
         ON event_row.uid = draft.uid AND event_row.update_id = draft.update_id
        AND event_row.event_id = draft.event_id
       LEFT JOIN catledger_accounts account ON account.uid=draft.uid AND account.account_id=draft.account_id
      WHERE draft.uid = ? AND draft.update_id = ?
        AND NOT (draft.mapping_action = 'account' AND event_row.status = 'excluded')
      ORDER BY draft.source_type, draft.payment_method_key`,
    [uid, updateId]
  )
  const audit = []
  const binding = require('./account-binding'), groups = new Map(), batchOnly = new Set()
  for (const row of rows) {
    const proof = binding.bindingFor(row)
    // 文件内确认、旧弱键和账本外确认只在本批有效；排除永不成为永久规则。
    if (row.mappingAction === 'ignore' || !proof || !proof.reusable) continue
    const key = row.sourceType + ':' + row.paymentMethodKey
    // 账本外确认不发布为可复用历史；同一引用同时出现账号与账本外决定时保留本批决定。
    if (row.mappingAction !== 'account') { batchOnly.add(key); continue }
    const previous = groups.get(key)
    if (previous && (previous.accountId !== row.accountId ||
        JSON.stringify(binding.bindingFor(previous)) !== JSON.stringify(proof))) throw importError('UNRESOLVED_IMPORT')
    groups.set(key, row)
  }
  for (const key of batchOnly) groups.delete(key)
  for (const row of groups.values()) {
    if (!require('./account-mapping-policy').compatibleMapping({ ...row, mappingScope: 'history' }) ||
        row.eventStatus !== 'posted') throw importError('UNRESOLVED_IMPORT')
    const before = await readMapping(connection, uid, 'account', row)
    await connection.execute(
      `INSERT INTO catledger_import_account_mappings
         (uid, mapping_id, source_type, payment_method_key, payment_method_hint,
          mapping_action, account_id, binding_json, disabled_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)
       ON DUPLICATE KEY UPDATE payment_method_hint = VALUES(payment_method_hint),
         mapping_action = VALUES(mapping_action), account_id = VALUES(account_id),
         binding_json = VALUES(binding_json), disabled_at = NULL, version = version + 1`,
      [uid, randomUUID(), row.sourceType, row.paymentMethodKey, row.paymentMethodHint,
        row.mappingAction, row.accountId, JSON.stringify(binding.bindingFor(row))]
    )
    audit.push({ before, after: await readMapping(connection, uid, 'account', row) })
  }
  return audit
}

async function promoteCategoryMappings(connection, uid, updateId) {  const [rows] = await connection.execute(
    `SELECT source.source_type_snapshot AS sourceType,
            event.category_id AS categoryId,
            import_row.transaction_type_raw AS rawTransactionType,
            import_row.counterparty_raw AS counterparty, import_row.item_raw AS item
       FROM catledger_economic_events event
       JOIN catledger_event_evidence evidence
         ON evidence.uid = event.uid AND evidence.update_id = event.update_id
        AND evidence.event_id = event.event_id AND evidence.evidence_role <> 'discarded'
       JOIN catledger_import_rows import_row
         ON import_row.uid = evidence.uid AND import_row.row_id = evidence.row_id
       JOIN catledger_finance_update_sources source
         ON source.uid = import_row.uid AND source.update_id = event.update_id
        AND source.batch_id = import_row.batch_id
      WHERE event.uid = ? AND event.update_id = ? AND event.status = 'posted'
        AND event.economic_nature IN ('income', 'expense', 'fee')
        AND event.category_id IS NOT NULL
      ORDER BY source.source_type_snapshot, import_row.row_id`,
    [uid, updateId]
  )
  const audit = []
  for (const mapping of categoryMappingCandidates(rows)) {
    const before = await readMapping(connection, uid, 'category', mapping)
    if (!mapping.categoryId) {
      // 同一具体证据在本批有不同决定时，使旧记忆失效，不能继续抢先命中。
      if (before && !before.disabledAt) {
        await connection.execute(`UPDATE catledger_import_category_mappings
          SET disabled_at = CURRENT_TIMESTAMP(3), version = version + 1
          WHERE uid = ? AND source_type = ? AND alias_key = ?`, [uid, mapping.sourceType, mapping.aliasKey])
        audit.push({ before, after: await readMapping(connection, uid, 'category', mapping) })
      }
      continue
    }
    await connection.execute(
      `INSERT INTO catledger_import_category_mappings
         (uid, mapping_id, source_type, alias_key, alias_key_version, category_id)
       VALUES (?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE category_id = VALUES(category_id), alias_key_version = VALUES(alias_key_version), disabled_at = NULL, version = version + 1`,
      [uid, randomUUID(), mapping.sourceType, mapping.aliasKey, CATEGORY_ALIAS_VERSION, mapping.categoryId]
    )
    audit.push({ before, after: await readMapping(connection, uid, 'category', mapping) })
  }
  return audit
}

// 把「元」金额字符串（如 8137.39 / 8137 / 8,137.3）转成整数分；非法返回 null。不用浮点求和。
function yuanToMinor(value) {
  const text = String(value == null ? '' : value).replace(/,/gu, '').trim()
  const matched = text.match(/^(\d+)(?:\.(\d{1,2}))?$/u)
  if (!matched) return null
  return matched[1] + (matched[2] || '').padEnd(2, '0')
}

// 把信用卡账单表头区的汇总数（本期应还/最低/到期日/周期）写回该来源绑定的负债账户。
// 只在入账事务内、按已 posted 事件的绑定账户写入；解析时未识别到的字段保持原值，不擦除。
// 账单账户由该批次的银行信用卡来源与账户映射确定，取最近一期账单覆盖即可。
async function applyStatementSnapshot(connection, uid, updateId) {
  const [rows] = await connection.execute(
    `SELECT DISTINCT account.account_id AS accountId,
            JSON_UNQUOTE(JSON_EXTRACT(batch.analysis_json, '$.statement.statementDueMinor')) AS statementDueMinor,
            JSON_UNQUOTE(JSON_EXTRACT(batch.analysis_json, '$.statement.statementMinimumMinor')) AS statementMinimumMinor,
            JSON_UNQUOTE(JSON_EXTRACT(batch.analysis_json, '$.statement.statementDueDate')) AS statementDueDate,
            JSON_UNQUOTE(JSON_EXTRACT(batch.analysis_json, '$.statement.statementCycle')) AS statementCycle
       FROM catledger_import_batches batch
       JOIN catledger_finance_update_sources s
         ON s.uid = batch.uid AND s.batch_id = batch.batch_id AND s.update_id = ?
       JOIN catledger_economic_events event
         ON event.uid = s.uid AND event.update_id = s.update_id AND event.status = 'posted'
       JOIN catledger_event_evidence evidence
         ON evidence.uid = event.uid AND evidence.update_id = event.update_id
        AND evidence.event_id = event.event_id AND evidence.evidence_role <> 'discarded'
       JOIN catledger_import_rows import_row
         ON import_row.uid = evidence.uid AND import_row.row_id = evidence.row_id
        AND import_row.batch_id = batch.batch_id
       JOIN catledger_import_account_mappings mapping
         ON mapping.uid = s.uid AND mapping.source_type = s.source_type_snapshot
        AND mapping.payment_method_key = import_row.payment_method_key AND mapping.mapping_action = 'account'
       JOIN catledger_accounts account ON account.uid = mapping.uid AND account.account_id = mapping.account_id
      WHERE batch.uid = ? AND s.source_type_snapshot = 'bank'
        AND JSON_UNQUOTE(JSON_EXTRACT(batch.analysis_json, '$.bankMapping.statementKind')) = 'credit'
        AND JSON_EXTRACT(batch.analysis_json, '$.statement') IS NOT NULL
        AND account.nature = 'liability' AND account.archived_at IS NULL`,
    [updateId, uid]
  )
  const seen = new Set()
  for (const row of rows) {
    if (!row.accountId || seen.has(row.accountId)) continue
    seen.add(row.accountId)
    const columns = [], values = []
    const dueMinor = yuanToMinor(row.statementDueMinor)
    if (dueMinor != null) { columns.push('statement_due_minor = ?'); values.push(dueMinor) }
    const minimumMinor = yuanToMinor(row.statementMinimumMinor)
    if (minimumMinor != null) { columns.push('statement_minimum_minor = ?'); values.push(minimumMinor) }
    if (row.statementDueDate != null && /^\d{4}-\d{2}-\d{2}$/u.test(String(row.statementDueDate))) {
      columns.push('statement_due_date = ?'); values.push(row.statementDueDate)
    }
    if (row.statementCycle != null && String(row.statementCycle).length > 0) {
      columns.push('statement_cycle = ?'); values.push(String(row.statementCycle).slice(0, 40))
    }
    if (!columns.length) continue
    const cycle = String(row.statementCycle || '')
    const matched = /^(\d{4})(\d{2})(\d{2})-(\d{4})(\d{2})(\d{2})$/.exec(cycle)
    if (matched) {
      columns.push('statement_asof_at = ?')
      values.push(`${matched[4]}-${matched[5]}-${matched[6]} 23:59:59`)
    } else {
      columns.push('statement_asof_at = CURRENT_TIMESTAMP(3)')
    }
    columns.push('version = version + 1')
    await connection.execute(
      `UPDATE catledger_accounts SET ${columns.join(', ')} WHERE uid = ? AND account_id = ?`,
      [...values, uid, row.accountId]
    )
  }
}

async function existingTransactionsForUpdate(connection, uid, updateId) {
  const [rows] = await connection.execute(
    // 从当前批次证据经身份索引查询历史链接，一次读取后按事件保留最早有效链接。
    `SELECT STRAIGHT_JOIN ee.event_id AS eventId, linked.transaction_id AS transactionId, t.version, linked.created_at AS createdAt
        FROM catledger_event_evidence ee FORCE INDEX (idx_catledger_event_evidence_update_event)
        JOIN catledger_import_rows source_row
          ON source_row.uid = ee.uid AND source_row.row_id = ee.row_id
        JOIN catledger_import_rows prior_row FORCE INDEX (idx_catledger_import_rows_identity)
          ON prior_row.uid = source_row.uid AND prior_row.identity_id = source_row.identity_id
        JOIN catledger_event_evidence prior_evidence FORCE INDEX (idx_catledger_event_evidence_row)
          ON prior_evidence.uid = prior_row.uid AND prior_evidence.row_id = prior_row.row_id
         AND prior_evidence.evidence_role <> 'discarded'
        JOIN catledger_economic_event_transactions linked FORCE INDEX (uk_catledger_event_transaction_role)
          ON linked.uid = prior_evidence.uid AND linked.event_id = prior_evidence.event_id
         AND linked.superseded_at IS NULL
         AND linked.role IN ('primary', 'refund_transaction', 'repayment_allocation', 'payment_allocation', 'historical_primary')
        JOIN catledger_transactions t
          ON t.uid = linked.uid AND t.transaction_id = linked.transaction_id AND t.deleted_at IS NULL
       WHERE ee.uid = ? AND ee.update_id = ?
         AND ee.evidence_role <> 'discarded' AND source_row.identity_id IS NOT NULL
     ORDER BY createdAt, linked.link_id FOR UPDATE`,
    [uid, updateId]
  )
  const existing = new Map()
  for (const row of rows) if (!existing.has(row.eventId)) existing.set(row.eventId, row)
  return existing
}

function noteForEvent(event) {
  const text = effectiveText(event)
  const values = [event.item, text.counterparty, text.note]
    .map((value) => String(value || '').normalize('NFKC').trim())
    .filter(Boolean)
  return [...new Set(values)].join(' · ').slice(0, 200) || null
}

async function originalTransactionIdForRefund(connection, uid, updateId, eventId) {
  const [direct] = await connection.execute(
    `SELECT transaction_id AS transactionId
       FROM catledger_economic_event_transactions
      WHERE uid = ? AND update_id = ? AND event_id = ? AND role = 'refund_original'
      LIMIT 1`,
    [uid, updateId, eventId]
  )
  if (direct[0]) return direct[0].transactionId
  const [related] = await connection.execute(
    `SELECT tx.transaction_id AS transactionId
       FROM catledger_economic_event_relations relation_row
       JOIN catledger_economic_event_transactions tx
         ON tx.uid = relation_row.uid AND tx.update_id = relation_row.update_id
        AND tx.event_id = relation_row.target_event_id
      WHERE relation_row.uid = ? AND relation_row.update_id = ?
        AND relation_row.source_event_id = ? AND relation_row.relation_type = 'refund_of'
        AND relation_row.status = 'confirmed'
        AND tx.role IN ('primary', 'historical_primary')
      LIMIT 1`,
    [uid, updateId, eventId]
  )
  return related[0] ? related[0].transactionId : null
}

async function validateRefundAmount(connection, uid, originalTransactionId, amountMinor, utcAt) {
  await assertNoLoanTransactions(connection, uid, [originalTransactionId])
  const [originals] = await connection.execute(
    `SELECT amount_minor AS amountMinor, occurred_at_utc AS utcAt, category_id AS categoryId FROM catledger_transactions
      WHERE uid = ? AND transaction_id = ? AND type = 'expense' AND deleted_at IS NULL
      LIMIT 1 FOR UPDATE`,
    [uid, originalTransactionId]
  )
  if (!originals[0] || String(originals[0].utcAt) > String(utcAt)) throw importError('UNRESOLVED_IMPORT')
  const [[refunds]] = await connection.execute(
    `SELECT COALESCE(SUM(amount_minor), 0) AS refundedMinor
       FROM catledger_transactions
      WHERE uid = ? AND original_transaction_id = ? AND type = 'refund' AND deleted_at IS NULL`,
    [uid, originalTransactionId]
  )
  if (BigInt(String(refunds.refundedMinor)) + BigInt(amountMinor) > BigInt(String(originals[0].amountMinor))) {
    throw importError('UNRESOLVED_IMPORT')
  }
  return originals[0]
}

function transactionDraft(event, originalTransactionId) {
  const ordinaryType = event.economicNature === ECONOMIC_NATURE.INCOME ? 'income' : 'expense'
  if ([ECONOMIC_NATURE.INCOME, ECONOMIC_NATURE.EXPENSE, ECONOMIC_NATURE.FEE].includes(event.economicNature)) {
    return {
      type: ordinaryType,
      sourceAccountId: ordinaryType === 'expense' ? event.ledgerAccountId : null,
      destinationAccountId: ordinaryType === 'income' ? event.ledgerAccountId : null,
      categoryId: event.categoryId,
      originalTransactionId: null
    }
  }
  if (event.economicNature === ECONOMIC_NATURE.REFUND) {
    return {
      type: 'refund', sourceAccountId: null, destinationAccountId: event.ledgerAccountId,
      categoryId: null, originalTransactionId
    }
  }
  if ([ECONOMIC_NATURE.INTERNAL_TRANSFER, ECONOMIC_NATURE.REPAYMENT, ECONOMIC_NATURE.BORROW].includes(event.economicNature)) {
    const route = funds(event)
    return {
      type: 'transfer',
      sourceAccountId: route.sourceAccountId,
      destinationAccountId: route.destinationAccountId,
      categoryId: null,
      originalTransactionId: null
    }
  }
  throw importError('UNRESOLVED_IMPORT')
}

function transactionDrafts(event, originalTransactionId) {
  if (require('./account-ownership-review-policy').pending(event).length) throw importError('UNRESOLVED_IMPORT')
  // 此标记只能由入账事务在核实“信用卡账单 + credit 账户”后设置。
  // 普通银行贷款本金仍走下面原有真实资金转账逻辑。
  if (event.confirmedCreditInstallmentPrincipal === true || event.confirmedInstallmentRegistration === true) return []
  if (repaymentChannel.resolutionFor(event)) return repaymentChannel.drafts(event)
  if (event.fieldSources?.loanRepayment || event.fieldSources?.editorOverrides?.incompleteRepayment) throw importError('UNRESOLVED_IMPORT')
  const plan = eventAllocation(event)
  if (!plan.valid) throw importError('UNRESOLVED_IMPORT')
  if (plan.kind !== 'none') return allocationTransactionDrafts(event, plan)
  return [{
    ...transactionDraft(event, originalTransactionId),
    amountMinor: event.amountMinor,
    role: event.economicNature === ECONOMIC_NATURE.REFUND ? 'refund_transaction' : 'primary'
  }]
}

async function createTransactions(connection, uid, updateId, event) {
  let originalTransactionId = null
  let original = null
  if (event.economicNature === ECONOMIC_NATURE.REFUND) {
    originalTransactionId = await originalTransactionIdForRefund(connection, uid, updateId, event.eventId)
    if (!originalTransactionId && !hasPendingRefundRelation(event)) throw importError('UNRESOLVED_IMPORT')
    if (originalTransactionId) original = await validateRefundAmount(connection, uid, originalTransactionId, event.amountMinor, event.utcAt)
  }
  const created = []
  for (const draft of transactionDrafts(event, originalTransactionId)) {
    if (original) draft.categoryId = original.categoryId
    const transactionId = randomUUID()
    await connection.execute(
      `INSERT INTO catledger_transactions
         (uid, transaction_id, type, source_account_id, destination_account_id,
          category_id, original_transaction_id, amount_minor, occurred_local_date,
          occurred_local_at, timezone_offset_minutes, occurred_at_utc, note, origin, creation_provenance_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'import', JSON_OBJECT('kind','independent'))`,
      [
        uid, transactionId, draft.type, draft.sourceAccountId, draft.destinationAccountId,
        draft.categoryId, draft.originalTransactionId, draft.amountMinor, event.localDate,
        event.localAt, event.timezoneOffsetMinutes, event.utcAt, noteForEvent(event)
      ]
    )
    created.push({ transactionId, role: draft.role })
  }
  return created
}

async function linkEventTransaction(connection, uid, updateId, event, transactionId, creationMethod, transactionVersion = 1, role = null) {
  const linkRole = role || (event.economicNature === ECONOMIC_NATURE.REFUND ? 'refund_transaction' : 'primary')
  await connection.execute(
    `INSERT INTO catledger_economic_event_transactions
       (uid, link_id, update_id, event_id, transaction_id, role,
        creation_method, rule_version, transaction_version)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'event-transaction-link-v2', ?)`,
    [uid, randomUUID(), updateId, event.eventId, transactionId, linkRole, creationMethod, transactionVersion]
  )
}

async function postInTransaction(connection, uid, data, requestDigest) {
  const updateId = validateUuid(data.updateId), version = validateVersion(data.version)
  const update = await selectUpdate(connection, uid, updateId, { forUpdate: true })
  if (update.status === 'posted') return commandResult(connection, uid, updateId, data)
  if (update.status !== 'review' || Number(update.version) !== version || update.planVersion !== PLAN_VERSION) {
    throw importError('CONFLICT')
  }
  const [[openIssues]] = await connection.execute(
    `SELECT COUNT(*) AS count FROM catledger_review_issues
      WHERE uid = ? AND update_id = ? AND status = 'open' AND blocking = 1
        AND issue_type <> 'category_assignment'`,
    [uid, updateId]
  )
  if (Number(openIssues.count) !== 0) throw importError('UNRESOLVED_IMPORT')
  const events = await selectPostingEvents(connection, uid, updateId)
  if (events.length !== Number(update.finalEventCount)) throw importError('UNRESOLVED_IMPORT')
  const coverageEvidence = await selectCoverageEvidence(connection, uid, updateId)
  const coverage = buildCoverageReport({
    sources: await selectSources(connection, uid, updateId), events, ...coverageEvidence
  })
  if (!coverage.rowConservationPassed) throw importError('UNRESOLVED_IMPORT')
  const ready = events.filter((event) => [EVENT_STATUS.READY, EVENT_STATUS.NEEDS_ACTION].includes(event.status))
  await assertIdentityIntegrity(connection, uid, updateId, ready.map(event => event.eventId))
  const channelEvents = ready.filter(repaymentChannel.resolutionFor)
  if (channelEvents.length) {
    const hydrated = await require('./review/bank-channel-hydration').hydrate(connection, uid, updateId, channelEvents)
    if (hydrated.some(event => !repaymentChannel.postingEvidenceValid(event, event.relationEvidence.rows))) throw importError('UNRESOLVED_IMPORT')
  }
  const contexts = await loadEventContexts(connection, uid, updateId)
  for (const event of ready) {
    const evaluated = evaluatePostability(event, contexts.get(event.eventId))
    if (evaluated.status !== EVENT_STATUS.READY) throw importError('UNRESOLVED_IMPORT')
  }
  await require('./historical-duplicates').assertHistoricalReviewsCurrent(connection, uid, updateId)
  // Draft accounts are assigned stable future IDs during review, but the
  // formal Account rows are created only after the user starts posting.
  // This transaction also owns every later transaction/link/state write,
  // so any failure removes the accounts again with the full rollback.
  const newAccounts = await materializeAccountDrafts(connection, uid, updateId, await reachableDraftIds(connection, uid, updateId, ready))
  const lockedAccounts = await lockAccountsAndCategories(connection, uid, ready)
  const cashBalancesBeforePost = await queryCashBalances(connection, uid, lockedAccounts)
  const identities = await lockEvidenceIdentities(connection, uid, updateId)
  const history = await existingTransactionsForUpdate(connection, uid, updateId)
  // 已纳入贷款整组的来源不能再被另一批次只复用其中一项，否则更正/撤销会留下外部半组依赖。
  await assertNoLoanTransactions(connection, uid, [...history.values()].map(row => row.transactionId))

  const postingId = randomUUID()
  await connection.execute(
    `INSERT INTO catledger_finance_update_postings
       (uid, posting_id, update_id, request_digest, state, selected_event_count)
     VALUES (?, ?, ?, ?, 'running', ?)`,
    [uid, postingId, updateId, requestDigest, ready.length]
  )
  const appliedVersion = version + 1
  const actionId = await insertAction(connection, uid, {
    updateId,
    expectedVersion: version,
    appliedVersion,
    actionType: 'post_all_ready',
    requestDigest,
    reasons: ['finance_update_posted']
  })
  const [postingState] = await connection.execute(
    `UPDATE catledger_finance_updates
        SET status = 'posting', current_action_id = ?
      WHERE uid = ? AND update_id = ? AND version = ? AND status = 'review'`,
    [actionId, uid, updateId, version]
  )
  if (postingState.affectedRows !== 1) throw importError('CONFLICT')

  let created = 0, reused = 0, refundContext = null
  const transactionRows = [], linkRows = [], newByIdentity = new Map(), installmentRows = [], installmentInBatch = new Map()
  const installmentStore = require('./installment-items')
  const planClaims = new Map(), bySourceRow = require('./installment-business').indexByRow(events)
  async function flush() {
    await insertMany(connection, `INSERT INTO catledger_transactions
      (uid, transaction_id, type, source_account_id, destination_account_id, category_id, original_transaction_id,
       amount_minor, occurred_local_date, occurred_local_at, timezone_offset_minutes, occurred_at_utc, note, origin, creation_provenance_json) VALUES`, transactionRows.map(row=>[...row,JSON.stringify({kind:'independent'})]))
    await insertMany(connection, `INSERT INTO catledger_economic_event_transactions
      (uid, link_id, update_id, event_id, transaction_id, role, creation_method, rule_version, transaction_version) VALUES`, linkRows)
    transactionRows.length = 0; linkRows.length = 0
  }
  for (const event of ready) {
    event.postingId = postingId
    const eventIdentities = identities.get(event.eventId) || []
    const inBatch = eventIdentities.map(id => newByIdentity.get(id)).filter(Boolean).sort((a, b) => a.order - b.order)[0]
    const hint = require('./installment-business').hintOf(event)
    const candidate = hint && hint.role === 'disbursement' && bySourceRow.get(hint.partnerRowId)
    const partner = candidate && require('./installment-business').hiddenOffset(candidate, bySourceRow) ? candidate : null
    await require('./installment-plan-store').recordPlan(connection, uid, event,
      eventIdentities.concat(partner ? identities.get(partner.eventId) || [] : []), planClaims)
    if (require('./installment-business').isRegistration(event)) {
      if (!require('./installment-business').hasPlan(event)) throw importError('UNRESOLVED_IMPORT')
      event.confirmedInstallmentRegistration = true
    }
    // prepareImport 在服务端核对账户 type=credit，其他账户拒绝该分期账单路径。
    const prepared = await installmentStore.prepareImport(connection,uid,event,eventIdentities)
    // 分期本金默认只保存来源；用户改判成支出、费用或收入时按实际流水入账，不能跳过交易。
    if (prepared && prepared.creditStatement===true && prepared.component==='principal' &&
      event.economicNature===ECONOMIC_NATURE.REPAYMENT) event.confirmedCreditInstallmentPrincipal=true
    const installmentKey = prepared && (prepared.loanId || prepared.referenceKey || prepared.identityId)
      ? [prepared.accountId,prepared.loanId || prepared.referenceKey || prepared.identityId,prepared.periodNumber,prepared.component].join(':') : null
    const sameInstallment = installmentKey && installmentInBatch.get(installmentKey)
    if (sameInstallment) {
      if (prepared.component!=='principal' && sameInstallment.eventId!==prepared.eventId && (!prepared.identityId || prepared.identityId!==sameInstallment.identityId)) throw importError('LOAN_SOURCE_MISMATCH')
      if (sameInstallment.amountMinor!==prepared.amountMinor) throw importError('LOAN_SOURCE_MISMATCH')
      if (prepared.identityId && prepared.identityId===sameInstallment.identityId) prepared.existingItem=sameInstallment
      prepared.canonicalItem=sameInstallment
      prepared.reuseTransactionId=sameInstallment.transactionId
      prepared.reuseTransactionVersion=sameInstallment.transactionVersion
    }
    const existing = history.get(event.eventId) || inBatch || prepared && prepared.reuseTransactionId &&
      {transactionId:prepared.reuseTransactionId,version:prepared.reuseTransactionVersion}
    const allocation = isAggregateRepayment(event) || paymentResolutionForEvent(event).valid || Boolean(repaymentChannel.resolutionFor(event))
    if (allocation && existing) throw importError('IDENTITY_CONFLICT')
    let transactions
    if(event.confirmedInstallmentRegistration || prepared&&prepared.skipFinancial){if(existing)throw importError('LOAN_SOURCE_MISMATCH');transactions=[]}
    else if (existing) { transactions = [{ transactionId: existing.transactionId, role: event.economicNature === ECONOMIC_NATURE.REFUND ? 'refund_transaction' : 'primary' }]; reused += 1 }
    else if (event.economicNature === ECONOMIC_NATURE.REFUND) {
      if (!refundContext) {
        await flush()
        refundContext = await loadRefundPostingContext(connection, uid, updateId,
          ready.filter(item => item.economicNature === ECONOMIC_NATURE.REFUND).map(item => item.eventId))
      }
      const original = refundContext.take(event)
      transactions = transactionDrafts(event, original && original.transactionId).map(draft => {
        const transactionId = randomUUID()
        transactionRows.push([uid, transactionId, draft.type, draft.sourceAccountId, draft.destinationAccountId,
          original ? original.categoryId : draft.categoryId, draft.originalTransactionId, draft.amountMinor, event.localDate,
          event.localAt, event.timezoneOffsetMinutes, event.utcAt, noteForEvent(event), 'import'])
        return { transactionId, role: draft.role,...(draft.chargeId?{chargeId:draft.chargeId}:{}) }
      })
      created += transactions.length
    } else {
      transactions = transactionDrafts(event, null).map(draft => {
        const transactionId = randomUUID()
        transactionRows.push([uid, transactionId, draft.type, draft.sourceAccountId, draft.destinationAccountId,
          draft.categoryId, draft.originalTransactionId, draft.amountMinor, event.localDate, event.localAt,
          event.timezoneOffsetMinutes, event.utcAt, noteForEvent(event), 'import'])
        return { transactionId, role: draft.role,...(draft.chargeId?{chargeId:draft.chargeId}:{}) }
      })
      created += transactions.length
    }
    for (const transaction of transactions) linkRows.push([uid, randomUUID(), updateId, event.eventId,
      transaction.transactionId, transaction.role, existing ? 'reused' : 'created', 'event-transaction-link-v2', existing ? Number(existing.version) : 1])
    if (prepared) {
      const transactionId=transactions[0] && transactions[0].transactionId
      installmentRows.push({prepared,transactionId})
      if (installmentKey && !sameInstallment) installmentInBatch.set(installmentKey,{...prepared,transactionId,transactionVersion:existing?Number(existing.version):1})
    }
    // 同批后续证据仍可复用刚创建/已复用的交易，与逐笔查询语义一致。
    if (transactions.length) {
      const first = { transactionId: transactions[0].transactionId, version: existing ? Number(existing.version) : 1, order: newByIdentity.size }
      for (const id of eventIdentities) if (!newByIdentity.has(id)) newByIdentity.set(id, first)
    }
  }
  await flush()
  await updateEvents(connection, uid, updateId, ['state', 'status', 'version'],
    ready.map(event => [event.eventId, event.version, 'posted', 'posted', event.version + 1]))
  for (const item of installmentRows) await installmentStore.persistImport(connection,uid,item.prepared,item.transactionId)
  await installmentStore.persistReviewedImports(connection,uid,updateId,events,identities)

  // Imported transactions, newly materialized accounts and every state
  // transition still belong to this transaction. A cash deficit aborts
  // the whole FinanceUpdate and rolls every formal write back together.
  await assertCashBalancesNotWorsened(connection, uid, lockedAccounts, cashBalancesBeforePost)

  await connection.execute(
    `UPDATE catledger_review_issues
        SET status = 'superseded', blocking = 0, version = version + 1
      WHERE uid = ? AND update_id = ? AND status = 'open' AND issue_type = 'category_assignment'`,
    [uid, updateId]
  )

  // Review only records mapping intent in the FinanceUpdate draft. The
  // reusable ledger rule crosses the write barrier only inside this same
  // all-or-nothing posting transaction.
  const accountMappings = await promoteAccountMappings(connection, uid, updateId)
  await applyStatementSnapshot(connection, uid, updateId)
  const categoryMappings = await promoteCategoryMappings(connection, uid, updateId)
  await connection.execute(`UPDATE catledger_finance_updates SET side_effects_json = ? WHERE uid = ? AND update_id = ?`,
    [JSON.stringify({ version: MAINTENANCE_POLICY_VERSION, accounts: newAccounts.map((row) => ({ accountId: row.accountId, version: 1 })),
      accountMappings, categoryMappings }), uid, updateId])

  await connection.execute(
    `UPDATE catledger_finance_update_postings
        SET state = 'completed', created_transaction_count = ?,
            reused_transaction_count = ?, completed_at = CURRENT_TIMESTAMP(3)
      WHERE uid = ? AND posting_id = ?`,
    [created, reused, uid, postingId]
  )
  await connection.execute(
    `UPDATE catledger_import_batches b
     JOIN catledger_finance_update_sources s
       ON s.uid = b.uid AND s.batch_id = b.batch_id
        SET b.state = 'committed', b.pending_row_count = 0,
            b.posted_row_count = b.valid_row_count,
            b.updated_at = CURRENT_TIMESTAMP(3)
      WHERE s.uid = ? AND s.update_id = ?`,
    [uid, updateId]
  )
  await connection.execute(
    `UPDATE catledger_import_files f
     JOIN catledger_finance_update_sources s
       ON s.uid = f.uid AND s.import_id = f.import_id
        SET f.state = 'committed', f.version = f.version + 1, f.error_code = NULL
      WHERE s.uid = ? AND s.update_id = ? AND f.state = 'review_ready'`,
    [uid, updateId]
  )
  const [completed] = await connection.execute(
    `UPDATE catledger_finance_updates
        SET status = 'posted', version = ?, posted_event_count = posted_event_count + ?,
            ready_event_count = 0, current_action_id = ?
      WHERE uid = ? AND update_id = ? AND version = ? AND status = 'posting'
        AND needs_action_event_count = 0`,
    [appliedVersion, ready.length, actionId, uid, updateId, version]
  )
  if (completed.affectedRows !== 1) throw importError('CONFLICT')
  return commandResult(connection, uid, updateId, data)
}

function createFinanceUpdatePosting({ getPool }) {
  async function post(context) {
    if (context.data.protocolVersion === 3) return require('./local-review-submit').post({ getPool, ...context }, postInTransaction)
    validateUuid(context.data.updateId); validateVersion(context.data.version)
    if (context.data.mode != null && context.data.mode !== 'all_ready') throw importError('VALIDATION_ERROR')
    return executeIdempotentMutation({ getPool, ...context, action: 'financeUpdates.post', operation: postInTransaction })
  }
  return { post }
}

module.exports = {
  existingTransactionsForUpdate,
  applyStatementSnapshot,
  createTransactions,
  linkEventTransaction,
  lockAccountsAndCategories,
  eventContext,
  categoryMappingCandidates,
  createFinanceUpdatePosting,
  postInTransaction,
  noteForEvent,
  postingEvent,
  transactionDraft,
  transactionDrafts
}
