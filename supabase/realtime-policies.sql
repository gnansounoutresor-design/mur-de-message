-- Run once in the Supabase SQL Editor for the Realtime project.
-- Clients may receive wall invalidations but cannot publish their own events.
DROP POLICY IF EXISTS "mur_read_wall_invalidations" ON realtime.messages;

CREATE POLICY "mur_read_wall_invalidations"
ON realtime.messages
FOR SELECT
TO anon
USING (
  extension = 'broadcast'
  AND (
    realtime.topic() ~ '^daily:[0-9]{4}-[0-9]{2}-[0-9]{2}$'
    OR realtime.topic() ~ '^wall:[a-z0-9-]{12,64}$'
  )
);
