-- Pausing becomes a setting, and starts off.
--
-- A paused subscriber pays nothing and keeps everything the subscription
-- carries, including a discount granted for keeping it running — which is
-- exactly what founder pricing is. A business that wants pausing switches it
-- on knowing that; one that never thinks about it is not quietly exposed.
--
-- Existing rows take the default with everybody else. Nobody holds a licence
-- yet, so there is no instance losing a feature it was using.
ALTER TABLE "subscriptions"."settings"
  ADD COLUMN IF NOT EXISTS "allow_pause" boolean NOT NULL DEFAULT false;
