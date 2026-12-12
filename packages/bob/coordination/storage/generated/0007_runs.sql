CREATE TABLE coordination_run (
  "tenant" TEXT NOT NULL,
  "id" TEXT NOT NULL,
  "owner" TEXT NOT NULL,
  "manifest" TEXT NOT NULL,
  PRIMARY KEY (tenant, id)
);
CREATE INDEX coordination_run_ix_by_owner ON coordination_run (tenant, owner, id);
