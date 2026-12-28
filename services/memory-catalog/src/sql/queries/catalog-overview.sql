-- A unit can appear in multiple workflows and periods. Deduplicate within each scope.
WITH units AS (
  SELECT e.source_run_id, e.source_unit_id,
         bool_or(o.extraction_id IS NOT NULL) AS has_observation
  FROM extractions e
  LEFT JOIN observations o USING (extraction_id)
  GROUP BY e.source_run_id, e.source_unit_id
), unit_counts AS (
  SELECT count(*) AS extracted_unit_count,
         count(*) FILTER (WHERE has_observation) AS units_with_observation_count,
         count(*) FILTER (WHERE NOT has_observation) AS units_without_observation_count
  FROM units
), observation_counts AS (
  SELECT count(*) AS observation_count,
         count(*) FILTER (WHERE consumed_version IS NULL) AS pending_observation_count,
         count(consumed_version) AS consumed_observation_count
  FROM observations
), totals AS (
  SELECT (SELECT count(*) FROM extractions) AS completed_extraction_count,
         unit_counts.*, observation_counts.*
  FROM unit_counts CROSS JOIN observation_counts
), workflow_units AS (
  SELECT e.source_workflow, e.source_run_id, e.source_unit_id,
         bool_or(o.extraction_id IS NOT NULL) AS has_observation
  FROM extractions e
  LEFT JOIN observations o USING (extraction_id)
  GROUP BY e.source_workflow, e.source_run_id, e.source_unit_id
), workflows AS (
  SELECT source_workflow,
         count(*) AS extracted_unit_count,
         count(*) FILTER (WHERE has_observation) AS units_with_observation_count,
         count(*) FILTER (WHERE NOT has_observation) AS units_without_observation_count
  FROM workflow_units
  GROUP BY source_workflow
), calendar AS (
  SELECT date_trunc($1, CURRENT_TIMESTAMP AT TIME ZONE 'UTC') AS current_period
), bounds AS (
  SELECT current_period,
         coalesce(current_period - $2::integer * INTERVAL '1 day',
                  (SELECT date_trunc('month', min(created_at) AT TIME ZONE 'UTC') FROM extractions),
                  current_period) AS first_period
  FROM calendar
), periods AS (
  SELECT generate_series(first_period, current_period,
           CASE WHEN $1 = 'day' THEN INTERVAL '1 day' ELSE INTERVAL '1 month' END) AS period
  FROM bounds
), period_units AS (
  SELECT date_trunc($1, e.created_at AT TIME ZONE 'UTC') AS period,
         e.source_run_id, e.source_unit_id,
         bool_or(o.extraction_id IS NOT NULL) AS has_observation
  FROM extractions e
  LEFT JOIN observations o USING (extraction_id)
  CROSS JOIN bounds
  WHERE e.created_at >= (bounds.first_period AT TIME ZONE 'UTC')
  GROUP BY period, e.source_run_id, e.source_unit_id
), trend AS (
  SELECT periods.period::date::text AS period_start,
         count(period_units.source_unit_id) AS extracted_unit_count,
         count(*) FILTER (WHERE has_observation) AS units_with_observation_count
  FROM periods
  LEFT JOIN period_units USING (period)
  GROUP BY periods.period
)
SELECT row_to_json(totals) AS totals,
       coalesce((SELECT json_agg(workflows ORDER BY extracted_unit_count DESC, source_workflow)
                 FROM workflows), '[]') AS workflows,
       coalesce((SELECT json_agg(trend ORDER BY period_start) FROM trend), '[]') AS trend_points
FROM totals;
