-- 2026-12-07: 数据源掉线提醒 (src/health.js). Each source's model (JSON: its history's counts, the current
-- run of failures, whether the owner was told it is down), and the reads made outside the cron that the
-- next cron folds in (it deletes the rows it takes). kv 'health:cron' = when the last cron got to the
-- check, 'health:ping' = the watchdog's last GET /v1/health. Additive: an older worker never reads them.
CREATE TABLE IF NOT EXISTS health (
  source TEXT PRIMARY KEY,        -- "pool:Kryptex", "miner:Peryn", "price:gate", "cron:income", …
  state  TEXT NOT NULL,
  ver    INTEGER NOT NULL DEFAULT 0, -- bumped by every write: two crons that overlap don't overwrite each other
  ts     INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS health_obs (
  id     INTEGER PRIMARY KEY AUTOINCREMENT,
  source TEXT NOT NULL,
  ok     INTEGER NOT NULL,
  ts     INTEGER NOT NULL,
  err    TEXT
);
