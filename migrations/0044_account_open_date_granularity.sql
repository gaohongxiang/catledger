-- ACC-OPEN-DATE-20261114b: 开户日期允许只填到年、到月或到日，保留用户原文粒度。
-- 原 0043 用 DATE 只能存完整年月日，无法表达「2023」或「2023-03」。本迁移把 open_date 改为
-- VARCHAR(10) 存原文字符串（YYYY / YYYY-MM / YYYY-MM-DD），可重入；已将既有 DATE 值原样转字符串保留。
-- 校验仍由应用层负责粒度与真实性；本列只做账户资料、不参与任何计算，仍仅负债账户可填。
SET @catledger_open_date_type = (SELECT DATA_TYPE FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='catledger_accounts' AND COLUMN_NAME='open_date');
SET @catledger_open_date_alter = IF(@catledger_open_date_type IS NOT NULL AND @catledger_open_date_type <> 'varchar',
  'ALTER TABLE catledger_accounts MODIFY COLUMN open_date VARCHAR(10) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci DEFAULT NULL',
  'SELECT 1');
PREPARE catledger_open_date_alter_stmt FROM @catledger_open_date_alter;
EXECUTE catledger_open_date_alter_stmt;
DEALLOCATE PREPARE catledger_open_date_alter_stmt;
