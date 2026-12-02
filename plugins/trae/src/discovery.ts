import { promises as fs } from "node:fs";
import path from "node:path";
import type { PathRef } from "@harnessbridge/protocol";
import { getEnv, getHome, isDirectory, isFile, readJsonFile, toPathRef } from "./common.js";
import { ensureDecryptedTraeDatabase } from "./native-decrypt.js";

export interface TraeRoot {
  product: "trae-cn" | "trae";
  productDataPath: string;
  userDataPath: string;
  globalStoragePath: string;
  workspaceStoragePath: string;
  modularDataPath: string;
  version?: string;
}

export interface NativeDatabaseSource {
  path: string;
  product: "trae-cn" | "trae";
  root: string;
  encrypted: boolean;
  override: boolean;
  encryptedSourcePath?: string;
}

const PRODUCT_NAMES = ["Trae CN", "Trae", "TRAE SOLO CN", "TRAE SOLO"] as const;

function productFor(value: string): "trae-cn" | "trae" {
  return /trae\s*cn|solo\s*cn/i.test(value) ? "trae-cn" : "trae";
}

function normalizeRoot(input: string, ctx?: any): { productDataPath: string; userDataPath: string } {
  const expanded = input.startsWith("~/") || input.startsWith("~\\") ? path.join(getHome(ctx), input.slice(2)) : input;
  const resolved = path.resolve(expanded);
  if (path.basename(resolved).toLowerCase() === "user") {
    return { productDataPath: path.dirname(resolved), userDataPath: resolved };
  }
  return { productDataPath: resolved, userDataPath: path.join(resolved, "User") };
}

function defaultCandidates(ctx?: any): string[] {
  const env = getEnv(ctx);
  const home = getHome(ctx);
  if (process.platform === "darwin") {
    return PRODUCT_NAMES.map((name) => path.join(home, "Library", "Application Support", name));
  }
  if (process.platform === "win32") {
    const bases = [env.APPDATA || path.join(home, "AppData", "Roaming"), env.LOCALAPPDATA || path.join(home, "AppData", "Local")];
    return bases.flatMap((base) => PRODUCT_NAMES.map((name) => path.join(base, name)));
  }
  return PRODUCT_NAMES.map((name) => path.join(home, ".config", name));
}

async function detectVersion(root: TraeRoot, ctx?: any): Promise<string | undefined> {
  const env = getEnv(ctx);
  const name = path.basename(root.productDataPath);
  const candidates = [
    path.join(root.productDataPath, "resources", "app", "product.json"),
    path.join(root.productDataPath, "product.json"),
    path.join(env.LOCALAPPDATA || "", "Programs", name, "resources", "app", "product.json"),
    path.join(env.ProgramFiles || "C:\\Program Files", name, "resources", "app", "product.json"),
  ];
  for (const candidate of candidates) {
    const value = await readJsonFile<any>(candidate);
    if (typeof value?.appVersion === "string" && /^\d+\.\d+\.\d+/.test(value.appVersion)) return value.appVersion;
  }
  return undefined;
}

export async function discoverTraeRoots(ctx?: any, override?: string): Promise<TraeRoot[]> {
  const env = getEnv(ctx);
  const requested = override?.trim() || env.TRAE_HOME?.trim() || env.TRAE_ROOT?.trim();
  const candidates = requested ? [requested] : defaultCandidates(ctx);
  const roots: TraeRoot[] = [];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    const normalized = normalizeRoot(candidate, ctx);
    const key = process.platform === "win32" ? normalized.productDataPath.toLowerCase() : normalized.productDataPath;
    if (seen.has(key)) continue;
    seen.add(key);
    const userExists = await isDirectory(normalized.userDataPath);
    const productExists = await isDirectory(normalized.productDataPath);
    if (!userExists && !productExists) continue;
    const root: TraeRoot = {
      product: productFor(normalized.productDataPath),
      productDataPath: normalized.productDataPath,
      userDataPath: normalized.userDataPath,
      globalStoragePath: path.join(normalized.userDataPath, "globalStorage"),
      workspaceStoragePath: path.join(normalized.userDataPath, "workspaceStorage"),
      modularDataPath: path.join(normalized.productDataPath, "ModularData"),
    };
    root.version = await detectVersion(root, ctx);
    roots.push(root);
  }
  return roots;
}

async function headerOf(filePath: string): Promise<string> {
  const handle = await fs.open(filePath, "r");
  try {
    const buffer = Buffer.alloc(16);
    const { bytesRead } = await handle.read(buffer, 0, 16, 0);
    return buffer.subarray(0, bytesRead).toString("latin1");
  } finally {
    await handle.close();
  }
}

export async function discoverNativeDatabases(ctx?: any, override?: string): Promise<NativeDatabaseSource[]> {
  const env = getEnv(ctx);
  const roots = await discoverTraeRoots(ctx, override);
  const sources: NativeDatabaseSource[] = [];
  for (const root of roots) {
    const candidate = path.join(root.modularDataPath, "ai-agent", "database.db");
    if (await isFile(candidate)) {
      const encrypted = (await headerOf(candidate)) !== "SQLite format 3\u0000";
      if (encrypted) {
        try {
          const decrypted = await ensureDecryptedTraeDatabase(candidate, env);
          sources.push({ path: decrypted, product: root.product, root: root.productDataPath, encrypted: false, override: false, encryptedSourcePath: candidate });
        } catch {
          sources.push({ path: candidate, product: root.product, root: root.productDataPath, encrypted: true, override: false });
        }
      } else {
        sources.push({ path: candidate, product: root.product, root: root.productDataPath, encrypted: false, override: false });
      }
    }
  }
  const decrypted = env.TRAE_DECRYPTED_DB?.trim();
  if (decrypted && await isFile(decrypted)) {
    const matched = roots.find((root) => decrypted.toLowerCase().startsWith(root.productDataPath.toLowerCase()));
    sources.push({
      path: path.resolve(decrypted),
      product: matched?.product ?? "trae-cn",
      root: matched?.productDataPath ?? path.dirname(decrypted),
      encrypted: (await headerOf(decrypted)) !== "SQLite format 3\u0000",
      override: true,
    });
  }
  return sources;
}

export function rootPathRef(root: TraeRoot): PathRef {
  return toPathRef(root.productDataPath);
}
