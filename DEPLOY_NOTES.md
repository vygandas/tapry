# Runbook: our Tapry studio on Railway

The studio is at **https://studio.pliasas.com**. This file says how to use it and keep it safe, what was
decided, and what was tested. How to set up a new one: [deploy/railway/README.md](deploy/railway/README.md).

## What runs where

| Piece | Where | Good to know |
|---|---|---|
| `web` | Railway, Amsterdam | the studio. Exactly one copy: live sessions are in its memory |
| `worker` | Railway, Amsterdam | turns recordings into finished files |
| `postgres` | Railway, Amsterdam | version 17, with daily, weekly and monthly volume backups |
| `livekit` | Railway, Amsterdam | the live call, over TCP, at `livekit.studio.pliasas.com` |
| `backup` | Railway, Amsterdam | runs at 02:30 UTC each night, then stops |
| Recordings | Cloudflare R2, our own bucket (`S3_BUCKET` on `web`) | private, no expiry rule. Browsers upload to it directly |
| Second copy | Railway bucket `backups` | originals are kept for good, database dumps for 90 days |

The whole Railway project is described in `deploy/railway/railway.ts`. Keys and passwords are only in
Railway's variables, and in `deploy/railway/.env` on this PC (not in git).

## Running an interview

Before:

- Don't deploy anything while an interview is planned or running.
- The guest uses desktop Chrome in a normal window, not a private one.
- Headphones for both, with the headphones box ticked. It matters more for the sound than any bitrate.
- A phone must be held sideways. Upright, its finished video is only 1216 pixels wide in a 4K studio and
  608 in a 1080p one, whatever the camera recorded. The original keeps its full size.

During:

- After pressing Record, wait 20 seconds and check that both people show as recording.
- If the call fails but both still show as recording, the recording is fine. It doesn't need the call.
- Don't open the studio on a second device. The first one's unsent pieces can then become
  impossible to upload.

After:

- Keep both tabs open until each person shows "Uploaded". After that, both computers can be turned off.
- **End the session every time.** Sessions never close by themselves: a fourth person to join is
  refused, and an earlier guest could walk into a later interview.
- Finished files take about twice as long as the recording: 20 minutes for an 11-minute test.
- "Ready" doesn't prove that everything is there. Check for one audio and one video file per person.
- Coloured dots or lines along red edges in VLC are VLC's, not the recording's (see "Things that
  surprised us"). Check in another player before blaming the file.
- Download long recordings file by file. "Download all" passes through `web`, and Railway cuts every
  request at 15 minutes.

Never:

- set `RAW_RETENTION_DAYS` or a studio's automatic delete. Deleting a recording can't be undone;
- record 4K for over an hour in one take. Press Stop, then Record again: the worker has about
  100 GB of scratch space, and one hour of 4K needs about half of it, or all of it if both people rejoin.

## Looking after it

**Health:** `/admin/health`, signed in as the admin. Everything should be
green, email included.

**Deploy** (from the repository's root, no interview planned):

```bash
railway up --service web --detach && railway up --service worker --detach
```

The other services and `railway.ts` changes are in [the Railway guide](deploy/railway/README.md#deploy-a-version).
A push never deploys.

**Update from upstream:** merge `main` into `railway`, run `pnpm test` and the end-to-end suite
(`docs/dev-setup.md`), deploy, look at `/admin/health`, then make a short test recording.

**Security updates:** run `pnpm audit --prod` once a month. The address is public: strangers sent it
fake Next.js requests within hours of going live. A hole in `next` itself needs an update the same day.

**Check the nightly backup:** Railway, `backup`, Logs. A good night ends with
`backup: complete and checked`. Anything else contains `FAILED`. Nobody is told when it fails, so look
once a week, and the morning after an interview.

**Password:** "Forgot it?" on the login page emails a link to set a new one.

**Email:** sent through Resend, from `studio@updates.pliasas.com`. The key is `SMTP_PASSWORD` on `web`;
`worker` takes it from there, so change it only on `web`. The rest is in `railway.ts`. An email that
isn't sent shows in `web`'s log as `email not sent`.

**Spending:** set an email alert in Railway, **not a hard limit**. A hard limit takes the studio
offline, possibly in the middle of an interview.

## When something is lost

Railway's own backups of the database volume are the quickest way back after a bad deploy. For the rest, see
[the restore steps](deploy/railway/backup/README.md#restore). In short:

| Lost | Recordings come from | Database comes from |
|---|---|---|
| Railway, all of it | R2, untouched | R2, `database-dumps/`, at most a day old |
| The R2 bucket | Railway's `backups` bucket, `recordings/` | nothing to do |
| One deleted recording | Railway's `backups` bucket, its `recordings/<session>/` | a dump from before |

**Never let a restored copy of the app work on the live bucket.** Its database is from the past, and
its worker can delete files the live one still needs.

Originals are at `recordings/<session>/<track>/<number>.chunk` in both buckets. They are what the
browsers recorded, and every finished file can be made from them again.

## What was decided, and why

- **Only our own services, no LiveKit Cloud.** Railway lets in no UDP, which calls normally use. So
  `livekit` carries its own relay (coturn), and browsers reach it over TCP through Railway's proxy.
  An office network that allows only web traffic blocks the call, but not the recording.
- **R2 for recordings.** It publishes a durability figure, and downloads cost nothing. The nightly
  copy is with another company, and the database is kept with both.
- **Postgres as the job queue, no Redis.** `worker` is its own service. A job is claimed by one
  worker, tried up to three times, and taken over after 10 minutes if its worker dies. Redis would
  help if `web` ran as several copies, which Tapry can't do yet.
- **Railway builds the images from this folder**, when asked. Nothing is built from GitHub.
- **Transcripts are off on the server.** The small Whisper model gets about 87% of Lithuanian words
  wrong in published tests (English: 9%). WhisperX on the PC does it better. Cost is not the
  reason: measured here, an hour with two people takes about 42 minutes of one CPU core, a few cents.

### Changes to Tapry on this branch

Small, and the settings do nothing unless used:

| Change | Why |
|---|---|
| `LIVEKIT_RELAY_ONLY` | tells browsers to use only the relay |
| `CLIENT_ADDRESS_HEADER=x-real-ip` (checked at startup) | Railway adds its own address last in `X-Forwarded-For`, so all visitors shared one login limit: 50 wrong passwords from anyone locked everyone out |
| No cache mount in `web.Dockerfile` | Railway refuses upstream's. Only for this fork: without it, rebuilding after an update downloads every package again |
| `test:s3` runs against any storage | it always tested its own SeaweedFS |
| Next.js 15.5.31 in the lock file | 15.5.28 has 11 published security holes, five of them high |

### Things that surprised us

- Railway lists 127.0.0.1 as a global address. `livekit/start.sh` skips it.
- The relay must not name a private address. With Chrome's local network checks on and no permission
  given, the call failed. It connects when the relay calls itself 192.0.2.1, which belongs to nobody.
- `studio` must be "DNS only" at Cloudflare. Behind its proxy, the visitor's address may be Cloudflare's.
- VLC 3.0.23 on this PC draws coloured dots along red edges. It decodes on the NVIDIA card and seems to
  mix up the colours while copying the picture back. The file is clean: ffmpeg gets the same picture
  with and without the card, and VLC's is clean with hardware decoding off (Tools, Preferences, Input /
  Codecs, "Hardware-accelerated decoding": Disable).
- `railway config plan` fails under `timeout`: it asks the program that started it for its version.
- `railway up` on a service with a schedule doesn't run it. Run it from Railway's dashboard.

## Expected monthly cost

For 8 recorded hours a month, two people at 1080p, everything kept, on top of the Railway plan.

| | Month 1 | Month 6 | Month 12 |
|---|---|---|---|
| Railway memory and CPU | $4–6 | $4–6 | $4–6 |
| Railway traffic (finished files, nightly copy, calls) | $6–7 | $6–7 | $6–7 |
| R2 storage (16 GB per recorded hour) | $2 | $14 | $28 |
| Second copy, originals only | $1 | $5 | $10 |
| **Total** | **about $13–16** | **about $29–32** | **about $48–51** |

These are estimates, not bills. Storage is the part that grows: delete sessions you have edited and
saved elsewhere. 4K roughly triples storage and traffic.

## What was tested (19 Dec 2026)

**On the live studio: an 11-minute recording** with `deploy/railway/durability-test.mjs`. Two Chrome
browsers with test cameras at 1080p, the host sharing a screen. The guest's tab was killed and
reopened, then the guest's network was cut for 60 seconds. Both were in the call, through the relay.

- All 804 pieces are on R2 with exactly the bytes the browsers recorded (SHA-256), and no track has a gap.
- The network cut lost nothing. The killed tab cost the 6.7 seconds until the guest was back.
- All six finished files are 660.2 seconds long, within 0.02 seconds of each other.
- The PC was turned off about three and a half minutes after Stop. The server finished on its own, 20 minutes
  after it started. So the test's own list of pieces was lost, and the check above uses the
  fingerprints the browsers had sent with each piece. The test's look at `/admin/health` didn't run.

**A real recording:** 64 seconds, the host in Firefox with a real camera at 1080p, the guest on an iPhone in
Safari at 4K, held upright. All five finished files are there and 63.8 seconds long. They took 88 seconds to make.

**The backup:** run on Railway with that recording in it: 804 pieces copied and checked in 29 seconds.
Restored here into an empty database and bucket, the database from R2 and the pieces from Railway, in
25 seconds: every piece there. Tapry then rebuilt all six finished files from that copy alone, byte
for byte the same as the live ones.

**A redeploy** of `web` and `worker` (Next.js 15.5.31) kept the account and the recording.

**Email:** a password reset sent from the live studio arrived.

**Storage:** all 10 `test:s3` tests pass against R2, with uploads allowed only from the studio's address.

**The call:** Chrome with Chrome and Firefox with Chrome through Railway, about 30 ms round trip, no
packets lost in 40 seconds. The relay refused every forged login, and every address but its own.

**On this PC:** the same recording test for 36, 40 and 70 seconds, every piece identical. Restarting Postgres
crashes the worker, which is why its restart policy is "Always".

**Not tested:** a long recording with real cameras, 4K on a computer, Android phones, Safari on a Mac,
and anything over 11 minutes.

Unit tests: shared, recorder and web pass. On this PC, the recorder's tests need Node 22 (four hang on
Node 24), and the media tests need the image's ffmpeg 5.1 (they hang on ffmpeg 8). In the image one
fails: background blur, a beta effect that is off by default.

## Still to do

- `tools/pull/`: fetch finished recordings to the PC, then offer the same as an MCP server.
- Quality: 128 kbit/s sound today, 192 is a one-line change. Check the studio's settings for 1080p, 4K and WAV.
- Upright phone video at its full size (see "Before", above): a small change in the worker.
- A spending alert in Railway.

## Fixes worth offering upstream

| Fix | State |
|---|---|
| Next.js 15.5.28 has 11 published security holes, five of them high | fixed here, one lock file change |
| `test:s3` against any provider, with large files, signed links and CORS | done on this branch |
| Visitors share one login limit behind Railway | done on this branch, confirmed on Railway |
| Railway support: `deploy/railway`, `LIVEKIT_RELAY_ONLY` | works here, to be tried on an empty project first, with `studio.example.com` as the address |
| Upright phone video comes out at a third of its size | seen on a real iPhone recording, not fixed yet |
| A dropped database connection crashes the worker | reproduced, one-line fix |
| A recording shows "ready" without saying that pieces are missing | found in the code |
| ffmpeg 8 hangs on the padding filters the worker uses | reproduced; looks like upstream's issue 12 (ffmpeg 9.1), so a comment there, not a new one |
| Recorder tests hang on Node 24 | reproduced, a test leaves its lock held |
