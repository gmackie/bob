-- An inference-proxy account that has needed signing in again for 15 minutes.
-- Not an outage while other accounts serve, but it will not fix itself, and
-- the fix is one tap on Nodes. Pushes by default like the other proxy alerts
-- (see @bob/notifications/preferences); a person can opt out.
--
-- ADD VALUE is safe inside a transaction on PostgreSQL 12+ as long as the new
-- value is not used in the same transaction, which this migration does not do.
ALTER TYPE "work_item_notification_type" ADD VALUE IF NOT EXISTS 'proxy_account_needs_sign_in';
