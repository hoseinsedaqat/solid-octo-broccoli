-- Legacy disasters remain unchanged. A new unique transition token binds a
-- disaster record, loss deductions, structural damage and audit in one batch.
ALTER TABLE disasters ADD COLUMN operation_key TEXT;
CREATE UNIQUE INDEX ix_disasters_operation_key ON disasters(operation_key) WHERE operation_key IS NOT NULL;
