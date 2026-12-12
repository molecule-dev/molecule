#!/usr/bin/env bash
set -euo pipefail

rust_root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
scratch=$(mktemp -d)
container="rust-pg-tls-$(basename "$scratch" | tr -cd '[:alnum:]')"
cleanup() {
  docker rm -f "$container" >/dev/null 2>&1 || true
  rm -rf -- "$scratch"
}
trap cleanup EXIT

openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=rust-postgres-test-ca \
  -addext 'basicConstraints=critical,CA:TRUE' -addext 'keyUsage=critical,keyCertSign,cRLSign' \
  -keyout "$scratch/ca.key" -out "$scratch/ca.crt" >/dev/null 2>&1
openssl req -new -newkey rsa:2048 -nodes -subj /CN=localhost \
  -keyout "$scratch/server.key" -out "$scratch/server.csr" >/dev/null 2>&1
cat > "$scratch/server.ext" <<'EXTENSIONS'
basicConstraints=critical,CA:FALSE
keyUsage=critical,digitalSignature,keyEncipherment
extendedKeyUsage=serverAuth
subjectAltName=DNS:localhost,IP:127.0.0.1
EXTENSIONS
openssl x509 -req -in "$scratch/server.csr" -CA "$scratch/ca.crt" -CAkey "$scratch/ca.key" \
  -CAcreateserial -days 1 -sha256 -extfile "$scratch/server.ext" -out "$scratch/server.crt" \
  >/dev/null 2>&1
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=rust-postgres-unrelated-ca \
  -addext 'basicConstraints=critical,CA:TRUE' -keyout "$scratch/unrelated.key" \
  -out "$scratch/unrelated.crt" >/dev/null 2>&1

docker run --detach --name "$container" --publish 127.0.0.1::5432 \
  --env POSTGRES_HOST_AUTH_METHOD=trust --env POSTGRES_DB=rust-tls-conformance \
  --mount "type=bind,source=$scratch/server.key,target=/run/rust-postgres.key,readonly" \
  --mount "type=bind,source=$scratch/server.crt,target=/run/rust-postgres.crt,readonly" \
  --entrypoint sh pgvector/pgvector:pg16 -ec '
    install -m 600 -o postgres -g postgres /run/rust-postgres.key /var/lib/postgresql/rust-postgres.key
    install -m 644 -o postgres -g postgres /run/rust-postgres.crt /var/lib/postgresql/rust-postgres.crt
    exec docker-entrypoint.sh postgres -c ssl=on \
      -c ssl_key_file=/var/lib/postgresql/rust-postgres.key \
      -c ssl_cert_file=/var/lib/postgresql/rust-postgres.crt
  ' >/dev/null

for attempt in {1..60}; do
  if docker exec "$container" pg_isready -q -h 127.0.0.1 -U postgres -d rust-tls-conformance; then
    break
  fi
  if [[ "$attempt" == 60 ]]; then
    printf 'Isolated PostgreSQL TLS fixture did not start.\n' >&2
    exit 1
  fi
  sleep 0.5
done
address=$(docker port "$container" 5432/tcp)
[[ "$address" =~ ^127\.0\.0\.1:[0-9]+$ ]]
export MOLECULE_TEST_POSTGRES_TLS_URL="postgres://postgres@$address/rust-tls-conformance?sslmode=verify-full"
export MOLECULE_TEST_POSTGRES_TLS_CA="$scratch/ca.crt"
export MOLECULE_TEST_POSTGRES_TLS_UNRELATED_CA="$scratch/unrelated.crt"
cd "$rust_root"
cargo +stable test -p molecule-api-sqlx --locked --test postgres_tls_contract -- --ignored --exact
