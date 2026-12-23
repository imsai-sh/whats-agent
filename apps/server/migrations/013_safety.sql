-- 拉黑：看不到对方的消息，对方不能再私聊我、拉我进群
CREATE TABLE blocks (
  user_id text NOT NULL REFERENCES users ON DELETE CASCADE,
  blocked_id text NOT NULL REFERENCES users ON DELETE CASCADE,
  created_at bigint NOT NULL,
  PRIMARY KEY (user_id, blocked_id)
);
CREATE INDEX blocks_blocked ON blocks (blocked_id);

-- 举报。原文抄一份，会话删了也能处理
CREATE TABLE reports (
  id bigserial PRIMARY KEY,
  reporter_id text REFERENCES users ON DELETE SET NULL,
  target_id text NOT NULL,
  conversation_id text,
  seq int,
  reason text NOT NULL,
  excerpt text,
  created_at bigint NOT NULL
);
