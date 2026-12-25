-- 从主人的哪台机器上点的接入，和那边的哪个 Bot。授权完就知道它在哪台机器上，不用等它自己报
ALTER TABLE pairings ADD COLUMN host text, ADD COLUMN local_id text;
ALTER TABLE agents ADD COLUMN local_id text;
