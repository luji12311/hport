import type { HarnessAdapter } from "./types.js";

export function defineAdapter<T extends HarnessAdapter>(adapter: T): T {
  return adapter;
}
