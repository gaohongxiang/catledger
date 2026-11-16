-- ACC-OPEN-DATE-20261114: 负债账户资料新增「开户日期」（精确到日，选填可空，仅记录展示，不参与计算）。
-- 与账单日/还款日/额度同属负债账户资料；资产账户不得填写。可重入。
SET @catledger_has_account_open_date = (SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='catledger_accounts' AND COLUMN_NAME='open_date');
SET @catledger_account_open_date_sql = IF(@catledger_has_account_open_date=0,
  'ALTER TABLE catledger_accounts ADD COLUMN open_date DATE DEFAULT NULL', 'SELECT 1');
PREPARE catledger_account_open_date_stmt FROM @catledger_account_open_date_sql;
EXECUTE catledger_account_open_date_stmt;
DEALLOCATE PREPARE catledger_account_open_date_stmt;

-- 重建账单资料约束：在原三字段基础上加入 open_date；负债账户之外一律为空。
SET @catledger_has_account_billing_ck = (SELECT COUNT(*) FROM information_schema.TABLE_CONSTRAINTS
  WHERE CONSTRAINT_SCHEMA=DATABASE() AND TABLE_NAME='catledger_accounts' AND CONSTRAINT_NAME='chk_catledger_account_billing');
SET @catledger_account_billing_ck_drop = IF(@catledger_has_account_billing_ck>0,
  'ALTER TABLE catledger_accounts DROP CONSTRAINT chk_catledger_account_billing', 'SELECT 1');
PREPARE catledger_account_billing_ck_drop_stmt FROM @catledger_account_billing_ck_drop;
EXECUTE catledger_account_billing_ck_drop_stmt;
DEALLOCATE PREPARE catledger_account_billing_ck_drop_stmt;

ALTER TABLE catledger_accounts ADD CONSTRAINT chk_catledger_account_billing CHECK (
  (statement_day IS NULL OR statement_day BETWEEN 1 AND 31) AND
  (repayment_day IS NULL OR repayment_day BETWEEN 1 AND 31) AND
  (credit_limit_minor IS NULL OR credit_limit_minor <= 9223372036854775807) AND
  (nature = 'liability' OR (statement_day IS NULL AND repayment_day IS NULL AND credit_limit_minor IS NULL AND open_date IS NULL))
);
