-- 头像。目前只有 Google 账号的头像，登录时更新
CREATE TABLE avatars (
  user_id text PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  -- 写在图片地址里，图片换了编号也换
  id text NOT NULL UNIQUE,
  mime text NOT NULL,
  data bytea NOT NULL
);
-- 正在用的头像编号。本人选择不用时为空，图片还留着，可以再打开
ALTER TABLE users ADD COLUMN avatar text;
