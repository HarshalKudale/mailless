// Gzip as base64 text: the Worker packs long messages with it, and the dashboard unpacks them when it builds an export.
// Text rather than a BLOB, so it can be handed on as it is.

async function pipe(data: string | Uint8Array<ArrayBuffer>, through: CompressionStream | DecompressionStream): Promise<Uint8Array<ArrayBuffer>> {
  return new Uint8Array(await new Response(new Blob([data]).stream().pipeThrough(through)).arrayBuffer());
}

export const gzipBytes = (data: Uint8Array<ArrayBuffer>) => pipe(data, new CompressionStream("gzip"));
export const gunzipBytes = (data: Uint8Array<ArrayBuffer>) => pipe(data, new DecompressionStream("gzip"));

export async function gzipBase64(text: string): Promise<string> {
  const packed = await pipe(text, new CompressionStream("gzip"));
  let binary = "";
  for (let i = 0; i < packed.length; i += 0x8000) binary += String.fromCharCode(...packed.subarray(i, i + 0x8000));
  return btoa(binary);
}

export async function gunzipBase64(data: string): Promise<string> {
  const packed = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
  return new TextDecoder().decode(await pipe(packed, new DecompressionStream("gzip")));
}
