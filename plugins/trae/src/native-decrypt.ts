import { createDecipheriv, createHash, createHmac, pbkdf2Sync } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const PAGE_SIZE = 4096;
const RESERVE = 80;
const USABLE = PAGE_SIZE - RESERVE;
const SQLITE_HEADER = Buffer.from("SQLite format 3\0", "latin1");
const TRAE_CN_PUBLIC_RAW_KEY = Buffer.from("3605f6691095a993f03d5009c918352ef5be31ae31e8f000212b81ff058da773", "hex");

function pluginRoot(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
}

function encryptionKey(env: NodeJS.ProcessEnv): Buffer {
  const configured = env.TRAE_SQLCIPHER_KEY?.trim();
  if (!configured) return TRAE_CN_PUBLIC_RAW_KEY;
  const key = Buffer.from(configured, "hex");
  if (key.length !== 32) throw new Error("TRAE_SQLCIPHER_KEY must be a 32-byte hex key");
  return key;
}

function hmacKey(key: Buffer, salt: Buffer): Buffer {
  return pbkdf2Sync(key, Buffer.from([...salt].map((value) => value ^ 0x3a)), 2, 32, "sha512");
}

function verifyKey(key: Buffer, page1: Buffer): void {
  const tag = createHmac("sha512", hmacKey(key, page1.subarray(0, 16)))
    .update(page1.subarray(16, USABLE + 16))
    .update(Buffer.from([1, 0, 0, 0]))
    .digest();
  const expected = page1.subarray(USABLE + 16, USABLE + 16 + 64);
  if (!tag.equals(expected)) throw new Error("TRAE SQLCipher key verification failed");
}

export async function ensureDecryptedTraeDatabase(sourcePath: string, env: NodeJS.ProcessEnv): Promise<string> {
  const stat = await fs.stat(sourcePath);
  if (stat.size === 0 || stat.size % PAGE_SIZE !== 0) throw new Error(`TRAE database is not page-aligned: ${stat.size}`);
  const key = encryptionKey(env);
  const cacheKey = createHash("sha256")
    .update(sourcePath)
    .update("\0")
    .update(String(stat.size))
    .update("\0")
    .update(String(stat.mtimeMs))
    .update("\0")
    .update(key.toString("hex"))
    .digest("hex");
  const cacheDir = path.join(pluginRoot(), ".harnessbridge", "trae-native");
  const outputPath = path.join(cacheDir, `${cacheKey}.db`);
  const metadataPath = `${outputPath}.json`;
  const metadata = { sourcePath, size: stat.size, mtimeMs: stat.mtimeMs, cacheKey };
  try {
    const existing = JSON.parse(await fs.readFile(metadataPath, "utf8")) as typeof metadata;
    if (existing.cacheKey === cacheKey && (await fs.stat(outputPath)).isFile()) return outputPath;
  } catch {
    // Cache miss: decrypt below.
  }

  const encrypted = await fs.readFile(sourcePath);
  verifyKey(key, encrypted.subarray(0, PAGE_SIZE));
  const plaintext = Buffer.alloc(encrypted.length);
  for (let offset = 0, pageNumber = 1; offset < encrypted.length; offset += PAGE_SIZE, pageNumber += 1) {
    const page = encrypted.subarray(offset, offset + PAGE_SIZE);
    const iv = page.subarray(USABLE, USABLE + 16);
    const ciphertext = pageNumber === 1 ? page.subarray(16, USABLE) : page.subarray(0, USABLE);
    const decipher = createDecipheriv("aes-256-cbc", key, iv);
    decipher.setAutoPadding(false);
    const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    if (pageNumber === 1) {
      SQLITE_HEADER.copy(plaintext, offset);
      decrypted.copy(plaintext, offset + 16);
    } else {
      decrypted.copy(plaintext, offset);
    }
  }
  if (plaintext[20] !== RESERVE) throw new Error(`Unexpected TRAE SQLite reserve byte: ${plaintext[20]}`);

  await fs.mkdir(cacheDir, { recursive: true });
  const tempPath = `${outputPath}.${process.pid}.tmp`;
  await fs.writeFile(tempPath, plaintext);
  await fs.rename(tempPath, outputPath);
  await fs.writeFile(metadataPath, `${JSON.stringify(metadata, null, 2)}\n`);
  return outputPath;
}
