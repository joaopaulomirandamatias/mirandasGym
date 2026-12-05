import { crc32, deflateSync, inflateSync } from 'node:zlib';
import { ChallengeError, LIMITS } from './limits.js';

const SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const CHANNELS = new Map([[0, 1], [2, 3], [3, 1], [4, 2], [6, 4]]);
const badPhoto = () => new ChallengeError(422, 'photo-format', 'Envia uma foto PNG estática de 8 bits.');
const tooLarge = () => new ChallengeError(413, 'photo-size', 'Reduz a foto antes de enviar.');

function chunk(type, payload) {
  const out = Buffer.alloc(payload.length + 12);
  out.writeUInt32BE(payload.length);
  out.write(type, 4, 'ascii');
  payload.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, out.length - 4)), out.length - 4);
  return out;
}

// Accept the static PNG shape produced by a canvas. Decode only the bounded zlib scanlines,
// then serialize the pixel data and the tables needed to display them. Even an extra deflate
// trailer or unknown ancillary chunk gets no place in the served file.
export function cleanPhoto(encoded) {
  if (typeof encoded !== 'string' || !encoded) throw badPhoto();
  if (encoded.length > Math.ceil(LIMITS.photoBytes / 3) * 4) throw tooLarge();
  const original = Buffer.from(encoded, 'base64');
  if (original.length > LIMITS.photoBytes) throw tooLarge();
  if (original.toString('base64') !== encoded || !original.subarray(0, 8).equals(SIGNATURE)) throw badPhoto();

  let header, palette, transparency, finished = false, afterData = false;
  let width, height, color;
  const data = [];
  for (let pos = 8, count = 0; pos < original.length; count++) {
    if (count >= 1024 || original.length - pos < 12) throw badPhoto();
    const length = original.readUInt32BE(pos);
    const end = pos + 12 + length;
    if (end > original.length) throw badPhoto();
    const type = original.toString('latin1', pos + 4, pos + 8);
    const payload = original.subarray(pos + 8, end - 4);
    if (crc32(original.subarray(pos + 4, end - 4)) !== original.readUInt32BE(end - 4)) throw badPhoto();
    pos = end;
    if (!count && type !== 'IHDR') throw badPhoto();
    if (data.length && type !== 'IDAT') afterData = true;
    switch (type) {
      case 'IHDR': {
        if (count || length !== 13) throw badPhoto();
        header = payload;
        width = payload.readUInt32BE(0);
        height = payload.readUInt32BE(4);
        color = payload[9];
        if (!width || !height || width > LIMITS.maxDimension || height > LIMITS.maxDimension) throw tooLarge();
        if (payload[8] !== 8 || !CHANNELS.has(color) || payload[10] || payload[11] || payload[12]) throw badPhoto();
        break;
      }
      case 'PLTE':
        if (palette || data.length || transparency || ![2, 3, 6].includes(color) || !length || length % 3 || length > 768) throw badPhoto();
        palette = payload;
        break;
      case 'tRNS':
        if (transparency || data.length || !validTransparency(color, palette, length)) throw badPhoto();
        transparency = payload;
        break;
      case 'IDAT':
        if (afterData || (color === 3 && !palette)) throw badPhoto();
        data.push(payload);
        break;
      case 'IEND':
        if (length || !data.length || pos !== original.length) throw badPhoto();
        finished = true;
        break;
      // A frame defined outside the default image would not survive cleaning. Reject animation
      // instead of serving a different image from the one a participant thought they shared.
      case 'acTL': case 'fcTL': case 'fdAT': throw badPhoto();
      default:
        if (!/^[a-z][A-Za-z][A-Z][A-Za-z]$/.test(type)) throw badPhoto();
        // Ancillary chunks such as eXIf, XMP and ICC profiles are omitted.
    }
  }
  if (!finished) throw badPhoto();

  const stride = width * CHANNELS.get(color) + 1;
  const expected = height * stride;
  let pixels;
  try { pixels = inflateSync(Buffer.concat(data), { maxOutputLength: expected }); }
  catch { throw badPhoto(); }
  if (pixels.length !== expected) throw badPhoto();
  for (let pos = 0; pos < pixels.length; pos += stride) {
    if (pixels[pos] > 4) throw badPhoto();
  }

  const parts = [SIGNATURE, chunk('IHDR', header)];
  if (palette) parts.push(chunk('PLTE', palette));
  if (transparency) parts.push(chunk('tRNS', transparency));
  parts.push(chunk('IDAT', deflateSync(pixels)), chunk('IEND', Buffer.alloc(0)));
  const clean = Buffer.concat(parts);
  if (clean.length > LIMITS.photoBytes) throw tooLarge();
  return clean;
}

function validTransparency(color, palette, length) {
  if (color === 0) return length === 2;
  if (color === 2) return length === 6;
  return color === 3 && palette && length > 0 && length <= palette.length / 3;
}
