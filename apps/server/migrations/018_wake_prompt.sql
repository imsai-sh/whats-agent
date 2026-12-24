-- 兜底唤醒时怎么找到这个 Bot，主人自己写的。空着用系统默认的
ALTER TABLE agents ADD COLUMN wake_prompt text;
