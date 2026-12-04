/* EduLedger — event catalogue (Stage 2).
   The 8-event catalogue from the approved plan. Anchored events (7) build
   canonical payloads through the hashing pipeline; donor.registered is
   feed-only (no payload, local activity feed only).

   Layer 1: every builder constructs its facts object FIELD-BY-FIELD from
   the explicit allowlist below — no generic copying, no spread of source
   rows. Disallowed source fields are ignored, never copied or logged.
   Layer 2 (in hashing.buildEventPayload): the built facts are validated
   against the same allowlist; an unknown key throws.

   `amount` is the only designated monetary field (Part 3). */

const CATALOGUE = {
  'donation.created': {
    eventType: 'donation.created',
    entity: 'donation',
    anchored: true,
    allowlist: ['donation_code', 'donation_type', 'amount', 'payment_method',
                'donation_date', 'item_count', 'item_units'],
    requiredFields: ['donation_code', 'donation_type', 'donation_date',
                     'item_count', 'item_units'],
    /* builds facts from a donation-shaped row; amount/payment_method appear
       only for Monetary donations */
    build({ donation: d, itemCount, itemUnits }) {
      const facts = this.buildFacts({
        donation_code: d.donation_code,
        donation_type: d.donation_type,
        donation_date: d.donation_date,
        ...(d.donation_type === 'Monetary'
          ? { amount: d.amount, payment_method: d.payment_method }
          : {}),
        item_count: itemCount,
        item_units: itemUnits,
      });
      return facts;
    },
  },

  'donation.approved': {
    eventType: 'donation.approved',
    entity: 'donation',
    anchored: true,
    allowlist: ['donation_code', 'reviewed_at'],
    requiredFields: ['donation_code', 'reviewed_at'],
    build({ donation: d, reviewedAt }) {
      return this.buildFacts({
        donation_code: d.donation_code,
        reviewed_at: reviewedAt,
      });
    },
  },

  'donation.rejected': {
    eventType: 'donation.rejected',
    entity: 'donation',
    anchored: true,
    allowlist: ['donation_code', 'reviewed_at'],
    requiredFields: ['donation_code', 'reviewed_at'],
    build({ donation: d, reviewedAt }) {
      return this.buildFacts({
        donation_code: d.donation_code,
        reviewed_at: reviewedAt,
      });
    },
  },

  'distribution.planned': {
    eventType: 'distribution.planned',
    entity: 'distribution',
    anchored: true,
    allowlist: ['distribution_code', 'distribution_date', 'item_count',
                'item_units', 'beneficiary_count'],
    requiredFields: ['distribution_code', 'distribution_date', 'item_count',
                     'item_units', 'beneficiary_count'],
    build({ distribution: d, itemCount, itemUnits, beneficiaryCount }) {
      return this.buildFacts({
        distribution_code: d.distribution_code,
        distribution_date: d.distribution_date,
        item_count: itemCount,
        item_units: itemUnits,
        beneficiary_count: beneficiaryCount,
      });
    },
  },

  'distribution.completed': {
    eventType: 'distribution.completed',
    entity: 'distribution',
    anchored: true,
    allowlist: ['distribution_code', 'completed_at', 'item_units',
                'children_served'],
    requiredFields: ['distribution_code', 'completed_at', 'item_units',
                     'children_served'],
    build({ distribution: d, completedAt, itemUnits, childrenServed }) {
      return this.buildFacts({
        distribution_code: d.distribution_code,
        completed_at: completedAt,
        item_units: itemUnits,
        children_served: childrenServed,
      });
    },
  },

  'distribution.cancelled': {
    eventType: 'distribution.cancelled',
    entity: 'distribution',
    anchored: true,
    allowlist: ['distribution_code'],
    requiredFields: ['distribution_code'],
    build({ distribution: d }) {
      return this.buildFacts({
        distribution_code: d.distribution_code,
      });
    },
  },

  'inventory.adjusted': {
    eventType: 'inventory.adjusted',
    entity: 'inventory',
    anchored: true,
    allowlist: ['sku', 'old_quantity', 'new_quantity', 'quantity_delta'],
    requiredFields: ['sku', 'old_quantity', 'new_quantity', 'quantity_delta'],
    build({ inventory: i }) {
      return this.buildFacts({
        sku: i.sku,
        old_quantity: i.old_quantity,
        new_quantity: i.new_quantity,
        quantity_delta: i.quantity_delta,
      });
    },
  },

  'donor.registered': {
    eventType: 'donor.registered',
    entity: 'donor',
    anchored: false, /* feed-only: local activity feed, no payload exists */
    allowlist: [],
    requiredFields: [],
    build() {
      throw new Error('donor.registered is feed-only; no payload is built');
    },
  },
};

/* Layer 1 helper shared by every entry: field-by-field construction from
   the entry's allowlist. Non-allowlisted keys in `factsSource` are ignored
   (never copied, never scanned, never logged). The entry's required-field
   + type/range validation runs on the built facts before they return. */
function buildFacts(factsSource) {
  const { buildFacts } = require('./hashing');
  const facts = buildFacts(this.allowlist, factsSource);
  for (const req of this.requiredFields) {
    if (facts[req] === undefined || facts[req] === null || facts[req] === '') {
      throw new Error(`${this.eventType}: required fact "${req}" missing`);
    }
  }
  validateFacts(this.eventType, facts);
  return facts;
}
for (const entry of Object.values(CATALOGUE)) entry.buildFacts = buildFacts;

/* Type/range validation per field, applied to the built facts before the
   payload is canonicalized. */
function validateFacts(eventType, facts) {
  const ints = ['item_count', 'item_units', 'beneficiary_count',
                'children_served', 'old_quantity', 'new_quantity',
                'quantity_delta'];
  for (const [key, value] of Object.entries(facts)) {
    if (ints.includes(key)) {
      if (!Number.isInteger(value)) {
        throw new Error(`${eventType}: fact "${key}" must be an integer`);
      }
    }
  }
  if (facts.quantity_delta === 0) {
    throw new Error('inventory.adjusted: quantity_delta cannot be 0');
  }
  if (facts.new_quantity !== undefined && Number.isInteger(facts.new_quantity) && facts.new_quantity < 0) {
    throw new Error('inventory.adjusted: new_quantity cannot be negative');
  }
  return facts;
}

function get(eventType) {
  const entry = CATALOGUE[eventType];
  if (!entry) throw new Error(`unknown event type "${eventType}"`);
  return entry;
}

function list() {
  return Object.values(CATALOGUE);
}

function anchoredEvents() {
  return Object.values(CATALOGUE).filter((e) => e.anchored);
}

module.exports = { CATALOGUE, get, list, anchoredEvents, validateFacts };
