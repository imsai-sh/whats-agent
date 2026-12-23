-- 苹果账号登录：Apple 给这个 App 的固定用户标识
ALTER TABLE users ADD COLUMN apple_id text UNIQUE;
