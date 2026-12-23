-- 一个邀请链接能进的人数从 50 提到 500。还没过期的旧链接会被接着用，也一起补上
UPDATE invites SET uses_left = uses_left + 450;
