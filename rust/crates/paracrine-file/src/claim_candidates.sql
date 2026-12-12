-- Probe each part of the two partial delivery indexes before sorting the result.
WITH pending_direct AS (
    SELECT message_id, sent_ms, selection_group FROM deliveries
    WHERE recipient = ?1 AND sent_ms >= ?2 AND selection_group = 0 AND state = 'pending'
    ORDER BY sent_ms, message_id LIMIT ?4
), expired_direct AS (
    SELECT message_id, sent_ms, selection_group FROM deliveries
    WHERE recipient = ?1 AND sent_ms >= ?2 AND selection_group = 0 AND state = 'claimed'
      AND claimed_at <= ?3
    ORDER BY sent_ms, message_id LIMIT ?4
), pending_broadcast AS (
    SELECT message_id, sent_ms, selection_group FROM deliveries
    WHERE recipient = ?1 AND sent_ms >= ?2 AND selection_group = 1 AND state = 'pending'
    ORDER BY sent_ms, message_id LIMIT ?4
), expired_broadcast AS (
    SELECT message_id, sent_ms, selection_group FROM deliveries
    WHERE recipient = ?1 AND sent_ms >= ?2 AND selection_group = 1 AND state = 'claimed'
      AND claimed_at <= ?3
    ORDER BY sent_ms, message_id LIMIT ?4
), candidates AS (
    SELECT * FROM pending_direct
    UNION ALL SELECT * FROM expired_direct
    UNION ALL SELECT * FROM pending_broadcast
    UNION ALL SELECT * FROM expired_broadcast
), selected AS (
    -- The window counts the bounded probes, and only selected rows need message bodies.
    SELECT candidates.*, count(*) OVER () AS candidates_seen FROM candidates
    ORDER BY selection_group, sent_ms, message_id LIMIT ?5
)
SELECT messages.*, selected.candidates_seen
FROM selected JOIN messages ON messages.id = selected.message_id
ORDER BY selected.selection_group, selected.sent_ms, selected.message_id;
