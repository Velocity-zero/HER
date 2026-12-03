/**
 * Direct Node.js Microsoft Edge Neural TTS client with v2 Sec-MS-GEC DRM
 * (<16-hex CS64>-<64-hex SHA256>) and automatic 403 clock-skew recovery.
 *
 * Replaces `edge-tts-universal` (which used outdated v1 Sec-MS-GEC and hung
 * indefinitely when WebSocket handshake failed).
 */

import crypto from "node:crypto";
import { WebSocket } from "ws";

const TRUSTED_CLIENT_TOKEN = "6A5AA1D4EAFF4E9FB37E23D68491D6F4";
const CHROMIUM_FULL_VERSION = "143.0.3650.75";
const SEC_MS_GEC_VERSION = `2-${CHROMIUM_FULL_VERSION}`;
const WSS_URL =
  `wss://speech.platform.bing.com/consumer/speech/synthesize/readaloud/edge/v1?TrustedClientToken=${TRUSTED_CLIENT_TOKEN}`;

const WIN_EPOCH = 11644473600;

const SHA256_INITIAL = [
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
  0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
];

const SHA256_STATE = [
  0xfd9fbea2, 0x91243ce7, 0xbe499094, 0xcd2e1e0a,
  0x6c006f49, 0x04bd35ab, 0xfeb0a7e4, 0x03effbd2,
];

const SHA256_SCHEDULE = [
  0xeb24bf9e, 0x1558691f, 0xa0c09ee2, 0x0cfa32ba,
  0xa622ee8c, 0xd1dd9491, 0xc0dd25a0, 0xf9e70ab6,
  0xf0c31573, 0x7058ce4e, 0x7188e606, 0x00e5ab33,
  0xd258b060, 0x72766564,
];

const SHA256_ROUND_CONSTANTS = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

const SHA256_ADJUSTMENT = 0xc9dc06a7;
const SHA256_BLOCK_CONSTANTS = [
  ...SHA256_ROUND_CONSTANTS.slice(0, 14),
  SHA256_ADJUSTMENT,
  ...SHA256_ROUND_CONSTANTS.slice(15),
];
const SHA256_SIGMA0_ADJUSTMENT = 0x059c0b80;
const SHA256_SIGMA1_ADJUSTMENT = 0x000b92c0;

const CS64_COEFFICIENTS: readonly [number, number][] = [
  [0xe82e91b1, 0xb32700d0], [0x44de24c6, 0x88dff51d], [0x3beb65bc, 0x29514038],
  [0xc89c5933, 0xb328cbdf], [0x8d1ec211, 0xd405b4d5], [0x314ef5d5, 0x26e55f3c],
  [0xe92491b1, 0x607801c6], [0xf0a5b9d5, 0x82b2c1fb], [0x06064cf3, 0xfa51a3da],
  [0xda79fa60, 0x207cc464], [0xbed20560, 0x3c3c74f3], [0x89f9c9f8, 0xd2d14b61],
  [0x35fa38c6, 0xbb04a2c1], [0xcb49e3c6, 0xc5626167],
];

const CS64_FACTOR = 0x82893933;
const CS64_ADJUSTMENT0 = 0xf2f90b1a;
const CS64_ADJUSTMENT1 = 0x0b1a0000;

function u32(v: number): number {
  return v >>> 0;
}

function rotr32(v: number, n: number): number {
  return u32((v >>> n) | (v << (32 - n)));
}

function rol16(v: number): number {
  return u32((v << 16) | (v >>> 16));
}

function mul32(a: number, b: number): number {
  return u32(Math.imul(a, b));
}

function sigma0(v: number): number {
  return u32(rotr32(v, 7) ^ rotr32(v, 18) ^ (v >>> 3));
}

function sigma1(v: number): number {
  return u32(rotr32(v, 17) ^ rotr32(v, 19) ^ (v >>> 10));
}

function expandSha256Schedule(words: number[], firstWord = 16): void {
  for (let i = firstWord; i < 64; i++) {
    const s1 = sigma1(words[i - 2]);
    const s0 = sigma0(words[i - 15]);
    words.push(u32(s1 + words[i - 7] + s0 + words[i - 16]));
  }
}

function sha256Rounds(state: number[], words: number[], firstRound = 0): number[] {
  let [a, b, c, d, e, f, g, h] = state;
  const constants = firstRound === 14 ? SHA256_BLOCK_CONSTANTS : SHA256_ROUND_CONSTANTS;
  for (let i = firstRound; i < 64; i++) {
    const S1 = u32(rotr32(e, 6) ^ rotr32(e, 11) ^ rotr32(e, 25));
    const ch = u32((e & f) ^ (~e & g));
    const t1 = u32(h + S1 + ch + constants[i] + words[i]);
    const S0 = u32(rotr32(a, 2) ^ rotr32(a, 13) ^ rotr32(a, 22));
    const maj = u32((a & b) ^ (a & c) ^ (b & c));
    const t2 = u32(S0 + maj);
    h = g;
    g = f;
    f = e;
    e = u32(d + t1);
    d = c;
    c = b;
    b = a;
    a = u32(t1 + t2);
  }
  return [a, b, c, d, e, f, g, h];
}

function sha256Init(data7: Buffer): number[] {
  const words = new Array<number>(14).fill(0);
  words.push(((data7[0] << 16) | (data7[1] << 8) | data7[2]) >>> 0);
  words.push(data7.readUInt32BE(3));

  for (let i = 16; i < 30; i++) {
    let val = SHA256_SCHEDULE[i - 16];
    if (i - 2 >= 14) {
      val = u32(val + (i === 16 ? u32(sigma1(words[i - 2]) ^ SHA256_SIGMA1_ADJUSTMENT) : sigma1(words[i - 2])));
    }
    if (i - 7 >= 14) {
      val = u32(val + words[i - 7]);
    }
    if (i - 15 >= 14) {
      val = u32(val + (i === 29 ? u32(sigma0(words[i - 15]) ^ SHA256_SIGMA0_ADJUSTMENT) : sigma0(words[i - 15])));
    }
    words.push(val);
  }

  words.push(
    u32(
      sigma1(words[28]) +
        words[23] +
        sigma0(words[15]) +
        words[14] +
        SHA256_ADJUSTMENT -
        SHA256_ROUND_CONSTANTS[14]
    )
  );
  expandSha256Schedule(words, 31);
  const working = sha256Rounds(SHA256_STATE, words, 14);
  return SHA256_INITIAL.map((x, idx) => u32(x + working[idx]));
}

function sha256Digest(data: Buffer): Buffer {
  const totalLen = 57 + data.length;
  const tail = data.subarray(7);
  const padZeros = (55 - (totalLen % 64) + 64) % 64;
  const padded = Buffer.alloc(tail.length + 1 + padZeros + 8);
  tail.copy(padded, 0);
  padded[tail.length] = 0x80;
  padded.writeBigUInt64BE(BigInt(totalLen) * BigInt(8), tail.length + 1 + padZeros);

  let state = sha256Init(data.subarray(0, 7));
  for (let offset = 0; offset < padded.length; offset += 64) {
    const words: number[] = [];
    for (let i = 0; i < 16; i++) words.push(padded.readUInt32BE(offset + i * 4));
    expandSha256Schedule(words, 16);
    const working = sha256Rounds(state, words, 0);
    state = state.map((x, idx) => u32(x + working[idx]));
  }
  const out = Buffer.alloc(32);
  for (let i = 0; i < 8; i++) out.writeUInt32BE(state[i], i * 4);
  return out;
}

function wordsLe4Even(data: Buffer): number[] {
  const pad = (4 - (data.length % 4)) % 4;
  const padded = pad > 0 ? Buffer.concat([data, Buffer.alloc(pad)]) : data;
  const words: number[] = [];
  for (let i = 0; i < padded.length; i += 4) {
    words.push(padded.readUInt32LE(i));
  }
  if (words.length % 2 === 1) words.push(0);
  return words;
}

function cs64Digest(data: Buffer, digest: Buffer): [number, number] {
  const keyA = u32(digest.readUInt32LE(0) | 1);
  const keyB = u32(digest.readUInt32LE(4) | 1);
  const factors: [number, number] = [mul32(keyA, CS64_FACTOR), mul32(keyB, CS64_FACTOR)];

  const terms: number[] = CS64_COEFFICIENTS.map(([coeff], idx) => mul32(coeff, factors[idx % 2]));
  const offsets: number[] = CS64_COEFFICIENTS.map(([, off]) => off);

  const prefixed = Buffer.concat([Buffer.from([0]), data]);
  const words = wordsLe4Even(prefixed);
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    let term = mul32(w, i % 2 === 0 ? keyA : keyB);
    let offset = mul32(rol16(w), i % 2 === 0 ? 0xef0569fb : 0xc31713db);
    if (i === 0) {
      term = u32(term + mul32(CS64_ADJUSTMENT0, factors[0]));
      offset = u32(offset + CS64_ADJUSTMENT1);
    }
    terms.push(term);
    offsets.push(offset);
  }

  let swapAcc = 0;
  let swapLast = 0;
  let state = 0;
  let acc = 0;

  for (let i = 0; i < terms.length; i += 2) {
    const x = terms[i];
    const y = terms[i + 1];

    let t = rol16(u32(offsets[i] + x));
    let q = mul32(t, 0x76f50f34);
    swapAcc = u32(swapAcc + u32(mul32(rol16(q), 0xc3efea97) + q));

    t = rol16(u32(offsets[i + 1] + y));
    q = mul32(t, 0x1881ce3c);
    swapLast = u32(mul32(rol16(q), 0x35bd1ec9) + q);
    swapAcc = u32(swapAcc + swapLast);

    state = u32(mul32(state, keyA) + x);
    state = mul32(rol16(state), 0xcf98b111);
    state = mul32(rol16(state), 0x87085b9f);
    state = mul32(rol16(state), 0x12ceb96d);
    state = mul32(rol16(state), 0x257e1d83);
    acc = u32(acc + state);

    t = u32(mul32(state, keyB) + y);
    t = mul32(rol16(t), 0xa27416f5);
    t = mul32(rol16(t), 0xd38396ff);
    state = mul32(rol16(mul32(rol16(t), 0x7c932b89)), 0xbfa49f69);
    acc = u32(acc + state);
  }

  return [u32(swapLast ^ state), u32(swapAcc ^ acc)];
}

let clockSkewSeconds = 0;

/**
 * Generate Microsoft Edge TTS v2 Sec-MS-GEC token (`<16-hex>-<64-hex>`).
 * Matches `edge_tts.drm.generate_sec_ms_gec_v2` byte-for-byte.
 */
export function generateSecMsGecV2(unixTimestamp?: number): string {
  let ticks = (unixTimestamp ?? Date.now() / 1000 + clockSkewSeconds) + WIN_EPOCH;
  ticks -= ticks % 300;
  ticks *= 1e7;
  const ticksStr = ticks.toFixed(0);
  const data = Buffer.from(`${ticksStr}${TRUSTED_CLIENT_TOKEN}`, "ascii");
  const digest = sha256Digest(data);
  const [cs0, cs1] = cs64Digest(data, digest);
  const csBuf = Buffer.alloc(8);
  csBuf.writeUInt32LE(cs0, 0);
  csBuf.writeUInt32LE(cs1, 4);
  return `${csBuf.toString("hex").toUpperCase()}-${digest.toString("hex").toUpperCase()}`;
}

function escapeXml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function buildSsml(text: string, voice: string, rate: string, pitch: string, volume: string): string {
  return (
    `<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='en-US'>` +
    `<voice name='${voice}'>` +
    `<prosody pitch='${pitch}' rate='${rate}' volume='${volume}'>` +
    `${escapeXml(text)}` +
    `</prosody></voice></speak>`
  );
}

function attemptSynthesis(
  text: string,
  voice: string,
  rate: string,
  pitch: string,
  volume: string,
  timeoutMs: number
): Promise<{ audio: Uint8Array | null; retryWithSkew?: boolean }> {
  return new Promise((resolve) => {
    const connectionId = crypto.randomBytes(16).toString("hex");
    const gec = generateSecMsGecV2();
    const url = `${WSS_URL}&ConnectionId=${connectionId}&Sec-MS-GEC=${gec}&Sec-MS-GEC-Version=${SEC_MS_GEC_VERSION}`;
    const muid = crypto.randomBytes(16).toString("hex").toUpperCase();

    let settled = false;
    const chunks: Buffer[] = [];
    const finish = (result: { audio: Uint8Array | null; retryWithSkew?: boolean }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        ws.close();
      } catch {}
      resolve(result);
    };

    const ws = new WebSocket(url, {
      headers: {
        Pragma: "no-cache",
        "Cache-Control": "no-cache",
        Origin: "chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold",
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36 Edg/143.0.0.0",
        "Accept-Encoding": "gzip, deflate, br",
        "Accept-Language": "en-US,en;q=0.9",
        Cookie: `muid=${muid};`,
      },
      handshakeTimeout: Math.min(timeoutMs, 6000),
    });

    const timer = setTimeout(() => finish({ audio: null }), timeoutMs);

    ws.on("unexpected-response", (_req, res) => {
      if (res.statusCode === 403 && res.headers.date) {
        const serverSec = Date.parse(res.headers.date) / 1000;
        if (!Number.isNaN(serverSec)) {
          clockSkewSeconds += serverSec - (Date.now() / 1000 + clockSkewSeconds);
          finish({ audio: null, retryWithSkew: true });
          return;
        }
      }
      finish({ audio: null });
    });

    ws.on("open", () => {
      const timestamp = new Date().toUTCString();
      ws.send(
        `X-Timestamp:${timestamp}\r\n` +
          `Content-Type:application/json; charset=utf-8\r\n` +
          `Path:speech.config\r\n\r\n` +
          `{"context":{"synthesis":{"audio":{"metadataoptions":{"sentenceBoundaryEnabled":"false","wordBoundaryEnabled":"false"},"outputFormat":"audio-24khz-48kbitrate-mono-mp3"}}}}\r\n`
      );
      const requestId = crypto.randomBytes(16).toString("hex");
      const ssml = buildSsml(text, voice, rate, pitch, volume);
      ws.send(
        `X-RequestId:${requestId}\r\n` +
          `Content-Type:application/ssml+xml\r\n` +
          `X-Timestamp:${timestamp}Z\r\n` +
          `Path:ssml\r\n\r\n` +
          ssml
      );
    });

    ws.on("message", (raw: Buffer | ArrayBuffer | Buffer[], isBinary: boolean) => {
      if (isBinary) {
        const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw as ArrayBuffer);
        if (buf.length < 2) return;
        const headerLen = buf.readUInt16BE(0);
        const headerText = buf.subarray(2, 2 + headerLen).toString("utf8");
        if (headerText.includes("Path:audio")) {
          const payload = buf.subarray(2 + headerLen);
          if (payload.length > 0) chunks.push(payload);
        }
      } else {
        const str = raw.toString();
        if (str.includes("Path:turn.end")) {
          const total = chunks.length > 0 ? new Uint8Array(Buffer.concat(chunks)) : null;
          finish({ audio: total });
        }
      }
    });

    ws.on("error", () => finish({ audio: null }));
    ws.on("close", () => {
      const total = chunks.length > 0 ? new Uint8Array(Buffer.concat(chunks)) : null;
      finish({ audio: total });
    });
  });
}

/**
 * Synthesize speech directly in Node.js via Microsoft Edge Neural TTS v2.
 * Automatically retries once if Microsoft responds with a 403 clock-skew header.
 */
export async function synthesizeEdgeTTSDirect(
  text: string,
  voice: string,
  rate = "+0%",
  pitch = "+0Hz",
  volume = "+0%",
  timeoutMs = 10000
): Promise<Uint8Array | null> {
  const first = await attemptSynthesis(text, voice, rate, pitch, volume, timeoutMs);
  if (first.audio) return first.audio;
  if (first.retryWithSkew) {
    const second = await attemptSynthesis(text, voice, rate, pitch, volume, timeoutMs);
    return second.audio;
  }
  return null;
}

interface WarmSocketEntry {
  ws: WebSocket;
  createdAt: number;
}

const MAX_WARM_SOCKETS = 2;
const WARM_SOCKET_TTL_MS = 15_000;
const WARM_FIRST_BYTE_STALL_MS = 4_500;
const warmSocketPool: WarmSocketEntry[] = [];
let pendingWarmOpens = 0;

export interface EdgeTTSStreamMeta {
  usedWarmSocket: boolean;
  handshakeMs: number;
  firstByteMs: number;
  attempt: number;
}

function sendSpeechConfig(ws: WebSocket): void {
  const timestamp = new Date().toUTCString();
  ws.send(
    `X-Timestamp:${timestamp}\r\n` +
      `Content-Type:application/json; charset=utf-8\r\n` +
      `Path:speech.config\r\n\r\n` +
      `{"context":{"synthesis":{"audio":{"metadataoptions":{"sentenceBoundaryEnabled":"false","wordBoundaryEnabled":"false"},"outputFormat":"audio-24khz-48kbitrate-mono-mp3"}}}}\r\n`
  );
}

function sendSsmlFrame(
  ws: WebSocket,
  text: string,
  voice: string,
  rate: string,
  pitch: string,
  volume: string
): void {
  const timestamp = new Date().toUTCString();
  const requestId = crypto.randomBytes(16).toString("hex");
  const ssml = buildSsml(text, voice, rate, pitch, volume);
  ws.send(
    `X-RequestId:${requestId}\r\n` +
      `Content-Type:application/ssml+xml\r\n` +
      `X-Timestamp:${timestamp}Z\r\n` +
      `Path:ssml\r\n\r\n` +
      ssml
  );
}

function createEdgeWebSocket(timeoutMs: number): WebSocket {
  const connectionId = crypto.randomBytes(16).toString("hex");
  const gec = generateSecMsGecV2();
  const url = `${WSS_URL}&ConnectionId=${connectionId}&Sec-MS-GEC=${gec}&Sec-MS-GEC-Version=${SEC_MS_GEC_VERSION}`;
  const muid = crypto.randomBytes(16).toString("hex").toUpperCase();

  return new WebSocket(url, {
    headers: {
      Pragma: "no-cache",
      "Cache-Control": "no-cache",
      Origin: "chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold",
      "User-Agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36 Edg/143.0.0.0",
      "Accept-Encoding": "gzip, deflate, br",
      "Accept-Language": "en-US,en;q=0.9",
      Cookie: `muid=${muid};`,
    },
    handshakeTimeout: Math.min(timeoutMs, 6000),
  });
}

function pruneWarmPool(): void {
  const now = Date.now();
  for (let i = warmSocketPool.length - 1; i >= 0; i--) {
    const entry = warmSocketPool[i];
    if (entry.ws.readyState !== WebSocket.OPEN || now - entry.createdAt > WARM_SOCKET_TTL_MS) {
      warmSocketPool.splice(i, 1);
      try {
        entry.ws.close();
      } catch {}
    }
  }
}

function popWarmEdgeSocket(): WebSocket | null {
  pruneWarmPool();
  while (warmSocketPool.length > 0) {
    const entry = warmSocketPool.shift()!;
    if (entry.ws.readyState === WebSocket.OPEN) {
      entry.ws.removeAllListeners("close");
      entry.ws.removeAllListeners("error");
      (entry.ws as unknown as { _socket?: { ref?: () => void } })._socket?.ref?.();
      return entry.ws;
    }
    try {
      entry.ws.close();
    } catch {}
  }
  return null;
}

/**
 * Closes all idle pre-warmed Edge TTS sockets (useful for clean shutdown & test isolation).
 */
export function closeWarmEdgeTTSPool(): void {
  while (warmSocketPool.length > 0) {
    const entry = warmSocketPool.shift()!;
    try {
      entry.ws.terminate?.();
      entry.ws.close();
    } catch {}
  }
}

/**
 * Pre-warms 1-2 Microsoft Edge TTS WebSocket connections (TLS + WS Upgrade + speech.config)
 * so the first spoken sentence in a phone call skips ~200-400ms of cold handshake overhead.
 */
export function warmEdgeTTSPool(target = 1): void {
  pruneWarmPool();
  const desired = Math.min(MAX_WARM_SOCKETS, Math.max(1, target));
  const deficit = desired - (warmSocketPool.length + pendingWarmOpens);
  if (deficit <= 0) return;

  for (let i = 0; i < deficit; i++) {
    pendingWarmOpens++;
    let settled = false;
    const doneOpening = () => {
      if (!settled) {
        settled = true;
        pendingWarmOpens = Math.max(0, pendingWarmOpens - 1);
      }
    };

    try {
      const ws = createEdgeWebSocket(5000);
      ws.once("open", () => {
        doneOpening();
        try {
          sendSpeechConfig(ws);
          if (warmSocketPool.length >= MAX_WARM_SOCKETS) {
            ws.close();
            return;
          }
          const entry: WarmSocketEntry = { ws, createdAt: Date.now() };
          warmSocketPool.push(entry);
          // Don't let idle pooled sockets pin Node/CI event loops on shutdown
          (ws as unknown as { _socket?: { unref?: () => void } })._socket?.unref?.();
          const removeEntry = () => {
            const idx = warmSocketPool.indexOf(entry);
            if (idx >= 0) warmSocketPool.splice(idx, 1);
          };
          ws.once("close", removeEntry);
          ws.once("error", removeEntry);
        } catch {
          try {
            ws.close();
          } catch {}
        }
      });
      ws.once("unexpected-response", (_req, res) => {
        doneOpening();
        if (res.statusCode === 403 && res.headers.date) {
          const serverSec = Date.parse(res.headers.date) / 1000;
          if (!Number.isNaN(serverSec)) {
            clockSkewSeconds += serverSec - (Date.now() / 1000 + clockSkewSeconds);
          }
        }
        try {
          ws.close();
        } catch {}
      });
      ws.once("error", () => {
        doneOpening();
        try {
          ws.close();
        } catch {}
      });
      ws.once("close", doneOpening);
    } catch {
      doneOpening();
    }
  }
}

/**
 * Progressive streaming Microsoft Edge Neural TTS v2 generator.
 * Reuses a pre-warmed WebSocket when available (0ms handshake) and refills the pool
 * immediately for the next sentence. Yields raw MP3 chunks the instant Microsoft sends them.
 * Automatically retries once on a 403 clock-skew handshake or stale socket before chunk 1.
 */
export async function* streamEdgeTTSDirect(
  text: string,
  voice: string,
  rate = "+0%",
  pitch = "+0Hz",
  volume = "+0%",
  timeoutMs = 18000,
  onMeta?: (meta: EdgeTTSStreamMeta) => void
): AsyncGenerator<Uint8Array> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const attemptStart = performance.now();
    const warmWs = attempt === 0 ? popWarmEdgeSocket() : null;
    const isPreWarmed = warmWs !== null;
    const ws = warmWs ?? createEdgeWebSocket(timeoutMs);

    // Proactively warm the next socket while this sentence synthesizes
    warmEdgeTTSPool(1);

    const queue: Uint8Array[] = [];
    let notify: (() => void) | null = null;
    let done = false;
    let retryAllowed = false;
    let emittedAny = false;
    let handshakeMs = isPreWarmed ? 0 : -1;

    const wake = () => {
      const fn = notify;
      notify = null;
      fn?.();
    };

    const closeAll = () => {
      done = true;
      clearTimeout(timer);
      if (warmStallTimer) clearTimeout(warmStallTimer);
      try {
        ws.close();
      } catch {}
      wake();
    };

    const timer = setTimeout(closeAll, timeoutMs);
    // If a pooled warm socket was silently half-closed by an intermediary/upstream,
    // fail over to a fresh cold socket quickly instead of hanging for timeoutMs (18s).
    const warmStallTimer =
      isPreWarmed && attempt === 0
        ? setTimeout(() => {
            if (!emittedAny) {
              retryAllowed = true;
              closeAll();
            }
          }, Math.min(timeoutMs, WARM_FIRST_BYTE_STALL_MS))
        : null;

    ws.on("unexpected-response", (_req, res) => {
      if (res.statusCode === 403 && res.headers.date && !emittedAny && attempt === 0) {
        const serverSec = Date.parse(res.headers.date) / 1000;
        if (!Number.isNaN(serverSec)) {
          clockSkewSeconds += serverSec - (Date.now() / 1000 + clockSkewSeconds);
          retryAllowed = true;
        }
      }
      closeAll();
    });

    ws.on("message", (raw: Buffer | ArrayBuffer | Buffer[], isBinary: boolean) => {
      if (isBinary) {
        const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw as ArrayBuffer);
        if (buf.length < 2) return;
        const headerLen = buf.readUInt16BE(0);
        const headerText = buf.subarray(2, 2 + headerLen).toString("utf8");
        if (headerText.includes("Path:audio")) {
          const payload = buf.subarray(2 + headerLen);
          if (payload.length > 0) {
            if (warmStallTimer) clearTimeout(warmStallTimer);
            queue.push(new Uint8Array(payload));
            wake();
          }
        }
      } else {
        const str = raw.toString();
        if (str.includes("Path:turn.end")) {
          closeAll();
        }
      }
    });

    ws.on("error", () => {
      if (isPreWarmed && !emittedAny && attempt === 0) {
        retryAllowed = true;
      }
      closeAll();
    });
    ws.on("close", () => {
      if (isPreWarmed && !emittedAny && attempt === 0) {
        retryAllowed = true;
      }
      closeAll();
    });

    if (isPreWarmed) {
      try {
        sendSsmlFrame(ws, text, voice, rate, pitch, volume);
      } catch {
        retryAllowed = true;
        closeAll();
      }
    } else {
      ws.on("open", () => {
        handshakeMs = Math.max(0, Math.round(performance.now() - attemptStart));
        try {
          sendSpeechConfig(ws);
          sendSsmlFrame(ws, text, voice, rate, pitch, volume);
        } catch {
          closeAll();
        }
      });
    }

    try {
      while (true) {
        if (queue.length > 0) {
          if (!emittedAny) {
            emittedAny = true;
            onMeta?.({
              usedWarmSocket: isPreWarmed,
              handshakeMs: Math.max(0, handshakeMs),
              firstByteMs: Math.max(0, Math.round(performance.now() - attemptStart)),
              attempt,
            });
          }
          yield queue.shift()!;
          continue;
        }
        if (done) break;
        await new Promise<void>((resolve) => {
          notify = resolve;
        });
      }
    } finally {
      clearTimeout(timer);
      if (warmStallTimer) clearTimeout(warmStallTimer);
      try {
        ws.close();
      } catch {}
    }

    if (emittedAny || !retryAllowed) {
      return;
    }
  }
}
