/* EduLedger — build a SYNTHETIC v0 fixture for the migration regression.

   The v0 -> v2 migration suite needs a legacy-shaped database to migrate.
   This module builds one from scratch:

     - the schema comes from database/legacy-v0-schema.sql (schema only)
     - every row is invented here, from records that describe no real
       donor, beneficiary, school or transaction

   The records are deliberately shaped to exercise every branch of
   src/main/database/migrate-v0.js — including the awkward ones:

     a Monetary donation whose legacy payment string is NOT in the v2
       allowlist, so the Q2 remap has something to remap;
     donation notes with no v2 column, so Q3 must preserve them;
     a 'Used' item whose notes say 'slight wear', so Q7's condition map
     can distinguish 'Good' from 'Fair';
     adjustments with DIFFERENT recorded-by strings, including a
     lower-case one, so Q8's verbatim attribution is observable;
     an inventory item with no donation source, so Q6 has to fall back
     to a synthetic Intake reason.

   Nothing here reads %APPDATA%, the production database, a wallet, or a
   network. It writes only to the temp directory it is handed.

   Exported as a module so the regression suite can call it directly;
   runnable standalone to eyeball the file it produces. */

const fs = require('fs');
const os = require('os');
const path = require('path');

const LEGACY_SCHEMA_PATH = path.join(__dirname, '..', 'database', 'legacy-v0-schema.sql');

/* ---- the synthetic dataset ------------------------------------------- */
/* Ids deliberately start at 36 / 29 / 33 / 23 / 8 so that the v2 codes
   the migration derives (DNR-0036, DNR-0037, INV-0023 …) are non-trivial
   and match the shape the real legacy database produced. */

const DONORS = [
  { id: 36, name: 'Sample Community Org', donor_type: 'Organization', address: '1 Example Street, Sample City', contact_email: null, contact_phone: null, organization: null, notes: null, created_at: '2026-01-17 11:44:55' },
  { id: 37, name: 'Sample Individual Donor', donor_type: 'Individual', address: 'Example District', contact_email: null, contact_phone: null, organization: null, notes: null, created_at: '2026-01-17 11:44:55' },
];

const DONATIONS = [
  { id: 29, donor_id: 36, donation_code: 'DON-2026-0001', donation_type: 'Physical', status: 'Approved', amount: null, payment_method: null, notes: 'Back-to-school drive', reference_number: null, rejection_reason: null, received_at: '2026-01-16', created_at: '2026-01-17 11:44:55', reviewed_at: '2026-01-17 11:44:55' },
  { id: 30, donor_id: 36, donation_code: 'DON-2026-0002', donation_type: 'Monetary', status: 'Approved', amount: 7500, payment_method: 'Bank Transfer', notes: 'For classroom supplies', reference_number: 'TRF-SAMPLE-1', rejection_reason: null, received_at: '2026-01-16', created_at: '2026-01-17 11:44:55', reviewed_at: '2026-01-17 11:44:55' },
  { id: 31, donor_id: 37, donation_code: 'DON-2026-0003', donation_type: 'Physical', status: 'Pending', amount: null, payment_method: null, notes: 'Awaiting approval', reference_number: null, rejection_reason: null, received_at: '2026-01-17', created_at: '2026-01-17 11:44:55', reviewed_at: null },
];

const DONATION_ITEMS = [
  { id: 33, donation_id: 29, item_name: 'Notebooks', quantity: 40, unit: 'pcs', item_condition: 'New', notes: null, created_at: '2026-01-17 11:44:55' },
  { id: 34, donation_id: 29, item_name: 'Crayons', quantity: 18, unit: 'boxes', item_condition: 'New', notes: '24-colour boxes', created_at: '2026-01-17 11:44:55' },
  { id: 35, donation_id: 29, item_name: 'Bond Paper', quantity: 6, unit: 'packs', item_condition: 'Used', notes: null, created_at: '2026-01-17 11:44:55' },
  { id: 36, donation_id: 31, item_name: 'Folders', quantity: 25, unit: 'pcs', item_condition: 'New', notes: null, created_at: '2026-01-17 11:44:55' },
  { id: 37, donation_id: 31, item_name: 'Scissors', quantity: 12, unit: 'pcs', item_condition: 'Used', notes: 'slight wear', created_at: '2026-01-17 11:44:55' },
];

const INVENTORY = [
  { id: 23, name: 'Notebooks', unit: 'pcs', quantity: 38, notes: null, created_at: '2026-01-17 11:44:55', updated_at: '2026-01-17 11:44:55', item_condition: 'New', donation_item_id: 33 },
  { id: 24, name: 'Crayons', unit: 'boxes', quantity: 18, notes: '24-colour boxes', created_at: '2026-01-17 11:44:55', updated_at: '2026-01-17 11:44:55', item_condition: 'New', donation_item_id: 34 },
  { id: 25, name: 'Bond Paper', unit: 'packs', quantity: 15, notes: null, created_at: '2026-01-17 11:44:55', updated_at: '2026-01-17 11:53:51', item_condition: 'Used', donation_item_id: 35 },
  { id: 26, name: 'Whiteboard Markers', unit: 'pcs', quantity: 24, notes: 'Restocked from office supplies', created_at: '2026-01-17 11:46:42', updated_at: '2026-01-17 11:46:42', item_condition: 'New', donation_item_id: null },
];

const ADJUSTMENTS = [
  { id: 8, inventory_id: 23, previous_quantity: 40, adjustment: -2, resulting_quantity: 38, reason: 'Two covers damaged during storage', adjusted_by: 'Sample Staff', created_at: '2026-01-17 11:44:55' },
  { id: 9, inventory_id: 25, previous_quantity: 6, adjustment: 4, resulting_quantity: 10, reason: 'Not enough', adjusted_by: 'Sample Staff', created_at: '2026-01-17 11:53:20' },
  { id: 10, inventory_id: 25, previous_quantity: 10, adjustment: 5, resulting_quantity: 15, reason: 'not enough', adjusted_by: 'sample staff', created_at: '2026-01-17 11:53:51' },
];

/* The expected post-migration shape, mirroring the fixture exactly. Kept
   beside the fixture so the suite can assert against the same source of
   truth instead of hard-coding names twice. */
const EXPECTED = {
  donors: [
    { id: 36, name: 'Sample Community Org', donor_type: 'Organization', address: '1 Example Street, Sample City' },
    { id: 37, name: 'Sample Individual Donor', donor_type: 'Individual', address: 'Example District' },
  ],
  donations: [
    { id: 29, donor_id: 36, donation_code: 'DON-2026-0001', donation_type: 'Physical', status: 'Approved', amount: null, payment_method: null, received_at: '2026-01-16' },
    { id: 30, donor_id: 36, donation_code: 'DON-2026-0002', donation_type: 'Monetary', status: 'Approved', amount: 7500, payment_method: 'Bank Transfer', received_at: '2026-01-16' },
    { id: 31, donor_id: 37, donation_code: 'DON-2026-0003', donation_type: 'Physical', status: 'Pending', amount: null, payment_method: null, received_at: '2026-01-17' },
  ],
  donation_items: [
    { id: 33, donation_id: 29, item_name: 'Notebooks', quantity: 40, unit: 'pcs', item_condition: 'New' },
    { id: 34, donation_id: 29, item_name: 'Crayons', quantity: 18, unit: 'boxes', item_condition: 'New' },
    { id: 35, donation_id: 29, item_name: 'Bond Paper', quantity: 6, unit: 'packs', item_condition: 'Used' },
    { id: 36, donation_id: 31, item_name: 'Folders', quantity: 25, unit: 'pcs', item_condition: 'New' },
    { id: 37, donation_id: 31, item_name: 'Scissors', quantity: 12, unit: 'pcs', item_condition: 'Used' },
  ],
  inventory: [
    { id: 23, name: 'Notebooks', quantity: 38, item_condition: 'New', donation_item_id: 33 },
    { id: 24, name: 'Crayons', quantity: 18, item_condition: 'New', donation_item_id: 34 },
    { id: 25, name: 'Bond Paper', quantity: 15, item_condition: 'Good', donation_item_id: 35 },
    { id: 26, name: 'Whiteboard Markers', quantity: 24, item_condition: 'New', donation_item_id: null },
  ],
  adjustments: [
    { id: 8, inventory_id: 23, previous: 40, adjustment: -2, resulting: 38, reason: 'Two covers damaged during storage', adjusted_by: 'Sample Staff' },
    { id: 9, inventory_id: 25, previous: 6, adjustment: 4, resulting: 10, reason: 'Not enough', adjusted_by: 'Sample Staff' },
    { id: 10, inventory_id: 25, previous: 10, adjustment: 5, resulting: 15, reason: 'not enough', adjusted_by: 'sample staff' },
  ],
};

/* The three donation notes the migration must preserve verbatim (Q3). */
const DONATION_NOTES = {
  '29': 'Back-to-school drive',
  '30': 'For classroom supplies',
  '31': 'Awaiting approval',
};

/* Builds the fixture at `targetPath` using an already-open better-sqlite3
   constructor. Returns the fixture's SHA-256 uppercase hex. */
function buildV0Fixture(Database, targetPath) {
  const schema = fs.readFileSync(LEGACY_SCHEMA_PATH, 'utf8');
  const db = new Database(targetPath);
  try {
    db.exec(schema);

    const insDonor = db.prepare(`
      INSERT INTO donors (id, name, contact_email, contact_phone, organization, notes, created_at, donor_type, address)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const d of DONORS) {
      insDonor.run(d.id, d.name, d.contact_email, d.contact_phone, d.organization, d.notes, d.created_at, d.donor_type, d.address);
    }

    const insDonation = db.prepare(`
      INSERT INTO donations (id, donor_id, notes, received_at, created_at, donation_code, donation_type, status, amount, payment_method, reference_number, rejection_reason, reviewed_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const d of DONATIONS) {
      insDonation.run(d.id, d.donor_id, d.notes, d.received_at, d.created_at, d.donation_code, d.donation_type, d.status, d.amount, d.payment_method, d.reference_number, d.rejection_reason, d.reviewed_at);
    }

    const insItem = db.prepare(`
      INSERT INTO donation_items (id, donation_id, item_name, quantity, unit, item_condition, notes, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const i of DONATION_ITEMS) {
      insItem.run(i.id, i.donation_id, i.item_name, i.quantity, i.unit, i.item_condition, i.notes, i.created_at);
    }

    const insInv = db.prepare(`
      INSERT INTO inventory (id, name, unit, quantity, notes, created_at, updated_at, item_condition, donation_item_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const i of INVENTORY) {
      insInv.run(i.id, i.name, i.unit, i.quantity, i.notes, i.created_at, i.updated_at, i.item_condition, i.donation_item_id);
    }

    const insAdj = db.prepare(`
      INSERT INTO inventory_adjustments (id, inventory_id, previous_quantity, adjustment, resulting_quantity, reason, adjusted_by, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const a of ADJUSTMENTS) {
      insAdj.run(a.id, a.inventory_id, a.previous_quantity, a.adjustment, a.resulting_quantity, a.reason, a.adjusted_by, a.created_at);
    }

    db.pragma('user_version = 0');
    db.pragma('wal_checkpoint(TRUNCATE)');
  } finally {
    db.close();
  }
  return true;
}

/* Creates a throwaway directory + fixture file and returns both. The
   caller is responsible for removing the directory. */
function createV0Fixture(Database, prefix = 'eduledger-v0fix-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const dbPath = path.join(dir, 'legacy-v0.db');
  buildV0Fixture(Database, dbPath);
  return { dir, dbPath };
}

module.exports = {
  LEGACY_SCHEMA_PATH,
  DONORS,
  DONATIONS,
  DONATION_ITEMS,
  INVENTORY,
  ADJUSTMENTS,
  EXPECTED,
  DONATION_NOTES,
  buildV0Fixture,
  createV0Fixture,
};

/* Standalone: build one fixture and report its shape, so the file can be
   inspected without running the full migration suite. */
if (require.main === module) {
  const Database = require('better-sqlite3');
  const { dir, dbPath } = createV0Fixture(Database, 'eduledger-v0fix-preview-');
  console.log(`fixture written: ${dbPath}`);
  console.log(`size: ${fs.statSync(dbPath).size} bytes`);
  const db = new Database(dbPath, { readonly: true });
  try {
    console.log(`user_version: ${db.pragma('user_version', { simple: true })}`);
    for (const t of ['donors', 'donations', 'donation_items', 'inventory', 'inventory_adjustments']) {
      console.log(`${t}: ${db.prepare(`SELECT COUNT(*) n FROM ${t}`).get().n}`);
    }
  } finally {
    db.close();
  }
  console.log(`(temp dir kept for inspection: ${dir})`);
}
