const CROCKFORD_BASE32 = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const ULID_PATTERN = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;

let lastTime = 0;
let lastRandom: Uint8Array<ArrayBuffer> = new Uint8Array(10);

function encodeTime(timeMs: number): string {
  let value = Math.floor(timeMs);
  const chars = new Array<string>(10);
  for (let i = 9; i >= 0; i--) {
    chars[i] = CROCKFORD_BASE32[value % 32]!;
    value = Math.floor(value / 32);
  }
  return chars.join("");
}

function encodeRandom(bytes: Uint8Array): string {
  // 80 bits -> 16 base32 chars (5 bits each)
  let bitBuffer = 0;
  let bitsInBuffer = 0;
  const chars: string[] = [];

  for (const byte of bytes) {
    bitBuffer = (bitBuffer << 8) | byte;
    bitsInBuffer += 8;
    while (bitsInBuffer >= 5) {
      bitsInBuffer -= 5;
      chars.push(CROCKFORD_BASE32[(bitBuffer >> bitsInBuffer) & 0x1f]!);
    }
  }
  return chars.join("");
}

function incrementBytes(bytes: Uint8Array<ArrayBuffer>): Uint8Array<ArrayBuffer> {
  const next = new Uint8Array(bytes.length);
  next.set(bytes);
  for (let i = next.length - 1; i >= 0; i--) {
    if (next[i]! < 255) {
      next[i] = next[i]! + 1;
      return next;
    }
    next[i] = 0;
  }
  // Overflow within same millisecond: regenerate random bytes
  crypto.getRandomValues(next);
  return next;
}

export function generateUlid(nowMs: number = Date.now()): string {
  const timeMs = Math.max(0, Math.floor(nowMs));
  let randomBytes: Uint8Array<ArrayBuffer>;

  if (timeMs === lastTime) {
    randomBytes = incrementBytes(lastRandom);
  } else {
    randomBytes = new Uint8Array(10);
    crypto.getRandomValues(randomBytes);
    lastTime = timeMs;
  }
  lastRandom = randomBytes;

  return `${encodeTime(timeMs)}${encodeRandom(randomBytes)}`;
}

export function isValidUlid(value: string): boolean {
  return ULID_PATTERN.test(value);
}
