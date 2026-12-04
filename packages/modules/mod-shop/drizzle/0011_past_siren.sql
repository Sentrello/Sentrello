CREATE TABLE "shop"."customer_sessions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"customer_id" uuid NOT NULL,
	"token_hash" text NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"expires_at" timestamp NOT NULL,
	CONSTRAINT "shop_customer_sessions_token" UNIQUE("token_hash")
);
--> statement-breakpoint
CREATE TABLE "shop"."customers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" text NOT NULL,
	"contact_id" uuid,
	"email" text NOT NULL,
	"password_hash" text NOT NULL,
	"name" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"last_sign_in_at" timestamp,
	CONSTRAINT "shop_customers_unique" UNIQUE("organization_id","email")
);
--> statement-breakpoint
CREATE INDEX "shop_customer_sessions_customer_idx" ON "shop"."customer_sessions" USING btree ("customer_id");