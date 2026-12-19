# Tapry on Railway

One Railway project, described in `railway.ts`:

| Service | What it does |
|---|---|
| `web` | the studio (one copy only: live sessions are in its memory) |
| `worker` | turns recordings into finished files |
| `postgres` | the database, version 17, with daily, weekly and monthly volume backups |
| `livekit` | the live call, with its own TURN relay (Railway takes no UDP from outside) |
| `backup` | every night: a database dump and a copy of the original recordings |
| `backups` (bucket) | where that copy goes |

Recordings go to an S3 bucket of your own, here Cloudflare R2. Browsers upload to it directly.

## Set up

You need the [Railway CLI](https://docs.railway.com/cli), a Pro workspace, and a bucket with a key
that can read and write objects.

1. From the repository's root, create a new, empty project: `railway init`. `railway.ts` describes the
   whole project, so in one that already holds something else it plans to delete those services.
   Set `DOMAIN` in `railway.ts`, and `FIRST_APPLY` to `true`. Then, in this folder: `npm ci`,
   `npm run plan`, read the plan, `npm run apply`.
2. Give `web` the bucket: set `S3_ENDPOINT`, `S3_BUCKET`, `S3_ACCESS_KEY_ID` and
   `S3_SECRET_ACCESS_KEY` on it (Railway's dashboard, Variables). The other services refer to these.
3. Let the studio's page upload to the bucket. Its CORS rule needs your exact address, the methods
   `GET`, `HEAD` and `PUT`, and the headers `content-type` and `x-amz-checksum-sha256`.
   Keep the bucket private: no public domain, no expiry rule, no bucket lock.
4. Add the two addresses, and the DNS records each command prints (at Cloudflare: "DNS only"):
   `railway domain studio.example.com --service web --port 3000` and
   `railway domain livekit.studio.example.com --service livekit --port 7880`.
5. Set `FIRST_APPLY` back to `false` and run `npm run apply` again.
6. Deploy (below), open the studio, and create the first account with `SETUP_TOKEN` from `web`'s
   variables.

## Deploy a version

Nothing deploys by itself, so a push can never restart the studio during an interview. From the
repository's root, when no interview is planned:

```bash
railway up --service web --detach && railway up --service worker --detach
```

```bash
railway up deploy/railway/livekit --path-as-root --service livekit --detach
```

```bash
railway up deploy/railway/backup --path-as-root --service backup --detach
```

Deploy `web` and `worker` from the same commit. A change to `railway.ts` needs only `npm run apply`.
A variable you add by hand must also be named in `railway.ts`, or the next apply plans to delete it
(own storage and retention settings already are, under `ignore`).

## Email

Optional: password resets, and guests can ask for a link to their own recording. With
[Resend](https://resend.com), after verifying your domain there:

1. Make an API key that may only send, and set it on `web` as `SMTP_PASSWORD` (Railway's dashboard,
   Variables). `worker` takes it from there.
2. Set `EMAIL_FROM` in `railway.ts` to an address on that domain, and run `npm run apply`. `web` and
   `worker` restart.

`/admin/health` then shows whether the mail server accepts the key. Railway lets SMTP out only on the
Pro plan.

## Check it

`/admin/health` shows the state of every part. `durability-test.mjs` records with two browsers, kills
one tab, cuts its network, and compares every piece: its first lines say how to run it. The storage
test in `docs/self-hosting.md` checks a new bucket.

## Limits

- The call uses TCP on a high port that Railway picks. An office network that allows only web
  traffic blocks it. The recording still works, but people can't hear each other.
- Railway ends any download through `web` after 15 minutes. Fetch long recordings file by file.
- A container has about 100 GB of scratch space: enough for two hours at 1080p, or one at 4K.
