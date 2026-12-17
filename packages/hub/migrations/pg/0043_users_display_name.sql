-- 0043: users.display_name（账号展示名，可重名可改；NULL = 未设置，运行时回退 name）
ALTER TABLE users ADD COLUMN IF NOT EXISTS display_name text;
