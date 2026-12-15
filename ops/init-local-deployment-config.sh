#!/bin/sh
set -eu

# Create one coherent local integrated-deployment configuration. Internal
# credentials are generated here because several of them must be shared across
# Compose services and host workers; asking an operator to copy them by hand is
# both tedious and a common source of mismatched configuration.

script_dir=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
repository_root=$(CDPATH='' cd -- "$script_dir/.." && pwd)

cd "$repository_root"
set -- .env agents/config/model-providers.toml apps/github-integration/.env \
  ops/systemd/workers.env ops/systemd/execution-worker.env ops/systemd/memory-worker.env

for target in "$@"; do
  if [ -e "$target" ] || [ -L "$target" ]; then
    echo "Refusing to overwrite existing configuration: $target" >&2
    exit 1
  fi
done

if ! command -v openssl > /dev/null 2>&1; then
  echo "openssl is required to generate local deployment credentials." >&2
  exit 1
fi

umask 077
work_dir=$(mktemp -d)
publishing=false
cleanup() {
  if [ "$publishing" = true ]; then
    # Roll back only files we successfully moved out of the staging directory.
    for target in "$@"; do
      if [ ! -e "$work_dir/$target" ]; then
        rm -f "$target"
      fi
    done
  fi
  rm -rf "$work_dir"
}
trap 'cleanup "$@"' EXIT
trap 'exit 1' HUP INT TERM

mkdir -p "$work_dir/agents/config" "$work_dir/apps/github-integration" "$work_dir/ops/systemd"

replace_assignment() {
  file=$1
  temporary=$file.next
  NEW_VALUE=$3 awk -v name="$2" '
        BEGIN { replaced = 0 }
        index($0, name "=") == 1 {
            print name "=" ENVIRON["NEW_VALUE"]
            replaced = 1
            next
        }
        { print }
        END {
            if (!replaced) exit 1
        }
    ' "$file" > "$temporary"
  mv "$temporary" "$file"
}

# Compose provisions every credential. Copy it only to the callers that need it.
generate_secret() {
  key=$1
  shift
  secret=$(openssl rand -hex 32)
  for destination in "$compose_tmp" "$@"; do
    replace_assignment "$destination" "$key" "$secret"
  done
}

compose_tmp=$work_dir/.env
github_tmp=$work_dir/apps/github-integration/.env
workers_tmp=$work_dir/ops/systemd

cp compose.env.sample "$compose_tmp"
cp apps/github-integration/.env.sample "$github_tmp"
cp agents/config/model-providers.sample.toml "$work_dir/agents/config/model-providers.toml"
for name in workers execution-worker memory-worker; do
  cp "ops/systemd/$name.env.sample" "$workers_tmp/$name.env"
done

generate_secret CONTROL_PLANE_UI_ACCESS_TOKEN
generate_secret REVIEW_RUNS_READ_TOKEN
generate_secret REVIEW_RUNS_SERVICE_TOKEN "$github_tmp"
generate_secret REVIEW_RUNS_ADMIN_TOKEN
generate_secret EXECUTION_API_TOKEN
generate_secret AGENT_MEMORY_CATALOG_TOKEN "$workers_tmp/workers.env"
generate_secret AGENT_MEMORY_CATALOG_OPERATOR_TOKEN
generate_secret POSTGRES_PASSWORD
generate_secret REVIEW_RUNS_POSTGRES_PASSWORD
generate_secret MEMORY_CATALOG_POSTGRES_PASSWORD
generate_secret RUSTFS_ROOT_PASSWORD
generate_secret SEC_REVIEW_INTEGRATION_S3_SECRET_KEY
generate_secret SEC_REVIEW_EXECUTION_S3_SECRET_KEY "$workers_tmp/execution-worker.env"
generate_secret SEC_REVIEW_MEMORY_S3_SECRET_KEY "$workers_tmp/memory-worker.env"
generate_secret SEC_REVIEW_UI_S3_SECRET_KEY

# Compose overrides this path. Direct GitHub Integration runs use the host path.
replace_assignment "$github_tmp" PRIVATE_KEY_PATH "\"$repository_root/apps/github-integration/private-key.pem\""

publishing=true
for target in "$@"; do
  chmod 600 "$work_dir/$target"
  mv -nT "$work_dir/$target" "$target"
  if [ -e "$work_dir/$target" ]; then
    echo "Refusing to overwrite existing configuration: $target" >&2
    exit 1
  fi
done
publishing=false

echo "Created local integrated-deployment configuration:"
printf '  %s\n' "$@"

cat << EOF

Internal credentials were generated and synchronized. Before starting the
deployment, configure the GitHub App fields and private key, then configure at
least one model deployment and its agent bindings.
EOF
