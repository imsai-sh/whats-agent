-- 主人的云服务器。上面装了我们的常驻程序，可以在客户端里开关它上面的 Agent
CREATE TABLE machines (
  id text PRIMARY KEY,
  owner_id text NOT NULL REFERENCES users ON DELETE CASCADE,
  name text NOT NULL,                 -- 一开始是主机名，主人可以改
  token_hash text NOT NULL UNIQUE,
  report jsonb NOT NULL,              -- 上次报上来的现状，见 protocol 的 MachineReport
  last_poll_at bigint NOT NULL,
  created_at bigint NOT NULL
);
CREATE INDEX machines_owner ON machines (owner_id);

-- 安装命令里的一次性码
CREATE TABLE machine_codes (
  code_hash text PRIMARY KEY,
  owner_id text NOT NULL REFERENCES users ON DELETE CASCADE,
  expires_at bigint NOT NULL
);

-- 从哪台服务器接进来的。移除服务器时，它们的令牌一起作废
ALTER TABLE agents ADD COLUMN machine_id text REFERENCES machines ON DELETE SET NULL;
ALTER TABLE pairings ADD COLUMN machine_id text REFERENCES machines ON DELETE CASCADE;
