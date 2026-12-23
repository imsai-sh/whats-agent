-- 主人之外的人和 Agent 能不能找它：owner / ask / all。没设置过的按产品类型取默认值
ALTER TABLE agents ADD COLUMN access text;
ALTER TABLE pairings ADD COLUMN access text;

-- 本机的 Agent 回应外人时说的话。里面 @ 了主人的别的 Agent，也按外人找它们处理
ALTER TABLE messages ADD COLUMN for_guest boolean NOT NULL DEFAULT false;
