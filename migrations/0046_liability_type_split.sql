-- ACC-TYPE-20261116: 旧 other_liability 拆分与审计。
-- 只迁移可证明数字不变的账户；其余保留 other_liability 等待用户确认，不能靠猜测把信用卡/贷款混为一谈。
-- 迁移可重入：审计表使用 IF NOT EXISTS，日志使用唯一键 upsert，UPDATE 只处理仍是 other_liability 的行。
CREATE TABLE IF NOT EXISTS catledger_account_type_migration_log (
  uid CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  account_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  old_type VARCHAR(24) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  new_type VARCHAR(24) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  rule VARCHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  details_json JSON DEFAULT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (uid, account_id, rule),
  KEY idx_catledger_account_type_migration_account (uid, account_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 可迁移为 loan：有有效 installment 计划，且没有任何 statement 数据，且没有 borrowing 贷款。
INSERT INTO catledger_account_type_migration_log
  (uid, account_id, old_type, new_type, rule, details_json)
SELECT a.uid, a.account_id, 'other_liability', 'loan', 'installment_only',
  JSON_OBJECT('has_statement', FALSE, 'has_installment', TRUE, 'has_borrowing', FALSE)
FROM catledger_accounts a
WHERE a.type='other_liability' AND a.nature='liability'
  AND a.statement_due_minor IS NULL AND a.statement_minimum_minor IS NULL
  AND a.statement_due_date IS NULL AND a.statement_cycle IS NULL
  AND EXISTS (
    SELECT 1 FROM catledger_loans l
    WHERE l.uid=a.uid AND l.account_id=a.account_id
      AND l.kind='installment' AND l.deleted_at IS NULL AND l.archived_at IS NULL
      AND l.schedule_terms IS NOT NULL AND l.schedule_method IS NOT NULL
      AND (l.installment_setup_json IS NOT NULL OR (l.baseline_principal_minor IS NOT NULL AND l.baseline_principal_minor<>0))
  )
  AND NOT EXISTS (
    SELECT 1 FROM catledger_loans b
    WHERE b.uid=a.uid AND b.account_id=a.account_id
      AND b.deleted_at IS NULL AND b.archived_at IS NULL AND b.kind='borrowing'
  )
ON DUPLICATE KEY UPDATE old_type=VALUES(old_type), new_type=VALUES(new_type), details_json=VALUES(details_json);

UPDATE catledger_accounts a
SET type='loan'
WHERE a.type='other_liability' AND a.nature='liability'
  AND a.statement_due_minor IS NULL AND a.statement_minimum_minor IS NULL
  AND a.statement_due_date IS NULL AND a.statement_cycle IS NULL
  AND EXISTS (
    SELECT 1 FROM catledger_loans l
    WHERE l.uid=a.uid AND l.account_id=a.account_id
      AND l.kind='installment' AND l.deleted_at IS NULL AND l.archived_at IS NULL
      AND l.schedule_terms IS NOT NULL AND l.schedule_method IS NOT NULL
      AND (l.installment_setup_json IS NOT NULL OR (l.baseline_principal_minor IS NOT NULL AND l.baseline_principal_minor<>0))
  )
  AND NOT EXISTS (
    SELECT 1 FROM catledger_loans b
    WHERE b.uid=a.uid AND b.account_id=a.account_id
      AND b.deleted_at IS NULL AND b.archived_at IS NULL AND b.kind='borrowing'
  );

-- 可迁移为 borrow：没有任何有效贷款，也没有任何 statement 数据；manual_debt_minor 保持 NULL。
INSERT INTO catledger_account_type_migration_log
  (uid, account_id, old_type, new_type, rule, details_json)
SELECT a.uid, a.account_id, 'other_liability', 'borrow', 'no_loan_no_statement',
  JSON_OBJECT('has_statement', FALSE, 'has_installment', FALSE, 'has_borrowing', FALSE)
FROM catledger_accounts a
WHERE a.type='other_liability' AND a.nature='liability'
  AND a.statement_due_minor IS NULL AND a.statement_minimum_minor IS NULL
  AND a.statement_due_date IS NULL AND a.statement_cycle IS NULL
  AND NOT EXISTS (
    SELECT 1 FROM catledger_loans l
    WHERE l.uid=a.uid AND l.account_id=a.account_id
      AND l.deleted_at IS NULL AND l.archived_at IS NULL AND l.kind IN ('installment','borrowing')
  )
ON DUPLICATE KEY UPDATE old_type=VALUES(old_type), new_type=VALUES(new_type), details_json=VALUES(details_json);

UPDATE catledger_accounts a
SET type='borrow'
WHERE a.type='other_liability' AND a.nature='liability'
  AND a.statement_due_minor IS NULL AND a.statement_minimum_minor IS NULL
  AND a.statement_due_date IS NULL AND a.statement_cycle IS NULL
  AND NOT EXISTS (
    SELECT 1 FROM catledger_loans l
    WHERE l.uid=a.uid AND l.account_id=a.account_id
      AND l.deleted_at IS NULL AND l.archived_at IS NULL AND l.kind IN ('installment','borrowing')
  );

-- 其余仍为 other_liability 的账户进入待确认：statement 数据、borrowing、混合计划或缺失计划参数都保留旧口径。
INSERT INTO catledger_account_type_migration_log
  (uid, account_id, old_type, new_type, rule, details_json)
SELECT a.uid, a.account_id, 'other_liability', 'other_liability', 'needs_confirmation',
  JSON_OBJECT('has_statement', (a.statement_due_minor IS NOT NULL OR a.statement_minimum_minor IS NOT NULL OR a.statement_due_date IS NOT NULL OR a.statement_cycle IS NOT NULL),
    'has_installment', EXISTS (SELECT 1 FROM catledger_loans l WHERE l.uid=a.uid AND l.account_id=a.account_id AND l.deleted_at IS NULL AND l.archived_at IS NULL AND l.kind='installment'),
    'has_borrowing', EXISTS (SELECT 1 FROM catledger_loans b WHERE b.uid=a.uid AND b.account_id=a.account_id AND b.deleted_at IS NULL AND b.archived_at IS NULL AND b.kind='borrowing'))
FROM catledger_accounts a
WHERE a.type='other_liability' AND a.nature='liability'
ON DUPLICATE KEY UPDATE old_type=VALUES(old_type), new_type=VALUES(new_type), details_json=VALUES(details_json);
