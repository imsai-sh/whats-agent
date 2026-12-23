-- 要推送通知的手机。跟着登录会话走：退出登录或会话过期，就不再推送
CREATE TABLE devices (
  token text PRIMARY KEY,               -- 苹果给这台手机上这个 App 的标识
  user_id text NOT NULL REFERENCES users ON DELETE CASCADE,
  session_hash text NOT NULL UNIQUE REFERENCES sessions ON DELETE CASCADE,
  sandbox boolean NOT NULL              -- 从 Xcode 直接装的开发版要走苹果的测试环境
);
CREATE INDEX devices_user ON devices (user_id);
