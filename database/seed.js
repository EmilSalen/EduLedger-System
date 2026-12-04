/* EduLedger — seed script (development data).
   Run: npm run seed  (or node database/seed.js)
   Seeds the MySQL schema with clearly-labeled DEVELOPMENT data.
   Beneficiaries are ANONYMIZED placeholders (is_anonymized = 1, fake
   names like "Sample Child 01") per the project's privacy rules.
   Formatted titles "Sample …" make the data unmistakable in the UI. */

const path = require('path');
const fs = require('fs');
const mysql = require('mysql2/promise');

function loadCreds() {
  const dataDir = process.env.APPDATA || path.join(require('os').homedir(), 'AppData', 'Roaming');
  const file = process.env.EDULEDGER_MYSQL_JSON || path.join(dataDir, 'EduLedger', 'mysql.json');
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

async function main() {
  const creds = loadCreds();
  /* Stage 2 Part 1: test scripts arm EDULEDGER_DB_NAME before seeding;
     the override decides the connection target, never the project name. */
  const override = process.env.EDULEDGER_DB_NAME;
  const targetDb = override || creds.database;
  const conn = await mysql.createConnection({
    host: creds.host, port: creds.port, database: targetDb,
    user: creds.user, password: creds.password, charset: 'utf8mb4', multipleStatements: true,
  });
  /* Pre-write identity check (override-armed path only): aborts before any
     TRUNCATE/INSERT/UPDATE if the session did not land in eduledger_test.
     Direct production seeding (no override) is unchanged. */
  if (override) {
    const [ident] = await conn.query('SELECT DATABASE() AS db');
    if (ident[0].db !== 'eduledger_test') {
      await conn.end();
      throw new Error(`seed identity check failed: connected to ${JSON.stringify(ident[0].db)}, expected 'eduledger_test' — seeding aborted before any write`);
    }
    console.log(`TEST MODE: seeding into eduledger_test (override active)`);
  }
  await conn.beginTransaction();

  const q = async (sql, params = []) => (await conn.execute(sql, params))[0];

  try {
    // wipe (children first due to FKs; SET FOREIGN_KEY_CHECKS for speed)
    await q('SET FOREIGN_KEY_CHECKS = 0');
    for (const table of [
      'event_snapshots', 'inventory_movements', 'distribution_beneficiaries',
      'distribution_items', 'distributions', 'inventory_items',
      'donation_items', 'donations', 'beneficiaries', 'events',
      'anchor_batches', 'reports', 'donors', 'categories', 'users',
      'organization', 'app_preferences',
    ]) {
      await q(`TRUNCATE TABLE ${table}`);
    }
    await q('SET FOREIGN_KEY_CHECKS = 1');

    // ---- users (bcrypt-less placeholders: real logins are a later stage) ----
    const users = [
      ['mvillanueva', 'seed-hash-placeholder', 'Maria Villanueva', 'admin'],
      ['adomingo', 'seed-hash-placeholder', 'Ana Domingo', 'staff'],
    ];
    for (const u of users) {
      await q(`INSERT INTO users (username, password_hash, full_name, role) VALUES (?, ?, ?, ?)`, u);
    }

    // ---- organization ----
    await q(
      `INSERT INTO organization (id, name, address, contact_number)
       VALUES (1, 'Bright Future Daycare & Learning Center (Sample)', 'Sample Address, Metro Manila', '+63 900 000 0000')`
    );

    // ---- preferences ----
    await q(`INSERT INTO app_preferences (pref_key, pref_value) VALUES ('ui.compactTables', '1'), ('ui.showSampleBanners', '1')`);

    // ---- categories ----
    const cats = ['School Supplies', 'Learning Materials', 'Art Supplies', 'Books & Toys', 'Kitchenware', 'Classroom Furniture'];
    const catIds = {};
    for (const name of cats) {
      const r = await q(`INSERT INTO categories (name) VALUES (?)`, [name]);
      catIds[name] = r.insertId;
    }

    // ---- donors (sample) ----
    const donors = [
      ['Metrobank Foundation', 'Corporate', 'Rina Salazar', 'rsalazar@metrobankfdn.example', '+63 917 210 4488', 'Makati City, Metro Manila', 'Active'],
      ['Johnson & Yu Accounting', 'Business', 'Peter Yu', 'p.yu@jyu-accounting.example', '+63 928 553 1017', 'Quezon City, Metro Manila', 'Active'],
      ['Elena Magsaysay', 'Individual', 'Elena Magsaysay', 'elena.m@example.com', '+63 905 447 2296', 'Marikina City, Metro Manila', 'Active'],
      ['Rotary Club of Pasig', 'Organization', 'Alleca Briones', 'sec@rcpasig.example.org', '+63 916 882 3405', 'Pasig City, Metro Manila', 'Active'],
      ['The Gracious Hands Ministry', 'Organization', 'Pastor Ben Lomond', 'office@ghm.example.org', '+63 939 220 8734', 'Antipolo, Rizal', 'Inactive'],
      ['Carlo & Maya Lim', 'Individual', 'Carlo Lim', 'carlo.lim@example.com', '+63 927 651 0943', 'Cainta, Rizal', 'Active'],
      ['Sunnyvale Learning Supplies Co.', 'Business', 'Grace Tan', 'gtan@sunnyvalesupplies.example', '+63 918 334 7520', 'Pasig City, Metro Manila', 'Active'],
      ['Anonymous Family Donor', 'Individual', null, null, null, null, 'Active'],
    ];
    const donorIds = [];
    for (let i = 0; i < donors.length; i++) {
      const d = donors[i];
      const r = await q(
        `INSERT INTO donors (donor_code, name, donor_type, contact_person, email, phone, address, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, DATE_SUB(NOW(), INTERVAL ? DAY))`,
        [`DNR-${String(i + 1).padStart(4, '0')}`, ...d, 400 - i * 20]
      );
      donorIds.push(r.insertId);
    }

    // ---- donation items get real inventory later; donations first ----
    async function addDonation(code, donorIdx, type, amount, method, date, status, items) {
      const r = await q(
        `INSERT INTO donations (donation_code, donor_id, donation_type, amount, payment_method, donation_date, received_by, status, reviewed_by, reviewed_at)
         VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`,
        [code, donorIds[donorIdx], type, amount, method, date, status,
         status === 'Pending' ? null : 1, status === 'Pending' ? null : `${date} 10:00:00`]
      );
      const donId = r.insertId;
      const itemIds = [];
      for (const [desc, catName, qty, unit] of items) {
        const ir = await q(
          `INSERT INTO donation_items (donation_id, description, category_id, quantity, unit)
           VALUES (?, ?, ?, ?, ?)`,
          [donId, desc, catName ? catIds[catName] : null, qty, unit]
        );
        itemIds.push({ id: ir.insertId, desc, qty, unit });
      }
      return { donId, itemIds };
    }

    const d42 = await addDonation('DON-2026-0042', 0, 'Monetary', 25000, 'Bank transfer', '2026-11-15', 'Approved', []);
    const d41 = await addDonation('DON-2026-0041', 6, 'Physical', null, null, '2026-11-14', 'Approved', [
      ['Storybooks (assorted)', 'Learning Materials', 182, 'pcs', ], ['Notebooks', 'School Supplies', 144, 'pcs'],
    ]);
    // fix quantities per sample description (144 notebooks, storybooks bulk)
    const d40 = await addDonation('DON-2026-0040', 2, 'Monetary', 3500, 'GCash', '2026-11-12', 'Pending', []);
    const d39 = await addDonation('DON-2026-0039', 5, 'Physical', null, null, '2026-11-10', 'Pending', [
      ['Storybooks (children)', 'Books & Toys', 12, 'pcs'], ['Puzzle sets (wooden)', 'Books & Toys', 8, 'sets'],
    ]);
    const d38 = await addDonation('DON-2026-0038', 3, 'Monetary', 10000, 'Bank transfer', '2026-11-07', 'Approved', []);
    const d37 = await addDonation('DON-2026-0037', 1, 'Physical', null, null, '2026-11-03', 'Rejected', [
      ['Art kits', 'Art Supplies', 20, 'kits'], ['Lunch boxes', 'Kitchenware', 15, 'pcs'],
    ]);
    await q(`UPDATE donations SET rejection_reason = 'Duplicate entry' WHERE donation_id = ?`, [String(d37.donId)]);
    const d36 = await addDonation('DON-2026-0036', 2, 'Physical', null, null, '2026-10-29', 'Approved', [
      ['Crayons (24-pack)', 'Art Supplies', 210, 'boxes'],
    ]);
    const d35 = await addDonation('DON-2026-0035', 7, 'Monetary', 8000, 'Cash', '2026-10-24', 'Approved', []);

    // ---- inventory intake from APPROVED physical donations only ----
    let skuN = 100; // INV-0101+
    async function intake(item, donCode, donId, updatedDaysAgo) {
      const sku = `INV-${String(++skuN).padStart(4, '0')}`;
      const r = await q(
        `INSERT INTO inventory_items (sku, item_name, category_id, source_donation_item_id, quantity_on_hand, unit, item_condition, low_stock_threshold, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'New', 20, DATE_SUB(NOW(), INTERVAL ? DAY))`,
        [sku, item.desc, catIds['School Supplies'], item.id, item.qty, item.unit, updatedDaysAgo]
      );
      await q(
        `INSERT INTO inventory_movements (inventory_id, movement_type, quantity_delta, donation_id, user_id, created_at)
         VALUES (?, 'Intake', ?, ?, 1, DATE_SUB(NOW(), INTERVAL ? DAY))`,
        [r.insertId, String(item.qty), String(donId), updatedDaysAgo]
      );
      return r.insertId;
    }

    const invBook = await intake(d41.itemIds[0], 'DON-2026-0041', d41.donId, 3);
    const invNote = await intake(d41.itemIds[1], 'DON-2026-0041', d41.donId, 3);
    const invCray = await intake(d36.itemIds[0], 'DON-2026-0036', d36.donId, 18);

    // extra older stock to feed distributions
    const extra = await q(
      `INSERT INTO inventory_items (sku, item_name, category_id, quantity_on_hand, unit, item_condition, low_stock_threshold, updated_at)
       VALUES ('INV-0052', 'Mini whiteboards', ?, 18, 'pcs', 'Fair', 20, DATE_SUB(NOW(), INTERVAL 20 DAY))`,
      [catIds['Classroom Furniture']]
    );
    await q(
      `INSERT INTO inventory_movements (inventory_id, movement_type, quantity_delta, reason, user_id)
       VALUES (?, 'Intake', 18, 'Manual opening stock', 1)`,
      [String(extra.insertId)]
    );

    // ---- beneficiaries: ANONYMIZED placeholders (privacy rule) ----
    const sections = ['Sunshine', 'Rainbow', 'Starlight'];
    const benIds = [];
    for (let i = 1; i <= 8; i++) {
      const r = await q(
        `INSERT INTO beneficiaries (beneficiary_code, child_name, birthdate, guardian_name, section, status, enrolled_on,
                                    is_anonymized)
         VALUES (?, ?, DATE_SUB(CURDATE(), INTERVAL ? YEAR), '—', ?, ?, DATE_SUB(CURDATE(), INTERVAL 40 DAY), 1)`,
        [`BEN-${String(230 + i).padStart(4, '0')}`, `Sample Child ${String(i).padStart(2, '0')}`,
         3 + (i % 3), sections[i % 3], i === 5 ? 'Inactive' : 'Active']
      );
      benIds.push(r.insertId);
    }

    // ---- distributions ----
    async function addDist(code, title, date, status, staffIdx, items, benCount, notes = null) {
      const staffId = staffIdx + 1;
      const r = await q(
        `INSERT INTO distributions (distribution_code, title, distribution_date, recorded_by, status, completed_at, completed_by, notes)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [code, title, date, staffId, status,
         status === 'Completed' ? `${date} 16:00:00` : null,
         status === 'Completed' ? staffId : null, notes]
      );
      const distId = r.insertId;
      for (const [invId, qty] of items) {
        await q(`INSERT INTO distribution_items (distribution_id, inventory_id, quantity) VALUES (?, ?, ?)`, [String(distId), String(invId), String(qty)]);
      }
      for (let i = 0; i < benCount; i++) {
        await q(
          `INSERT INTO distribution_beneficiaries (distribution_id, beneficiary_id, received_on)
           VALUES (?, ?, ?)`,
          [String(distId), String(benIds[i % benIds.length]), status === 'Completed' ? `${date} 16:30:00` : null]
        );
      }
      // movements + stock deduction for completed ones (mirror the service)
      if (status === 'Completed') {
        for (const [invId, qty] of items) {
          await q(`UPDATE inventory_items SET quantity_on_hand = quantity_on_hand - ? WHERE inventory_id = ?`, [String(qty), String(invId)]);
          await q(
            `INSERT INTO inventory_movements (inventory_id, movement_type, quantity_delta, distribution_id, user_id, created_at)
             VALUES (?, 'Distribution', ?, ?, ?, ?)`,
            [String(invId), String(-qty), String(distId), staffId, `${date} 16:00:00`]
          );
        }
      }
      return distId;
    }

    await addDist('DIST-2026-0019', 'Sample — November supply kits', '2026-11-12', 'Completed', 0,
      [[invNote, 10], [invCray, 20]], 6);
    await addDist('DIST-2026-0018', 'Sample — Reading corner storybooks', '2026-11-08', 'Completed', 0,
      [[invBook, 30]], 4);
    await addDist('DIST-2026-0017', 'Sample — Birthday month celebration packs', '2026-11-02', 'Completed', 1,
      [[invCray, 15]], 4);
    await addDist('DIST-2026-0015', 'Sample — December holiday bundles', '2026-12-15', 'Planned', 0,
      [[invBook, 25]], 5);
    const distTest = await addDist('DIST-2026-0016', 'Sample — Art therapy session supplies', '2026-10-27', 'Planned', 1,
      [[extra.insertId, 20]], 3);

    // ---- events (activity feed) ----
    const evs = [
      ['donation.approved', 'donation', d42.donId, 'Donation DON-2026-0042 approved', 1, '2026-11-15 09:41:00'],
      ['stock.intake', 'inventory', invNote, '144 notebooks restocked from DON-2026-0041', 1, '2026-11-14 13:20:00'],
      ['distribution.completed', 'distribution', 1, 'Distribution DIST-2026-0019 completed · 6 children served', 1, '2026-11-12 16:02:00'],
      ['donation.pending', 'donation', d40.donId, 'Donation DON-2026-0040 awaiting review', null, '2026-11-12 10:05:00'],
      ['donor.registered', 'donor', donorIds[6], 'New donor registered: Sunnyvale Learning Supplies Co.', null, '2026-11-01 09:00:00'],
      ['donation.rejected', 'donation', d37.donId, 'Donation DON-2026-0037 rejected — duplicate entry', 1, '2026-11-03 15:12:00'],
    ];
    for (const [type, entityType, entityId, summary, actor, when] of evs) {
      await q(
        `INSERT INTO events (event_type, entity_type, entity_id, summary, actor_user_id, status, created_at)
         VALUES (?, ?, ?, ?, ?, 'Local', ?)`,
        [type, entityType, String(entityId), summary, actor ? String(actor) : null, when]
      );
    }

    // ---- reports metadata ----
    const reports = [
      ['Monthly Donation Summary', 'October 2026', '2026-11-01', 'PDF'],
      ['Inventory Movement', 'October 2026', '2026-11-01', 'XLSX'],
      ['Donor Contribution Ranking', 'YTD 2026', '2026-11-01', 'PDF'],
      ['Distribution Coverage per Section', 'Q4 2026', '2026-11-01', 'PDF'],
      ['Pending Verifications Aging', 'As of 2026-11-17', '2026-11-17', 'CSV'],
    ];
    let rptN = 0;
    for (const [name, period, gen, fmt] of reports) {
      await q(
        `INSERT INTO reports (report_code, report_name, period_label, generated_at, format)
         VALUES (?, ?, ?, ?, ?)`,
        [`RPT-${String(++rptN).padStart(3, '0')}`, name, period, gen, fmt]
      );
    }

    await conn.commit();
    console.log('Seed complete: development sample data inserted (beneficiaries anonymized).');

    // quick sanity print
    const [rows] = await conn.query(`SELECT
      (SELECT COUNT(*) FROM donors) donors,
      (SELECT COUNT(*) FROM donations) donations,
      (SELECT COUNT(*) FROM inventory_items) inventory,
      (SELECT COUNT(*) FROM beneficiaries) beneficiaries,
      (SELECT COUNT(*) FROM distributions) distributions,
      (SELECT COUNT(*) FROM events) events`);
    console.log(rows[0]);
  } catch (err) {
    await conn.rollback();
    console.error('Seed failed, rolled back:', err.message);
    process.exitCode = 1;
  } finally {
    await conn.end();
  }
}

module.exports = { seed: main };

/* Running `node database/seed.js` directly behaves exactly as before;
   test-db.js requires the module and calls the exported function instead,
   without double-running. */
if (require.main === module) {
  main();
}
