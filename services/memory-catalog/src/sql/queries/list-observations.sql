SELECT observation.observation_id, observation.extraction_id, extraction.source_run_id,
       extraction.source_unit_id,
       observation.body_markdown,
       observation.consumed_version, observation.created_at,
       observation.created_at::text AS cursor_created_at
FROM observations observation
JOIN extractions extraction USING (extraction_id)
WHERE ($1::timestamptz IS NULL OR
         (observation.created_at, observation.observation_id) < ($1, $2))
  AND ($3::text IS NULL OR
       ($3 = 'pending' AND observation.consumed_version IS NULL) OR
       ($3 = 'consumed' AND observation.consumed_version IS NOT NULL))
  AND ($4::bigint IS NULL OR observation.consumed_version = $4)
ORDER BY observation.created_at DESC, observation.observation_id DESC
LIMIT $5;
