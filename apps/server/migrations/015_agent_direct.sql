-- 主人之外的人能不能和它单聊。只有 access 是 all 时才能打开
ALTER TABLE agents ADD COLUMN allow_direct boolean NOT NULL DEFAULT false;

-- DSH 改用全名。主人自己起的名字不动
UPDATE agents SET name = left('DeepSeek Harness' || substr(name, 4), 40) WHERE vendor = 'dsh' AND (name = 'DSH' OR name LIKE 'DSH · %' OR name ~ '^DSH \d+$');
UPDATE conversations c SET title = a.name FROM members m JOIN agents a ON a.id = m.member_id WHERE c.kind = 'direct' AND m.conversation_id = c.id AND a.vendor = 'dsh';
