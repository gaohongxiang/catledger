-- ACC-ASSET-20261116: 资产账户一次性快照回填。
-- 使用与 account-service.listAccountRows 相同的交易方向聚合，把当前账面余额固化为初始快照。
-- 之后资产显示不再依赖流水；负余额保留为 migration 来源，避免把历史透支静默改成 0。
-- 可重入：只处理 snapshot_balance_minor IS NULL 且不是用户快照的行。
UPDATE catledger_accounts a
LEFT JOIN (
  SELECT entries.uid,
         entries.account_id,
         SUM(entries.delta_minor) AS book_balance
    FROM (
      SELECT uid,
             destination_account_id AS account_id,
             CAST(amount_minor AS DECIMAL(20, 0)) AS delta_minor
        FROM catledger_transactions
       WHERE deleted_at IS NULL AND destination_account_id IS NOT NULL
      UNION ALL
      SELECT uid,
             source_account_id AS account_id,
             -CAST(amount_minor AS DECIMAL(20, 0)) AS delta_minor
        FROM catledger_transactions
       WHERE deleted_at IS NULL AND source_account_id IS NOT NULL
    ) entries
   GROUP BY entries.uid, entries.account_id
) b ON b.uid = a.uid AND b.account_id = a.account_id
SET snapshot_balance_minor = COALESCE(b.book_balance, 0),
    snapshot_asof_at = CURRENT_TIMESTAMP(3),
    snapshot_source = 'migration'
WHERE a.nature = 'asset'
  AND a.snapshot_balance_minor IS NULL
  AND (a.snapshot_source IS NULL OR snapshot_source = 'migration');
