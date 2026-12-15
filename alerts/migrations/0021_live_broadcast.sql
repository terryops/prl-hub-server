-- 2026-12-06: 锁屏盯盘 7×24 on iOS 18+ (src/live-broadcast.js). One row per app install that wants the
-- ticker: the worker updates every running activity with one broadcast per hourly bucket (9 permanent
-- APNs broadcast channels, kv 'live_channels:<env>:<topic>', made by tools/apns-channels-init.mjs), and
-- shortly before an activity's 8 h are up starts its successor with push-to-start (pts_token) on the
-- current bucket's channel, then ends the old bucket's activities with one broadcast "end".
-- Additive: an older worker never reads the table.
CREATE TABLE IF NOT EXISTS live_subs (
  install_id              TEXT PRIMARY KEY,      -- the app install's own UUID (lowercase)
  pts_token               TEXT,                  -- Activity<PriceActivityAttributes>.pushToStartToken (hex), if iOS issued one
  env                     TEXT NOT NULL,         -- 'production' | 'sandbox'
  topic                   TEXT NOT NULL,         -- app bundle id
  bucket_hour             INTEGER NOT NULL,      -- hour (unix s / 3600) its current activity started in; its channel is slot bucket_hour % 9
  want_live               INTEGER NOT NULL DEFAULT 1,
  title                   TEXT NOT NULL,         -- the activity's localized attributes, for the push-to-start that renews it
  label_1h                TEXT NOT NULL,
  label_24h               TEXT NOT NULL,
  style                   TEXT NOT NULL DEFAULT 'full',
  original_transaction_id TEXT,                  -- the Pro purchase it registered with (a refund stops the renewals)
  account_pro             INTEGER NOT NULL DEFAULT 0, -- Pro through the signed-in account instead
  updated_at              INTEGER NOT NULL,
  roll_tried              INTEGER                -- hour of the last renewal attempt (claimed before the push: at most once per hour)
);
CREATE INDEX IF NOT EXISTS live_subs_active_bucket ON live_subs (want_live, bucket_hour);

-- The per-activity rows (iOS 17, apps up to 2.1.16, no broadcast channels yet): when the worker ended the
-- activity itself (event "end" just before iOS's 8 h), so it doesn't linger on the Lock Screen for 4 more hours.
ALTER TABLE live ADD COLUMN ended_at INTEGER;
