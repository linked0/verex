-- Smart wallets: 7702, Safe (signature type 2) and ERC-4337 (type 3) on the
-- local fork. Spec: docs/tasks/details/dec-02-smart-wallets-spec.md §2.6 as
-- amended by §8 items 6, 19 and 20.
--
-- Additive only: every new Order and ChainConfig column is nullable or has a
-- default, so an API still running the previous Prisma client keeps reading
-- and writing these tables between this migration and its next reload. Apply
-- with `prisma migrate deploy` (never `migrate dev`).

-- AlterEnum
-- PostgreSQL 12+ allows ADD VALUE inside the migration's transaction; the new
-- value just cannot be used before commit, and nothing below uses it.
ALTER TYPE "ChainJobType" ADD VALUE 'RELAY';

-- CreateEnum
CREATE TYPE "RelayerSpendStatus" AS ENUM ('SIGNED', 'SENT', 'MINED');

-- AlterTable
-- exchange1271Addr = exchange B, safeFactoryAddr = VerexSafeFactory,
-- paymasterAddr = VerexPaymaster. "exchangeAddr" stays exchange A ("legacy").
ALTER TABLE "ChainConfig" ADD COLUMN     "activeExchange" TEXT NOT NULL DEFAULT 'legacy',
ADD COLUMN     "exchange1271Addr" TEXT,
ADD COLUMN     "paymasterAddr" TEXT,
ADD COLUMN     "safeApprovalsAddr" TEXT,
ADD COLUMN     "safeFactoryAddr" TEXT;

-- AlterTable
ALTER TABLE "Order" ADD COLUMN     "cancelReason" TEXT,
ADD COLUMN     "exchange" TEXT,
ADD COLUMN     "owner" TEXT,
ADD COLUMN     "signatureType" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "signer" TEXT;

-- CreateTable
CREATE TABLE "RelayerSpend" (
    "id" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "subject" TEXT NOT NULL,
    "status" "RelayerSpendStatus" NOT NULL,
    "txHash" TEXT,
    "userOpHash" TEXT,
    "maxCostWei" BIGINT,
    "gasUsed" BIGINT,
    "gasCostWei" BIGINT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "RelayerSpend_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "RelayerSpend_txHash_key" ON "RelayerSpend"("txHash");

-- CreateIndex
CREATE UNIQUE INDEX "RelayerSpend_userOpHash_key" ON "RelayerSpend"("userOpHash");

-- CreateIndex
CREATE INDEX "RelayerSpend_subject_createdAt_idx" ON "RelayerSpend"("subject", "createdAt");

-- CreateIndex
CREATE INDEX "RelayerSpend_createdAt_idx" ON "RelayerSpend"("createdAt");

-- CreateIndex
CREATE INDEX "Order_owner_status_idx" ON "Order"("owner", "status");

-- Backfill
-- Every order written before this migration is signature type 0 (a plain
-- wallet signing for itself, so signer = owner = maker) and was signed for
-- exchange A, the address in ChainConfig.exchangeAddr. Addresses are copied
-- exactly as stored (checksummed); readers compare them case-insensitively.
--
-- The statement is idempotent: it is re-run at the end of WP9a and again
-- before the first flip to the ERC-1271 exchange (spec §8 item 20), to catch
-- rows the previous API code wrote meanwhile. signer and owner are filled for
-- type 0 only, because for types 2 and 3 they cannot be derived from maker;
-- such a row left null is a writer bug the post-check should surface.
UPDATE "Order"
SET "signer" = CASE WHEN "signer" IS NULL AND "signatureType" = 0 THEN "maker" ELSE "signer" END,
    "owner" = CASE WHEN "owner" IS NULL AND "signatureType" = 0 THEN "maker" ELSE "owner" END,
    "exchange" = COALESCE("exchange", (SELECT "exchangeAddr" FROM "ChainConfig" WHERE "id" = 1))
WHERE ("signatureType" = 0 AND ("signer" IS NULL OR "owner" IS NULL))
   OR "exchange" IS NULL;
