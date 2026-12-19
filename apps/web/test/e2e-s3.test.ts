// Runs only against a real S3-compatible server: `pnpm --filter @tapry/web test:s3` starts a
// throwaway SeaweedFS, or uses your own storage when S3_E2E_ENDPOINT is set (docs/self-hosting.md).
// Proves the parts a fake can't: presigned URLs work from a plain fetch, and storage
// itself refuses uploads whose size or content differ from what was signed, and deletes
// really remove objects.
import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GetObjectCommand, ListObjectsV2Command, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { createHttpTransport, MemoryChunkStore, UploadQueue, type ChunkMeta } from "@tapry/recorder";
import { chunkStorageKey } from "@tapry/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { S3Storage } from "../src/server/storage";
import { setup, sha256 } from "./harness";

const endpoint = process.env.S3_E2E_ENDPOINT;
const MIME = "video/webm;codecs=vp9,opus";

describe.skipIf(!endpoint)("upload API against real S3 storage", () => {
  // A bucket that is already there, for keys that may not create one. Only the test's own objects are touched.
  const bucket = process.env.S3_E2E_BUCKET || `tapry-e2e-${randomBytes(4).toString("hex")}`;
  const run = `e2e-${randomBytes(4).toString("hex")}`;
  const config = {
    endpoint,
    region: process.env.S3_E2E_REGION || "us-east-1",
    bucket,
    accessKeyId: process.env.S3_E2E_ACCESS_KEY_ID!,
    secretAccessKey: process.env.S3_E2E_SECRET_ACCESS_KEY!,
    forcePathStyle: process.env.S3_E2E_FORCE_PATH_STYLE !== "false",
  };
  const storage = new S3Storage(config);
  const s3 = new S3Client({ ...config, credentials: config });
  let t: Awaited<ReturnType<typeof setup>>;
  let trackId: string;

  beforeAll(async () => {
    await storage.ensureBucket();
    await storage.ensureBucket(); // second call must be a no-op
    t = await setup(storage);
  });

  afterAll(async () => {
    await storage.deletePrefix(`${run}/`);
    if (t) await storage.deletePrefix(`recordings/${t.sessionId}/`);
  });

  const newTrack = async () => {
    const res = await t.call(`/sessions/${t.sessionId}/tracks`, {
      recordingId: t.recordingId,
      kind: "video",
      mimeType: MIME,
      startedAt: t.now(),
    });
    expect(res.status).toBe(201);
    return res.body.trackId as string;
  };

  const signedUrl = async (seq: number, data: Buffer) => {
    const res = await t.call(`/sessions/${t.sessionId}/tracks/${trackId}/chunks/${seq}/upload-url`, {
      bytes: data.length,
      sha256: sha256(data),
      mimeType: MIME,
    });
    expect(res.status).toBe(200);
    return res.body as { url: string; headers: Record<string, string> };
  };

  const commit = (seq: number, data: Buffer) =>
    t.call(`/sessions/${t.sessionId}/tracks/${trackId}/chunks/${seq}/commit`, {
      bytes: data.length,
      sha256: sha256(data),
      startTs: 0,
      endTs: 1,
    });

  const readObject = async (key: string) => {
    const res = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
    return Buffer.from(await res.Body!.transformToByteArray());
  };

  it("uploads a recording through the real recorder queue, byte for byte", async () => {
    trackId = await newTrack();
    const store = new MemoryChunkStore();
    const queue = new UploadQueue({
      store,
      transport: createHttpTransport({
        baseUrl: "https://app.test/api",
        fetch: t.fetchFor(globalThis.fetch),
        headers: () => ({ authorization: `Bearer ${t.guest.token}` }),
      }),
    });
    const track = { sessionId: t.sessionId, trackId, kind: "video" as const, mimeType: MIME, startedAt: 0 };
    await store.putTrack(track);

    const originals = [randomBytes(3 * 1024 * 1024), randomBytes(1024 * 1024), randomBytes(17)];
    for (const [seq, data] of originals.entries()) {
      const buf = data.buffer.slice(data.byteOffset, data.byteOffset + data.length) as ArrayBuffer;
      const meta: ChunkMeta = { sessionId: t.sessionId, trackId, seq, startTs: seq * 4000, endTs: (seq + 1) * 4000, bytes: data.length };
      await store.putChunk(meta, buf);
      queue.enqueue(meta);
    }
    queue.finishTrack({ ...track, stoppedAt: 12_000, lastSeq: 2 });
    await queue.drain();
    queue.close();

    expect(queue.progress().lastError).toBeNull();
    for (const [seq, data] of originals.entries()) {
      expect((await readObject(chunkStorageKey(t.sessionId, trackId, seq))).equals(data)).toBe(true);
    }
    const [row] = await t.db.query<any>("SELECT status, last_seq, missing_seqs FROM tracks WHERE id = $1", [trackId]);
    expect(row).toEqual({ status: "complete", last_seq: 2, missing_seqs: [] });
  });

  describe("storage enforces what was signed", () => {
    beforeAll(async () => {
      trackId = await newTrack();
    });

    it("rejects a PUT with different content of the same size", async () => {
      const declared = randomBytes(4096);
      const tampered = randomBytes(4096);
      const { url, headers } = await signedUrl(0, declared);
      const put = await fetch(url, { method: "PUT", headers, body: tampered });
      const committed = await commit(0, declared);
      console.info(`[e2e] tampered PUT → ${put.status}; commit → ${committed.status} ${committed.body.error ?? ""}`);
      // Whichever layer catches it, wrong bytes must never be committed.
      expect(put.ok && committed.status === 200).toBe(false);
      expect(put.status).toBeGreaterThanOrEqual(400);
    });

    it("rejects a PUT with a different size", async () => {
      const declared = randomBytes(4096);
      const { url, headers } = await signedUrl(1, declared);
      const put = await fetch(url, { method: "PUT", headers, body: Buffer.concat([declared, Buffer.from("x")]) });
      const committed = await commit(1, declared);
      console.info(`[e2e] oversized PUT → ${put.status}; commit → ${committed.status} ${committed.body.error ?? ""}`);
      expect(put.ok && committed.status === 200).toBe(false);
      expect(put.status).toBeGreaterThanOrEqual(400);
    });

    it("rejects a PUT that drops the signed checksum header", async () => {
      const data = randomBytes(1024);
      const { url } = await signedUrl(2, data);
      const put = await fetch(url, { method: "PUT", headers: { "content-type": MIME }, body: data });
      console.info(`[e2e] PUT without checksum header → ${put.status}`);
      expect(put.status).toBeGreaterThanOrEqual(400);
    });

    it("rejects a PUT to a URL whose signature was altered", async () => {
      const data = randomBytes(1024);
      const { url, headers } = await signedUrl(3, data);
      const forged = url.replace(/00000003\.chunk/, "00000099.chunk");
      const put = await fetch(forged, { method: "PUT", headers, body: data });
      expect(put.status).toBe(403);
    });

    it("accepts the honest upload after the rejected attempts", async () => {
      const data = randomBytes(4096);
      const { url, headers } = await signedUrl(0, data);
      const put = await fetch(url, { method: "PUT", headers, body: data });
      expect(put.status).toBe(200);
      // Storage that doesn't give the checksum back is checked by size alone at commit, so there
      // the refused PUTs above are all that keeps wrong bytes out.
      const stored = await storage.head(chunkStorageKey(t.sessionId, trackId, 0));
      console.info(`[e2e] checksum on HEAD → ${stored?.sha256 ? "returned" : "not returned (commit checks the size only)"}`);
      if (stored?.sha256) expect(stored.sha256).toBe(sha256(data));
      expect((await commit(0, data)).status).toBe(200);
      expect((await readObject(chunkStorageKey(t.sessionId, trackId, 0))).equals(data)).toBe(true);
    });
  });

  describe("finished files", () => {
    it("takes a large file in parts, and a signed link gives it back, whole or from the middle", async () => {
      const dir = await mkdtemp(join(tmpdir(), "tapry-e2e-s3-"));
      try {
        const data = randomBytes(40 * 1024 * 1024); // three parts (storage.ts sends 16 MiB each)
        const path = join(dir, "large.mp4");
        await writeFile(path, data);
        const key = `${run}/large.mp4`;
        expect(await storage.uploadFrom(key, path, "video/mp4")).toBe(data.length);
        expect((await storage.head(key))?.bytes).toBe(data.length);

        const url = await storage.presignGet(key, { fileName: "Zoë - video.mp4", contentType: "video/mp4" });
        const whole = await fetch(url);
        expect(whole.status).toBe(200);
        expect(whole.headers.get("content-disposition")).toContain("Zo%C3%AB");
        expect(sha256(Buffer.from(await whole.arrayBuffer()))).toBe(sha256(data));

        const from = 20 * 1024 * 1024;
        const rest = await fetch(url, { headers: { range: `bytes=${from}-` } });
        expect(rest.status).toBe(206);
        expect(sha256(Buffer.from(await rest.arrayBuffer()))).toBe(sha256(data.subarray(from)));
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }, 300_000);

    // The server's own checks pass without this, and then every guest's upload fails.
    it.skipIf(!process.env.S3_E2E_ORIGIN)("lets the studio's pages upload and download (CORS)", async () => {
      const origin = process.env.S3_E2E_ORIGIN!;
      const { url } = await storage.presignPut(`${run}/cors`, { bytes: 1, sha256: sha256(Buffer.from("x")), contentType: MIME });
      for (const [method, headers] of [["PUT", "content-type,x-amz-checksum-sha256"], ["GET", ""]] as const) {
        const res = await fetch(url, {
          method: "OPTIONS",
          headers: { origin, "access-control-request-method": method, ...(headers && { "access-control-request-headers": headers }) },
        });
        expect(res.status, method).toBeLessThan(300);
        expect([origin, "*"], method).toContain(res.headers.get("access-control-allow-origin"));
      }
    });
  });

  describe("deleting", () => {
    const put = (Key: string) => s3.send(new PutObjectCommand({ Bucket: bucket, Key, Body: "x" }));
    const list = async (Prefix: string) =>
      ((await s3.send(new ListObjectsV2Command({ Bucket: bucket, Prefix }))).Contents ?? []).map((o) => o.Key);

    it("deletes by prefix, past one listing page and one DeleteObjects batch, and nothing outside it", async () => {
      const keys = Array.from({ length: 1005 }, (_, i) => `${run}/purge/rec/${String(i).padStart(5, "0")}.chunk`);
      for (let i = 0; i < keys.length; i += 50) await Promise.all(keys.slice(i, i + 50).map(put));
      await put(`${run}/purge/recording-other/keep.chunk`); // shares the text "purge/rec" but not the folder

      expect(await storage.deletePrefix(`${run}/purge/rec/`)).toBe(1005);
      expect(await list(`${run}/purge/`)).toEqual([`${run}/purge/recording-other/keep.chunk`]);
      expect(await storage.deletePrefix(`${run}/purge/rec/`)).toBe(0);
    }, 120_000); // over a thousand uploads: slow to storage that isn't on this machine

    it("deletes listed keys, ignoring ones already gone", async () => {
      await put(`${run}/delete/a`);
      await storage.delete([`${run}/delete/a`, `${run}/delete/never-existed`]);
      expect(await list(`${run}/delete/`)).toEqual([]);
    });
  });
});
