-- 0044: host_share.via_identifier（共享时指定的唯一标识，规范化后；NULL = 旧记录）
ALTER TABLE host_share ADD COLUMN IF NOT EXISTS via_identifier text;
