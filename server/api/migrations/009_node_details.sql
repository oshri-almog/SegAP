-- What a unit last reported about itself in a clients list (HaLowRouter 1.8.1+): its interfaces with their
-- roles, battery %, GPS state and uptime, and when (shared UnitDetails). NULL until a 1.8.1+ unit reports it;
-- a list from older firmware leaves it as it is (ingest.ts listedUnit).
ALTER TABLE nodes ADD COLUMN IF NOT EXISTS details jsonb;
