-- 邀请和会议链接都要登录后才能进，不再有只填昵称的访客。
-- 删掉已有的访客，连同他们的 Bot 和私聊；他们在群里说过的话保留
CREATE TEMP TABLE guests ON COMMIT DROP AS
  SELECT id FROM users WHERE email IS NULL AND apple_id IS NULL
  UNION ALL
  SELECT a.id FROM agents a JOIN users u ON u.id = a.owner_id WHERE u.email IS NULL AND u.apple_id IS NULL;

DELETE FROM conversations c USING members m
  WHERE m.conversation_id = c.id AND c.kind = 'direct' AND m.member_id IN (SELECT id FROM guests);
DELETE FROM members WHERE member_id IN (SELECT id FROM guests);
-- 只剩 Bot 的群，谁也看不到了
DELETE FROM conversations c
  WHERE c.kind = 'group' AND NOT EXISTS (SELECT 1 FROM members m WHERE m.conversation_id = c.id AND m.member_kind = 'human');
-- 访客建的群交给最早进来的人，否则没人能移人、删群
UPDATE conversations c
  SET created_by = (SELECT member_id FROM members m WHERE m.conversation_id = c.id AND m.member_kind = 'human' ORDER BY joined_at, member_id LIMIT 1)
  WHERE c.created_by IN (SELECT id FROM guests) AND EXISTS (SELECT 1 FROM members m WHERE m.conversation_id = c.id AND m.member_kind = 'human');
DELETE FROM users WHERE id IN (SELECT id FROM guests);

ALTER TABLE users ADD CONSTRAINT users_can_login CHECK (email IS NOT NULL OR apple_id IS NOT NULL);
