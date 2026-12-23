-- 会议：临时的会话。凭会议号入会，最后一次活动 24 小时后连同记录一起删除
ALTER TABLE conversations
  ADD COLUMN meeting_code text UNIQUE,  -- 只有会议才有
  ADD COLUMN expires_at bigint,
  ADD COLUMN ended_at bigint;
CREATE INDEX conversations_expiry ON conversations (expires_at) WHERE expires_at IS NOT NULL;

-- 会议里 Agent 的临时席位：不属于哪个账号，不唤醒，会议删除时一起消失
CREATE TABLE seats (
  id text PRIMARY KEY,
  conversation_id text NOT NULL REFERENCES conversations ON DELETE CASCADE,
  name text NOT NULL,
  token_hash text NOT NULL UNIQUE,
  last_poll_at bigint NOT NULL
);
CREATE INDEX seats_conversation ON seats (conversation_id);
