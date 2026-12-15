#!/bin/sh
set -eu

script_dir=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
work_dir=$(mktemp -d)
trap 'rm -rf "$work_dir"' EXIT HUP INT TERM

cd "$script_dir/../.."
cp --parents compose.env.sample agents/config/model-providers.sample.toml \
  apps/github-integration/.env.sample ops/init-local-deployment-config.sh \
  ops/systemd/*.env.sample "$work_dir"
cd "$work_dir"
sh ops/init-local-deployment-config.sh > /dev/null

shared=ops/systemd/workers.env
execution=ops/systemd/execution-worker.env
memory=ops/systemd/memory-worker.env

for file in .env agents/config/model-providers.toml apps/github-integration/.env \
  "$shared" "$execution" "$memory"; do
  if [ "$(stat -c %a "$file")" != 600 ]; then
    echo "Expected a private configuration file: $file" >&2
    exit 1
  fi
done

# The initializer changes only credentials in the Compose sample.
umask 077
grep -Fvx -f compose.env.sample .env > generated.env
if grep -qEv '^[A-Z0-9_]+=[0-9a-f]{64}$' generated.env ||
  cut -d= -f2 generated.env | sort | uniq -d | grep -q .; then
  echo "Expected independent 32-byte secrets in the generated Compose configuration." >&2
  exit 1
fi

# Each caller should receive exactly its own credential. Check both the name
# and the value to catch secrets copied under another name.
check_credential() {
  expected=$(grep "^$1=" generated.env) || {
    echo "Missing generated credential $1" >&2
    exit 1
  }
  actual=$(awk -F= '
    NR == FNR { keys[$1] = 1; values[$2] = 1; next }
    { sub(/^[[:space:]]+/, "") }
    /^[A-Za-z_][A-Za-z0-9_]*=/ {
      value = $2
      gsub(/^["\047]|["\047]$/, "", value)
      if ($1 in keys || value in values) print
    }
  ' generated.env "$2")
  if [ "$actual" != "$expected" ]; then
    echo "Expected only $1 from Compose in $2" >&2
    exit 1
  fi
}

check_credential REVIEW_RUNS_SERVICE_TOKEN apps/github-integration/.env
check_credential AGENT_MEMORY_CATALOG_TOKEN "$shared"
check_credential SEC_REVIEW_EXECUTION_S3_SECRET_KEY "$execution"
check_credential SEC_REVIEW_MEMORY_S3_SECRET_KEY "$memory"

# Let systemd validate the units together without installing or starting them.
cp "$script_dir/sec-review-bot.target" .
for template in "$script_dir"/*.service.in; do
  unit=$(basename "$template" .in)
  sed -e 's/@SEC_REVIEW_BOT_USER@/worker/g' -e 's|@SEC_REVIEW_BOT_DIR@|/srv/checkout|g' \
    "$template" > "$unit"
done
systemd-analyze verify --man=no --generators=no ./*.target ./*.service

# Role markers catch an extra EnvironmentFile even if UnsetEnvironment
# successfully removes the other role's storage credentials.
echo 'TEST_EXECUTION_ONLY=1' >> "$execution"
echo 'TEST_MEMORY_ONLY=1' >> "$memory"
worker_keys='^(TEST_(EXECUTION|MEMORY)_ONLY|AGENT_MEMORY_CATALOG(_OPERATOR)?_TOKEN|SEC_REVIEW_(EXECUTION|MEMORY)_S3_(ACCESS_KEY|SECRET_KEY))='
grep -hE "$worker_keys" "$shared" "$execution" > expected-execution.env
grep -hE "$worker_keys" "$shared" "$memory" > expected-memory.env

# Each role must override its own pair and drop the other pair and operator token.
cat >> "$shared" <<'EOF'
AGENT_MEMORY_CATALOG_OPERATOR_TOKEN=misplaced
SEC_REVIEW_EXECUTION_S3_ACCESS_KEY=misplaced
SEC_REVIEW_EXECUTION_S3_SECRET_KEY=misplaced
SEC_REVIEW_MEMORY_S3_ACCESS_KEY=misplaced
SEC_REVIEW_MEMORY_S3_SECRET_KEY=misplaced
EOF

check_worker() {
  unit=$1
  expected=$2
  # Replay the rendered environment directives in a transient user service.
  # Only redirect the file paths. Let systemd handle precedence and removal.
  set -- systemd-run --user --collect --quiet --wait --pipe
  while IFS= read -r line; do
    case "$line" in
      EnvironmentFile=/etc/sec-review-bot/*)
        file=${line#EnvironmentFile=/etc/sec-review-bot/}
        set -- "$@" -p "EnvironmentFile=$work_dir/ops/systemd/$file"
        ;;
      Environment=* | UnsetEnvironment=*)
        set -- "$@" -p "$line"
        ;;
    esac
  done < "$unit"

  # Compare inside the service so diagnostics never contain secret values.
  "$@" /usr/bin/awk -F= -v unit="$unit" -v keys="$worker_keys" -f - "$work_dir/$expected" <<'AWK'
    function fail(key) {
      print "Unexpected or missing " key " in " unit > "/dev/stderr"
      exit 1
    }
    { expected[$1] = $2 }
    END {
      for (key in expected)
        if (!(key in ENVIRON) || ENVIRON[key] != expected[key]) fail(key)
      for (key in ENVIRON)
        if ((key "=") ~ keys && !(key in expected)) fail(key)
    }
AWK
}

check_worker sec-review-execution-worker@.service expected-execution.env
check_worker sec-review-memory-extraction-worker@.service expected-memory.env
check_worker sec-review-memory-maintenance-worker.service expected-memory.env

# A partial configuration must not trigger regeneration of any credentials.
cp "$memory" original.env
rm .env agents/config/model-providers.toml apps/github-integration/.env "$shared" "$execution"
if sh ops/init-local-deployment-config.sh > /dev/null 2>&1; then
  echo "Initializer accepted an existing worker configuration." >&2
  exit 1
fi
cmp original.env "$memory"
test ! -e .env
