import { randomBytes } from "node:crypto";

/** The slice of an R2 bucket the Worker uses, held in memory. */
export function fakeR2() {
  const objects = new Map<string, Uint8Array>();
  const bucket = {
    put: async (key: string, value: Uint8Array) => void objects.set(key, new Uint8Array(value)),
    get: async (key: string) => {
      const found = objects.get(key);
      return found ? { arrayBuffer: async () => found.slice().buffer } : null;
    },
    delete: async (keys: string | string[]) => { for (const k of Array.isArray(keys) ? keys : [keys]) objects.delete(k); },
  } as unknown as R2Bucket;
  return { objects, bucket };
}

/** Text that stays large when compressed, ending in a word that can be looked for. */
export const bigText = (kb: number) => `${randomBytes(kb * 768).toString("base64")} the-very-end`;
