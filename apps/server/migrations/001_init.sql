-- 时间一律是毫秒时间戳（bigint）。令牌、验证码、授权码只存哈希。

CREATE TABLE users (
  id text PRIMARY KEY,
  username text NOT NULL UNIQUE,
  display_name text NOT NULL,
  email text UNIQUE,                  -- 空 = 通过邀请链接进来的访客
  created_at bigint NOT NULL
);

CREATE TABLE sessions (
  token_hash text PRIMARY KEY,
  user_id text NOT NULL REFERENCES users ON DELETE CASCADE,
  created_at bigint NOT NULL,
  expires_at bigint NOT NULL
);
CREATE INDEX sessions_user ON sessions (user_id);

CREATE TABLE login_codes (
  id bigserial PRIMARY KEY,
  email_hash text NOT NULL,
  ip_hash text NOT NULL,
  challenge_hash text NOT NULL,
  code_hash text,                     -- 邮件发出后才写入
  attempts int NOT NULL DEFAULT 0,
  registration boolean NOT NULL DEFAULT false,
  created_at bigint NOT NULL,
  expires_at bigint NOT NULL,
  used_at bigint
);
CREATE INDEX login_codes_email ON login_codes (email_hash, created_at);
CREATE INDEX login_codes_ip ON login_codes (ip_hash, created_at);

CREATE TABLE agents (
  id text PRIMARY KEY,
  owner_id text NOT NULL REFERENCES users ON DELETE CASCADE,
  vendor text NOT NULL,
  name text NOT NULL,
  token_hash text UNIQUE,             -- 接入码换来的令牌；用 OAuth 接入的为空
  wake_config jsonb,
  wake_secret text NOT NULL,          -- 唤醒 Webhook 的 HMAC 签名密钥
  created_at bigint NOT NULL,
  activated_at bigint,                -- 空 = 还没配置好唤醒，或接入已暂停
  revoked_at bigint,
  last_poll_at bigint NOT NULL DEFAULT 0,
  waking_until bigint NOT NULL DEFAULT 0
);
CREATE INDEX agents_owner ON agents (owner_id);

CREATE TABLE pairings (
  code text PRIMARY KEY,
  owner_id text NOT NULL REFERENCES users ON DELETE CASCADE,
  vendor text NOT NULL,
  name text NOT NULL,
  wake_email text,
  created_at bigint NOT NULL,
  expires_at bigint NOT NULL,
  used_at bigint,
  agent_id text
);
CREATE INDEX pairings_owner ON pairings (owner_id);

CREATE TABLE conversations (
  id text PRIMARY KEY,
  kind text NOT NULL,                 -- direct | group
  title text NOT NULL,
  direct_key text UNIQUE,             -- 私聊双方的 ID，保证两个人之间只有一个私聊
  notify_mode text NOT NULL DEFAULT 'all',
  created_by text NOT NULL,
  created_at bigint NOT NULL,
  last_seq int NOT NULL DEFAULT 0,
  last_at bigint NOT NULL,
  bot_rounds int NOT NULL DEFAULT 0   -- 人类上次发言之后，Agent 连续发了多少条
);

CREATE TABLE members (
  conversation_id text NOT NULL REFERENCES conversations ON DELETE CASCADE,
  member_id text NOT NULL,
  member_kind text NOT NULL,          -- human | agent
  added_by text NOT NULL,
  joined_at bigint NOT NULL,
  read_seq int NOT NULL DEFAULT 0,
  PRIMARY KEY (conversation_id, member_id)
);
CREATE INDEX members_member ON members (member_id);

CREATE TABLE join_requests (
  id text PRIMARY KEY,
  conversation_id text NOT NULL REFERENCES conversations ON DELETE CASCADE,
  agent_id text NOT NULL REFERENCES agents ON DELETE CASCADE,
  requested_by text NOT NULL,
  owner_id text NOT NULL,
  status text NOT NULL,               -- pending | approved | rejected
  created_at bigint NOT NULL,
  decided_at bigint
);
CREATE INDEX join_requests_owner ON join_requests (owner_id, status);

CREATE TABLE invites (
  code text PRIMARY KEY,
  conversation_id text REFERENCES conversations ON DELETE CASCADE, -- 空 = 和邀请人私聊
  created_by text NOT NULL REFERENCES users ON DELETE CASCADE,
  uses_left int NOT NULL,
  created_at bigint NOT NULL,
  expires_at bigint NOT NULL
);

CREATE TABLE messages (
  conversation_id text NOT NULL REFERENCES conversations ON DELETE CASCADE,
  seq int NOT NULL,
  id text NOT NULL UNIQUE,
  sender_id text NOT NULL,
  sender_kind text NOT NULL,          -- human | agent | system
  mentions text[] NOT NULL DEFAULT '{}',
  body jsonb,
  card jsonb,
  system jsonb,
  follow_up_to text,
  agents_not_notified text,
  created_at bigint NOT NULL,
  PRIMARY KEY (conversation_id, seq)
);
-- 找某个 Agent 还没结束的卡片：等主人决定的、被要求停止的
CREATE INDEX messages_open_cards ON messages (sender_id)
  WHERE card IS NOT NULL AND card->>'status' IN ('pending', 'running', 'waiting');

-- 一条消息通知一个 Agent 就有一行：既是这个 Agent 的收件箱，也是界面上的送达状态
CREATE TABLE deliveries (
  id bigserial PRIMARY KEY,           -- Agent 用它当游标
  conversation_id text NOT NULL,
  seq int NOT NULL,
  agent_id text NOT NULL REFERENCES agents ON DELETE CASCADE,
  steps jsonb NOT NULL,               -- 每一步的时间和细节，最后一步就是当前状态
  created_at bigint NOT NULL,
  woken_at bigint,
  delivered_at bigint,
  acked_at bigint,
  UNIQUE (conversation_id, seq, agent_id),
  FOREIGN KEY (conversation_id, seq) REFERENCES messages ON DELETE CASCADE
);
CREATE INDEX deliveries_inbox ON deliveries (agent_id, id) WHERE acked_at IS NULL;

-- 每个 Agent 最多一个待执行的唤醒。和消息在同一个事务里写入，进程重启也不会丢
CREATE TABLE wake_jobs (
  agent_id text PRIMARY KEY REFERENCES agents ON DELETE CASCADE,
  run_at bigint NOT NULL,
  version int NOT NULL DEFAULT 0,     -- 每来一条新消息加一，执行期间有没有新消息一比就知道
  attempts int NOT NULL DEFAULT 0,
  leased_until bigint NOT NULL DEFAULT 0
);
CREATE INDEX wake_jobs_run ON wake_jobs (run_at);

CREATE TABLE wake_log (
  id bigserial PRIMARY KEY,
  agent_id text NOT NULL,
  kind text NOT NULL,
  target text NOT NULL,
  status text NOT NULL,
  detail text,
  created_at bigint NOT NULL
);
CREATE INDEX wake_log_agent ON wake_log (agent_id, created_at);

CREATE TABLE email_verifications (
  id bigserial PRIMARY KEY,
  agent_id text NOT NULL REFERENCES agents ON DELETE CASCADE,
  email text NOT NULL,
  code_hash text NOT NULL,
  attempts int NOT NULL DEFAULT 0,
  created_at bigint NOT NULL,
  expires_at bigint NOT NULL,
  confirmed_at bigint
);
CREATE INDEX email_verifications_agent ON email_verifications (agent_id, created_at);
CREATE INDEX email_verifications_email ON email_verifications (email, created_at);

CREATE TABLE attachments (
  id text PRIMARY KEY,
  conversation_id text NOT NULL REFERENCES conversations ON DELETE CASCADE,
  uploader text NOT NULL,
  data bytea NOT NULL,
  created_at bigint NOT NULL
);
CREATE INDEX attachments_conversation ON attachments (conversation_id);

CREATE TABLE oauth_clients (
  id text PRIMARY KEY,
  name text NOT NULL,
  redirect_uris text[] NOT NULL,
  created_at bigint NOT NULL
);

-- 授权码和令牌共用一张表：都是"凭一个秘密，代表某个 Agent"
CREATE TABLE oauth_grants (
  hash text PRIMARY KEY,
  kind text NOT NULL,                 -- code | access | refresh
  client_id text NOT NULL REFERENCES oauth_clients ON DELETE CASCADE,
  agent_id text NOT NULL REFERENCES agents ON DELETE CASCADE,
  redirect_uri text,                  -- 仅授权码
  challenge text,                     -- 仅授权码：PKCE S256
  created_at bigint NOT NULL,
  expires_at bigint NOT NULL
);
CREATE INDEX oauth_grants_agent ON oauth_grants (agent_id);
CREATE INDEX oauth_grants_expiry ON oauth_grants (expires_at);
