-- Provider accounts (2026-12-20 plan, Phase 5): pushes when one of Bob's
-- pools has no usable account, a weekly window passes 80% or 95%, an
-- unrenewed token expires within a day, or a token refresh fails. Each is sent
-- once per state change and pushes by default (see
-- @bob/notifications/preferences); a person can opt out of each.
--
-- ADD VALUE is safe inside a transaction on PostgreSQL 12+ as long as the new
-- values are not used in the same transaction, which this migration does not do.
ALTER TYPE "work_item_notification_type" ADD VALUE IF NOT EXISTS 'proxy_pool_unavailable';
ALTER TYPE "work_item_notification_type" ADD VALUE IF NOT EXISTS 'proxy_quota_threshold';
ALTER TYPE "work_item_notification_type" ADD VALUE IF NOT EXISTS 'proxy_token_expiring';
ALTER TYPE "work_item_notification_type" ADD VALUE IF NOT EXISTS 'proxy_refresh_failed';
