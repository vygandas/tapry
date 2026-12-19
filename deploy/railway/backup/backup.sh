#!/bin/sh
# Back up a Tapry install into a second bucket: the database, then the recordings' original
# uploads. Runs once and exits: 0 only when both are in the backup and checked.
#
#   tapry-backup                  one backup (the variables are in README.md)
#   tapry-backup rclone lsf ...   run something else, with the buckets set up as source: and
#                                 backup:, the database as $database (restoring, see README.md)
#
# It only ever adds. Nothing is deleted or replaced, in either bucket: what is removed from the
# recordings bucket stays in the backup, and a damaged copy never takes a good one's place.
# Old database dumps are removed by a rule on the backup bucket (on db/ only), not here.
set -eu
export LC_ALL=C

missing=""
for name in DATABASE_URL \
  SOURCE_ENDPOINT SOURCE_REGION SOURCE_BUCKET SOURCE_ACCESS_KEY_ID SOURCE_SECRET_ACCESS_KEY \
  BACKUP_ENDPOINT BACKUP_REGION BACKUP_BUCKET BACKUP_ACCESS_KEY_ID BACKUP_SECRET_ACCESS_KEY; do
  eval "[ -n \"\${$name:-}\" ]" || missing="$missing $name"
done
[ -z "$missing" ] || { echo "backup: not set:$missing" >&2; exit 1; }

# The buckets, for rclone, as environment variables: a command line can be read by every other process.
# "Other": rclone has no entry for Tigris, which is what Railway's buckets are.
for side in SOURCE BACKUP; do
  export "RCLONE_CONFIG_${side}_TYPE=s3" "RCLONE_CONFIG_${side}_PROVIDER=Other"
  export "RCLONE_CONFIG_${side}_LIST_VERSION=2" "RCLONE_CONFIG_${side}_FORCE_PATH_STYLE=${FORCE_PATH_STYLE:-false}"
  # Never create a bucket because its name was mistyped.
  export "RCLONE_CONFIG_${side}_NO_CHECK_BUCKET=true"
  for setting in ENDPOINT REGION ACCESS_KEY_ID SECRET_ACCESS_KEY; do
    eval "export RCLONE_CONFIG_${side}_$setting=\"\$${side}_$setting\""
  done
done
# No config file, and give up on storage that never answers after minutes, not hours.
export RCLONE_CONFIG=/dev/null RCLONE_CONTIMEOUT=15s RCLONE_LOW_LEVEL_RETRIES=4

# The database's password, out of the address and into the environment for the same reason.
case $DATABASE_URL in
  postgres://*@* | postgresql://*@*) ;;
  *)
    echo "backup: DATABASE_URL must look like postgres://user:password@host:port/database" >&2
    exit 1
    ;;
esac
login=${DATABASE_URL#*://}
login=${login%%@*}
database="${DATABASE_URL%%://*}://${login%%:*}@${DATABASE_URL#*@}"
case $login in
  *:*)
    # In an address it may be written with %40 for @ and so on.
    PGPASSWORD=$(printf %b "$(printf %s "${login#*:}" | sed 's/\\/\\\\/g; s/%\([0-9A-Fa-f][0-9A-Fa-f]\)/\\x\1/g')")
    export PGPASSWORD
    ;;
esac
export database PGCONNECT_TIMEOUT=15
[ $# -eq 0 ] || exec "$@"

# A backup into the bucket it reads would pass every check below and protect against nothing.
# (The same bucket under another address is found further down.)
if [ "${SOURCE_ENDPOINT%/} $SOURCE_BUCKET" = "${BACKUP_ENDPOINT%/} $BACKUP_BUCKET" ]; then
  echo "backup: SOURCE_BUCKET and BACKUP_BUCKET are the same bucket" >&2
  exit 1
fi

umask 077
work=/tmp/tapry-backup
# Left behind if an earlier run in this container was killed.
[ ! -d "$work" ] || rm -r /tmp/tapry-backup
mkdir "$work"
trap 'rm -r /tmp/tapry-backup' EXIT
trap 'exit 1' INT TERM
started=$(date +%s)
failed=""
# One part failing doesn't keep the other from being saved, but the run counts as failed.
fail() {
  echo "backup: FAILED: $*" >&2
  failed=yes
}

back_up_database() {
  key="db/tapry-$(date -u +%Y%m%dT%H%M%SZ).dump"
  dump="$work/db.dump"
  # Right after the container starts, or while the database restarts, it may not answer yet.
  for try in 1 2 3 4 5 6; do pg_isready -q -d "$database" && break; sleep 5; done
  # Custom format: compressed, and restorable table by table.
  pg_dump --no-password --lock-wait-timeout=120s --format=custom --file="$dump" --dbname="$database" ||
    { fail "the database could not be dumped"; return 0; }

  # A dump that can't be read back is not a backup. --list reads only its table of contents, so
  # read all of it too.
  pg_restore --list "$dump" | sed -n 's/.* TABLE DATA [^ ]* \([^ ]*\) .*/\1/p' > "$work/tables"
  for table in users studios sessions participants recordings tracks chunks outputs; do
    grep -qx "$table" "$work/tables" || { fail "the dump has no table \"$table\", not kept"; return 0; }
  done
  pg_restore --file=/dev/null "$dump" || { fail "the dump can't be read back, not kept"; return 0; }

  size=$(wc -c < "$dump")
  rclone copyto --immutable "$dump" "backup:$BACKUP_BUCKET/$key" &&
    [ "$(rclone lsf --format s "backup:$BACKUP_BUCKET/$key")" = "$size" ] ||
    { fail "the dump could not be stored in the backup bucket"; return 0; }
  echo "backup: database: $key, $size bytes, $(wc -l < "$work/tables") tables"

  # The two buckets are often with different companies: then this keeps the database with both.
  if [ "${DUMP_TO_SOURCE:-false}" = true ]; then
    second="source:$SOURCE_BUCKET/database-dumps/${key#db/}"
    if rclone copyto --immutable "$dump" "$second" && [ "$(rclone lsf --format s "$second")" = "$size" ]; then
      echo "backup: database: also in the recordings bucket, database-dumps/${key#db/}"
    else
      fail "the dump could not be stored in the recordings bucket too"
    fi
  fi

  # Every piece the database says this server's bucket holds, for the last check below. Once the
  # originals were removed (RAW_RETENTION_DAYS), a recording's finished files are all there is of
  # it. (Accounts with a bucket of their own keep their pieces there.)
  psql --no-password --no-psqlrc --quiet --tuples-only --no-align --field-separator=' ' \
    --dbname="$database" --output="$work/pieces" --command="
      SELECT c.bytes, c.storage_key FROM chunks c JOIN tracks t ON t.id = c.track_id
      JOIN recordings r ON r.id = t.recording_id JOIN sessions s ON s.id = t.session_id
      WHERE s.storage_target_id IS NULL AND r.deleted_at IS NULL AND r.raw_deleted_at IS NULL
      UNION ALL
      SELECT o.bytes, o.storage_key FROM outputs o
      JOIN recordings r ON r.id = o.recording_id JOIN sessions s ON s.id = r.session_id
      WHERE s.storage_target_id IS NULL AND r.deleted_at IS NULL AND r.raw_deleted_at IS NOT NULL" &&
    sort -o "$work/known" "$work/pieces" ||
    fail "the list of recorded pieces could not be read from the database"
}

# "size key" of every object in a bucket that belongs in the backup, sorted, into a file.
list() {
  rclone lsf --recursive --files-only --filter-from "$work/left-out" --format sp --separator ' ' "$1" > "$2" &&
    sort -o "$2" "$2"
}
totals() { awk '{ bytes += $1 } END { printf "%d objects, %.0f bytes", NR, bytes }' "$1"; }
first() { head -n 1 "$1" | cut -d' ' -f2-; }

back_up_recordings() {
  # Everything is copied except what is known to be replaceable, so a new kind of file is never
  # forgotten. health/ holds test files that live for a second, database-dumps/ what
  # DUMP_TO_SOURCE put there. outputs/ holds finished files: Tapry makes them again from the
  # originals, and they take about as much space.
  printf '%s\n' "- /health/**" "- /database-dumps/**" > "$work/left-out"
  [ "${INCLUDE_FINISHED_FILES:-false}" = true ] || echo "- /outputs/**" >> "$work/left-out"

  # What is there now has to be in the backup at the end. Pieces that arrive meanwhile may wait
  # for the next run.
  list "source:$SOURCE_BUCKET" "$work/source" || { fail "the recordings bucket could not be listed"; return 0; }
  list "backup:$BACKUP_BUCKET" "$work/before" || { fail "the backup bucket could not be listed"; return 0; }
  # The dump was just stored in the backup. Seeing it in the source means both are one bucket.
  ! grep -qF " $key" "$work/source" || { fail "SOURCE_BUCKET and BACKUP_BUCKET are the same bucket"; return 0; }

  # Tapry writes a key once and never changes it. So an object that is in the backup with another
  # size or checksum means one of the two is damaged: --immutable reports it and leaves both alone.
  # The checksums come with the listings, nothing is downloaded to compare. And it ends before the
  # next night, because Railway starts no new run while one is still going: the rest is copied then.
  rclone copy --immutable --checksum --filter-from "$work/left-out" --transfers 8 --checkers 8 --max-duration 12h \
    --stats 5m --stats-one-line --stats-log-level NOTICE "source:$SOURCE_BUCKET" "backup:$BACKUP_BUCKET" ||
    fail "rclone could not copy everything (its messages are above)"

  list "backup:$BACKUP_BUCKET" "$work/after" || { fail "the backup bucket could not be checked"; return 0; }
  comm -13 "$work/before" "$work/after" > "$work/copied"
  echo "backup: recordings: copied $(totals "$work/copied"); to keep in the recordings bucket: $(totals "$work/source")"

  comm -23 "$work/source" "$work/after" > "$work/lost"
  [ ! -s "$work/lost" ] ||
    fail "$(wc -l < "$work/lost") object(s) are not in the backup with the same size, first: $(first "$work/lost")"

  # The bucket may be the wrong one, or have lost something itself: ask the database too.
  [ -f "$work/known" ] || return 0
  comm -23 "$work/known" "$work/after" > "$work/lost"
  [ ! -s "$work/lost" ] ||
    fail "the database lists $(wc -l < "$work/lost") recorded piece(s) that are not in the backup (is SOURCE_BUCKET the right one? with RAW_RETENTION_DAYS, INCLUDE_FINISHED_FILES has to be true), first: $(first "$work/lost")"
}

# The database goes first, so a problem with the recordings can't keep it from being saved.
back_up_database
back_up_recordings
[ -z "$failed" ] || { echo "backup: NOT complete, see FAILED above" >&2; exit 1; }
echo "backup: complete and checked, $(($(date +%s) - started)) seconds"
