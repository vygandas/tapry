# The nightly backup of a Tapry install on Railway (see README.md): one run, then it exits.
# Build: docker build -t tapry/tapry-backup deploy/railway/backup
FROM rclone/rclone:1.76.1
# pg_dump has to be at least as new as the database it reads: 17, as in deploy/compose.
RUN apk add --no-cache postgresql17-client
COPY --chmod=755 backup.sh /usr/local/bin/tapry-backup
USER nobody
ENTRYPOINT ["tapry-backup"]
