-- 0039: subscriptions.subscription_id 唯一 —— 订阅幂等（并发 verify/webhook 双写防线）。
--
-- 现状：幂等靠"读→写"状态机，subscription_id 无唯一约束；并发同 id 请求会双写两行。
-- 方案：先清历史重复（每 subscription_id 保留 max(id)，与 updateSubscriptionBySubscriptionId
--       的"整组更新"及 sweepBilling 的 getActiveSubscription(max id) 视图一致），再建唯一索引。
DELETE FROM subscriptions a
USING subscriptions b
WHERE a.subscription_id = b.subscription_id
  AND a.subscription_id IS NOT NULL
  AND a.id < b.id;

CREATE UNIQUE INDEX IF NOT EXISTS idx_subscriptions_subscription_id_uniq
  ON subscriptions(subscription_id)
  WHERE subscription_id IS NOT NULL;
