#!/usr/bin/env bash
set -eu
tools=$1
mkdir -p "$tools"
for tool in pg_dump pg_restore mysqldump mysql; do
cat >"$tools/$tool" <<'SCRIPT'
#!/usr/bin/env bash
set -eu
tool=${0##*/}
case "$tool" in
 pg_dump|pg_restore) exec docker exec -i -e PGDATABASE -e PGHOST -e PGPORT -e PGUSER -e PGPASSWORD "${MOLECULE_PG_CONTAINER:?}" "$tool" "$@" ;;
 mysql|mysqldump) exec docker exec -i -e MYSQL_PWD "${MOLECULE_MYSQL_CONTAINER:?}" "$tool" "$@" ;;
esac
SCRIPT
chmod +x "$tools/$tool"
done
