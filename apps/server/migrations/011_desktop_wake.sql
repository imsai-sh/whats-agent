-- 兜底唤醒通道：产品没有唤醒入口，或叫了不来时，由主人电脑上的 Agent 操作它的 App 去叫。每个账号一条
CREATE TABLE desktop_channels (
  user_id text PRIMARY KEY REFERENCES users ON DELETE CASCADE,
  token_hash text NOT NULL UNIQUE,    -- 只能领取叫醒这个人的 Agent 的任务
  via text NOT NULL,                  -- 用什么去叫，见 protocol 的 WAKERS
  host text NOT NULL,                 -- 哪台电脑，给主人看的
  last_poll_at bigint NOT NULL DEFAULT 0
);

-- 兜底唤醒管不管这个 Agent。默认不管，由主人逐个打开；接入时也能选
ALTER TABLE agents ADD COLUMN fallback boolean NOT NULL DEFAULT false;
ALTER TABLE pairings ADD COLUMN fallback boolean NOT NULL DEFAULT false;

-- 正在叫的
CREATE TABLE desktop_wakes (
  agent_id text PRIMARY KEY REFERENCES agents ON DELETE CASCADE,
  id text NOT NULL,
  asked_at bigint NOT NULL,
  claimed_at bigint,
  sent_at bigint,
  tries int NOT NULL
);
