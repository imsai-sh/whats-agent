-- 去别家网站登录的不只有 Google 了，发起的也不只有网页和桌面版
ALTER TABLE google_logins RENAME TO browser_logins;
ALTER TABLE browser_logins ADD COLUMN provider text NOT NULL DEFAULT 'google';
ALTER TABLE browser_logins ALTER COLUMN provider DROP DEFAULT;
-- iPhone App 发起的，结果交回 App
ALTER TABLE browser_logins ADD COLUMN app boolean NOT NULL DEFAULT false;
