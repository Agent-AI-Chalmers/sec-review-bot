#!/bin/sh
set -eu

script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
work_dir=$(mktemp -d)
trap 'rm -rf "$work_dir"' EXIT HUP INT TERM

cat > "$work_dir/deployment.env" <<'EOF'
# Comments and blank lines are not projected.

SEC_REVIEW_BOT_DIR=/repo
SEC_REVIEW_SERVICE_UID=1000
SEC_REVIEW_SERVICE_GID=1000
SEC_REVIEW_AGENTS_DIR=/repo/agents
SEC_REVIEW_EXECUTION_S3_SECRET_KEY=execution-secret
SEC_REVIEW_MEMORY_S3_SECRET_KEY=memory-secret
AGENT_MEMORY_CATALOG_TOKEN=worker-token
CONTROL_PLANE_UI_ACCESS_TOKEN=ui-secret
AGENT_LOG_LEVEL=DEBUG
AGENT_MODEL_TURN_DIAGNOSTICS=0
AGENT_GRAPH_MAX_STEPS=24
AGENT_GRAPH_RECURSION_BUFFER=5
AGENT_GRAPH_RECURSION_LIMIT=200
AGENT_DISCOVERY_MAX_CONCURRENCY=7
AGENT_CASE_PROCESSING_MAX_CONCURRENCY=3
REPOSITORY_PATCH_SYNTHESIS_MAX_CONCURRENCY=2
AGENT_MEMORY_CONSUMPTION_ENABLED=false
AGENT_MEMORY_PROCESSING_ENABLED=false
LANGFUSE_BASE_URL=https://example.invalid
AGENT_UNKNOWN_SETTING=unused
EOF

for role in compose execution-worker memory-worker; do
  awk -v role="$role" -f "$script_dir/filter-environment.awk" \
    "$work_dir/deployment.env" > "$work_dir/$role.env"
done

cat > "$work_dir/expected-compose.env" <<'EOF'
SEC_REVIEW_BOT_DIR=/repo
SEC_REVIEW_SERVICE_UID=1000
SEC_REVIEW_SERVICE_GID=1000
EOF
cat > "$work_dir/expected-execution-worker.env" <<'EOF'
SEC_REVIEW_AGENTS_DIR=/repo/agents
SEC_REVIEW_EXECUTION_S3_SECRET_KEY=execution-secret
AGENT_MEMORY_CATALOG_TOKEN=worker-token
AGENT_LOG_LEVEL=DEBUG
AGENT_MODEL_TURN_DIAGNOSTICS=0
AGENT_GRAPH_MAX_STEPS=24
AGENT_GRAPH_RECURSION_BUFFER=5
AGENT_GRAPH_RECURSION_LIMIT=200
AGENT_DISCOVERY_MAX_CONCURRENCY=7
AGENT_CASE_PROCESSING_MAX_CONCURRENCY=3
REPOSITORY_PATCH_SYNTHESIS_MAX_CONCURRENCY=2
AGENT_MEMORY_CONSUMPTION_ENABLED=false
AGENT_MEMORY_PROCESSING_ENABLED=false
LANGFUSE_BASE_URL=https://example.invalid
EOF
cat > "$work_dir/expected-memory-worker.env" <<'EOF'
SEC_REVIEW_AGENTS_DIR=/repo/agents
SEC_REVIEW_MEMORY_S3_SECRET_KEY=memory-secret
AGENT_MEMORY_CATALOG_TOKEN=worker-token
AGENT_LOG_LEVEL=DEBUG
AGENT_MODEL_TURN_DIAGNOSTICS=0
AGENT_GRAPH_MAX_STEPS=24
AGENT_GRAPH_RECURSION_BUFFER=5
AGENT_GRAPH_RECURSION_LIMIT=200
AGENT_MEMORY_PROCESSING_ENABLED=false
LANGFUSE_BASE_URL=https://example.invalid
EOF

cmp "$work_dir/expected-compose.env" "$work_dir/compose.env"
cmp "$work_dir/expected-execution-worker.env" "$work_dir/execution-worker.env"
cmp "$work_dir/expected-memory-worker.env" "$work_dir/memory-worker.env"
