-- Google 账号登录：Google 给的固定用户标识
ALTER TABLE users ADD COLUMN google_id text UNIQUE;
ALTER TABLE users DROP CONSTRAINT users_can_login;
ALTER TABLE users ADD CONSTRAINT users_can_login CHECK (email IS NOT NULL OR apple_id IS NOT NULL OR google_id IS NOT NULL);

-- 进行中的 Google 登录。发起的窗口和完成登录的浏览器可能不是同一个（桌面版要去系统浏览器里登录）
CREATE TABLE google_logins (
  state_hash text PRIMARY KEY,
  -- 发起登录的窗口在 Cookie 里存着原文，只有它能领取登录结果
  browser_hash text NOT NULL,
  next text NOT NULL,
  -- 桌面版在本机等结果的端口，网页登录没有
  port integer,
  -- Google 那边通过之后才有
  code_hash text UNIQUE,
  user_id text REFERENCES users(id) ON DELETE CASCADE,
  expires_at bigint NOT NULL
);
