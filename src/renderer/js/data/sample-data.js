/* ==========================================================================
   EduLedger — SAMPLE DATA
   ⚠ Every value in this file is fabricated placeholder content for UI
   development only. Nothing here represents real people, real money, or
   real transactions. When the database layer is added, this module gets
   replaced by API-backed stores with the same shapes.
   ========================================================================== */

export const SAMPLE_META = {
  orgName: 'Bright Future Daycare & Learning Center',
  preset: 'Sample Data',
  generated: '2026-11-17',
};

/* ---- Dashboard statistics (fabricated) ---- */
export const SAMPLE_STATS = {
  totalDonations: { value: '₱268,450', delta: '+12.4%', dir: 'up', note: 'vs last month' },
  activeDonors: { value: '48', delta: '+6', dir: 'up', note: 'this month' },
  inventoryItems: { value: '1,264', delta: '182 in', dir: 'up', note: 'units in stock' },
  pendingVerifications: { value: '7', delta: '3 aging', dir: 'down', note: 'awaiting approval' },
};

/* ---- Donors (fabricated persons/organizations from the sample dataset) ---- */
export const SAMPLE_DONORS = [
  { id: 'DNR-0001', name: 'Metrobank Foundation', type: 'Corporate', contact: 'Rina Salazar', email: 'rsalazar@metrobankfdn.example', phone: '+63 917 210 4488', address: 'Makati City, Metro Manila', since: '2025-02-14', donations: 12, total: '₱86,500', status: 'Active' },
  { id: 'DNR-0002', name: 'Johnson & Yu Accounting', type: 'Business', contact: 'Peter Yu', email: 'p.yu@jyu-accounting.example', phone: '+63 928 553 1017', address: 'Quezon City, Metro Manila', since: '2025-04-02', donations: 9, total: '₱42,300', status: 'Active' },
  { id: 'DNR-0003', name: 'Elena Magsaysay', type: 'Individual', contact: 'Elena Magsaysay', email: 'elena.m@example.com', phone: '+63 905 447 2296', address: 'Marikina City, Metro Manila', since: '2025-05-19', donations: 7, total: '₱18,750', status: 'Active' },
  { id: 'DNR-0004', name: 'Rotary Club of Pasig', type: 'Organization', contact: 'Alleca Briones', email: 'sec@rcpasig.example.org', phone: '+63 916 882 3405', address: 'Pasig City, Metro Manila', since: '2025-06-30', donations: 5, total: '₱36,000', status: 'Active' },
  { id: 'DNR-0005', name: 'The Gracious Hands Ministry', type: 'Organization', contact: 'Pastor Ben Lomond', email: 'office@ghm.example.org', phone: '+63 939 220 8734', address: 'Antipolo, Rizal', since: '2025-08-11', donations: 4, total: '₱24,200', status: 'Inactive' },
  { id: 'DNR-0006', name: 'Carlo & Maya Lim', type: 'Individual', contact: 'Carlo Lim', email: 'carlo.lim@example.com', phone: '+63 927 651 0943', address: 'Cainta, Rizal', since: '2025-09-05', donations: 6, total: '₱15,900', status: 'Active' },
  { id: 'DNR-0007', name: 'Sunnyvale Learning Supplies Co.', type: 'Business', contact: 'Grace Tan', email: 'gtan@sunnyvalesupplies.example', phone: '+63 918 334 7520', address: 'Pasig City, Metro Manila', since: '2025-10-21', donations: 3, total: '₱28,400', status: 'Active' },
  { id: 'DNR-0008', name: 'Anonymous Family Donor', type: 'Individual', contact: '—', email: '—', phone: '—', address: '—', since: '2026-01-09', donations: 2, total: '₱16,400', status: 'Active' },
];

/* ---- Donations (fabricated) ---- */
export const SAMPLE_DONATIONS = [
  { code: 'DON-2026-0042', donor: 'Metrobank Foundation', type: 'Monetary', method: 'Bank transfer', amount: '₱25,000', items: '—', date: '2026-11-15', status: 'Approved' },
  { code: 'DON-2026-0041', donor: 'Sunnyvale Learning Supplies Co.', type: 'Physical', method: '—', amount: '—', items: '144 notebooks, 60 pencils sets', date: '2026-11-14', status: 'Approved' },
  { code: 'DON-2026-0040', donor: 'Elena Magsaysay', type: 'Monetary', method: 'GCash', amount: '₱3,500', items: '—', date: '2026-11-12', status: 'Pending' },
  { code: 'DON-2026-0039', donor: 'Carlo & Maya Lim', type: 'Physical', method: '—', amount: '—', items: '12 storybooks, 8 puzzles', date: '2026-11-10', status: 'Pending' },
  { code: 'DON-2026-0038', donor: 'Rotary Club of Pasig', type: 'Monetary', method: 'Bank transfer', amount: '₱10,000', items: '—', date: '2026-11-07', status: 'Approved' },
  { code: 'DON-2026-0037', donor: 'Johnson & Yu Accounting', type: 'Physical', method: '—', amount: '—', items: '20 art kits, 15 lunch boxes', date: '2026-11-03', status: 'Rejected' },
  { code: 'DON-2026-0036', donor: 'Elena Magsaysay', type: 'Physical', method: '—', amount: '—', items: '30 crates of crayons', date: '2026-10-29', status: 'Approved' },
  { code: 'DON-2026-0035', donor: 'Anonymous Family Donor', type: 'Monetary', method: 'Cash', amount: '₱8,000', items: '—', date: '2026-10-24', status: 'Approved' },
];

/* ---- Inventory (fabricated) ---- */
export const SAMPLE_INVENTORY = [
  { sku: 'INV-0114', item: 'Storybooks (assorted)', category: 'Learning Materials', qty: 182, unit: 'pcs', condition: 'Good', updated: '2026-11-15', source: 'DON-2026-0041' },
  { sku: 'INV-0107', item: 'Notebooks', category: 'School Supplies', qty: 96, unit: 'pcs', condition: 'New', updated: '2026-11-14', source: 'DON-2026-0041' },
  { sku: 'INV-0098', item: 'Crayons (24-pack)', category: 'Art Supplies', qty: 210, unit: 'boxes', condition: 'New', updated: '2026-11-01', source: 'DON-2026-0036' },
  { sku: 'INV-0087', item: 'Puzzle sets (wooden)', category: 'Toys', qty: 24, unit: 'sets', condition: 'Good', updated: '2026-11-11', source: 'DON-2026-0039' },
  { sku: 'INV-0079', item: 'Art kits', category: 'Art Supplies', qty: 0, unit: 'kits', condition: 'New', updated: '2026-11-06', source: 'DON-2026-0037' },
  { sku: 'INV-0065', item: 'Lunch boxes', category: 'Kitchenware', qty: 45, unit: 'pcs', condition: 'Good', updated: '2026-11-06', source: 'DON-2026-0037' },
  { sku: 'INV-0052', item: 'Mini whiteboards', category: 'Classroom Furniture', qty: 18, unit: 'pcs', condition: 'Fair', updated: '2026-10-28', source: 'DON-2026-0031' },
];

/* ---- Beneficiaries (fabricated children/sections) ---- */
export const SAMPLE_BENEFICIARIES = [
  { id: 'BEN-0231', name: 'Alonzo Reyes', section: 'Sunshine', age: 4, guardian: 'Marites Reyes', benefitsReceived: 6, lastBenefit: '2026-11-12', status: 'Active' },
  { id: 'BEN-0232', name: 'Beatriz Santos', section: 'Rainbow', age: 5, guardian: 'Jose Santos', benefitsReceived: 5, lastBenefit: '2026-11-12', status: 'Active' },
  { id: 'BEN-0233', name: 'Cielo Navarro', section: 'Starlight', age: 3, guardian: 'Ana Navarro', benefitsReceived: 4, lastBenefit: '2026-11-08', status: 'Active' },
  { id: 'BEN-0234', name: 'Diego Ramos', section: 'Sunshine', age: 4, guardian: 'Lito Ramos', benefitsReceived: 6, lastBenefit: '2026-11-12', status: 'Active' },
  { id: 'BEN-0235', name: 'Elaine Cruz', section: 'Rainbow', age: 5, guardian: 'Ruth Cruz', benefitsReceived: 3, lastBenefit: '2026-10-30', status: 'Inactive' },
  { id: 'BEN-0236', name: 'Fernando Aquino', section: 'Starlight', age: 3, guardian: 'Gina Aquino', benefitsReceived: 2, lastBenefit: '2026-11-08', status: 'Active' },
  { id: 'BEN-0237', name: 'Gabriella Torres', section: 'Sunshine', age: 4, guardian: 'Mel Torres', benefitsReceived: 5, lastBenefit: '2026-11-12', status: 'Active' },
  { id: 'BEN-0238', name: 'Henrico Delgado', section: 'Rainbow', age: 5, guardian: 'Sofia Delgado', benefitsReceived: 0, lastBenefit: '—', status: 'Pending' },
];

/* ---- Distributions (fabricated) ---- */
export const SAMPLE_DISTRIBUTIONS = [
  { code: 'DIST-2026-0019', title: 'November supply kits', beneficiaries: 24, items: 'Kits: notebooks, crayons, pencils', date: '2026-11-12', status: 'Completed', recordedBy: 'M. Villanueva' },
  { code: 'DIST-2026-0018', title: 'Reading corner storybooks', beneficiaries: 12, items: 'Storybooks ×36', date: '2026-11-08', status: 'Completed', recordedBy: 'M. Villanueva' },
  { code: 'DIST-2026-0017', title: 'Birthday month celebration packs', beneficiaries: 9, items: 'Toys ×18, snack packs ×9', date: '2026-11-02', status: 'Completed', recordedBy: 'A. Domingo' },
  { code: 'DIST-2026-0016', title: 'Art therapy session supplies', beneficiaries: 16, items: 'Art kits ×16', date: '2026-10-27', status: 'Completed', recordedBy: 'A. Domingo' },
  { code: 'DIST-2026-0015', title: 'December holiday bundles', beneficiaries: 30, items: 'Planned: toys, books, school kits', date: '2026-12-15', status: 'Planned', recordedBy: '—' },
];

/* ---- Blockchain verification — PREVIEW ONLY.
   These are mock entries illustrating what the verification ledger will look
   like once the blockchain stage is implemented. They are NOT real
   transactions and deliberately contain no plausible transaction hashes. ---- */
export const SAMPLE_LEDGER = [
  { seq: 19, ref: 'DIST-2026-0019', action: 'Distribution recorded', when: '2026-11-12 16:02', status: 'Verified', note: 'Placeholder — will link to chain entry after blockchain stage' },
  { seq: 18, ref: 'DON-2026-0042', action: 'Donation approved', when: '2026-11-15 09:41', status: 'Verified', note: 'Placeholder — will link to chain entry after blockchain stage' },
  { seq: 17, ref: 'INV-0107', action: 'Restock posted', when: '2026-11-14 13:20', status: 'Verified', note: 'Placeholder' },
  { seq: 16, ref: 'DON-2026-0040', action: 'Awaiting review', when: '2026-11-12 10:05', status: 'Pending', note: 'Placeholder' },
  { seq: 15, ref: 'DIST-2026-0018', action: 'Distribution recorded', when: '2026-11-08 15:48', status: 'Verified', note: 'Placeholder' },
];

/* ---- Reports (fabricated aggregates) ---- */
export const SAMPLE_REPORTS = [
  { id: 'RPT-001', name: 'Monthly Donation Summary', period: 'October 2026', generated: '2026-11-01', format: 'PDF' },
  { id: 'RPT-002', name: 'Inventory Movement', period: 'October 2026', generated: '2026-11-01', format: 'XLSX' },
  { id: 'RPT-003', name: 'Donor Contribution Ranking', period: 'YTD 2026', generated: '2026-11-01', format: 'PDF' },
  { id: 'RPT-004', name: 'Distribution Coverage per Section', period: 'Q4 2026', generated: '2026-11-01', format: 'PDF' },
  { id: 'RPT-005', name: 'Pending Verifications Aging', period: 'As of 2026-11-17', generated: '2026-11-17', format: 'CSV' },
];

/* ---- Category breakdown for the dashboard chart (fabricated) ---- */
export const SAMPLE_DONATION_MIX = [
  { label: 'Monetary', value: 58 },
  { label: 'School supplies', value: 22 },
  { label: 'Books & toys', value: 14 },
  { label: 'In-kind other', value: 6 },
];

/* ---- Recent activity feed (fabricated) ---- */
export const SAMPLE_ACTIVITY = [
  { icon: 'checkCircle', tone: 'green', title: '<strong>DON-2026-0042</strong> approved — ₱25,000 from Metrobank Foundation', when: '2 hrs ago', who: 'System' },
  { icon: 'box', tone: 'indigo', title: '<strong>144 notebooks</strong> restocked from DON-2026-0041', when: '5 hrs ago', who: 'M. Villanueva' },
  { icon: 'truck', tone: 'teal', title: 'Distribution <strong>DIST-2026-0019</strong> completed for 24 children', when: 'Yesterday', who: 'M. Villanueva' },
  { icon: 'donations', tone: 'amber', title: 'New donation <strong>DON-2026-0040</strong> awaiting review', when: 'Yesterday', who: 'System' },
  { icon: 'users', tone: 'indigo', title: 'New donor registered: <strong>Sunnyvale Learning Supplies Co.</strong>', when: '2 days ago', who: 'Admin' },
  { icon: 'alert', tone: 'rose', title: 'Donation <strong>DON-2026-0037</strong> rejected — duplicate entry', when: 'Nov 3', who: 'Admin' },
];

/* ---- Notification items for the topbar (fabricated) ---- */
export const SAMPLE_NOTIFICATIONS = [
  { icon: 'clockAlert', tone: 'amber', title: 'DON-2026-0040 pending for 5 days', when: '1h ago' },
  { icon: 'alert', tone: 'rose', title: 'Art kits stock is at zero', when: '3h ago' },
  { icon: 'checkCircle', tone: 'green', title: 'DIST-2026-0019 verified', when: 'Yesterday' },
];

/* ---- Top monetization of recent donations by month (fabricated sparkline-ish bars) ---- */
export const SAMPLE_MONTHLY_DONATIONS = [
  { month: 'Jun', amount: 18 },
  { month: 'Jul', amount: 24 },
  { month: 'Aug', amount: 21 },
  { month: 'Sep', amount: 30 },
  { month: 'Oct', amount: 27 },
  { month: 'Nov', amount: 34 },
];
