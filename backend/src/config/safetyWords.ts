import crypto from 'crypto';

// PGP/ZRTP-style unambiguous 256-word phonetic list (exact parity with frontend/src/services/e2eeCrypto.ts and firmware)
export const SAFETY_WORDS: readonly string[] = [
  'Acorn', 'Admiral', 'Amber', 'Anchor', 'Apollo', 'Apricot', 'Arch', 'Arrow',
  'Aspen', 'Atlas', 'Aurora', 'Autumn', 'Badger', 'Bamboo', 'Banner', 'Basil',
  'Beacon', 'Beryl', 'Birch', 'Bison', 'Blaze', 'Bloom', 'Bolt', 'Bramble',
  'Brass', 'Breeze', 'Briar', 'Bridge', 'Bronze', 'Brook', 'Cactus', 'Cairn',
  'Calico', 'Canyon', 'Canvas', 'Capri', 'Carbon', 'Cedar', 'Chalet', 'Chime',
  'Cinder', 'Citron', 'Clover', 'Cobalt', 'Comet', 'Copper', 'Coral', 'Cornet',
  'Cosmic', 'Crane', 'Creek', 'Crest', 'Crimson', 'Crown', 'Crystal', 'Cypress',
  'Dagger', 'Daisy', 'Dancer', 'Dawn', 'Delta', 'Desert', 'Dial', 'Diamond',
  'Dolphin', 'Doric', 'Dragon', 'Drift', 'Drum', 'Dune', 'Dusk', 'Eagle',
  'Echo', 'Eclipse', 'Elder', 'Ember', 'Emerald', 'Enamel', 'Engine', 'Epoch',
  'Equinox', 'Ermine', 'Falcon', 'Fable', 'Fern', 'Fiesta', 'Finch', 'Fjord',
  'Flame', 'Flint', 'Flora', 'Forest', 'Forge', 'Fossil', 'Fox', 'Frost',
  'Gale', 'Garnet', 'Gazelle', 'Geyser', 'Ginger', 'Glacier', 'Glade', 'Gleam',
  'Globe', 'Gopher', 'Granite', 'Gravel', 'Grove', 'Harbor', 'Harvest', 'Hawk',
  'Hazel', 'Hearth', 'Helium', 'Heron', 'Hickory', 'Hollow', 'Horizon', 'Hound',
  'Indigo', 'Inlet', 'Iris', 'Iron', 'Island', 'Ivory', 'Ivy', 'Jackal',
  'Jade', 'Jaguar', 'Jasper', 'Javelin', 'Jet', 'Juniper', 'Kestrel', 'Kettle',
  'Keystone', 'Kiln', 'Kite', 'Knight', 'Lagoon', 'Lantern', 'Lark', 'Laurel',
  'Lava', 'Lemon', 'Leopard', 'Lichen', 'Lilac', 'Linden', 'Linnet', 'Lotus',
  'Lunar', 'Lynx', 'Magnet', 'Magpie', 'Maple', 'Marble', 'Marigold', 'Mariner',
  'Marrow', 'Marsh', 'Meadow', 'Mercury', 'Meteor', 'Mica', 'Miller', 'Mint',
  'Mirage', 'Mirth', 'Misty', 'Monarch', 'Moon', 'Moose', 'Mosaic', 'Moss',
  'Mulberry', 'Musket', 'Myrtle', 'Nautilus', 'Nebula', 'Nectar', 'Nickel', 'Nimbus',
  'Noble', 'North', 'Nutmeg', 'Oak', 'Oasis', 'Obsidian', 'Ocean', 'Ocelot',
  'Ochre', 'Olive', 'Onyx', 'Opal', 'Orchid', 'Oriole', 'Osprey', 'Otter',
  'Oxford', 'Ozone', 'Paddle', 'Pagoda', 'Palace', 'Palm', 'Panther', 'Paprika',
  'Parrot', 'Pebble', 'Pegasus', 'Pelican', 'Pepper', 'Peridot', 'Petal', 'Pewter',
  'Phoenix', 'Piazza', 'Picnic', 'Pigeon', 'Pine', 'Pinnacle', 'Pioneer', 'Piper',
  'Planet', 'Platinum', 'Plum', 'Plume', 'Polar', 'Poplar', 'Porcelain', 'Prairie',
  'Prism', 'Puffin', 'Pulse', 'Puma', 'Pyramid', 'Quail', 'Quartz', 'Quiver',
  'Rabbit', 'Radar', 'Radium', 'Rainbow', 'Ranger', 'Raven', 'Redwood', 'Reef',
  'Ridge', 'River', 'Robin', 'Rocket', 'Saffron', 'Sage', 'Sailor', 'Saturn'
];

export interface PublicKeyFingerprint {
  hex: string;
  words: string;
  wordIndices: [number, number];
}

/**
 * Computes a deterministic human-verifiable fingerprint (16-hex groups + 2 SAFETY_WORDS)
 * from a 65-byte uncompressed P-256 public key in Base64.
 */
export function computePublicKeyFingerprint(pubKeyBase64: string): PublicKeyFingerprint | null {
  if (typeof pubKeyBase64 !== 'string' || !pubKeyBase64.trim()) return null;
  try {
    const buf = Buffer.from(pubKeyBase64.trim(), 'base64');
    if (buf.length !== 65 || buf[0] !== 0x04) return null;

    const digest = crypto.createHash('sha256').update(buf).digest();
    const groups: string[] = [];
    for (let i = 0; i < 8; i += 2) {
      groups.push(digest.subarray(i, i + 2).toString('hex').toUpperCase());
    }

    const idx1 = digest[0];
    const idx2 = digest[1];
    return {
      hex: groups.join('-'),
      words: `${SAFETY_WORDS[idx1]} ${SAFETY_WORDS[idx2]}`,
      wordIndices: [idx1, idx2]
    };
  } catch {
    return null;
  }
}

/**
 * Formats two validated 0..255 word indices into safe SAFETY_WORDS text (prevents TTS injection).
 */
export function formatSafetyWordsFromIndices(idx1: number, idx2: number): string | null {
  if (!Number.isInteger(idx1) || !Number.isInteger(idx2)) return null;
  if (idx1 < 0 || idx1 >= SAFETY_WORDS.length || idx2 < 0 || idx2 >= SAFETY_WORDS.length) {
    return null;
  }
  return `${SAFETY_WORDS[idx1]} ${SAFETY_WORDS[idx2]}`;
}

const P256_SPKI_PREFIX = Buffer.from('3059301306072a8648ce3d020106082a8648ce3d030107034200', 'hex');

/**
 * Verifies a 64-byte IEEE-P1363 (r||s) ECDSA-SHA256 P-256 signature against a 65-byte
 * uncompressed Base64 public key (compatible with WebCrypto & ESP32 mbedTLS).
 */
export function verifyEcdsaP256Signature(
  message: string | Buffer,
  publicKeyBase64: string,
  signatureBase64: string
): boolean {
  if (!publicKeyBase64 || !signatureBase64) return false;
  try {
    const pub65 = Buffer.from(publicKeyBase64.trim(), 'base64');
    if (pub65.length !== 65 || pub65[0] !== 0x04) return false;
    const sig64 = Buffer.from(signatureBase64.trim(), 'base64');
    if (sig64.length !== 64) return false;

    const spkiDer = Buffer.concat([P256_SPKI_PREFIX, pub65]);
    const keyObj = crypto.createPublicKey({ key: spkiDer, format: 'der', type: 'spki' });
    const msgBuf = Buffer.isBuffer(message) ? message : Buffer.from(message, 'utf8');
    return crypto.verify('sha256', msgBuf, { key: keyObj, dsaEncoding: 'ieee-p1363' }, sig64);
  } catch {
    return false;
  }
}
