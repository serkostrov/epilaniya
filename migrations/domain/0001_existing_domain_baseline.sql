-- Adopt an existing installation without replaying bootstrap or changing facts.
-- This deliberately refuses an empty database. Detailed runtime readiness is
-- still checked by modules/domain/schema-startup.mjs when the backend starts.
DO $$
BEGIN
  IF to_regclass('epilaniya_record_id_seq') IS NULL
     OR to_regclass('epilaniya_command_receipts') IS NULL
     OR to_regclass('epilaniya_access_changes') IS NULL
     OR to_regclass('epilaniya_slot_locks') IS NULL
     OR to_regclass('epilaniya_report_trace') IS NULL THEN
    RAISE EXCEPTION 'Existing domain baseline is not ready';
  END IF;
END;
$$;
