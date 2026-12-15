'use strict';

const crypto = require('crypto');

// Wordlist for the recovery phrase. Common words, deduplicated at load.
const RAW_WORDS = `
able acid acorn actor adapt agent album alert alien alley amber anchor angel ankle apple arrow ash aspen atlas atom aunt autumn axe bacon badge bagel baker balloon bamboo banjo barge basil basin basket batch beach beacon bean beam bear beard beetle bell belt bench berry bike birch bison blade blaze bloom board bolt bone boot border bottle boulder bowl branch brass bread brick bridge bronze brook brush bubble bucket buffalo bugle bulb bunny burst bush butter cabin cable cactus camel candle canoe canvas canyon carbon cargo carpet carrot castle cattle cedar cello chair chalk charm cheese cherry chess chill chimney chisel cider circle citrus clamp clay cliff cloak clock cloud clover coach coast cobra cocoa comet compass copper coral cotton cougar cover coyote crab crane crate crayon cream creek crest cricket crown crumb crystal cube cup curl curtain cushion cycle dahlia daisy dance dawn decade decoy deer delta denim desert diamond dice diesel dime dingo ditch diver dock dolphin domino donkey donut dragon drift drum duck dune dusk eagle earth easel echo edge eel egret elbow elder elk elm ember emerald engine enigma equal escort ether exit fable fabric falcon fang farm feather fence fern ferry fever fiber fiddle fig filter finch finger firm fire fish flag flint flora flute foam fog forest fork fossil fox frame frost fudge fungus funnel gadget galaxy gallon garden garlic gauge gazelle gem gentle gecko giant gift ginger glacier glance glass glider globe glory glove glue goat gold goose gorge gourd grape gravel green grid grill grove guitar gulf gull hail halo hammer hamster harbor harvest hawk hazel heather hedge helmet heron hickory hill hive hollow honey hood horn horse hotel humble hunter hurdle hut hybrid iceberg icicle idol igloo inch indigo ingot inlet insect iron island ivory ivy jacket jade jaguar jar jasmine jazz jelly jet jewel jigsaw jockey joint journey judge juice jungle juniper jury kale kayak kelp kettle key kidney kiln king kiosk kite kitten kiwi knee knife knob knot koala lab lace ladder lagoon lake lamp lantern lapis larch lasso latch laurel lava lawn layer leaf leap ledger legend lemon lentil level lever lichen lilac lily lime linen lion lizard llama loaf locket lodge loft log loom lotus lumber lunar lynx lyric macaw magnet magnolia maize mango mantle maple marble margin marimba market marsh mask mast match meadow medal melon mentor mercy mesa metal meteor meter mimic mint mirror mist mitten moat modem molar mole monsoon moon moose morning mosaic moss motel motor mound mountain mouse muffin mulberry mural museum music mustang nacho napkin narrow nation native nature navy nectar needle neon nest net newt nickel night nimble noble nomad noodle north nose notch note nozzle novel nugget nut oak oasis oat ocean octave odor oil okra olive omen onion onyx opal opera orange orbit orchard orchid organ origami osprey otter outpost oval oven owl oxide oyster pace packet paddle pagoda paint palace palm panda panel pansy panther papaya paper parade parcel park parrot parsley pasta pastel patio pattern pause peach peak pearl pebble pecan pedal pelican pencil penguin pepper perch perfume petal pewter phantom phase phone photo piano pickle picnic pier pigeon pillow pilot pine pipe piston pitch pivot pizza plank plant plasma plateau plaza plum pocket poem point polar pollen pond pony poplar poppy porch portal potato pottery pouch powder prairie prawn press pretzel prism prize probe proof prose proton prune pudding puffin puma pumpkin puppet puzzle pylon pyramid quail quarry quart quartz queen quest quiet quill quilt quince quiver quota rabbit raccoon radar radio radish raft rail rainbow raisin rally ranch range rascal raven razor reef relay relic remedy resin rhino rhythm ribbon rice ridge ring ripple river road roast robin rocket rogue roller roof rooster root rose rotor royal rubber ruby rudder rugby ruler rumor runner runway rural rust saddle safari saffron sail salad salmon salute sand sapphire sardine sash satin sauce sauna scale scarf scenery scent school scoop scooter score scout screen scribe scroll sculpture scythe sea seal season seat seed seller senate sequel serene serpent shadow shale shark shawl sheep shelf shell shelter shepherd shield shingle ship shore shovel shrimp shrub shutter sienna sierra signal silica silk silver sinew siphon siren sketch skillet sky slate sled sleeve slope smoke snow soap socket sofa soil solar sonar sonnet sorrel sound soup soy space spade sparrow spatula spear spice spider spinach spiral splash sponge spool spruce sprout spur square squid stable stadium stall stamp stand star statue steam steel stem step sticker sting stone stool stork storm stove strand straw stream street stride strike string stripe stump stunt sugar summit sundial sunflower sunset surf survey swan sweater swift swim sword syrup table tackle taco tail talent tally tandem tangent tank tape tavern taxi tea team tease temple tenant tender tennis tent terrace texture theater thaw theme thicket thimble thistle thorn thread throne thunder ticket tide timber timer tint tissue toast toffee token tomato tonic topaz torch tornado tortoise totem toucan towel tower track trade trail train tram trap travel tray treasure treat tree trek trend tribe trick trio trout truce truck trumpet trunk trust truth tuba tulip tumble tundra tunnel turbine turmeric turnip turtle tutor tuxedo tweed twig twilight twine twist umpire uncle unicorn uniform union unique unit urban urgent urn usher utensil valley valve vanilla vapor vault velvet vendor verb verse vessel veteran veto vial view vigil village vine vinyl violet violin virtue vista vocal vogue volcano volume voyage waffle wagon waist walnut walrus wander warden warehouse wasp watch water wave wax weave web wedge weed week welcome whale wharf wheat wheel whisk widow width willow wind window winter wire wisdom wolf wonder wood wool world wreck wrench wrist yacht yard yarn yeast yellow yew yield yogurt yoke yolk zeal zebra zenith zero zest zinc zone zoo
`.trim().split(/\s+/);

const WORDS = [...new Set(RAW_WORDS)];

if (WORDS.length < 128) {
  throw new Error(`Wordlist too small: ${WORDS.length}`);
}

const PHRASE_LENGTH = 12;
const SAMPLE_SIZE = 3;

function generatePhrase() {
  const pool = [...WORDS];
  const phrase = [];
  for (let i = 0; i < PHRASE_LENGTH; i++) {
    const idx = crypto.randomInt(pool.length);
    phrase.push(pool.splice(idx, 1)[0]);
  }
  return phrase;
}

function normalizeWord(word) {
  return String(word || '').toLowerCase().trim();
}

// Async scrypt runs on libuv's thread pool (default 4 threads), so it never
// blocks the event loop. A login flood could still queue every request behind
// the pool, so cap the concurrent derivations and let the rest wait here.
const SCRYPT_MAX_CONCURRENT = 4;
let scryptActive = 0;
const scryptQueue = [];

function scrypt(value, saltStr) {
  return new Promise((resolve, reject) => {
    const run = () => {
      scryptActive++;
      crypto.scrypt(String(value), saltStr, 32, { N: 16384, r: 8, p: 1 }, (err, key) => {
        scryptActive--;
        const next = scryptQueue.shift();
        if (next) next();
        if (err) reject(err);
        else resolve(key);
      });
    };
    if (scryptActive < SCRYPT_MAX_CONCURRENT) run();
    else scryptQueue.push(run);
  });
}

async function hashWord(word, salt, position) {
  return (await scrypt(normalizeWord(word), `${salt}:${position}`)).toString('hex');
}

async function verifyWord(word, salt, position, expectedHash) {
  try {
    const actual = Buffer.from(await hashWord(word, salt, position), 'hex');
    const expected = Buffer.from(expectedHash, 'hex');
    return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
  } catch (_) {
    return false;
  }
}

async function hashPhrase(phrase, salt) {
  const out = [];
  for (let i = 0; i < phrase.length; i++) out.push(await hashWord(phrase[i], salt, i));
  return out;
}

async function hashPassword(password, salt) {
  return (await scrypt(String(password || ''), `${salt}:pass`)).toString('hex');
}

async function verifyPassword(password, salt, expectedHash) {
  try {
    const actual = Buffer.from(await hashPassword(password, salt), 'hex');
    const expected = Buffer.from(expectedHash, 'hex');
    return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
  } catch (_) {
    return false;
  }
}

// ---- TOTP (RFC 6238, SHA-1, 6 digits, 30s step) for the admin second factor ----
// The secret lives only in the AGRO_ADMIN_TOTP_SECRET environment variable;
// nothing about it is stored in state or shown in the web UI.
const B32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function base32Encode(buf) {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += B32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32_ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

function base32Decode(str) {
  const clean = String(str || '').toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = 0;
  let value = 0;
  const out = [];
  for (const ch of clean) {
    value = (value << 5) | B32_ALPHABET.indexOf(ch);
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

function generateTotpSecret(bytes = 20) {
  return base32Encode(crypto.randomBytes(bytes));
}

function totpAt(secretB32, counter) {
  const key = base32Decode(secretB32);
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const h = crypto.createHmac('sha1', key).update(msg).digest();
  const off = h[h.length - 1] & 0x0f;
  const bin = ((h[off] & 0x7f) << 24) | (h[off + 1] << 16) | (h[off + 2] << 8) | h[off + 3];
  return String(bin % 1_000_000).padStart(6, '0');
}

function verifyTotp(secretB32, code, window = 1) {
  const given = String(code || '').replace(/\s/g, '');
  if (!/^\d{6}$/.test(given) || !secretB32) return false;
  const counter = Math.floor(Date.now() / 30_000);
  for (let i = -window; i <= window; i++) {
    const expected = totpAt(secretB32, counter + i);
    const a = Buffer.from(given);
    const b = Buffer.from(expected);
    if (a.length === b.length && crypto.timingSafeEqual(a, b)) return true;
  }
  return false;
}

function totpUri(secretB32, label = 'AGROTRADE admin') {
  return `otpauth://totp/${encodeURIComponent(label)}?secret=${secretB32}&issuer=AGROTRADE&digits=6&period=30`;
}

// ---------------------------------------------------------------------------
// Password strength + breached-password screening.
// Returns null when the password is acceptable, or a human-readable reason.
// Breach check uses the Have I Been Pwned k-anonymity range API: only the first
// 5 characters of the SHA-1 hash ever leave the server, and any network problem
// fails OPEN so registration is never blocked by an outage.
// ---------------------------------------------------------------------------
const COMMON_PASSWORDS = new Set([
  '123456', '1234567', '12345678', '123456789', '1234567890', '12345', '1234', '123',
  'password', 'password1', 'password123', 'passw0rd', 'passward', 'passwort',
  'qwerty', 'qwerty123', 'qwertyuiop', 'qazwsx', '1q2w3e', '1q2w3e4r', '1qaz2wsx',
  'abc123', 'abcd1234', 'abcdef', 'abcdefg', 'abcdefghijkl', '1234qwer', 'qwe123',
  'letmein', 'welcome', 'welcome1', 'welcome123', 'admin', 'admin1', 'admin123',
  'login', 'guest', 'root', 'master', 'monkey', 'dragon', 'football', 'baseball',
  'iloveyou', 'princess', 'sunshine', 'shadow', 'master1', 'michael', 'jennifer',
  'jordan', 'superman', 'batman', 'trustno1', 'freedom', 'whatever', 'starwars',
  'summer', 'winter', 'spring', 'autumn', 'hunter', 'harvest', 'farmer', 'farm123',
  'maize', 'beans', 'coffee', 'ricefarmer', 'uganda', 'kenya', 'kampala', 'nairobi',
  'agrotrade', 'trade123', 'trading', 'money1', 'money123', 'cash123', 'shilling',
  'asdfgh', 'zxcvbn', 'zxcvbnm', '0987654321', '987654321', '111111', '000000',
  '121212', '123123', '654321', '696969', '112233', 'a123456', 'aa123456', '123qwe',
]);

function passwordProblemSync(password, { username } = {}) {
  const pw = String(password || '');
  if (pw.length < 8) return 'Password: at least 8 characters';
  const low = pw.toLowerCase();
  if (COMMON_PASSWORDS.has(low)) return 'That password is too common \u2014 choose something unique';
  if (username && String(username).length >= 4 && low.includes(String(username).toLowerCase())) {
    return 'Password must not contain your username';
  }
  if (!/[a-zA-Z]/.test(pw) || !/\d/.test(pw)) return 'Password must mix letters and numbers';
  return null;
}

async function passwordProblem(password, { username } = {}) {
  const sync = passwordProblemSync(password, { username });
  if (sync) return sync;
  // Breach screening over the k-anonymity range API (first 5 hash chars only).
  try {
    const sha1 = crypto.createHash('sha1').update(String(password)).digest('hex').toUpperCase();
    const res = await fetch(`https://api.pwnedpasswords.com/range/${sha1.slice(0, 5)}`, { signal: AbortSignal.timeout(3000) });
    if (res.ok) {
      const suffix = sha1.slice(5);
      for (const line of (await res.text()).split('\n')) {
        const [hash] = line.trim().split(':');
        if (hash === suffix) return 'That password has appeared in data breaches \u2014 choose a different one';
      }
    }
  } catch (_) { /* fail-open: never block registration on a network problem */ }
  return null;
}

module.exports = {
  WORDS,
  PHRASE_LENGTH,
  SAMPLE_SIZE,
  generatePhrase,
  normalizeWord,
  hashWord,
  verifyWord,
  hashPhrase,
  hashPassword,
  verifyPassword,
  generateTotpSecret,
  totpAt,
  verifyTotp,
  totpUri,
  passwordProblem,
  passwordProblemSync,
};
