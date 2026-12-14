import { rasterImageType, sodium } from "@harelay/protocol";
import { fileAudioType } from "./file-audio";

export type FilePreview = {
  size: number;
  hash: string;
  binary: boolean;
  content?: string;
  imageSrc?: string;
  audio?: Blob;
};

export function decodeFilePreview(bytes: Uint8Array, path: string, data?: string): FilePreview {
  const size = bytes.length;
  const hash = sodium.to_hex(sodium.crypto_hash_sha256(bytes));
  const mime = rasterImageType(bytes);
  if (mime)
    return {
      size,
      hash,
      binary: true,
      imageSrc: `data:${mime};base64,${data ?? sodium.to_base64(bytes, sodium.base64_variants.ORIGINAL)}`,
    };
  let content: string | undefined;
  if (!bytes.subarray(0, 8000).includes(0)) {
    try {
      content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    } catch {}
  }
  if (content === undefined) {
    const type = fileAudioType(bytes, path);
    if (type) return { size, hash, binary: true, audio: new Blob([bytes.slice()], { type }) };
  }
  return { size, hash, binary: content === undefined, content };
}
