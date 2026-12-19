// Tapry on Railway, as code: `npm ci`, then `npm run plan` shows what would change and
// `npm run apply` changes it. README.md has the steps, including the DNS records.
//
// Recordings live in your own S3 bucket (here Cloudflare R2); everything else runs in this Railway
// project. Railway takes no UDP from outside, so the call goes through a TURN relay over TCP
// (./livekit).
//
// No secrets in this file. Railway generates most of them on the first apply and keeps them; the
// bucket's keys (and Resend's) are set once by hand. preserve() means "keep what is set on Railway".
import { bucket, defineRailway, image, preserve, project, ref, service, volume } from "railway/iac";

/** The studio's address. Change it before the first interview, not after: recordings that are
 *  still uploading belong to the address they were made on. */
const DOMAIN = "studio.pliasas.com";
const CALL_DOMAIN = `livekit.${DOMAIN}`;

/** true only for the very first apply: Railway can't add a domain to a service, or a rule to a
 *  bucket, that doesn't exist yet. README.md, "Set up". */
const FIRST_APPLY = false;

/** Amsterdam, for the services, the database and the buckets. */
const REGION = "europe-west4-drams3a";
const BUCKET_REGION = "ams";

/** Who the studio's email is from, such as "Studio <studio@example.com>". Empty: no email. Needs a domain
 *  verified at Resend, and first its API key on `web` as SMTP_PASSWORD. README.md, "Email". */
const EMAIL_FROM = "Tapry Studio <studio@updates.pliasas.com>";

/** One copy of each service. `web` must stay at one: it keeps the live sessions in memory. */
const one = { [REGION]: 1 };
const secret = (length: number) => ({ generator: `\${{secret(${length}, "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789")}}` });

export default defineRailway(() => {
  const dbData = volume("postgres-data", { region: REGION, sizeMB: 50_000 });

  // Postgres 17, the version Tapry is tested with. A plain service rather than the postgres()
  // helper, which starts version 18 in another region first. No public address.
  const db = service("postgres", {
    source: image("ghcr.io/railwayapp-templates/postgres-ssl:17"),
    replicas: one,
    deploy: { restartPolicyType: "ALWAYS", drainingSeconds: 60 },
    volumeMounts: { "/var/lib/postgresql/data": { ...dbData, backupSchedules: ["DAILY", "MONTHLY", "WEEKLY"] } },
    env: {
      POSTGRES_USER: "tapry",
      POSTGRES_DB: "tapry",
      POSTGRES_PASSWORD: secret(40),
      PGDATA: "/var/lib/postgresql/data/pgdata",
      PGHOST: "${{RAILWAY_PRIVATE_DOMAIN}}",
      PGPORT: "5432",
      PGUSER: "${{POSTGRES_USER}}",
      PGPASSWORD: "${{POSTGRES_PASSWORD}}",
      PGDATABASE: "${{POSTGRES_DB}}",
      DATABASE_URL: "postgresql://${{POSTGRES_USER}}:${{POSTGRES_PASSWORD}}@${{RAILWAY_PRIVATE_DOMAIN}}:5432/${{POSTGRES_DB}}",
      SSL_CERT_DAYS: "820",
    },
  });

  // The nightly copy, at another provider than the recordings. Only the database dumps expire.
  const backups = bucket("backups", {
    region: BUCKET_REGION,
    ...(FIRST_APPLY ? {} : { expiryRules: [{ prefix: "db/", days: 90 }] }),
  });

  const livekit = service("livekit", {
    build: { builder: "DOCKERFILE", dockerfilePath: "Dockerfile" },
    healthcheck: "/",
    replicas: one,
    deploy: { restartPolicyType: "ALWAYS" },
    ...(FIRST_APPLY ? {} : { domains: [{ domain: CALL_DOMAIN, port: 7880 }] }),
    tcp: [3478],
    env: {
      PORT: "7880",
      LIVEKIT_API_KEY: secret(16),
      LIVEKIT_API_SECRET: secret(48),
      TURN_SECRET: secret(48),
    },
  });

  const email: Record<string, string> = EMAIL_FROM
    ? { SMTP_HOST: "smtp.resend.com", SMTP_PORT: "465", SMTP_USER: "resend", SMTP_FROM: EMAIL_FROM }
    : {};
  // What the web app and the worker share (the same list as x-app-env in deploy/compose).
  const app = {
    DATABASE_URL: db.env.DATABASE_URL,
    S3_REGION: "auto",
    S3_FORCE_PATH_STYLE: "true",
    APP_URL: `https://${DOMAIN}`,
    TAPRY_CLOUD: "false",
    ...email,
  };
  const build = { builder: "DOCKERFILE", dockerfilePath: "deploy/docker/web.Dockerfile" } as const;

  // No transcripts on the server; drop this to use the image's own model. Done here because an
  // empty WHISPER_MODEL variable would also reach the image's build, which needs the name.
  const noTranscripts = "env -u WHISPER_MODEL";

  const web = service("web", {
    build,
    start: `${noTranscripts} node apps/web/server.js`,
    healthcheck: "/api/health",
    healthcheckTimeout: 120,
    replicas: one,
    deploy: { restartPolicyType: "ALWAYS", overlapSeconds: 0 },
    ...(FIRST_APPLY ? {} : { domains: [{ domain: DOMAIN, port: 3000 }] }),
    env: {
      ...app,
      // The bucket and its keys: set on this service only, the others refer to it.
      S3_ENDPOINT: preserve(),
      S3_BUCKET: preserve(),
      S3_ACCESS_KEY_ID: preserve(),
      S3_SECRET_ACCESS_KEY: preserve(),
      SMTP_PASSWORD: preserve(),
      PORT: "3000",
      WORKER: "off",
      ALLOW_SIGNUP: "false",
      // The first account has to enter this, so nobody else can claim the studio.
      SETUP_TOKEN: secret(24),
      LIVEKIT_URL: `wss://${CALL_DOMAIN}`,
      LIVEKIT_API_KEY: livekit.env.LIVEKIT_API_KEY,
      LIVEKIT_API_SECRET: livekit.env.LIVEKIT_API_SECRET,
      LIVEKIT_RELAY_ONLY: "true",
      // Railway adds its own address last in X-Forwarded-For: without this all visitors share one login limit.
      CLIENT_ADDRESS_HEADER: "x-real-ip",
    },
  });

  const worker = service("worker", {
    build,
    start: `${noTranscripts} node worker.cjs`,
    replicas: one,
    // Draining: long enough to hand a running job back cleanly.
    deploy: { restartPolicyType: "ALWAYS", drainingSeconds: 30 },
    env: {
      ...app,
      S3_ENDPOINT: web.env.S3_ENDPOINT,
      S3_BUCKET: web.env.S3_BUCKET,
      S3_ACCESS_KEY_ID: web.env.S3_ACCESS_KEY_ID,
      S3_SECRET_ACCESS_KEY: web.env.S3_SECRET_ACCESS_KEY,
      ...(EMAIL_FROM ? { SMTP_PASSWORD: web.env.SMTP_PASSWORD } : ({} as Record<string, never>)),
      XDG_CACHE_HOME: "/tmp/.cache",
    },
  });

  // Every night at 02:30 UTC: a database dump, then the original recordings.
  // The dump goes to the recordings bucket too, so one copy is outside Railway.
  const backup = service("backup", {
    build: { builder: "DOCKERFILE", dockerfilePath: "Dockerfile" },
    replicas: one,
    deploy: { cronSchedule: "30 2 * * *", restartPolicyType: "NEVER" },
    env: {
      DATABASE_URL: db.env.DATABASE_URL,
      SOURCE_ENDPOINT: web.env.S3_ENDPOINT,
      SOURCE_REGION: "auto",
      SOURCE_BUCKET: web.env.S3_BUCKET,
      SOURCE_ACCESS_KEY_ID: web.env.S3_ACCESS_KEY_ID,
      SOURCE_SECRET_ACCESS_KEY: web.env.S3_SECRET_ACCESS_KEY,
      BACKUP_ENDPOINT: ref(backups, "ENDPOINT"),
      BACKUP_REGION: ref(backups, "REGION"),
      BACKUP_BUCKET: ref(backups, "BUCKET"),
      BACKUP_ACCESS_KEY_ID: ref(backups, "ACCESS_KEY_ID"),
      BACKUP_SECRET_ACCESS_KEY: ref(backups, "SECRET_ACCESS_KEY"),
      DUMP_TO_SOURCE: "true",
    },
  });

  return project("tapry", {
    resources: [dbData, db, backups, livekit, web, worker, backup],
    // This file owns every variable of its services: one set by hand that isn't listed here would be
    // deleted by the next apply. These optional ones are left as they are on Railway.
    variables: { ignore: ["STORAGE_*", "RAW_RETENTION_DAYS", "GUEST_PROMO_URL", "INCLUDE_FINISHED_FILES"] },
  });
});
