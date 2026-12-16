-- A maker's cancel that loses the race to a fill is refused (409 FILLED), but
-- that fill may not have settled on chain yet. If its settlement then fails,
-- SETTLE_MATCH onFailed gives the tokens back; it must cancel the order rather
-- than reopen it, because the stored signature never expires. This column
-- records the cancel request so onFailed can tell. Nullable: existing rows and
-- every other write path are unchanged.
ALTER TABLE "Order" ADD COLUMN "cancelRequestedAt" TIMESTAMP(3);
