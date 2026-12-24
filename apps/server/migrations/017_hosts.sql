-- 主人的机器。名字由上面的接入程序定义并上报，主人可以另起一个；同一台机器上的 Bot 都用它的名字，只给主人看
CREATE TABLE hosts (
  owner_id text NOT NULL REFERENCES users ON DELETE CASCADE,
  key text NOT NULL,                    -- 机器标识的哈希。没报标识的用它报的名字
  name text NOT NULL,                   -- 上报的名字
  from_bridge boolean NOT NULL,         -- 接入程序报的。没有接入程序时才听插件的
  custom_name text,                     -- 主人起的名字，上报的不会盖掉它
  PRIMARY KEY (owner_id, key)
);

ALTER TABLE machines ADD COLUMN host text;
ALTER TABLE agents ADD COLUMN host text;

-- 分不出服务器的名字是不是主人改过的，都当成改过，免得丢了。接入程序下次连上来会换成真正的标识
INSERT INTO hosts (owner_id, key, name, from_bridge, custom_name) SELECT owner_id, id, name, true, name FROM machines;
INSERT INTO hosts (owner_id, key, name, from_bridge) SELECT DISTINCT owner_id, machine, machine, false FROM agents WHERE machine IS NOT NULL AND machine_id IS NULL;
UPDATE machines SET host = id;
UPDATE agents SET host = coalesce(machine_id, machine);

ALTER TABLE machines ALTER COLUMN host SET NOT NULL, DROP COLUMN name;
ALTER TABLE agents DROP COLUMN machine;
