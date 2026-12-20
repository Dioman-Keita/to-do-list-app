// Lit seulement manifest.json d'une sauvegarde .zip choisie sur l'appareil, sans l'envoyer ni la
// décompresser en entier : date et comptages, à montrer AVANT de remplacer le journal.
// On lit la fin du fichier (répertoire central du zip), puis l'entrée manifest.json.
// Le moindre doute (fichier tronqué, format inattendu) renvoie null : la vraie vérification reste
// celle du journal au moment de l'import.
import { inflateSync } from 'fflate';

const EOCD = 0x06054b50;
const ZIP64_LOCATOR = 0x07064b50;
const ZIP64_EOCD = 0x06064b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;
const MAX_CENTRAL = 32 * 1024 ** 2; // 20 000 fichiers ≈ 2 Mo : large
const MAX_MANIFEST = 1024 ** 2;

const bytes = async (file, start, end) => new DataView(await file.slice(start, end).arrayBuffer());
const u64 = (v, at) => v.getUint32(at, true) + v.getUint32(at + 4, true) * 2 ** 32;

async function centralDirectory(file) {
  const tailStart = Math.max(0, file.size - (22 + 0xffff));
  const tail = await bytes(file, tailStart, file.size);
  let eocd = -1;
  for (let i = tail.byteLength - 22; i >= 0; i--) {
    if (tail.getUint32(i, true) === EOCD) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) return null;
  let size = tail.getUint32(eocd + 12, true);
  let offset = tail.getUint32(eocd + 16, true);
  if (offset === 0xffffffff || size === 0xffffffff) {
    // Zip64 (très grosse sauvegarde) : le vrai répertoire central est décrit juste avant.
    const loc = eocd - 20;
    if (loc < 0 || tail.getUint32(loc, true) !== ZIP64_LOCATOR) return null;
    const at = u64(tail, loc + 8);
    const z = await bytes(file, at, at + 56);
    if (z.getUint32(0, true) !== ZIP64_EOCD) return null;
    size = u64(z, 40);
    offset = u64(z, 48);
  }
  if (size > MAX_CENTRAL || offset + size > file.size) return null;
  return bytes(file, offset, offset + size);
}

function findEntry(cd, wanted) {
  const decoder = new TextDecoder();
  for (let p = 0; p + 46 <= cd.byteLength && cd.getUint32(p, true) === CENTRAL; ) {
    const method = cd.getUint16(p + 10, true);
    let comp = cd.getUint32(p + 20, true);
    let raw = cd.getUint32(p + 24, true);
    const nameLen = cd.getUint16(p + 28, true);
    const extraLen = cd.getUint16(p + 30, true);
    const commentLen = cd.getUint16(p + 32, true);
    let local = cd.getUint32(p + 42, true);
    const name = decoder.decode(new Uint8Array(cd.buffer, cd.byteOffset + p + 46, nameLen));
    if (name === wanted) {
      // Champ zip64 : seules les valeurs à 0xFFFFFFFF y figurent, dans cet ordre.
      for (let e = p + 46 + nameLen; e + 4 <= p + 46 + nameLen + extraLen; ) {
        const id = cd.getUint16(e, true);
        const len = cd.getUint16(e + 2, true);
        if (id === 0x0001) {
          let q = e + 4;
          if (raw === 0xffffffff) {
            raw = u64(cd, q);
            q += 8;
          }
          if (comp === 0xffffffff) {
            comp = u64(cd, q);
            q += 8;
          }
          if (local === 0xffffffff) local = u64(cd, q);
        }
        e += 4 + len;
      }
      return { method, comp, raw, local };
    }
    p += 46 + nameLen + extraLen + commentLen;
  }
  return null;
}

export async function readBackupManifest(file) {
  try {
    const cd = await centralDirectory(file);
    if (!cd) return null;
    const entry = findEntry(cd, 'manifest.json');
    if (!entry || entry.comp > MAX_MANIFEST || entry.raw > MAX_MANIFEST || ![0, 8].includes(entry.method)) return null;
    const head = await bytes(file, entry.local, entry.local + 30);
    if (head.getUint32(0, true) !== LOCAL) return null;
    const start = entry.local + 30 + head.getUint16(26, true) + head.getUint16(28, true);
    const data = new Uint8Array(await file.slice(start, start + entry.comp).arrayBuffer());
    const text = new TextDecoder().decode(entry.method === 8 ? inflateSync(data) : data);
    const manifest = JSON.parse(text);
    return manifest?.format === 'journal-sauvegarde' ? manifest : null;
  } catch {
    return null;
  }
}
