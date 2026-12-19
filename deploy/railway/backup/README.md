# Nightly backup on Railway

One small image, run as a cron service. It copies into a second bucket and exits 0 only when everything is there and checked.

**Copied:** the database, a new `db/tapry-<UTC time>.dump` each night; and every object in the recordings bucket under the same name, mostly
original uploads (`recordings/<session>/<track>/<number>.chunk`). Only new objects are sent, and nothing in either bucket is replaced or deleted.

**Not copied:**
- Finished files (`outputs/`): Tapry makes them again from the originals. Clips have to be cut again, and AI notes will differ.
  `INCLUDE_FINISHED_FILES=true` copies them too, for about twice the space. Needed with `RAW_RETENTION_DAYS`: then they are all that is left.
- The services' variables. Keep `STORAGE_SECRET_KEY`, if you set one, somewhere safe. Accounts' own buckets aren't copied either.

**Variables:** `DATABASE_URL`; `SOURCE_` and `BACKUP_` each with `ENDPOINT`, `REGION`, `BUCKET`, `ACCESS_KEY_ID`, `SECRET_ACCESS_KEY`;
`FORCE_PATH_STYLE=true` only for storage such as SeaweedFS. The source key needs only to read and list, unless `DUMP_TO_SOURCE=true`:
that stores each dump in the recordings bucket too, under `database-dumps/`, so the database is with both companies. Nothing removes those.

**Expiry:** let a rule on the backup bucket remove old dumps, limited to the prefix `db/`. Without that prefix it would remove the recordings.
A recording deleted in Tapry stays in the backup: when somebody's must be erased, delete its `recordings/<session>/<track>/` there by hand.

## Restore

**Never let a restored copy of the app use the production bucket while a worker runs** (`web` without `WORKER=off` is one too). Its database is
from the past: the worker takes up the old jobs, and they delete originals and finished files that production still needs.

Make a new, empty Postgres 17 and a new, empty bucket (same CORS rule), and leave the old ones alone. Outside the repository, put this service's
variables in `restore.env`, with `DATABASE_URL` (by its public address) and `SOURCE_*` changed to the **new** ones. Then, there, with Docker:

```bash
docker build -t tapry/tapry-backup <repository>/deploy/railway/backup
tapry() { docker run --rm --pull never --env-file restore.env tapry/tapry-backup "$@"; }
tapry sh -c 'rclone lsf "backup:$BACKUP_BUCKET/db/"'   # (a) The database: the newest dump's time goes in place of <time>.
tapry sh -c 'rclone cat "backup:$BACKUP_BUCKET/db/tapry-<time>.dump" | pg_restore --no-owner --no-privileges --single-transaction --dbname="$database"'
# (b) The originals, then a check that all of them arrived.
tapry sh -c 'rclone copy --immutable --checksum --exclude "/db/**" "backup:$BACKUP_BUCKET" "source:$SOURCE_BUCKET"'
tapry sh -c 'rclone check --one-way --exclude "/db/**" "backup:$BACKUP_BUCKET" "source:$SOURCE_BUCKET"'
```

Point `DATABASE_URL` and `S3_*` of `web` and `worker` at the new ones and start them. The finished files are still missing: make each
recording's again with `POST /api/studios/:studioId/recordings/:recordingId/process` ([docs/api.md](../../../docs/api.md)).
If only originals are missing from the bucket in use, run (b) with `SOURCE_*` unchanged and `/recordings/<session>` after both bucket names.
It replaces nothing. Without that folder it would also bring back every recording deleted in Tapry.
