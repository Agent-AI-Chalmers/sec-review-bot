#!/bin/sh
set -eu

# Installation writes to /etc and normalizes repository state ownership. The
# service itself still runs as the unprivileged user passed by the operator.
if [ "$(id -u)" -ne 0 ]; then
  echo "Run this installer as root: sudo ops/systemd/install.sh <service-user>" >&2
  exit 1
fi

service_user=${1:-}
if [ -z "$service_user" ]; then
  echo "Usage: sudo ops/systemd/install.sh <service-user>" >&2
  exit 1
fi
if ! id "$service_user" > /dev/null 2>&1; then
  echo "Unknown service user: $service_user" >&2
  exit 1
fi
case "$service_user" in
  *[!A-Za-z0-9_.-]* | '')
    echo "Unsupported service user name: $service_user" >&2
    exit 1
    ;;
esac

script_dir=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
repository_root=$(CDPATH='' cd -- "$script_dir/../.." && pwd)
service_uid=$(id -u "$service_user")
service_gid=$(id -g "$service_user")
unit_dir=/etc/systemd/system
config_dir=/etc/sec-review-bot

set -- "$script_dir/workers.env" "$script_dir/execution-worker.env" "$script_dir/memory-worker.env"
for file in "$@"; do
  if [ ! -f "$file" ]; then
    echo "Missing worker configuration: $file" >&2
    echo "For a new deployment, run ops/init-local-deployment-config.sh." >&2
    echo "See $file.sample for the expected settings." >&2
    exit 1
  fi
done

# Fail before installing units that cannot run under the selected service user.
for role in execution memory-extraction memory-maintenance; do
  worker=$repository_root/agents/.venv/bin/sec-review-$role-worker
  if ! /usr/sbin/runuser -u "$service_user" -- test -x "$worker"; then
    echo "Missing or inaccessible worker executable for $service_user: $worker" >&2
    echo "Run 'uv sync --frozen --no-dev' in $repository_root/agents first." >&2
    exit 1
  fi
done
if ! /usr/sbin/runuser -u "$service_user" -- \
  /usr/bin/env docker info > /dev/null 2>&1; then
  echo "The service user cannot access the Docker daemon." >&2
  exit 1
fi

install -d -m 0755 "$config_dir"
# Create bind-mount sources before Compose runs. Otherwise Docker creates
# missing directories as root, and non-root containers cannot initialize them.
# Re-running the installer also restores these default directories to the
# selected service user after an earlier root-owned deployment.
for dir in .agent-temporal-state .agent-rustfs-state .agent-postgres-state .agent-artifacts .agent-run-inputs; do
  install -d -m 0755 "$repository_root/$dir"
  chown "$service_uid:$service_gid" "$repository_root/$dir"
done

# Compose reads its own .env in the checkout. Only its launcher needs these values.
compose_env=$(mktemp)
trap 'rm -f "$compose_env"' EXIT
cat > "$compose_env" << EOF
SEC_REVIEW_BOT_DIR=$repository_root
SEC_REVIEW_SERVICE_UID=$service_uid
SEC_REVIEW_SERVICE_GID=$service_gid
EOF
install -m 0600 "$compose_env" "$config_dir/compose.env"
install -m 0600 "$@" "$config_dir/"

# WorkingDirectory is a systemd path. Escape specifiers as well as sed replacements.
unit_root=$(printf '%s' "$repository_root" | sed 's/%/%%/g; s/[\\&|]/\\&/g')
render_unit() {
  sed -e "s|@SEC_REVIEW_BOT_USER@|$service_user|g" \
    -e "s|@SEC_REVIEW_BOT_DIR@|$unit_root|g" "$1" > "$2"
  chmod 0644 "$2"
}

install -m 0644 \
  "$script_dir/sec-review-bot.target" \
  "$unit_dir/sec-review-bot.target"
render_unit \
  "$script_dir/sec-review-bot-compose-stack.service.in" \
  "$unit_dir/sec-review-bot-compose-stack.service"
render_unit \
  "$script_dir/sec-review-execution-worker@.service.in" \
  "$unit_dir/sec-review-execution-worker@.service"
render_unit \
  "$script_dir/sec-review-memory-extraction-worker@.service.in" \
  "$unit_dir/sec-review-memory-extraction-worker@.service"
render_unit \
  "$script_dir/sec-review-memory-maintenance-worker.service.in" \
  "$unit_dir/sec-review-memory-maintenance-worker.service"

systemctl daemon-reload

echo "Installed Sec Review Bot systemd units for user '$service_user'."
echo "Installed role-scoped environment files under $config_dir."
echo "To start a new deployment, run:"
echo "  systemctl enable --now sec-review-bot.target"
