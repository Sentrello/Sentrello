-- Share tokens stop living in the database in plaintext. Existing rows are
-- hashed in place — sha256 here is byte-for-byte the hash the lookup computes,
-- so every link already in somebody's inbox keeps working.
ALTER TABLE "document_shares" ADD COLUMN "token_hash" text;--> statement-breakpoint
UPDATE "document_shares" SET "token_hash" = encode(sha256(convert_to("token", 'UTF8')), 'hex');--> statement-breakpoint
ALTER TABLE "document_shares" ALTER COLUMN "token_hash" SET NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "document_shares_token_hash_idx" ON "document_shares" USING btree ("token_hash");--> statement-breakpoint
ALTER TABLE "document_shares" DROP COLUMN "token";
