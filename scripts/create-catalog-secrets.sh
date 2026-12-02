#!/usr/bin/env bash
# Update the project-owned secrets the agentic-sdlc DemoProject reads, in the catalog's AWS
# account and region. The secrets already exist (fieldkit/agentic-sdlc/github and /runtime); this
# sets keys in them and keeps every other key. Reads the GitHub App's GITHUB_APP_ID and GITHUB_APP_PRIVATE_KEY
# (the PEM on one line, newlines written as \n) from .env.local, generates the runtime
# values, and never prints a secret. Safe to re-run: each run adds a secret version.
#
#   scripts/create-catalog-secrets.sh                    # the GitHub App's ID and key
#   ROTATE_RUNTIME=1 scripts/create-catalog-secrets.sh   # also a new Redis password and webhook secret
set -euo pipefail
cd "$(dirname "$0")/.."

REGION=${AWS_REGION:-us-west-1}
PREFIX=fieldkit/agentic-sdlc
ROTATE_RUNTIME=${ROTATE_RUNTIME:-0}

GITHUB_APP_ID=$(grep -E '^GITHUB_APP_ID=' .env.local | cut -d= -f2- | tr -d '[:space:]')
GITHUB_APP_PRIVATE_KEY=$(grep -E '^GITHUB_APP_PRIVATE_KEY=' .env.local | cut -d= -f2- | sed -e 's/^"//' -e 's/"$//')
[[ -n "$GITHUB_APP_ID" ]] || { echo "GITHUB_APP_ID is missing from .env.local" >&2; exit 1; }
[[ -n "$GITHUB_APP_PRIVATE_KEY" ]] || { echo "GITHUB_APP_PRIVATE_KEY is missing from .env.local" >&2; exit 1; }

merge() {  # name, JSON of keys to set: merged into the secret's current keys, so nothing else is lost
  local current updated tmp
  current=$(aws secretsmanager get-secret-value --region "$REGION" --secret-id "$1" --query SecretString --output text)
  updated=$(CURRENT="$current" UPDATES="$2" python3 -c 'import json,os; print(json.dumps({**json.loads(os.environ["CURRENT"]), **json.loads(os.environ["UPDATES"])}))')
  tmp=$(umask 077; mktemp)
  printf '%s' "$updated" >"$tmp"
  aws secretsmanager put-secret-value --region "$REGION" --secret-id "$1" --secret-string "file://$tmp" >/dev/null
  rm -f "$tmp"
  echo "updated $1"
}

# The App's keys join GITHUB_TOKEN, which the version deployed before the App still reads.
merge "$PREFIX/github" \
  "$(APP_ID="$GITHUB_APP_ID" APP_KEY="$GITHUB_APP_PRIVATE_KEY" python3 -c 'import json,os; print(json.dumps({"GITHUB_APP_ID": os.environ["APP_ID"], "GITHUB_APP_PRIVATE_KEY": os.environ["APP_KEY"].replace("\\n", "\n")}))')"

if [[ "$ROTATE_RUNTIME" == "1" ]]; then
  merge "$PREFIX/runtime" \
    "$(python3 -c 'import json,secrets; print(json.dumps({"REDIS_PASSWORD": secrets.token_urlsafe(32), "GITHUB_WEBHOOK_SECRET": secrets.token_hex(32)}))')"
  echo "The webhook secret changed: run scripts/setup-github.sh --webhook-url <hosted URL>/webhooks/github to update GitHub's copy."
fi

# Show only the key names, to confirm the shape the DemoProject requires.
for s in github runtime; do
  printf '%-8s ' "$s"
  aws secretsmanager get-secret-value --region "$REGION" --secret-id "$PREFIX/$s" --query SecretString --output text \
    | python3 -c 'import json,sys; print(sorted(json.load(sys.stdin)))'
done
