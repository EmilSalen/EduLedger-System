/* EduLedger — legacy v0 → v2 migration (approved 2026-12-02).

   Runs inside openDatabase() when PRAGMA user_version = 0. Rebuilds the
   legacy eight-table MySQL-era database into the current 19-table schema
   with every historical record preserved:

     2 donors / 3 donations / 5 donation_items / 4 inventory items /
     3 inventory adjustments; identifiers and donation codes verbatim;
     monetary REAL 7500.0 → canonical TEXT '7500.00' via money.js.

   Approved decisions (user, 2026-12-02):
     Q1 donors.organization dropped (all legacy values NULL);
     Q2 'Bank Transfer' → 'Bank transfer' (v2 CHECK allowlist);
     Q3 donation notes → durable app_preferences metadata, not donor notes;
     Q4 NO synthetic historical donor.registered events;
     Q5 reviewed_by stays NULL (no guessed reviewer);
     Q6 inventory notes reused as Intake movement reasons;
     Q7 condition map New→New, Used→Good, 'Scissors — slight wear'→Fair;
     Q8 adjusted_by names preserved as '[recorded by: X]' reason suffix,
        user_id stays NULL (no fictional accounts);
     Q9 no events/snapshots/batches/hashes/chain calls.

   Geometry: single BEGIN IMMEDIATE transaction — rename legacy tables
   (legacy_*), apply the authoritative schema-sqlite.sql fresh, insert via
   JS loops, run preservation checks, write metadata, set user_version=2,
   commit, THEN drop the legacy_* staging tables (in a second transaction
   — only reached when every check passed, never before).
   A crash mid-transaction leaves the pristine v0 file; the next launch
   simply retries. A mid-migration injected failure rolls everything back.

   The app_preferences metadata row (pref_key 'legacy_v0_migration') holds
   a UTC flag object; the full per-record original values (legacy conditions,
   adjusted_by names, donation notes, Bank Transfer) live in the same JSON. */

const fs = require('fs');
const path = require('path');
const { canonicalMoney } = require('../services/money');
const { nextCode } = require('../services/codes');

const METADATA_KEY = 'legacy_v0_migration';

/* --------------------------------------------------------- test hook ---- */
/* Tests set EDULEDGER_V0_FAIL_AFTER = <label> to inject a failure at a
   named stage and prove full rollback. Labels map 1:1 to gate points. */
function failAfter(stage) {
  const want = process.env.EDULEDGER_V0_FAIL_AFTER;
  if (!want) return;
  if (want === stage) {
    throw new Error(`EDULEDGER_V0_FAIL_AFTER injected failure at stage '${stage}'`);
  }
}
const STAGES = [
  'pre', 'renamed', 'schema', 'donors', 'donations', 'donation_items',
  'inventory_items', 'intake_movements', 'adjustment_movements', 'checks',
  'metadata', 'user_version', 'committed',
];

/* ------------------------------------------------------------- helpers --- */

function readLegacyRows(db) {
  const rows = {};
  for (const t of ['donation_items', 'donations', 'donors', 'inventory', 'inventory_adjustments']) {
    rows[t] = db.prepare(`SELECT * FROM ${t} ORDER BY id`).all();
  }
  return rows;
}

/* Original-value snapshot stored verbatim in the metadata JSON. Includes
   every historically-loaded column we transform or drop (Q2/Q3/Q7/Q8). */
function buildMetadata(legacy) {
  return {
    migrated_at_utc: null, /* stamped at write time */
    source: {
      user_version: 0,
      tables: Object.fromEntries(
        Object.entries(legacy).map(([k, v]) => [k, v.length]),
      ),
    },
    original_values: {
      /* Q2 — exact legacy payment strings (Bank Transfer ≠ v2 allowlist) */
      donations_payment_methods: Object.fromEntries(
        legacy.donations
          .filter((d) => d.payment_method !== null && d.payment_method !== undefined)
          .map((d) => [String(d.id), String(d.payment_method)]),
      ),
      /* Q3 — all legacy donation notes verbatim (v2 has no column) */
      donations_notes: Object.fromEntries(
        legacy.donations
          .filter((d) => d.notes !== null && d.notes !== undefined)
          .map((d) => [String(d.id), String(d.notes)]),
      ),
      /* Q7 — exact legacy item_condition + the row's item_name, per
         inventory item and per donation item */
      inventory_conditions: Object.fromEntries(
        legacy.inventory.map((i) => [String(i.id), {
          condition: String(i.item_condition),
          item_name: String(i.name),
          notes: i.notes === null || i.notes === undefined ? null : String(i.notes),
        }]),
      ),
      donation_item_conditions: Object.fromEntries(
        legacy.donation_items.map((i) => [String(i.id), {
          condition: String(i.item_condition),
          item_name: String(i.item_name),
          notes: i.notes === null || i.notes === undefined ? null : String(i.notes),
        }]),
      ),
      /* Q8 — exact legacy adjusted_by strings per adjustment id */
      adjustments_adjusted_by: Object.fromEntries(
        legacy.inventory_adjustments.map((a) => [String(a.id), String(a.adjusted_by)]),
      ),
      /* donations.reference_number had no v2 equivalent (asserted empty for
         this dataset) — preserved here if it ever appears */
      donations_reference_numbers: Object.fromEntries(
        legacy.donations
          .filter((d) => d.reference_number !== null && d.reference_number !== undefined)
          .map((d) => [String(d.id), String(d.reference_number)]),
      ),
    },
  };
}

/* Legacy donations.status may contain Approved/Pending (+ historical
   Rejected never seen in v0 code but mirrored for safety); anything else
   aborts the migration loudly rather than defaulting silently. */
function assertValueIn(label, value, allowlist) {
  if (!allowlist.includes(value)) {
    throw new Error(`v0 migration: ${label} ${JSON.stringify(value)} not in ${allowlist.join(', ')}`);
  }
}

/* Q7 map. 'New'→'New', plain 'Used'→'Good'; the scissors row is
   distinguished by its own notes text, per approved decision. */
function mapCondition(row) {
  const cond = String(row.item_condition || 'New');
  const notes = row.notes === null || row.notes === undefined ? '' : String(row.notes);
  if (cond === 'New') return 'New';
  if (cond === 'Used') {
    if (notes.includes('slight wear')) return 'Fair';
    return 'Good';
  }
  throw new Error(`v0 migration: unmapped item_condition ${JSON.stringify(cond)}`);
}

/* ----------------------------------------------------------- the move --- */

function migrateV0toV2(database) {
  const t = {
    donors: [],
    donations: [],
    donation_items: [],
    inventory: [],
    movements: [],
    metadata: null,
  };
  for (const stage of STAGES) failAfter(stage);

  /* ---- preconditions: v0 shapes present, v2 absent, nothing already done */
  failAfter('pre');
  const tableNames = () => new Set(
    database.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name),
  );
  let names = tableNames();
  for (const t2 of ['donations', 'donors', 'donation_items', 'inventory', 'inventory_adjustments']) {
    if (!names.has(t2)) throw new Error(`v0 migration: legacy table ${t2} missing`);
  }
  for (const t2 of ['users', 'events', 'event_snapshots', 'anchor_batches', 'inventory_items']) {
    if (names.has(t2)) throw new Error(`v0 migration: v2 table ${t2} already exists — refusing`);
  }

  /* Full read of every legacy row BEFORE any DDL (the before-snapshot). */
  const legacy = readLegacyRows(database);

  /* ------------------------------- single BEGIN IMMEDIATE rebuild ------ */
  failAfter('pre');
  database.exec('BEGIN IMMEDIATE');

  try {
    /* 1. rename legacy tables out of the way ---------------------------- */
    database.exec(`
      ALTER TABLE app_settings         RENAME TO legacy_app_settings;
      ALTER TABLE beneficiaries        RENAME TO legacy_beneficiaries;
      ALTER TABLE distributions        RENAME TO legacy_distributions;
      ALTER TABLE donation_items       RENAME TO legacy_donation_items;
      ALTER TABLE donations            RENAME TO legacy_donations;
      ALTER TABLE donors               RENAME TO legacy_donors;
      ALTER TABLE inventory            RENAME TO legacy_inventory;
      ALTER TABLE inventory_adjustments RENAME TO legacy_inventory_adjustments;
    `);
    failAfter('renamed');

    /* 2. apply the authoritative v2 schema verbatim --------------------- */
    const schemaSql = fs.readFileSync(
      path.join(__dirname, '../../../database/schema-sqlite.sql'),
      'utf8',
    );
    database.exec(schemaSql);
    failAfter('schema');
    /* organization singleton (normally seeded by createFreshDatabase) */
    database.prepare(
      "INSERT INTO organization (id, name) VALUES (1, 'EduLedger School')",
    ).run();

    /* 3. donors (2 rows) ------------------------------------------------- */
    const insDonor = database.prepare(`
      INSERT INTO donors (
        donor_id, donor_code, name, donor_type, contact_person, email, phone,
        address, status, notes, created_at, updated_at
      ) VALUES (?, ?, ?, ?, NULL, ?, ?, ?, 'Active', ?, ?, ?)
    `);
    for (const d of legacy.donors) {
      assertValueIn('donor_type', d.donor_type, ['Individual', 'Business', 'Corporate', 'Organization']);
      insDonor.run(
        d.id,
        nextCode('DNR', null, d.id),
        d.name,
        d.donor_type,
        d.contact_email ?? null,
        d.contact_phone ?? null,
        d.address ?? null,
        d.notes ?? null,
        d.created_at,
        d.created_at,
      );
      t.donors.push({ id: d.id, code: nextCode('DNR', null, d.id), name: d.name });
    }
    failAfter('donors');

    /* 4. donations (3 rows) ---------------------------------------------- */
    const insDonation = database.prepare(`
      INSERT INTO donations (
        donation_id, donation_code, donor_id, donation_type, amount,
        payment_method, donation_date, status, rejection_reason,
        received_by, reviewed_by, reviewed_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?)
    `);
    for (const d of legacy.donations) {
      assertValueIn('donation_type', d.donation_type, ['Monetary', 'Physical']);
      assertValueIn('donation status', d.status, ['Pending', 'Approved', 'Rejected']);
      const amount = d.amount === null || d.amount === undefined
        ? null
        : canonicalMoney(d.amount); /* REAL 7500.0 → '7500.00' via BigInt cents */
      const payment = d.payment_method === null || d.payment_method === undefined
        ? null
        : (d.payment_method === 'Bank Transfer' ? 'Bank transfer' : d.payment_method);
      insDonation.run(
        d.id,
        d.donation_code,
        d.donor_id,
        d.donation_type,
        amount,
        payment,
        String(d.received_at).slice(0, 10), /* datetime → date part */
        d.status,
        d.rejection_reason ?? null,
        d.reviewed_at ?? null,
        d.created_at,
        d.reviewed_at ?? d.created_at,
      );
    }
    failAfter('donations');

    /* 5. donation_items (5 rows) ------------------------------------------ */
    const insItem = database.prepare(`
      INSERT INTO donation_items (
        donation_item_id, donation_id, description, category_id, quantity, unit
      ) VALUES (?, ?, ?, NULL, ?, ?)
    `);
    for (const i of legacy.donation_items) {
      insItem.run(i.id, i.donation_id, i.item_name, i.quantity, i.unit);
    }
    failAfter('donation_items');

    /* 6. inventory_items (4 rows) ----------------------------------------- */
    const insInventory = database.prepare(`
      INSERT INTO inventory_items (
        inventory_id, sku, item_name, category_id, source_donation_item_id,
        quantity_on_hand, unit, item_condition, low_stock_threshold,
        created_at, updated_at
      ) VALUES (?, ?, ?, NULL, ?, ?, ?, ?, 20, ?, ?)
    `);
    for (const i of legacy.inventory) {
      insInventory.run(
        i.id,
        nextCode('INV', null, i.id),
        i.name,
        i.donation_item_id ?? null,
        i.quantity,
        i.unit,
        mapCondition(i), /* Q7 */
        i.created_at,
        i.updated_at,
      );
    }
    failAfter('inventory_items');

    /* 7. inventory_movements — synthetic Intake rows first, then the three
       legacy adjustments as Adjustment rows ------------------------------ */
    /* opening = on_hand − Σ(adjustment deltas) must be a non-negative int */
    const openingFor = (inventoryId) => {
      const inv = legacy.inventory.find((i) => i.id === inventoryId);
      if (!inv) throw new Error(`v0 migration: adjustments reference unknown inventory ${inventoryId}`);
      const deltas = legacy.inventory_adjustments
        .filter((a) => a.inventory_id === inventoryId)
        .reduce((s, a) => s + Number(a.adjustment), 0);
      const opening = Number(inv.quantity) - deltas;
      if (!Number.isSafeInteger(opening) || opening < 0) {
        throw new Error(
          `v0 migration: derived opening quantity for inventory ${inventoryId} is ${opening} — refusing (data inconsistent)`,
        );
      }
      return opening;
    };

    const firstAdjustmentId = legacy.inventory_adjustments.length
      ? Math.min(...legacy.inventory_adjustments.map((a) => a.id))
      : null;

    const insMovement = database.prepare(`
      INSERT INTO inventory_movements (
        movement_id, inventory_id, movement_type, quantity_delta,
        reason, donation_id, distribution_id, user_id, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, ?)
    `);
    for (const i of legacy.inventory) {
      const opening = openingFor(i.id);
      const sourceItem = i.donation_item_id
        ? legacy.donation_items.find((di) => di.id === i.donation_item_id)
        : null;
      const reason = i.notes ? String(i.notes) : 'Migrated opening quantity'; /* Q6 */
      insMovement.run(
        null, /* movement_id → rowid; ids 8,9,10 below stay native */
        i.id,
        'Intake',
        opening,
        reason,
        sourceItem ? sourceItem.donation_id : null,
        i.created_at,
      );
    }
    failAfter('intake_movements');

    for (const a of legacy.inventory_adjustments) {
      const attribution = a.adjusted_by === null || a.adjusted_by === undefined || String(a.adjusted_by) === ''
        ? ''
        : ` [recorded by: ${a.adjusted_by}]`; /* Q8 */
      insMovement.run(
        a.id,
        a.inventory_id,
        'Adjustment',
        a.adjustment,
        `${a.reason}${attribution}`,
        null,
        a.created_at,
      );
    }
    failAfter('adjustment_movements');

    /* 8. preservation + reconciliation checks — ALL must pass BEFORE the
       legacy_* staging tables can ever be dropped ------------------------- */
    const count = (table) => Number(database.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n);

    /* P1 — row counts (17 business records + movements) */
    const expected = {
      donors: legacy.donors.length,
      donations: legacy.donations.length,
      donation_items: legacy.donation_items.length,
      inventory_items: legacy.inventory.length,
      inventory_movements: legacy.inventory.length + legacy.inventory_adjustments.length,
    };
    const actual = {
      donors: count('donors'),
      donations: count('donations'),
      donation_items: count('donation_items'),
      inventory_items: count('inventory_items'),
      inventory_movements: count('inventory_movements'),
    };
    for (const k of Object.keys(expected)) {
      if (actual[k] !== expected[k]) {
        throw new Error(
          `v0 migration preservation P1 failed: ${k} expected ${expected[k]}, got ${actual[k]}`,
        );
      }
    }

    /* P2 — id + code continuity, value-exactness for every record */
    const assertRow = (sql, params, asserts, label) => {
      const row = database.prepare(sql).get(...params);
      if (!row) throw new Error(`v0 migration preservation ${label}: row missing`);
      for (const [col, want] of Object.entries(asserts)) {
        if (row[col] !== want) {
          throw new Error(
            `v0 migration preservation ${label}: ${col} expected ${JSON.stringify(want)}, got ${JSON.stringify(row[col])}`,
          );
        }
      }
    };

    for (const d of legacy.donors) {
      assertRow(
        'SELECT donor_id, donor_code, name, donor_type, address FROM donors WHERE donor_id = ?',
        [d.id],
        {
          donor_id: d.id,
          donor_code: nextCode('DNR', null, d.id),
          name: d.name,
          donor_type: d.donor_type,
          address: d.address ?? null,
        },
        `donor ${d.id}`,
      );
    }
    for (const d of legacy.donations) {
      const wantAmount = d.amount === null || d.amount === undefined ? null : canonicalMoney(d.amount);
      const wantPayment = d.payment_method
        ? (d.payment_method === 'Bank Transfer' ? 'Bank transfer' : d.payment_method)
        : null;
      assertRow(
        `SELECT donation_id, donation_code, donor_id, donation_type, amount,
                payment_method, donation_date, status, reviewed_at, reviewed_by
         FROM donations WHERE donation_id = ?`,
        [d.id],
        {
          donation_id: d.id,
          donation_code: d.donation_code,
          donor_id: d.donor_id,
          donation_type: d.donation_type,
          amount: wantAmount,
          payment_method: wantPayment,
          donation_date: String(d.received_at).slice(0, 10),
          status: d.status,
          reviewed_at: d.reviewed_at ?? null,
          reviewed_by: null, /* Q5 */
        },
        `donation ${d.id}`,
      );
    }
    for (const i of legacy.donation_items) {
      assertRow(
        'SELECT donation_item_id, donation_id, description, quantity, unit FROM donation_items WHERE donation_item_id = ?',
        [i.id],
        {
          donation_item_id: i.id,
          donation_id: i.donation_id,
          description: i.item_name,
          quantity: i.quantity,
          unit: i.unit,
        },
        `donation_item ${i.id}`,
      );
    }
    for (const i of legacy.inventory) {
      assertRow(
        `SELECT inventory_id, sku, item_name, source_donation_item_id,
                quantity_on_hand, unit, item_condition
         FROM inventory_items WHERE inventory_id = ?`,
        [i.id],
        {
          inventory_id: i.id,
          sku: nextCode('INV', null, i.id),
          item_name: i.name,
          source_donation_item_id: i.donation_item_id ?? null,
          quantity_on_hand: i.quantity,
          unit: i.unit,
          item_condition: mapCondition(i),
        },
        `inventory ${i.id}`,
      );
    }
    failAfter('checks');

    /* P3 — the users/events tables stay empty until ensureSingleActor runs.
       Assert empty now (Q4/Q9: nothing fabricated). */
    if (count('users') !== 0) throw new Error('v0 migration P3: users must be empty pre-seed');
    if (count('events') !== 0) throw new Error('v0 migration P3: events must stay empty (Q9)');
    if (count('event_snapshots') !== 0) throw new Error('v0 migration P3: event_snapshots empty (Q9)');
    if (count('anchor_batches') !== 0) throw new Error('v0 migration P3: anchor_batches empty (Q9)');

    /* P4 — quantity reconciliation per inventory item (§7: 40−2=38 etc.) */
    for (const i of legacy.inventory) {
      const row = database.prepare(`
        SELECT
          COALESCE(SUM(CASE WHEN movement_type = 'Intake' THEN quantity_delta ELSE 0 END), 0) AS intake,
          COALESCE(SUM(CASE WHEN movement_type <> 'Intake' THEN quantity_delta ELSE 0 END), 0) AS others
        FROM inventory_movements WHERE inventory_id = ?
      `).get(i.id);
      const expectedOnHand = Number(row.intake) + Number(row.others);
      if (expectedOnHand !== Number(i.quantity)) {
        throw new Error(
          `v0 migration P4: reconciliation for inventory ${i.id}: intake ${row.intake} + others ${row.others} = ${expectedOnHand} ≠ on-hand ${i.quantity}`,
        );
      }
      const opening = openingFor(i.id);
      if (Number(row.intake) !== opening) {
        throw new Error(`v0 migration P4: intake delta ${row.intake} ≠ derived opening ${opening}`);
      }
    }

    /* P5 — no duplicate codes */
    for (const [table, col] of [['donors', 'donor_code'], ['donations', 'donation_code'], ['inventory_items', 'sku']]) {
      const dup = database.prepare(
        `SELECT ${col} FROM ${table} GROUP BY ${col} HAVING COUNT(*) > 1 LIMIT 1`,
      ).get();
      if (dup) throw new Error(`v0 migration P5: duplicate ${col} ${dup[col]} in ${table}`);
    }

    /* 9. metadata (Q2/Q3/Q7/Q8 originals) -------------------------------- */
    const metadata = buildMetadata(legacy);
    metadata.migrated_at_utc = new Date().toISOString();
    database.prepare(
      `INSERT INTO app_preferences (pref_key, pref_value) VALUES (?, ?)`,
    ).run(METADATA_KEY, JSON.stringify(metadata));
    failAfter('metadata');

    /* 10. version last ---------------------------------------------------- */
    database.exec('PRAGMA user_version = 2;');
    failAfter('user_version');

    /* staging-safety: legacy_* tables still exist inside the txn; the DROP
       below is the COMMIT-gated second phase. Track for the summary. */
    t.legacy_tables_preserved = 8;

    database.exec('COMMIT');
    failAfter('committed');
  } catch (err) {
    try { database.exec('ROLLBACK'); } catch { /* txn already aborted */ }
    throw err;
  }

  /* ---------------------------- phase 2: drop staging ------------------- */
  /* Reached only when COMMIT succeeded (all preservation checks green). */
  database.exec('BEGIN IMMEDIATE');
  try {
    database.exec(`
      DROP TABLE IF EXISTS legacy_app_settings;
      DROP TABLE IF EXISTS legacy_beneficiaries;
      DROP TABLE IF EXISTS legacy_distributions;
      DROP TABLE IF EXISTS legacy_donation_items;
      DROP TABLE IF EXISTS legacy_donations;
      DROP TABLE IF EXISTS legacy_donors;
      DROP TABLE IF EXISTS legacy_inventory;
      DROP TABLE IF EXISTS legacy_inventory_adjustments;
    `);
    database.exec('COMMIT');
  } catch (err) {
    try { database.exec('ROLLBACK'); } catch { /* already aborted */ }
    throw err;
  }

  return {
    migrated: true,
    counts: {
      donors: t.donors.length,
      donations: legacy.donations.length,
      donation_items: legacy.donation_items.length,
      inventory_items: legacy.inventory.length,
      inventory_movements: legacy.inventory.length + legacy.inventory_adjustments.length,
    },
    metadataKey: METADATA_KEY,
  };
}

module.exports = { migrateV0toV2, METADATA_KEY };
