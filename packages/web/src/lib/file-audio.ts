/** For shared audio/video containers the filename disambiguates the intended preview. */
export function fileAudioType(bytes: Uint8Array, path: string): string | undefined {
  const tag = (offset: number, length: number) => String.fromCharCode(...bytes.subarray(offset, offset + length));
  const header = tag(0, 4);
  if (header === "RIFF" && tag(8, 4) === "WAVE") return "audio/wav";
  if (header === "fLaC") return "audio/flac";
  if (header === "OggS" && bytes.length >= 28) {
    const packet = 27 + bytes[26];
    if (tag(packet, 8) === "OpusHead" || tag(packet, 7) === "\x01vorbis" || tag(packet, 5) === "\x7fFLAC"
      || tag(packet, 8) === "Speex   " || /\.(?:oga|opus)$/i.test(path))
      return "audio/ogg";
  }
  if (tag(4, 4) === "ftyp" && (tag(8, 4) === "M4A " || /\.m4[ab]$/i.test(path))) return "audio/mp4";
  if (bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3 && /\.web[am]$/i.test(path))
    return "audio/webm";
  // ID3 can prefix either an MPEG audio file or an AAC stream.
  if (tag(0, 3) === "ID3" && bytes.length >= 10) return /\.aac$/i.test(path) ? "audio/aac" : "audio/mpeg";
  if (bytes.length >= 4 && bytes[0] === 0xff) {
    if ((bytes[1] & 0xf6) === 0xf0) return "audio/aac"; // ADTS sync and layer 00
    if ((bytes[1] & 0xe0) === 0xe0 && (bytes[1] & 0x18) !== 0x08 && (bytes[1] & 0x06) !== 0
      && (bytes[2] & 0xf0) !== 0xf0 && (bytes[2] & 0x0c) !== 0x0c) return "audio/mpeg";
  }
}
