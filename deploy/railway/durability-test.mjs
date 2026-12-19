// Two people, separate browser contexts, 1080p cameras, host shares a screen.
// Mid-recording the guest's tab is killed and reopened, then the guest's network is cut.
// Every chunk each MediaRecorder emits is hashed in the page and kept here. With the bucket's settings
// (S3_ENDPOINT, S3_BUCKET, S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY, and if needed S3_REGION and
// S3_FORCE_PATH_STYLE), every one of them is then read back from the bucket and compared.
//
//   BASE_URL=https://studio.example.com SECONDS=660 CUT=60 OUT=/tmp/run \
//     node --env-file=deploy/railway/.env deploy/railway/durability-test.mjs
//
// The .env file is your own (git ignores it); without it, leave --env-file out. The script asks for the
// host's email and password (or takes HOST_EMAIL and HOST_PASSWORD) and keeps neither. It needs
// `pnpm install`, Playwright's Chromium (docs/dev-setup.md) and ffprobe. It makes a studio and one
// recording, and leaves both. OUT/result.json holds the ledger: every chunk's SHA-256 and size.
// Exits 0 only on PASS.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";

const require = createRequire(new URL("../../apps/web/package.json", import.meta.url));
const { chromium, expect } = require("@playwright/test");

const { BASE_URL = "http://localhost", OUT = "." } = process.env;
async function ask(question, hidden) {
  let quiet = false;
  const output = new Writable({ write: (text, _enc, done) => (quiet || process.stdout.write(text), done()) });
  const rl = createInterface({ input: process.stdin, output, terminal: process.stdin.isTTY });
  const answer = rl.question(question);
  quiet = hidden;
  const value = await answer;
  rl.close();
  if (hidden) console.log();
  return value;
}
const HOST_EMAIL = process.env.HOST_EMAIL || (await ask(`Host's email on ${BASE_URL}: `));
const HOST_PASSWORD = process.env.HOST_PASSWORD || (await ask("Password (not shown): ", true));
const SECONDS = Number(process.env.SECONDS ?? 70);
const CUT = Number(process.env.CUT ?? 15);
mkdirSync(OUT, { recursive: true });
const t0 = Date.now();
const log = (...a) => console.log(`[${((Date.now() - t0) / 1000).toFixed(0).padStart(4)}s]`, ...a);

const ledger = [];
const problems = [];

const { S3_ENDPOINT, S3_REGION = "auto", S3_BUCKET, S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY, S3_FORCE_PATH_STYLE } = process.env;
const { S3Client, ListObjectsV2Command, GetObjectCommand } = require("@aws-sdk/client-s3");
const s3 = S3_BUCKET && new S3Client({ endpoint: S3_ENDPOINT, region: S3_REGION, forcePathStyle: S3_FORCE_PATH_STYLE === "true", credentials: { accessKeyId: S3_ACCESS_KEY_ID, secretAccessKey: S3_SECRET_ACCESS_KEY } });
// A wrong key or name should stop the run here, not after the recording.
if (s3) await s3.send(new ListObjectsV2Command({ Bucket: S3_BUCKET, MaxKeys: 1 }));

/** Every chunk the browsers made, against the bytes in the bucket. Null without the bucket's settings. */
async function compareWithBucket(sessionId) {
  if (!s3) return null;
  const keys = [];
  for (let token; ; ) {
    const page = await s3.send(new ListObjectsV2Command({ Bucket: S3_BUCKET, Prefix: `recordings/${sessionId}/`, ContinuationToken: token }));
    keys.push(...(page.Contents ?? []).map((o) => o.Key));
    if (!(token = page.NextContinuationToken)) break;
  }
  const stored = new Map();
  const queue = [...keys];
  await Promise.all(Array.from({ length: 8 }, async () => {
    for (let key; (key = queue.pop()); ) {
      const body = await (await s3.send(new GetObjectCommand({ Bucket: S3_BUCKET, Key: key }))).Body.transformToByteArray();
      const sha = createHash("sha256").update(body).digest("hex");
      stored.set(sha, [...(stored.get(sha) ?? []), key]);
    }
  }));
  // Each piece made takes one stored piece with the same bytes; what is left on either side is wrong.
  const missing = ledger.filter((c) => !stored.get(c.sha256)?.pop());
  return { made: ledger.length, stored: keys.length, missing, unknown: [...stored.values()].flat() };
}

const browser = await chromium.launch({
  channel: "chromium",
  args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", "--mute-audio"],
});

async function person(name) {
  const context = await browser.newContext({ baseURL: BASE_URL, permissions: ["camera", "microphone"], viewport: { width: 1280, height: 800 } });
  await context.exposeBinding("__ledger", (_src, row) => void ledger.push({ name, ...row }));
  await context.addInitScript(() => {
    const MR = window.MediaRecorder;
    if (!MR) return;
    window.MediaRecorder = class extends MR {
      constructor(stream, options) {
        super(stream, options);
        const id = Math.random().toString(36).slice(2);
        let n = 0;
        this.addEventListener("dataavailable", async (e) => {
          if (!e.data?.size) return;
          const seq = n++;
          const digest = await crypto.subtle.digest("SHA-256", await e.data.arrayBuffer());
          const sha256 = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
          window.__ledger({ recorder: id, seq, bytes: e.data.size, sha256, mime: options?.mimeType, vbps: options?.videoBitsPerSecond, abps: options?.audioBitsPerSecond });
        });
      }
    };
  });
  const page = await context.newPage();
  page.on("pageerror", (e) => problems.push(`${name}: ${e.message}`));
  return { context, page };
}

try {
  const host = await person("host");
  await host.page.goto("/login");
  await host.page.getByLabel("Email").fill(HOST_EMAIL);
  await host.page.getByLabel("Password").fill(HOST_PASSWORD);
  await host.page.getByRole("button", { name: "Log in" }).click();
  await expect(host.page).toHaveURL(/\/studios/, { timeout: 20_000 });
  await host.page.goto("/studios/new");
  const name = `Durability ${new Date().toISOString().slice(0, 16)}`;
  await host.page.getByLabel("What's it called?").fill(name);
  await host.page.getByRole("button", { name: "Create studio" }).click();
  const invite = host.page.getByLabel("Guest invite link");
  await expect(invite).toHaveValue(/\/join\//, { timeout: 20_000 });
  const inviteUrl = await invite.inputValue();
  const studioId = /std_[\w-]+/.exec(host.page.url())[0];
  log("studio", studioId);

  await host.page.getByRole("button", { name: "Enter studio" }).click();
  await host.page.getByRole("button", { name: "Enter the studio" }).click({ timeout: 30_000 });
  await expect(host.page.getByText("Connected", { exact: true })).toBeVisible({ timeout: 20_000 });
  const sessionId = /ses_[\w-]+/.exec(host.page.url())[0];

  const guest = await person("guest");
  await guest.page.goto(inviteUrl);
  await guest.page.getByLabel("Your name").fill("Test Guest");
  await guest.page.getByRole("checkbox").check();
  await guest.page.getByRole("button", { name: "Continue" }).click();
  await guest.page.getByRole("button", { name: "Join the studio" }).click({ timeout: 30_000 });
  await expect(guest.page.getByText("Waiting for the host to start recording.")).toBeVisible({ timeout: 20_000 });
  const call = await host.page.getByTestId("call-status").textContent({ timeout: 20_000 }).catch(() => "(no call)");
  await expect(host.page.getByTestId("call-status")).toHaveText(/connected/i, { timeout: 20_000 }).catch(() => problems.push(`call not connected: ${call}`));
  log("both in the room; call:", await host.page.getByTestId("call-status").textContent().catch(() => "none"));

  await host.page.getByRole("button", { name: "Record", exact: true }).click();
  await expect(guest.page.getByText("You're being recorded.")).toBeVisible({ timeout: 15_000 });
  const recStart = Date.now();
  const until = (s) => host.page.waitForTimeout(Math.max(0, recStart + s * 1000 - Date.now()));
  log("recording");
  await until(SECONDS * 0.1);
  await host.page.getByRole("button", { name: "Share your screen" }).click();
  await expect(host.page.getByTestId("screen-tile")).toBeVisible({ timeout: 15_000 });
  log("host shares a screen");

  await until(SECONDS * 0.3);
  await guest.page.close({ runBeforeUnload: false });
  log("guest tab killed");
  await host.page.waitForTimeout(5_000);
  guest.page = await guest.context.newPage();
  await guest.page.goto(`/session/${sessionId}`);
  await guest.page.getByRole("button", { name: "Join the studio" }).click({ timeout: 30_000 });
  await expect(guest.page.getByText("You're being recorded.")).toBeVisible({ timeout: 20_000 });
  log("guest is back and recording");

  await until(SECONDS * 0.6);
  await guest.context.setOffline(true);
  log(`guest network cut for ${CUT} s`);
  await host.page.waitForTimeout(CUT * 1000);
  const during = await guest.page.getByTestId("local-upload").textContent();
  await guest.context.setOffline(false);
  log("guest network back; their page said:", during);

  await until(SECONDS);
  await host.page.screenshot({ path: join(OUT, "host-recording.png") });
  await host.page.getByRole("button", { name: "Stop recording" }).click();
  const recorded = (Date.now() - recStart) / 1000;
  await expect(host.page.getByTestId("participant-upload")).toHaveText([/✓ Uploaded/, /✓ Uploaded/], { timeout: 180_000 });
  log(`stopped after ${recorded.toFixed(1)} s; both fully uploaded`);

  const api = host.context.request;
  let rec;
  const deadline = Date.now() + Math.max(240, SECONDS * 3) * 1000;
  let last = "";
  for (;;) {
    const body = await (await api.get(`/api/studios/${studioId}/recordings`)).json();
    rec = body.recordings[0];
    const state = `processing=${JSON.stringify(rec.processing?.state ?? rec.processing)} transcript=${JSON.stringify(rec.transcript?.state ?? rec.transcript)}`;
    if (state !== last) log((last = state));
    if (/failed/.test(state) || (/processing="?ready/.test(state) && /transcript="?(ready|off)/.test(state)) || Date.now() > deadline) break;
    await host.page.waitForTimeout(1500);
  }
  writeFileSync(join(OUT, "recording.json"), JSON.stringify(rec, null, 2));

  const files = [];
  for (const o of rec.outputs) {
    const res = await api.get(`/api/studios/${studioId}/recordings/${rec.id}/outputs/${o.id}`);
    const data = await res.body();
    const path = join(OUT, o.fileName);
    writeFileSync(path, data);
    const row = { kind: o.kind, file: o.fileName, apiBytes: o.bytes, gotBytes: data.length };
    if (["audio", "video", "screen", "combined"].includes(o.kind)) {
      const p = JSON.parse(execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration,bit_rate:stream=codec_name,width,height,r_frame_rate,sample_rate,channels,bits_per_sample", "-of", "json", path]).toString());
      row.duration = Number(p.format.duration);
      row.streams = p.streams.map((s) => [s.codec_name, s.width && `${s.width}x${s.height}@${s.r_frame_rate}`, s.sample_rate && `${s.sample_rate}Hz/${s.channels}ch`].filter(Boolean).join(" ")).join(" + ");
    }
    files.push(row);
  }
  await host.page.goto("/admin/health");
  await host.page.waitForTimeout(4000);
  const health = await host.page.locator("[data-check]").evaluateAll((els) => els.map((e) => `${e.getAttribute("data-check")}:${e.getAttribute("data-tone")}`));
  await host.page.screenshot({ path: join(OUT, "health.png"), fullPage: true });

  const media = files.filter((f) => f.duration);
  const spread = media.length ? Math.max(...media.map((f) => f.duration)) - Math.min(...media.map((f) => f.duration)) : null;
  console.table(files);
  const save = (bucket) => writeFileSync(join(OUT, "result.json"), JSON.stringify({ studioId, sessionId, recordingId: rec.id, recorded, files, spread, health, problems, bucket, ledger }, null, 2));
  save("not compared yet"); // the ledger is the proof: keep it even if the bucket can't be read
  const bucket = await compareWithBucket(sessionId);
  save(bucket);

  const count = (kind) => files.filter((f) => f.kind === kind).length;
  if (last !== "" && !/processing="?ready/.test(last)) problems.push(`processing did not finish: ${last}`);
  if (count("audio") !== 2 || count("video") !== 2 || count("screen") !== 1 || count("combined") !== 1) problems.push(`expected 2 audio, 2 video, 1 screen and 1 combined file, got ${files.map((f) => f.kind).join(", ") || "none"}`);
  if (!ledger.length) problems.push("the browsers reported no pieces");
  log("health:", health.join(" "));
  log(`length spread ${spread?.toFixed(3) ?? "unknown, no files"} s; recorded ${recorded.toFixed(1)} s; browser emitted ${ledger.length} chunks, ${(ledger.reduce((a, r) => a + r.bytes, 0) / 1e6).toFixed(1)} MB`);
  if (problems.length) log("problems:", problems);
  if (bucket) {
    log(`bucket: ${bucket.stored} pieces stored, ${bucket.made - bucket.missing.length} of ${bucket.made} made by the browsers found with identical bytes`);
    for (const c of bucket.missing) log("  MISSING", c.name, `piece ${c.seq} of recorder ${c.recorder}, ${c.bytes} bytes`);
    for (const key of bucket.unknown) log("  not made by these browsers:", key);
  }
  // Email and transcripts may be switched off on purpose.
  const healthy = health.length > 0 && health.every((h) => h.endsWith(":ok") || h === "email:off" || h === "transcripts:off");
  const ok = !problems.length && healthy && (!bucket || (!bucket.missing.length && !bucket.unknown.length)) && spread !== null && spread < 0.1 && files.every((f) => f.apiBytes === f.gotBytes);
  process.exitCode = ok ? 0 : 1;
  log(ok ? bucket ? "PASS" : "PASS (the bucket was not compared: no bucket settings)" : "CHECK: something above isn't as expected");
} finally {
  await browser.close();
}
