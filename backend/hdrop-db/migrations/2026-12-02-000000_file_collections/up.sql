-- A folder is an ordinary file (its encrypted manifest) whose members point to it.
-- Without ON DELETE CASCADE, a folder cannot be deleted while its members remain.
ALTER TABLE "files" ADD COLUMN "parentUuid" UUID REFERENCES "files"("uuid");

CREATE INDEX "files_parentUuid_idx" ON "files"("parentUuid");
