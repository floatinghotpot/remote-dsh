-- 0041: llm_models 增加输入模态（image capability）列 —— fix/20261212-model-image-capability。
--
-- 背景：托管 provider（rdsh-llm-router）的模型在 DSH 侧默认纯文本，因为没有声明
--       `input`；而 Hub 的模型目录根本没有能力列。上游 `GET /models` 本来就声明
--       `input_modalities`（["text","image"]），此前被同步逻辑丢掉了。
-- 语义：`input_modalities` 为 CSV（"text" / "text,image" / "" = 已知不支持任何已知模态），
--       **NULL = 未知**（上游没声明、也无人覆盖）——未知与「确认纯文本」不可合并，
--       否则永远无法恢复，且会静默拒绝合理请求。
--       `input_source` 复用 name_source 的模式：上游同步值可被人工覆盖顶住。
ALTER TABLE llm_models ADD COLUMN IF NOT EXISTS input_modalities text;
ALTER TABLE llm_models ADD COLUMN IF NOT EXISTS input_source text NOT NULL DEFAULT 'upstream';
ALTER TABLE llm_models ADD COLUMN IF NOT EXISTS input_synced_at bigint;
