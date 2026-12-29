-- Whether sending from this account uses credits. Charging is the default, so
-- an account created by the previous version, or one we know nothing about,
-- is never free by mistake.
ALTER TABLE "accounts" ADD COLUMN "charges_credits" BOOLEAN NOT NULL DEFAULT true;

-- A tenant UUID means a salon's own WhatsApp number, which the salon pays Meta
-- for directly. The shared number ("salonify-fallback") and all others keep
-- charging. Same rule as chargesCreditsByDefault in src/lib/whatsapp/credits.ts.
UPDATE "accounts" SET "charges_credits" = false
WHERE "external_ref" ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
