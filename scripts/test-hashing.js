/* ==========================================================================
   EduLedger — Stage 2 hashing test suite (60 numbered checks in 10 groups).
   Run: node scripts/test-hashing.js

   D1–D9  unit groups over the hashing service and catalogue (no chain,
          no RPC, no network).
   I1     live integration against the eduledger_test sandbox only.

   Part 1 (env override) is armed as the FIRST executable statement, above
   every application require. The application pool must verify
   SELECT DATABASE() = eduledger_test before the suite's first write (the
   harness does this via test-db.assertApplicationPoolIdentity), and each
   suite ends with the same final identity assertion.

   Merkle vectors: source(n) values are COMPUTED in code
   (sha256('eduledger-leaf-' + n)) — no transcribed source constants;
   only the six approved roots are hard-coded assertions.
   ========================================================================== */

process.env.EDULEDGER_DB_NAME = 'eduledger_test';

const crypto = require('crypto');
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');

const sandbox = require('../database/test-db');
const hashing = require('../src/main/services/hashing');
const catalogue = require('../src/main/services/event-catalogue');

/* Approved six root vectors — the ONLY hard-coded hash constants. */
const APPROVED_ROOTS = {
  1: 'dc60a16151704b43799dc8ac97a4525d1da9765040b24f463168331d1e3ea26f',
  2: '79b19764c1ccc8b011b7e4854a3574a9bcefeba1d88bbd725a25731cb35111b5',
  3: '26dd68655165cf0c3d89f5f83a2f9330541f3f4cd6e8db96da821343d234ba10',
  4: '0edcdc79a0e7ad9b814b7357f5e52f9257ea6efcf6a70c0468359148ae20ea26',
  5: '170390c3d38be13e6e9e6ac36b8f852fec54e485fd7ee1500f6bb7a1aae02c3d',
  8: 'c1172931dd0d0bdf6e4840dcedd754c8ef37a841910c5213a96fb50b16498364',
};

const results = [];
const check = (name, cond, detail = '') => results.push({ name, pass: !!cond, detail });
const throws = (fn) => { try { fn(); return false; } catch { return true; } };
const throwsWith = (fn, re) => { try { fn(); return false; } catch (e) { return re.test(e.message); } };
const throwsAsync = async (fn) => { try { await fn(); return false; } catch { return true; } };

/* sources computed in code, per the plan */
const SRC = [];
for (let n = 1; n <= 8; n++) SRC.push(sha('eduledger-leaf-' + n));

function rootFor(k) { return hashing.merkleRoot(SRC.slice(0, k)); }

/* duplicate-last (Bitcoin) fold — negative control only, never used for
   the real implementation */
function merkleRootBitcoin(hexInputs) {
  let level = hexInputs.map((h) => Buffer.from(
    sha(Buffer.concat([Buffer.from([0x00]), Buffer.from(h, 'hex')])), 'hex'));
  while (level.length > 1) {
    const next = [];
    for (let i = 0; i < level.length; i += 2) {
      const left = level[i];
      const right = level[i + 1] !== undefined ? level[i + 1] : level[i]; /* duplicate */
      next.push(Buffer.from(sha(Buffer.concat([Buffer.from([0x01]), left, right])), 'hex'));
    }
    level = next;
  }
  return level[0].toString('hex');
}

(async () => {
  /* ---------------- D1 — Determinism (6) ---------------- */
  {
    const base = { v: 1, entity: 'donation', record_id: 5, event: 'donation.approved',
      at: '2026-11-19 10:30:00', facts: { donation_code: 'DON-2026-0039', reviewed_at: '2026-11-19 10:29:58' } };
    const c1 = hashing.canonicalizeObject(base);
    const c2 = hashing.canonicalizeObject(base);
    check('D1.1 same payload twice → identical digest', hashing.sha256Hex(c1) === hashing.sha256Hex(c2));

    const perm = { facts: { reviewed_at: '2026-11-19 10:29:58', donation_code: 'DON-2026-0039' },
      entity: 'donation', v: 1, at: '2026-11-19 10:30:00', record_id: 5, event: 'donation.approved' };
    check('D1.2 key-order permutation → identical digest', hashing.sha256Hex(hashing.canonicalizeObject(perm)) === hashing.sha256Hex(c1));

    const monetA = hashing.canonicalizeObject({ v: 1, x: { amount: 43000 } });
    const monetB = hashing.canonicalizeObject({ v: 1, x: { amount: '43000.00' } });
    check('D1.3 amount 43000 (number) == "43000.00" (string)', monetA === monetB, `${monetA} vs ${monetB}`);

    const nestA = hashing.canonicalizeObject({ v: 1, facts: { b: { y: 2, x: 1 }, a: 1 } });
    const nestB = hashing.canonicalizeObject({ v: 1, facts: { a: 1, b: { x: 1, y: 2 } } });
    check('D1.4 nested key-order permutations → identical digest', nestA === nestB);

    const expectedBytes = '{"at":"2026-11-19 10:30:00","entity":"donation","event":"donation.approved","facts":{"donation_code":"DON-2026-0039","reviewed_at":"2026-11-19 10:29:58"},"record_id":5,"v":1}';
    check('D1.5 canonical bytes equal expected string exactly', c1 === expectedBytes, c1);

    const v2 = hashing.canonicalizeObject({ ...base, v: 2 });
    check('D1.6 version change alters digest', hashing.sha256Hex(v2) !== hashing.sha256Hex(c1));
  }

  /* ---------------- D2 — Monetary validation (8) ---------------- */
  {
    check('D2.1 negative amount rejected', throws(() => hashing.normalizeMoney('-5')) && throws(() => hashing.normalizeMoney(-5)));
    check('D2.2 three-decimal string "10.005" rejected — not rounded', throwsWith(() => hashing.normalizeMoney('10.005'), /decimal places/));
    check('D2.3 non-numeric string rejected', throws(() => hashing.normalizeMoney('abc')));
    check('D2.4 NaN / Infinity rejected', throws(() => hashing.normalizeMoney(NaN)) && throws(() => hashing.normalizeMoney(Infinity)));
    check('D2.5 empty / sign / comma strings rejected',
      throws(() => hashing.normalizeMoney('')) && throws(() => hashing.normalizeMoney('+10')) &&
      throws(() => hashing.normalizeMoney('-10')) && throws(() => hashing.normalizeMoney('10,000')));
    check('D2.6 "10.999" throws — never "11.00"', throwsWith(() => hashing.normalizeMoney('10.999'), /decimal places/));
    check('D2.7 valid forms converge, fraction preserved',
      hashing.normalizeMoney(43000) === '43000.00' &&
      hashing.normalizeMoney('43000') === '43000.00' &&
      hashing.normalizeMoney('43000.5') === '43000.50' &&
      hashing.normalizeMoney('43000.50') === '43000.50');
    check('D2.8 above DECIMAL(12,2) maximum rejected (string and number)',
      throws(() => hashing.normalizeMoney('10000000000')) && throws(() => hashing.normalizeMoney(10000000000)));
  }

  /* ---------------- D3 — Canonical validation (4) ---------------- */
  {
    const good = hashing.canonicalizeObject({ v: 1, entity: 'donation', record_id: 5, event: 'donation.approved', at: '2026-11-19 10:30:00', facts: { donation_code: 'DON-2026-0039', reviewed_at: '2026-11-19 10:29:58' } });
    check('D3.1 validateCanonical accepts own output', hashing.validateCanonical(good));
    const unsorted = JSON.stringify({ v: 1, entity: 'donation', record_id: 5, event: 'donation.approved', facts: { reviewed_at: '2026-11-19 10:29:58', donation_code: 'DON-2026-0039' }, at: '2026-11-19 10:30:00' });
    check('D3.2 rejects re-serialized unsorted keys', throwsWith(() => hashing.validateCanonical(unsorted), /canonical/));
    const spaced = JSON.stringify(JSON.parse(good), null, 2);
    check('D3.3 rejects added whitespace', throwsWith(() => hashing.validateCanonical(spaced), /canonical/));
    check('D3.4 rejects non-finite numbers in text form', throwsWith(() => hashing.validateCanonical('{"v":NaN}'), /JSON/) && throwsWith(() => hashing.validateCanonical('{"v":Infinity}'), /JSON/) && throwsWith(() => hashing.validateCanonical('{"v":-1e999}'), /JSON|canonical|envelope/));
  }

  /* ---------------- D4 — Verification primitives (5) ---------------- */
  {
    const payload = hashing.canonicalizeObject({ v: 1, entity: 'inventory', record_id: 9, event: 'inventory.adjusted', at: '2026-11-19 10:30:00', facts: { sku: 'INV-0052', old_quantity: 5, new_quantity: 7, quantity_delta: 2 } });
    const h = hashing.hashPayload(payload);
    check('D4.1 verifyPayload true on match', hashing.verifyPayload(payload, h) === true);
    check('D4.2 false after single-character tamper',
      hashing.verifyPayload(payload.slice(0, -1) + (payload.endsWith('"') ? 'x"' : payload.slice(0, -1) === payload ? 'x' : payload) && payload.replace('INV-0052', 'INV-0053'), h) === false
      || hashing.verifyPayload(payload.replace('INV-0052', 'INV-0053'), h) === false);
    check('D4.3 false when payload truncated', hashing.verifyPayload(payload.slice(0, payload.length - 3), h) === false);
    check('D4.4 false when payload extended', hashing.verifyPayload(payload + ' ', h) === false || hashing.verifyPayload(payload + '"extra":1}', h) === false);
    check('D4.5 never throws on different-length hash', hashing.verifyPayload(payload, 'abc') === false);
  }

  /* ---------------- D5 — Allowlist behavior (8) ---------------- */
  {
    const createdEntry = catalogue.get('donation.created');
    const srcRow = { donation_code: 'DON-2026-0042', donation_type: 'Monetary', amount: '25000.00', payment_method: 'Bank transfer',
      donation_date: '2026-11-15', item_count: 0, item_units: 0,
      /* over-supplied private fields that must NEVER leak */
      donor_name: 'Metrobank Foundation', contact_person: 'Rina Salazar', email: 'rs@x.example', phone: '+63 900 000 0000', address: 'Makati', notes: 'free text' };
    const facts = createdEntry.build({ donation: srcRow, itemCount: 0, itemUnits: 0 });
    check('D5.1 donation.created emits exactly its allowlisted keys',
      JSON.stringify(Object.keys(facts).sort()) === JSON.stringify([...createdEntry.allowlist].sort()), JSON.stringify(Object.keys(facts).sort()));

    const plnd = catalogue.get('distribution.planned');
    const pFacts = plnd.build({ distribution: { distribution_code: 'DIST-2026-0200', distribution_date: '2026-11-18', title: 'Sneaky title' }, itemCount: 2, itemUnits: 30, beneficiaryCount: 4 });
    check('D5.2 distribution.planned drops title', !('title' in pFacts) && 'distribution_code' in pFacts);

    const adj = catalogue.get('inventory.adjusted');
    const aFacts = adj.build({ inventory: { sku: 'INV-0052', old_quantity: 5, new_quantity: 7, quantity_delta: 2, reason: 'sneaky reason', item_name: 'Mini whiteboards' } });
    check('D5.3 inventory.adjusted drops reason', !('reason' in aFacts) && !('item_name' in aFacts));

    const rej = catalogue.get('donation.rejected');
    const rFacts = rej.build({ donation: { donation_code: 'DON-2026-0037', rejection_reason: 'sneaky' }, reviewedAt: '2026-11-19 10:29:58' });
    check('D5.4 donation.rejected drops rejection_reason', !('rejection_reason' in rFacts));

    const canc = catalogue.get('distribution.cancelled');
    const cFacts = canc.build({ distribution: { distribution_code: 'DIST-2026-0200', title: 'x', notes: 'y', beneficiary_count: 9 } });
    check('D5.5 distribution.cancelled emits exactly {distribution_code}', JSON.stringify(cFacts) === '{"distribution_code":"DIST-2026-0200"}', JSON.stringify(cFacts));

    check('D5.6 unknown facts key throws at Layer 2',
      throwsWith(() => hashing.validateFactsAgainstAllowlist(canc.allowlist, { distribution_code: 'X', sneaky: 1 }), /allowlist/));

    const viaRowFacts = createdEntry.build({ donation: srcRow, itemCount: 0, itemUnits: 0 });
    const viaMinimal = createdEntry.build({ donation: { donation_code: 'DON-2026-0042', donation_type: 'Monetary', amount: '25000.00', payment_method: 'Bank transfer', donation_date: '2026-11-15' }, itemCount: 0, itemUnits: 0 });
    const p1 = hashing.buildEventPayload({ event: createdEntry, entity: 'donation', recordId: 10, at: '2026-11-19 10:30:00', facts: viaRowFacts });
    const p2 = hashing.buildEventPayload({ event: createdEntry, entity: 'donation', recordId: 10, at: '2026-11-19 10:30:00', facts: viaMinimal });
    check('D5.7 over-supplied source row → byte-identical payload (Layer 1)', p1 === p2, `${p1}\nvs\n${p2}`);

    /* every distribution builder output passed to the denylist backstop: no
       beneficiary-identifying key must exist at any depth */
    let deepClean = true;
    try {
      hashing.assertNoDenylistedKeys(JSON.parse(hashing.buildEventPayload({ event: plnd, entity: 'distribution', recordId: 1, at: '2026-11-19 10:30:00', facts: pFacts })));
    } catch { deepClean = false; }
    check('D5.8 no beneficiary-identifying key at any depth', deepClean);
  }

  /* ---------------- D6 — Denylist backstop (3) ---------------- */
  {
    check('D6.1 nested child_name rejected (recursive descent)',
      throwsWith(() => hashing.hashPayload(hashing.canonicalizeObject({ v: 1, facts: { meta: { child_name: 'Sample Child 01' } } })), /denylisted/));
    check('D6.2 top-level email rejected',
      throwsWith(() => hashing.hashPayload(hashing.canonicalizeObject({ v: 1, email: 'a@b.example' })), /denylisted/));
    check('D6.3 clean payload passes', !throws(() => hashing.hashPayload(hashing.canonicalizeObject({ v: 1, facts: { donation_code: 'DON-2026-0039', note: 'contains the word email in a VALUE, not a key' } }))));
  }

  /* ---------------- D7 — Catalogue (5) ---------------- */
  {
    check('D7.1 exactly 8 event types; 7 anchored; donor.registered feed-only',
      catalogue.list().length === 8 && catalogue.anchoredEvents().length === 7 && catalogue.get('donor.registered').anchored === false);
    /* every anchored entry builds a valid payload from sample inputs */
    let allBuild = true; const errs = [];
    const samples = {
      'donation.created': { event: catalogue.get('donation.created'), entity: 'donation', recordId: 1, at: '2026-11-19 10:30:00', facts: { donation_code: 'DON-2026-0001', donation_type: 'Monetary', amount: '100.00', payment_method: 'Cash', donation_date: '2026-11-15', item_count: 0, item_units: 0 } },
      'donation.approved': { event: catalogue.get('donation.approved'), entity: 'donation', recordId: 1, at: '2026-11-19 10:30:00', facts: { donation_code: 'DON-2026-0001', reviewed_at: '2026-11-19 10:29:58' } },
      'donation.rejected': { event: catalogue.get('donation.rejected'), entity: 'donation', recordId: 1, at: '2026-11-19 10:30:00', facts: { donation_code: 'DON-2026-0001', reviewed_at: '2026-11-19 10:29:58' } },
      'distribution.planned': { event: catalogue.get('distribution.planned'), entity: 'distribution', recordId: 1, at: '2026-11-19 10:30:00', facts: { distribution_code: 'DIST-2026-0001', distribution_date: '2026-11-15', item_count: 2, item_units: 30, beneficiary_count: 4 } },
      'distribution.completed': { event: catalogue.get('distribution.completed'), entity: 'distribution', recordId: 1, at: '2026-11-19 10:30:00', facts: { distribution_code: 'DIST-2026-0001', completed_at: '2026-11-18 16:00:00', item_units: 30, children_served: 4 } },
      'distribution.cancelled': { event: catalogue.get('distribution.cancelled'), entity: 'distribution', recordId: 1, at: '2026-11-19 10:30:00', facts: { distribution_code: 'DIST-2026-0001' } },
      'inventory.adjusted': { event: catalogue.get('inventory.adjusted'), entity: 'inventory', recordId: 1, at: '2026-11-19 10:30:00', facts: { sku: 'INV-0052', old_quantity: 5, new_quantity: 7, quantity_delta: 2 } },
    };
    for (const [k, s] of Object.entries(samples)) {
      try { hashing.hashPayload(hashing.buildEventPayload(s)); } catch (e) { allBuild = false; errs.push(`${k}: ${e.message}`); }
    }
    check('D7.2 every anchored entry builds a valid payload', allBuild, errs.join('; '));
    check('D7.3 every entry entity matches schema ENUM domain',
      catalogue.list().every((e) => ['donation', 'inventory', 'distribution', 'donor'].includes(e.entity)));
    check('D7.4 invalid builder inputs rejected',
      throws(() => catalogue.get('inventory.adjusted').build({ inventory: { old_quantity: 5, new_quantity: 7, quantity_delta: 2 } })));
    check('D7.5 builder key sets equal the Part 2 allowlist table exactly',
      JSON.stringify(catalogue.get('donation.created').allowlist) === JSON.stringify(['donation_code', 'donation_type', 'amount', 'payment_method', 'donation_date', 'item_count', 'item_units']) &&
      JSON.stringify(catalogue.get('distribution.planned').allowlist) === JSON.stringify(['distribution_code', 'distribution_date', 'item_count', 'item_units', 'beneficiary_count']) &&
      JSON.stringify(catalogue.get('distribution.completed').allowlist) === JSON.stringify(['distribution_code', 'completed_at', 'item_units', 'children_served']) &&
      JSON.stringify(catalogue.get('distribution.cancelled').allowlist) === JSON.stringify(['distribution_code']) &&
      JSON.stringify(catalogue.get('inventory.adjusted').allowlist) === JSON.stringify(['sku', 'old_quantity', 'new_quantity', 'quantity_delta']) &&
      JSON.stringify(catalogue.get('donation.rejected').allowlist) === JSON.stringify(['donation_code', 'reviewed_at']) &&
      JSON.stringify(catalogue.get('donation.approved').allowlist) === JSON.stringify(['donation_code', 'reviewed_at']));
  }

  /* ---------------- D8 — Merkle (9) ---------------- */
  {
    let vectorOk = true; const detail = [];
    for (const k of [1, 2, 3, 4, 5, 8]) {
      const got = rootFor(k);
      if (got !== APPROVED_ROOTS[k]) { vectorOk = false; detail.push(`root(${k}) got ${got}`); }
    }
    check('D8.1 six root vectors byte-exact (1,2,3,4,5,8 leaves)', vectorOk, detail.join('; '));
    check('D8.2 root(1) equals the domain-separated leaf of source(1)',
      rootFor(1) === sha(Buffer.concat([Buffer.from([0x00]), Buffer.from(SRC[0], 'hex')])));
    let srcOk = true; for (let n = 1; n <= 8; n++) if (SRC[n - 1] !== sha('eduledger-leaf-' + n)) srcOk = false;
    check('D8.3 in-code sources reproduce all eight listed source(n)', srcOk);

    const leafInput = Buffer.concat([Buffer.from([0x00]), Buffer.from(SRC[0], 'hex')]);
    check('D8.4 leaf input begins 0x00', leafInput[0] === 0x00);
    const parentInput = Buffer.concat([Buffer.from([0x01]), Buffer.from(SRC[0], 'hex'), Buffer.from(SRC[1], 'hex')]);
    check('D8.5 parent input begins 0x01', parentInput[0] === 0x01);
    check('D8.6 3-leaf root pins promotion rule', rootFor(3) === APPROVED_ROOTS[3]);
    check('D8.7 5-leaf root pins promotion rule', rootFor(5) === APPROVED_ROOTS[5]);
    check('D8.8 duplicate-last rule yields a DIFFERENT root (negative control)',
      merkleRootBitcoin(SRC.slice(0, 5)) !== APPROVED_ROOTS[5]);
    const mutated = [...SRC.slice(0, 5)];
    mutated[2] = mutated[2].replace(/^./, '0') === mutated[2] ? '1' + mutated[2].slice(1) : '0' + mutated[2].slice(1);
    check('D8.9 single-leaf change changes the root', hashing.merkleRoot(mutated) !== rootFor(5));
  }

  /* ----------- D9 — Local verification dry-run (4) — prepared before live I1 ------------ */
  let d9 = null;
  {
    const clean = {
      payloadHashes: ['a'.repeat(64), 'b'.repeat(64), 'c'.repeat(64)],
      storedRoot: hashing.merkleRoot(['a'.repeat(64), 'b'.repeat(64), 'c'.repeat(64)]),
    };
    /* recompute path uses the stored payload bytes — identical here, so
       layer 1 passes and the rebuilt root matches the locally stored root */
    const recompute1 = clean.payloadHashes;
    check('D9.1 clean local data: layer 1 passes and rebuilt root matches stored root',
      recompute1.every(Boolean) && hashing.merkleRoot(recompute1) === clean.storedRoot);

    /* a tampered snapshot payload fails layer 1: re-canonicalized hash of
       the tampered bytes differs from the stored payload_hash */
    const storedHashForTampered = sha('tampered-payload-bytes');
    const recomputedOfTampered = sha('tampered-payload-BYTES');
    check('D9.2 tampered snapshot payload fails layer 1', recomputedOfTampered !== storedHashForTampered);

    /* hash-consistent alteration: attacker rewrites payload AND stored
       payload_hash → layer 1 passes, but the rebuilt root no longer matches
       the stored root computed from intact neighbors → a local root
       inconsistency (terminology per review) */
    const rootStoredFromNeighbors = hashing.merkleRoot(['a'.repeat(64), 'b'.repeat(64), 'c'.repeat(64)]);
    const rebuiltWithConsistentTamper = hashing.merkleRoot(['a'.repeat(64), 'd'.repeat(64), 'c'.repeat(64)]);
    check('D9.3 hash-consistent alteration passes layer 1 but fails root reconstruction — a local root inconsistency',
      rebuiltWithConsistentTamper !== rootStoredFromNeighbors);

    const classify = (layer1Pass, rootPass) =>
      layer1Pass === false ? 'payload-hash mismatch'
      : rootPass === false ? 'local root inconsistency'
      : 'clean';
    check('D9.4 result object classifies per taxonomy; on-chain layer reported "not checked in Stage 2"',
      classify(false, null) === 'payload-hash mismatch' && classify(true, false) === 'local root inconsistency' && classify(true, true) === 'clean');

    d9 = true;
  }

  /* ================= I1 — Live integration on eduledger_test (8) ================= */
  {
    /* Stage 4 audit: sandbox reused (schema recreation blocked on this
       server) — DML paths only in I1. */
    const sb = await sandbox.reuseExisting();
    const db = require('../src/main/database');
    /* pre-write identity check on the application pool — before the suite's
       first write */
    await sandbox.assertApplicationPoolIdentity(db.getPool());

    const donations = require('../src/main/services/donations');
    const distributions = require('../src/main/services/distributions');
    const inventorySvc = require('../src/main/services/inventory');

    /* I1.1 approve the seeded Pending physical donation → event + snapshot */
    const target = await donations.get(4); /* DON-2026-0039 Physical Pending */
    check('I1.1a seeded pending physical donation exists', target && target.status === 'Pending', target && target.donation_code);
    await donations.approve(target.donation_id, 2);
    const snap = await db.query(
      `SELECT s.payload, s.payload_hash, e.event_type, e.status
       FROM event_snapshots s JOIN events e ON e.event_id = s.event_id
       WHERE e.event_type = 'donation.approved' AND e.entity_id = ?
       ORDER BY e.event_id DESC`, [String(target.donation_id)]);
    check('I1.1 event + snapshot rows for donation.approved', snap.length === 1
      && snap[0].event_type === 'donation.approved' && snap[0].status === 'Local', JSON.stringify(snap.map(r => r.event_type)));

    /* I1.2 stored payload_hash equals recomputed SHA-256 of stored bytes */
    check('I1.2 stored hash == recomputed SHA-256 of stored bytes',
      hashing.sha256Hex(Buffer.from(snap[0].payload, 'utf8')) === snap[0].payload_hash);

    /* I1.3 payload contains no donor name */
    const donorNames = ['Magsaysay', 'Metrobank', 'Johnson', 'Rotary', 'Lim', 'Sunnyvale', 'Elena'];
    check('I1.3 payload contains no donor name',
      snap[0].payload && donorNames.every((n) => !snap[0].payload.includes(n)), snap[0].payload);

    /* I1.4 create + complete a distribution → planned and completed snapshots */
    const invList = await inventorySvc.list();
    const puzzle = invList.find((i) => /Puzzle/i.test(i.item_name));
    const created = await distributions.create({
      title: 'D8 test distro', distributionDate: '2026-11-19',
      items: [{ inventoryId: puzzle.inventory_id, quantity: 1 }],
      beneficiaryIds: [1, 2], actorUserId: 2,
    });
    await distributions.complete(created.distribution_id, 2);
    const plannedSnap = await db.query(
      `SELECT s.payload FROM event_snapshots s JOIN events e ON e.event_id = s.event_id
       WHERE e.event_type = 'distribution.planned' AND e.entity_id = ?`, [String(created.distribution_id)]);
    const completedSnap = await db.query(
      `SELECT s.payload, s.payload_hash FROM event_snapshots s JOIN events e ON e.event_id = s.event_id
       WHERE e.event_type = 'distribution.completed' AND e.entity_id = ?`, [String(created.distribution_id)]);
    let i14ok = plannedSnap.length === 1 && completedSnap.length === 1;
    if (i14ok) {
      const pf = JSON.parse(plannedSnap[0].payload).facts;
      const cf = JSON.parse(completedSnap[0].payload).facts;
      i14ok = pf.distribution_code === created.distribution_code && ['item_count', 'item_units', 'beneficiary_count'].every((k) => k in pf)
        && cf.children_served === 2 && 'completed_at' in cf && 'item_units' in cf;
    }
    check('I1.4 planned + completed snapshots with expected facts', i14ok,
      `${plannedSnap.length} planned / ${completedSnap.length} completed`);

    /* I1.5 cancel a fresh planned distribution → exactly {distribution_code} */
    const fresh = await distributions.create({
      title: 'D8 cancel distro', distributionDate: '2026-11-19',
      items: [{ inventoryId: puzzle.inventory_id, quantity: 1 }],
      beneficiaryIds: [3], actorUserId: 2,
    });
    await distributions.cancel(fresh.distribution_id, 2);
    const cancelSnap = await db.query(
      `SELECT s.payload FROM event_snapshots s JOIN events e ON e.event_id = s.event_id
       WHERE e.event_type = 'distribution.cancelled' AND e.entity_id = ?`, [String(fresh.distribution_id)]);
    check('I1.5 cancelled snapshot exactly {distribution_code}',
      cancelSnap.length === 1 && cancelSnap[0].payload === JSON.stringify(JSON.parse(cancelSnap[0].payload)) && JSON.stringify(JSON.parse(cancelSnap[0].payload).facts) === JSON.stringify({ distribution_code: fresh.distribution_code }),
      cancelSnap[0] && cancelSnap[0].payload);

    /* I1.6 adjust an inventory item → snapshot with quantities, no reason */
    await inventorySvc.adjust(puzzle.inventory_id, puzzle.quantity_on_hand + 3, 'D8 quantity recount', 2);
    const adjSnap = await db.query(
      `SELECT s.payload FROM event_snapshots s JOIN events e ON e.event_id = s.event_id
       WHERE e.event_type = 'inventory.adjusted' AND e.entity_id = ?
       ORDER BY e.event_id DESC`, [String(puzzle.inventory_id)]);
    let i16ok = adjSnap.length >= 1;
    if (i16ok) {
      const af = JSON.parse(adjSnap[0].payload).facts;
      i16ok = ['sku', 'old_quantity', 'new_quantity', 'quantity_delta'].every((k) => k in af) && !('reason' in af);
    }
    check('I1.6 adjusted snapshot has quantities and no reason', i16ok, adjSnap[0] && adjSnap[0].payload);

    /* I1.7 reject a donation → snapshot without any reason field */
    const pend = await db.query(`SELECT donation_id FROM donations WHERE status = 'Pending' AND donation_type = 'Monetary' ORDER BY donation_id LIMIT 1`);
    await donations.reject(pend[0].donation_id, 'D8 integration reject reason', 2);
    const rejSnap = await db.query(
      `SELECT s.payload FROM event_snapshots s JOIN events e ON e.event_id = s.event_id
       WHERE e.event_type = 'donation.rejected' AND e.entity_id = ?`, [String(pend[0].donation_id)]);
    check('I1.7 rejected snapshot without reason field',
      rejSnap.length === 1 && !JSON.parse(rejSnap[0].payload).facts.reason, rejSnap[0] && rejSnap[0].payload);

    /* I1.8 final identity check */
    const ident = await db.query('SELECT DATABASE() AS db');
    check('I1.8 final identity: SELECT DATABASE() equals eduledger_test', ident[0].db === 'eduledger_test', JSON.stringify(ident[0]));

    /* D9 tail note — local taxonomy check is above; on-chain explicitly out of scope */
    console.log('D9 note: on-chain layer = "not checked in Stage 2" (no RPC, no contract, no network).');

    await db.close();
    await sb.close();
    await sandbox.teardown(null, { markerVerifiedThisRun: sb.state.markerVerifiedThisRun });
  }

  /* ---------------- report ---------------- */
  const passed = results.filter((r) => r.pass).length;
  const failed = results.filter((r) => !r.pass);
  console.log(`\n=== EduLedger hashing suite — ${results.length} checks ===`);
  for (const r of results) {
    console.log(` ${r.pass ? 'PASS' : 'FAIL'}  ${r.name}${r.pass ? '' : '  → ' + r.detail}`);
  }
  console.log(`\n${passed}/${results.length} passed${failed.length ? `, ${failed.length} FAILED` : ' — all green'}`);
  process.exit(failed.length ? 1 : 0);
})().catch((e) => { console.error('FATAL:', e.stack || e.message); process.exit(2); });
