-- 0040: users.plan_expires_at 部分索引 —— 计费扫描专用访问路径。
--
-- 现状：sweepBilling 每 60s 执行 `SELECT * FROM users ORDER BY id` 全表扫描，
--       在 JS 里过滤 account_status/plan_expires_at；随总用户数线性增长，
--       且把整行（含 password_hash / totp_secret）搬进内存。
-- 方案：计费扫描改用 listUsersDueForBilling（只投影 4 列 + 下推过滤），
--       此索引把该查询从 seq scan 变成 index scan。
--       部分索引只覆盖 plan_expires_at 非空的行（大多数用户该列为 NULL），
--       写入开销可忽略（档位变更才更新一次）。
CREATE INDEX IF NOT EXISTS idx_users_plan_expires_at
  ON users(plan_expires_at)
  WHERE plan_expires_at IS NOT NULL;
