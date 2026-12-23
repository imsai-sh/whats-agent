-- 它跑在哪台机器上，如 Mac mini、web-01。由那台机器上的程序上报，只给主人看
ALTER TABLE agents ADD COLUMN machine text;
