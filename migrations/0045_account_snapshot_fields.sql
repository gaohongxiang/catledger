-- ACC-SNAPSHOT-20261116: 资产负债快照字段与约束。
-- 本迁移只增加可空列和 CHECK，不生成交易、不回填业务数据；0047 再单独做资产快照回填。
-- 迁移可重入：所有列和约束均以 information_schema 守卫后执行。
SET @catledger_has_account_available_limit = (SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='catledger_accounts' AND COLUMN_NAME='available_limit_minor');
SET @catledger_account_available_limit_sql = IF(@catledger_has_account_available_limit=0,
  'ALTER TABLE catledger_accounts ADD COLUMN available_limit_minor BIGINT UNSIGNED DEFAULT NULL', 'SELECT 1');
PREPARE catledger_account_available_limit_stmt FROM @catledger_account_available_limit_sql;
EXECUTE catledger_account_available_limit_stmt;
DEALLOCATE PREPARE catledger_account_available_limit_stmt;

SET @catledger_has_account_manual_debt = (SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='catledger_accounts' AND COLUMN_NAME='manual_debt_minor');
SET @catledger_account_manual_debt_sql = IF(@catledger_has_account_manual_debt=0,
  'ALTER TABLE catledger_accounts ADD COLUMN manual_debt_minor BIGINT UNSIGNED DEFAULT NULL', 'SELECT 1');
PREPARE catledger_account_manual_debt_stmt FROM @catledger_account_manual_debt_sql;
EXECUTE catledger_account_manual_debt_stmt;
DEALLOCATE PREPARE catledger_account_manual_debt_stmt;

SET @catledger_has_account_snapshot_balance = (SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='catledger_accounts' AND COLUMN_NAME='snapshot_balance_minor');
SET @catledger_account_snapshot_balance_sql = IF(@catledger_has_account_snapshot_balance=0,
  'ALTER TABLE catledger_accounts ADD COLUMN snapshot_balance_minor BIGINT DEFAULT NULL', 'SELECT 1');
PREPARE catledger_account_snapshot_balance_stmt FROM @catledger_account_snapshot_balance_sql;
EXECUTE catledger_account_snapshot_balance_stmt;
DEALLOCATE PREPARE catledger_account_snapshot_balance_stmt;

SET @catledger_has_account_snapshot_asof = (SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='catledger_accounts' AND COLUMN_NAME='snapshot_asof_at');
SET @catledger_account_snapshot_asof_sql = IF(@catledger_has_account_snapshot_asof=0,
  'ALTER TABLE catledger_accounts ADD COLUMN snapshot_asof_at DATETIME(3) DEFAULT NULL', 'SELECT 1');
PREPARE catledger_account_snapshot_asof_stmt FROM @catledger_account_snapshot_asof_sql;
EXECUTE catledger_account_snapshot_asof_stmt;
DEALLOCATE PREPARE catledger_account_snapshot_asof_stmt;

SET @catledger_has_account_snapshot_source = (SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='catledger_accounts' AND COLUMN_NAME='snapshot_source');
SET @catledger_account_snapshot_source_sql = IF(@catledger_has_account_snapshot_source=0,
  'ALTER TABLE catledger_accounts ADD COLUMN snapshot_source VARCHAR(16) DEFAULT NULL', 'SELECT 1');
PREPARE catledger_account_snapshot_source_stmt FROM @catledger_account_snapshot_source_sql;
EXECUTE catledger_account_snapshot_source_stmt;
DEALLOCATE PREPARE catledger_account_snapshot_source_stmt;

SET @catledger_has_account_statement_asof = (SELECT COUNT(*) FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='catledger_accounts' AND COLUMN_NAME='statement_asof_at');
SET @catledger_account_statement_asof_sql = IF(@catledger_has_account_statement_asof=0,
  'ALTER TABLE catledger_accounts ADD COLUMN statement_asof_at DATETIME(3) DEFAULT NULL', 'SELECT 1');
PREPARE catledger_account_statement_asof_stmt FROM @catledger_account_statement_asof_sql;
EXECUTE catledger_account_statement_asof_stmt;
DEALLOCATE PREPARE catledger_account_statement_asof_stmt;

-- 快照字段约束：只允许对应类型/性质使用；资产迁移回填允许负值，但必须有 migration 来源标记。
SET @catledger_has_account_snapshot_ck = (SELECT COUNT(*) FROM information_schema.TABLE_CONSTRAINTS
  WHERE CONSTRAINT_SCHEMA=DATABASE() AND TABLE_NAME='catledger_accounts' AND CONSTRAINT_NAME='chk_catledger_account_snapshot');
SET @catledger_account_snapshot_ck_sql = IF(@catledger_has_account_snapshot_ck=0,
  'ALTER TABLE catledger_accounts ADD CONSTRAINT chk_catledger_account_snapshot CHECK ((available_limit_minor IS NULL OR (type=''credit'' AND nature=''liability'' AND available_limit_minor <= 9223372036854775807)) AND (manual_debt_minor IS NULL OR (type=''borrow'' AND nature=''liability'' AND manual_debt_minor <= 9223372036854775807)) AND (snapshot_balance_minor IS NULL OR (nature=''asset'' AND (snapshot_balance_minor >= 0 OR snapshot_source=''migration''))) AND (snapshot_source IS NULL OR snapshot_source IN (''user'',''migration'')) AND (statement_asof_at IS NULL OR nature=''liability''))', 'SELECT 1');
PREPARE catledger_account_snapshot_ck_stmt FROM @catledger_account_snapshot_ck_sql;
EXECUTE catledger_account_snapshot_ck_stmt;
DEALLOCATE PREPARE catledger_account_snapshot_ck_stmt;
