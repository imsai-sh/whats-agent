-- 找别人的 Bot 改成开一个有它主人在的群，不再有「允许别人单聊」。
-- 以前的单聊留作普通的群：主人不在里面，也不会因为再点「发消息」被拉进来
UPDATE conversations c SET kind = 'group', direct_key = NULL
 WHERE c.kind = 'direct' AND EXISTS (
   SELECT 1 FROM members b JOIN agents a ON a.id = b.member_id JOIN members h ON h.conversation_id = b.conversation_id AND h.member_kind = 'human'
    WHERE b.conversation_id = c.id AND h.member_id <> a.owner_id);

ALTER TABLE agents DROP COLUMN allow_direct;
