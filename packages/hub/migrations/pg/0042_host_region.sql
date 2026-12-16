-- 0042: host region fields + pending-migration marker (74-relay-region-allocation).
--
-- Semantics:
-- - region: host placement region (cn/apac/eu/us; '' = not yet inferred, treated as the default region)
-- - region_source: '' / ip / default / manual
-- - region_updated_at: last region write time (ms epoch)
-- - pending_migrate_at: set after an admin-triggered reassign; cleared by setHostNode once the N5 migrateTo is consumed
ALTER TABLE hosts ADD COLUMN IF NOT EXISTS region text NOT NULL DEFAULT '';
ALTER TABLE hosts ADD COLUMN IF NOT EXISTS region_source text NOT NULL DEFAULT '';
ALTER TABLE hosts ADD COLUMN IF NOT EXISTS region_updated_at bigint;
ALTER TABLE hosts ADD COLUMN IF NOT EXISTS pending_migrate_at bigint;
