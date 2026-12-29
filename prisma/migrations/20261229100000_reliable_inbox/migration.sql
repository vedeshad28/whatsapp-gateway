-- Makes messages reliable: customers without a visible number, incoming
-- events saved before processing, a retry queue for our own webhooks, and
-- our own copy of media. Data fixes that need explaining are commented.

-- AlterTable
ALTER TABLE "contacts" ADD COLUMN     "wa_user_id" TEXT,
ADD COLUMN     "wa_username" TEXT,
ALTER COLUMN "phone" DROP NOT NULL;

-- AlterTable
ALTER TABLE "webhook_endpoints" ADD COLUMN     "failing_since" TIMESTAMPTZ(3);

-- CreateTable
CREATE TABLE "inbound_events" (
    "id" TEXT NOT NULL,
    "field" TEXT NOT NULL,
    "entry_id" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "next_attempt_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "locked_at" TIMESTAMPTZ(3),
    "last_error" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "processed_at" TIMESTAMPTZ(3),

    CONSTRAINT "inbound_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "media_files" (
    "id" TEXT NOT NULL,
    "account_id" TEXT NOT NULL,
    "media_id" TEXT NOT NULL,
    "mime_type" TEXT,
    "filename" TEXT,
    "size" INTEGER,
    "data" BYTEA,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "next_attempt_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "locked_at" TIMESTAMPTZ(3),
    "last_error" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "stored_at" TIMESTAMPTZ(3),

    CONSTRAINT "media_files_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "webhook_deliveries" (
    "id" TEXT NOT NULL,
    "endpoint_id" TEXT NOT NULL,
    "event" TEXT NOT NULL,
    "payload" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "next_attempt_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "locked_at" TIMESTAMPTZ(3),
    "last_error" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "delivered_at" TIMESTAMPTZ(3),

    CONSTRAINT "webhook_deliveries_pkey" PRIMARY KEY ("id")
);

-- A customer without a visible number used to be saved with a blank one,
-- so everyone after the first was dropped.
UPDATE "contacts" SET "phone" = NULL WHERE regexp_replace("phone", '\D', '', 'g') = '';

-- Lookups now compare whole numbers, stored as digits only. Skip a contact
-- whose clean number already belongs to another contact of the account.
UPDATE "contacts" c
SET "phone" = regexp_replace(c."phone", '\D', '', 'g')
WHERE c."phone" ~ '\D'
  AND NOT EXISTS (
    SELECT 1 FROM "contacts" o
    WHERE o."account_id" = c."account_id"
      AND o."id" <> c."id"
      AND regexp_replace(o."phone", '\D', '', 'g') = regexp_replace(c."phone", '\D', '', 'g')
  );

-- Customers of Indian salons that were saved without the 91. New sends add it,
-- so complete these too, or each would get a second contact and chat.
UPDATE "contacts" c
SET "phone" = '91' || c."phone"
FROM "whatsapp_config" w
WHERE w."account_id" = c."account_id"
  AND regexp_replace(w."display_phone_number", '\D', '', 'g') ~ '^91\d{10}$'
  AND c."phone" ~ '^[6-9]\d{9}$'
  AND NOT EXISTS (
    SELECT 1 FROM "contacts" o WHERE o."account_id" = c."account_id" AND o."phone" = '91' || c."phone"
  );

-- The same WhatsApp message could be saved twice. Keep the fullest, then the
-- oldest, copy; point references at it; remove the others.
CREATE TEMP TABLE "message_duplicates" ON COMMIT DROP AS
SELECT "id", "keep_id" FROM (
  SELECT "id",
         first_value("id") OVER w AS "keep_id"
  FROM "messages"
  WHERE "message_id" IS NOT NULL
  WINDOW w AS (
    PARTITION BY "account_id", "message_id"
    ORDER BY ("template_name" IS NOT NULL OR "media_url" IS NOT NULL) DESC, "created_at", "id"
  )
) ranked
WHERE "id" <> "keep_id";

UPDATE "broadcast_recipients" r SET "message_id" = d."keep_id"
FROM "message_duplicates" d WHERE r."message_id" = d."id";
UPDATE "messages" m SET "reply_to_message_id" = d."keep_id"
FROM "message_duplicates" d WHERE m."reply_to_message_id" = d."id";
DELETE FROM "messages" m USING "message_duplicates" d WHERE m."id" = d."id";

-- Endpoints switched off by the old "15 failures in a row" rule, which one
-- restart of the receiver could trigger. Turned off by hand = fewer failures.
UPDATE "webhook_endpoints" SET "is_active" = true, "failure_count" = 0
WHERE NOT "is_active" AND "failure_count" >= 15;

-- CreateIndex
CREATE INDEX "inbound_events_status_next_attempt_at_idx" ON "inbound_events"("status", "next_attempt_at");

-- CreateIndex
CREATE INDEX "media_files_status_next_attempt_at_idx" ON "media_files"("status", "next_attempt_at");

-- CreateIndex
CREATE UNIQUE INDEX "media_files_account_id_media_id_key" ON "media_files"("account_id", "media_id");

-- CreateIndex
CREATE INDEX "webhook_deliveries_status_next_attempt_at_idx" ON "webhook_deliveries"("status", "next_attempt_at");

-- CreateIndex
CREATE INDEX "webhook_deliveries_endpoint_id_idx" ON "webhook_deliveries"("endpoint_id");

-- CreateIndex
CREATE UNIQUE INDEX "contacts_account_id_wa_user_id_key" ON "contacts"("account_id", "wa_user_id");

-- CreateIndex
CREATE UNIQUE INDEX "messages_account_id_message_id_key" ON "messages"("account_id", "message_id");

-- AddForeignKey
ALTER TABLE "media_files" ADD CONSTRAINT "media_files_account_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "webhook_deliveries" ADD CONSTRAINT "webhook_deliveries_endpoint_id_fkey" FOREIGN KEY ("endpoint_id") REFERENCES "webhook_endpoints"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- Meta still has media from the last 7 days: queue it for download.
INSERT INTO "media_files" ("id", "account_id", "media_id")
SELECT DISTINCT ON ("account_id", "media_url")
       gen_random_uuid()::text, "account_id", regexp_replace("media_url", '^.*/', '')
FROM "messages"
WHERE "media_url" LIKE '/api/whatsapp/media/%'
  AND "created_at" > now() - interval '7 days';
