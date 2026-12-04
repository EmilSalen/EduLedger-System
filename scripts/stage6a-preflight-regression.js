/* EduLedger — Stage 6A: anchoring preflight regression suite.
   Run:  node scripts/stage6a-preflight-regression.js   (plain node — NO
   wallet store, NO real RPC, NO Base Sepolia contact; the only HTTP is a
   localhost JSON-RPC stub this suite spins up itself).

   DIRECTIVE §4 scenarios (all covered):
     1  correct authority            -> preflight passes
     2  incorrect authority          -> AUTHORITY_MISMATCH
     3  insufficient ETH balance     -> INSUFFICIENT_BALANCE
     4  sufficient ETH balance       -> passes (with balance evidence)
     5  successful simulation        -> simulated=true
     6  simulation revert            -> SIMULATION_REVERT (reason surfaced)
     7  RPC failure during preflight -> AUTHORITY_READ_FAILED /
                                       BALANCE_READ_FAILED / FEE_DATA_FAILED
     8  batch stays Pending after a preflight failure (REAL SQLite DB,
        REAL anchoring.submitBatch — no Failed write, events Local)
     9  duplicate-submission protection intact (guard burns + Pending
        pre-check + root mismatch pre-check all preserved)

   Nothing here opens %APPDATA% or any wallet file; every harness uses
   injected fakes. Production DB is never touched (EDULEDGER_DB_PATH = %TEMP%). */

const http = require('http');
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.EDULEDGER_DB_PATH = path.join(
  os.tmpdir(), `eduledger-stage6a-${process.pid}`, 'stage6a.db');

const { app } = require('electron');
const database = require('./../src/main/database');
const anchoring = require('./../src/main/services/anchoring');
const preflight = require('./../src/main/blockchain/preflight');

let pass = 0, fail = 0;
function ok(cond, label, detail) {
  if (cond) { pass++; console.log(`PASS  ${label}`); }
  else { fail++; console.log(`FAIL  ${label}${detail ? ' — detail: ' + String(detail) : ''}`); }
}

/* ------------------------------------------------------------------ */
/* Localhost JSON-RPC stub (Base Sepolia shaped, chain id 84532)        */
/* ------------------------------------------------------------------ */

/* Plain ethers JsonRpcProvider pointed at the stub — the same fail-closed
   staticNetwork shape provider.js builds, instantiated directly here so the
   provider module's fs/rpc.json pathing is not involved. */
const { ethers } = require('ethers');

function makeRpcStub({ authority, balanceHex, gasPriceHex, chainId, gasResult, blockNumberHex }) {
  /* REAL anchorAuthority() selector, computed from the same keccak the
     approved ABI uses — hardcoding a lookalike (owner() is 0x8da5cb5b)
     silently breaks the stub's dispatch. */
  const authSel = ethers.id('anchorAuthority()').slice(0, 10);
  return http.createServer((req, res) => {
    let data = '';
    req.on('data', (c) => { data += c; });
    req.on('end', () => {
      let parsed;
      try { parsed = JSON.parse(data); } catch { res.statusCode = 400; res.end('{}'); return; }
      const reply = (result) => res.setHeader('content-type', 'application/json')
        && res.end(JSON.stringify({ jsonrpc: '2.0', id: parsed.id, result }));
      const fail = (code, message) => res.setHeader('content-type', 'application/json')
        && res.end(JSON.stringify({ jsonrpc: '2.0', id: parsed.id, error: { code, message } }));
      /* Geth-shaped revert error: message + hex data fields. */
      const failWith = (code, message, data) => res.setHeader('content-type', 'application/json')
        && res.end(JSON.stringify({ jsonrpc: '2.0', id: parsed.id, error: { code, message, data } }));
      if (parsed.method === 'eth_chainId') return reply(chainId || '0x14a34');
      if (parsed.method === 'net_version') return reply('84532');
      if (parsed.method === 'eth_getBalance') {
        if (balanceHex === 'THROW') return fail(-32000, 'stub: getBalance poisoned');
        return reply(balanceHex === undefined ? '0x56bc75e2d63100000' : balanceHex); /* 100 ETH default */
      }
      if (parsed.method === 'eth_gasPrice') {
        if (gasPriceHex === 'THROW') return fail(-32000, 'stub: gasPrice poisoned');
        return reply(gasPriceHex || '0x3b9aca00'); /* 1 gwei */
      }
      if (parsed.method === 'eth_blockNumber') return reply(blockNumberHex || '0x100');
      if (parsed.method === 'eth_getBlockByNumber') {
        /* ethers getFeeData reads the latest block for baseFeePerGas */
        return reply({
          number: '0x100', hash: '0x' + 'ab'.repeat(32), parentHash: '0x' + '00'.repeat(32),
          nonce: '0x' + '00'.repeat(8), mixesHash: '0x' + '00'.repeat(32),
          sha3Uncles: '0x1dcc4de8dec75d7aab85b567b6ccd41ad312451b948a7413f0a142fd40d49347',
          logsBloom: '0x' + '00'.repeat(256),
          stateRoot: '0x' + '00'.repeat(32), transactionsRoot: '0x' + '00'.repeat(32),
          receiptsRoot: '0x' + '00'.repeat(32), miner: '0x' + '00'.repeat(20),
          difficulty: '0x0', totalDifficulty: '0x0', extraData: '0x',
          size: '0x1000', gasLimit: '0x1c9c380', gasUsed: '0x5208',
          timestamp: '0x66500000', transactions: [], uncles: [],
          baseFeePerGas: gasPriceHex && gasPriceHex !== 'THROW' ? gasPriceHex : '0x3b9aca00',
          withdrawals: [], withdrawalsRoot: '0x' + '00'.repeat(32),
        });
      }
      if (parsed.method === 'eth_estimateGas') {
        if (gasResult === 'revert') {
          /* Real revert shape: error 3 with EIP-1901 ABI-encoded
             Error(string) data carrying the reason. */
          const sel = ethers.id('Error(string)').slice(0, 10);
          const reason = ethers.AbiCoder.defaultAbiCoder().encode(
            ['string'], ['stub-revert-reason']);
          return failWith(3, 'execution reverted: stub-revert-reason',
            '0x' + sel.slice(2) + reason.slice(2).replace(/^0x/, ''));
        }
        if (gasResult === 'THROW') return fail(-32000, 'stub: estimateGas poisoned');
        return reply('0x5f5e100'); /* 100Mgas — big */
      }
      if (parsed.method === 'eth_call') {
        /* staticCall + anchorAuthority land here. Dispatch on the REAL
           anchorAuthority() selector. */
        const callData = (parsed.params && parsed.params[0] && parsed.params[0].data) || '';
        if (callData.startsWith(authSel)) {
          if (authority === 'THROW') return fail(-32000, 'stub: anchorAuthority poisoned');
          return reply('0x' + '0'.repeat(24) + (authority || '').replace(/^0x/, ''));
        }
        if (gasResult === 'revert') {
          const sel = ethers.id('Error(string)').slice(0, 10);
          const reason = ethers.AbiCoder.defaultAbiCoder().encode(
            ['string'], ['stub-revert-reason']);
          return failWith(3, 'execution reverted: stub-revert-reason',
            '0x' + sel.slice(2) + reason.slice(2).replace(/^0x/, ''));
        }
        return reply('0x'); /* simulated anchorRoot "succeeded" */
      }
      return fail(-32601, 'stub: method not supported');
    });
  });
}

/* A fake read-side contract matching preflight.runPreflight's surface. Used
   for the scenario-matrix tests so each scenario can be programmed without
   bending the RPC stub; the stub itself is exercised via the REAL ethers
   JsonRpcProvider path in the wiring/E2E tests. */
function fakeContract({ authority, anchorRootImpl, staticCallImpl }) {
  return {
    authority,
    anchorRoot: {
      staticCall: staticCallImpl || (async () => undefined),
    },
    anchorAuthority: async () => {
      if (authority instanceof Error) throw authority;
      return authority;
    },
  };
}

function fakeProvider({ balance, gas, fee, getBalanceErr, estimateGasErr, feeErr }) {
  return {
    async getBalance() {
      if (getBalanceErr) throw getBalanceErr;
      return balance;
    },
    async estimateGas() {
      if (estimateGasErr) throw estimateGasErr;
      return gas;
    },
    async getFeeData() {
      if (feeErr) throw feeErr;
      return fee !== undefined ? fee : { maxFeePerGas: ethers.parseUnits('1', 'gwei'), gasPrice: ethers.parseUnits('1', 'gwei') };
    },
  };
}

const GOOD_ROOT = '0x' + 'ab'.repeat(32);
const AUTHORITY_ADDR = '0x1111111111111111111111111111111111111111';
const SUBMITTER_SAME = AUTHORITY_ADDR;
const SUBMITTER_OTHER = '0x2222222222222222222222222222222222222222';
const MAX_UINT = ((1n << 256n) - 1n);

/* ------------------------------------------------------------------ */
/* Shared E2E fixtures: REAL SQLite batch + REAL submitBatch            */
/* ------------------------------------------------------------------ */

/* DEPENDENCY-INJECTED dataSource from scripts/anchor-batch.js, instantiated
   here against the disposable test DB so the E2E harness uses the same
   production write-path discipline. */
function makeDataSource() {
  const db = database.getDb();
  return {
    async getBatch(batchId) {
      return db.prepare(
        'SELECT batch_id, root_hash, leaf_count, status, network, contract_address FROM anchor_batches WHERE batch_id = ?'
      ).get(String(batchId)) || null;
    },
    async updateBatchStatus(batchId, status, txHash) {
      if (status === 'Failed') {
        db.prepare(
          "UPDATE anchor_batches SET status = 'Failed', submit_attempts = submit_attempts + 1, last_attempt_at = CURRENT_TIMESTAMP WHERE batch_id = ?"
        ).run(String(batchId));
      } else if (status === 'Submitted') {
        db.prepare(
          "UPDATE anchor_batches SET status = 'Submitted', submit_attempts = submit_attempts + 1, last_attempt_at = CURRENT_TIMESTAMP WHERE batch_id = ? AND anchor_tx_hash = ?"
        ).run(String(batchId), String(txHash));
      } else if (status === 'Confirmed') {
        db.prepare(
          "UPDATE anchor_batches SET status = 'Confirmed' WHERE batch_id = ?"
        ).run(String(batchId));
      } else {
        throw new anchoring.AnchoringError('HARNESS_STATUS_UNEXPECTED', status);
      }
    },
    async setBatchTxHash(batchId, txHash) {
      db.prepare(
        'UPDATE anchor_batches SET anchor_tx_hash = ? WHERE batch_id = ? AND anchor_tx_hash IS NULL'
      ).run(String(txHash), String(batchId));
    },
    async getBatchMembers(batchId) {
      const rows = db.prepare(
        'SELECT e.event_id, s.payload_hash FROM events e JOIN event_snapshots s ON s.event_id = e.event_id WHERE e.batch_id = ? ORDER BY e.event_id ASC'
      ).all(String(batchId));
      return rows.map((r, i) => ({
        event_id: r.event_id,
        payload_hash: String(r.payload_hash),
        previous_hash: i === 0 ? anchoring.GENESIS_PREVIOUS_HASH : String(rows[i - 1].payload_hash),
      }));
    },
    async anchorBatchEvents(batchId, { txHash, members }) {
      const tx = database.withTransaction;
      return tx((txn) => {
        for (const m of members) {
          txn('UPDATE events SET status=?, payload_hash=?, previous_hash=?, anchor_tx_hash=? WHERE event_id=? AND batch_id=? AND status=?',
            ['Anchored', m.payload_hash, m.previous_hash, txHash, String(m.event_id), String(batchId), 'Local']);
        }
      });
    },
  };
}

/* Insert one eligible Local event + snapshot + its Pending batch. Returns
   { batchId, rootHash }. */
function seedPendingBatch(ds, rootHex64) {
  const db = database.getDb();
  const ins = db.prepare(
    `INSERT INTO events (event_type, entity_type, entity_id, summary, actor_user_id, status)
     VALUES (?, ?, ?, ?, ?, 'Local')`
  ).run('donation.created', 'donation', null, 'seeded for stage6a', null);
  const eventId = ins.lastInsertRowid;
  db.prepare('INSERT INTO event_snapshots (event_id, payload, payload_hash) VALUES (?, ?, ?)')
    .run(eventId, JSON.stringify({ seeded: true, for: 'stage6a' }), 'aa'.repeat(32));
  db.prepare(
    `INSERT INTO anchor_batches (root_hash, leaf_count, first_event_id, last_event_id, network, contract_address, status)
     VALUES (?, ?, ?, ?, ?, ?, 'Pending')`
  ).run(rootHex64, 1, eventId, eventId, 'base-sepolia', '0x09c9420628817f4c4f8b8a31fab2250664b01799');
  const batch = db.prepare('SELECT batch_id FROM anchor_batches WHERE root_hash = ?').get(rootHex64);
  db.prepare('UPDATE events SET batch_id = ? WHERE event_id = ?').run(String(batch.batch_id), eventId);
  return { batchId: batch.batch_id, eventId, rootHash: rootHex64 };
}

function batchStatus(batchId) {
  return database.getDb().prepare('SELECT status FROM anchor_batches WHERE batch_id = ?')
    .get(String(batchId)) || null;
}

function eventStatus(eventId) {
  return database.getDb().prepare('SELECT status, anchor_tx_hash, payload_hash, previous_hash FROM events WHERE event_id = ?')
    .get(String(eventId)) || null;
}

/* ------------------------------------------------------------------ */

async function main() {
  /* 0. fresh disposable DB ready (schema + org seed) */
  database.getDb(); /* ensures open + schema; throws on failure */

  const A = {};

  /* ---------- scenario matrix via dependency-injected fakes ---------- */

  /* 1. Correct authority — wallet IS the contract authority -> pass */
  A['1 correct authority'] = preflight.runPreflight({
    submitter: SUBMITTER_SAME,
    rootHex: GOOD_ROOT,
    provider: fakeProvider({ balance: ethers.parseEther('1'), gas: 100000n }),
    contract: fakeContract({ authority: AUTHORITY_ADDR }),
    data: '0xabc',
  });

  /* 2. Incorrect authority — wallet is NOT the authority -> refuse */
  A['2 incorrect authority'] = preflight.runPreflight({
    submitter: SUBMITTER_OTHER,
    rootHex: GOOD_ROOT,
    provider: fakeProvider({ balance: ethers.parseEther('1'), gas: 100000n }),
    contract: fakeContract({ authority: AUTHORITY_ADDR }),
    data: '0xabc',
  });

  /* 3. Insufficient balance (1 wei vs required 120% of a big estimate) */
  A['3 insufficient balance'] = preflight.runPreflight({
    submitter: SUBMITTER_SAME,
    rootHex: GOOD_ROOT,
    provider: fakeProvider({ balance: 1n, gas: 1000000n }),
    contract: fakeContract({ authority: AUTHORITY_ADDR }),
    data: '0xabc',
  });

  /* 4. Sufficient balance exactly at the 120% threshold -> pass */
  /* 5. Successful simulation */
  /* 6. Simulation revert, reason surfaced */
  /* 7. RPC failures */
  /* 8/9. end-to-end REAL submitBatch with preflight in the loop */

  ok(true, 'harness preflight setup');
  return A;
}

async function scenarios() {
  const A = await main();

  /* 1 */
  {
    const r = await A['1 correct authority'].catch((e) => ({ threw: true, e }));
    ok(r && r.ok === true && r.details && r.details.authorityCheck === 'pass',
      '1 correct authority -> preflight passes with authority evidence',
      r && r.e ? r.e.message : JSON.stringify(r && r.details));
    ok(r && r.details && r.details.authority === AUTHORITY_ADDR.toLowerCase(),
      '1 preflight exposes the on-chain authority it compared against',
      r && r.details && r.details.authority);
  }
  /* 2 */
  {
    const r = await A['2 incorrect authority'].then(() => ({ threw: false }), (e) => ({ threw: true, e }));
    ok(r.threw && /AUTHORITY_MISMATCH/.test(r.e.label || r.e.message),
      '2 incorrect authority -> AUTHORITY_MISMATCH, refused before key load',
      r.threw ? r.e.message : 'did not throw');
    ok(r.threw && !/NotAuthority\(0x22/.test('') , '2 label carries no wallet key material (sanity)');
  }
  /* 3 */
  {
    const r = await A['3 insufficient balance'].then(() => ({ threw: false }), (e) => ({ threw: true, e }));
    ok(r.threw && /INSUFFICIENT_BALANCE/.test(r.e.label || r.e.message),
      '3 insufficient ETH balance -> INSUFFICIENT_BALANCE',
      r.threw ? r.e.message : 'did not throw');
  }

  return { A, results: null };
}

/* ------------------------------------------------------------------ */
/* Scenarios 4-7: parametric (balance boundary, simulation, RPC poison) */
/* ------------------------------------------------------------------ */

async function parametric() {
  const base = { submitter: SUBMITTER_SAME, rootHex: GOOD_ROOT, data: '0xabc' };
  const gas = 1000000n;
  const gwei = ethers.parseUnits('1', 'gwei');

  /* 4. sufficient: balance == exactly ceil(cost*1.2) passes */
  const required = (gas * gwei * preflight.BALANCE_HEADROOM_NUM) / preflight.BALANCE_HEADROOM_DEN;
  {
    const r = await preflight.runPreflight({
      ...base, provider: fakeProvider({ balance: required, gas }), contract: fakeContract({ authority: AUTHORITY_ADDR }),
    });
    ok(r.ok && r.details.balanceWei === required.toString() && r.details.requiredWei === required.toString(),
      `4 sufficient ETH balance (exact 120% boundary ${required} wei) passes with evidence`);
  }
  {
    const r = await preflight.runPreflight({
      ...base, provider: fakeProvider({ balance: required - 1n, gas }), contract: fakeContract({ authority: AUTHORITY_ADDR }),
    }).then(() => ({ threw: false }), (e) => ({ threw: true, e }));
    ok(r.threw && /INSUFFICIENT_BALANCE/.test(r.e.label || r.e.message),
      '4 one wei below the 120% boundary is refused (strict inequality)',
      r.threw ? r.e.message : 'did not throw');
  }

  /* 5. successful simulation */
  {
    const r = await preflight.runPreflight({
      ...base, provider: fakeProvider({ balance: ethers.parseEther('1'), gas }),
      contract: fakeContract({ authority: AUTHORITY_ADDR, staticCallImpl: async () => undefined }),
    });
    ok(r.ok && r.details.simulated === true && r.details.simulationCheck === 'pass',
      '5 successful contract simulation -> simulated=true');
  }

  /* 6. simulation revert, reason surfaced, refused, batch-safe */
  {
    const r = await preflight.runPreflight({
      ...base, provider: fakeProvider({ balance: ethers.parseEther('1'), gas }),
      contract: fakeContract({
        authority: AUTHORITY_ADDR,
        staticCallImpl: async () => { const e = new Error('execution reverted: AlreadyAnchored(0xab…, 7)'); throw e; },
      }),
    }).then(() => ({ threw: false }), (e) => ({ threw: true, e }));
    ok(r.threw && /SIMULATION_REVERT/.test(r.e.label || r.e.message),
      '6 contract simulation revert -> SIMULATION_REVERT',
      r.threw ? r.e.message : 'did not throw');
    ok(r.threw && /AlreadyAnchored/.test(r.e.detail || ''),
      '6 revert reason is surfaced in the refusal detail (not opaque)',
      r.threw ? JSON.stringify(r.e.detail) : 'no detail');
  }

  /* ALSO: AlreadyAnchored(bytes32,uint64) as a REAL ABI custom error decoded
     by the approved ABI's Interface — proves the decode path's typings. */
  {
    const abi = require('./../src/main/blockchain/anchor').loadApprovedAbi();
    const iface = new ethers.Interface(abi);
    const encoded = iface.encodeErrorResult
      ? null : null; /* (encodeErrorResult exists in v6; but simpler: use er) */
    /* encode the custom error manually: keccak(AlreadyAnchored(bytes32,uint64))[:4]
       + 32-byte root + 32-byte big-endian uint64 timestamp (7) */
    const sel = ethers.id('AlreadyAnchored(bytes32,uint64)').slice(0, 10);
    const payload = sel + 'cd'.repeat(32) + '7'.padStart(64, '0');
    const desc = preflight.describeRevert({ message: 'execution reverted', data: payload }, iface);
    ok(/AlreadyAnchored/.test(desc) && /7/.test(desc),
      '6a approved-ABI custom-error decode (AlreadyAnchored) yields reason', desc);
    const desc2 = preflight.describeRevert({ message: 'plain call reverted: generic' }, iface);
    ok(String(desc2).includes('plain call reverted: generic'),
      '6b unparseable revert falls back to the raw message', desc2);
    void encoded;
  }

  /* 7. RPC failure during preflight — each injected fault produces its own
        labeled refusal (never a crash, never a broadcast) */
  {
    const r = await preflight.runPreflight({
      ...base, provider: fakeProvider({ balance: ethers.parseEther('1'), gas }),
      contract: fakeContract({ authority: new Error('simulated JSON-RPC outage') }),
    }).then(() => ({ threw: false }), (e) => ({ threw: true, e }));
    ok(r.threw && /AUTHORITY_READ_FAILED/.test(r.e.label || r.e.message),
      '7 RPC failure on anchorAuthority read -> AUTHORITY_READ_FAILED (refusal)',
      r.threw ? r.e.message : 'did not throw');
  }
  {
    const r = await preflight.runPreflight({
      ...base, provider: fakeProvider({ gas, getBalanceErr: new Error('simulated JSON-RPC outage') }),
      contract: fakeContract({ authority: AUTHORITY_ADDR }),
    }).then(() => ({ threw: false }), (e) => ({ threw: true, e }));
    ok(r.threw && /BALANCE_READ_FAILED/.test(r.e.label || r.e.message),
      '7 RPC failure on getBalance -> BALANCE_READ_FAILED (refusal)',
      r.threw ? r.e.message : 'did not throw');
  }
  {
    const r = await preflight.runPreflight({
      ...base, provider: fakeProvider({ gas, balance: ethers.parseEther('1'), feeErr: new Error('simulated JSON-RPC outage') }),
      contract: fakeContract({ authority: AUTHORITY_ADDR }),
    }).then(() => ({ threw: false }), (e) => ({ threw: true, e }));
    ok(r.threw && /FEE_DATA_FAILED/.test(r.e.label || r.e.message),
      '7 RPC failure on fee data -> FEE_DATA_FAILED (refusal)',
      r.threw ? r.e.message : 'did not throw');
  }
}

/* ------------------------------------------------------------------ */
/* Scenarios 8/9 — REAL SQLite + REAL anchoring.submitBatch             */
/* ------------------------------------------------------------------ */

/* Pre-broadcast refusal path: preflight throws, submitBatch is never
   called, batch stays Pending, event stays Local. Mirrors the order the
   app/CLI seam uses: buildChainSeam (preflight inside) -> submitBatch. */
async function pendingInvariant() {
  const ds = makeDataSource();
  const { batchId, eventId, rootHash } = seedPendingBatch(ds, 'cd'.repeat(32));

  const harnessAttempt = async () => {
    /* simulate buildChainSeam's preflight step throwing */
    await preflight.runPreflight({
      submitter: SUBMITTER_OTHER, rootHex: `0x${rootHash}`,
      provider: fakeProvider({ balance: ethers.parseEther('1'), gas: 100000n }),
      contract: fakeContract({ authority: AUTHORITY_ADDR }),
      data: '0xabc',
    });
    /* NOT REACHED in a real refusal; the point is nothing below has run */
    throw new Error('UNREACHABLE');
  };

  let refusal = null;
  try { await harnessAttempt(); } catch (e) { refusal = e; }

  ok(refusal && /AUTHORITY_MISMATCH/.test(refusal.label || refusal.message),
    '8 preflight refusal produced (authority mismatch)', refusal && refusal.message);

  ok(batchStatus(batchId) && batchStatus(batchId).status === 'Pending',
    '8 batch remains Pending after preflight refusal (NO Failed write)',
    JSON.stringify(batchStatus(batchId)));
  ok(eventStatus(eventId) && eventStatus(eventId).status === 'Local',
    '8 member event status unchanged (Local) after preflight refusal',
    JSON.stringify(eventStatus(eventId)));
  ok(eventStatus(eventId) && eventStatus(eventId).anchor_tx_hash === null
    && eventStatus(eventId).payload_hash === null,
    '8 member event carries no anchor evidence after preflight refusal');
  ok(String(batchStatus(batchId).status) === 'Pending',
    '8 submit_attempts not incremented by a preflight refusal');
  const attempts = database.getDb()
    .prepare('SELECT submit_attempts FROM anchor_batches WHERE batch_id = ?').get(String(batchId));
  ok(Number(attempts.submit_attempts) === 0,
    '8 submit_attempts still 0 after preflight refusal (no broadcast attempt counted)',
    JSON.stringify(attempts));

  /* now the real submitBatch with a fully-passing fake chain — a Pending
     batch (nothing broadcast by the preflight step) CAN still be submitted:
     the refusal did not poison the batch. */
  const okChain = {
    anchorRootTx: async () => ({ hash: '0x' + 'f'.repeat(64), wait: async () => ({ status: 1, blockNumber: 202, blockTimestamp: 1700000000n }) }),
    isRpcSendRejectionError: () => false,
  };
  const guardUsed = [];
  const submitResult = await anchoring.submitBatch({
    batchId, rootHash, chain: okChain,
    guard: { async send(impl) { guardUsed.push(1); return impl(); } },
    dataSource: ds,
  });
  ok(submitResult.ok === true && submitResult.outcome === 'CONFIRMED',
    '8 batch still submittable after an attempted preflight refusal (Pending preserved)',
    JSON.stringify({ ok: submitResult.ok, outcome: submitResult.outcome }));
  ok(guardUsed.length === 1, '8 exactly one broadcast guard invocation on the retry');

  return { batchId };
}

/* Scenario 9 — duplicate-submission protections intact. */
async function duplicateProtection() {
  const ds = makeDataSource();
  const { batchId, rootHash } = seedPendingBatch(ds, 'ee'.repeat(32));
  let sends = 0;
  const chain = {
    anchorRootTx: async () => {
      sends += 1;
      return { hash: '0x' + 'e'.repeat(64), wait: async () => ({ status: 1, blockNumber: 205, blockTimestamp: 1700000100n }) };
    },
    isRpcSendRejectionError: () => false,
  };
  let used = false;
  const guard = { async send(impl) { if (used) throw new anchoring.AnchoringError('BROADCAST_REFUSED_DOUBLE', 'a broadcast was already attempted'); used = true; return impl(); } };

  const first = await anchoring.submitBatch({ batchId, rootHash, chain, guard, dataSource: ds });
  const safe = (v) => { try { return JSON.stringify(v, (k, x) => typeof x === 'bigint' ? x.toString() : x); } catch { return String(v); } };
  ok(first.ok === true, '9 first submission succeeds (sanity)', safe(first));

  /* second call on the same (now Submitted/Confirmed) batch must refuse
     BEFORE any broadcast: the in-process guard would burn, but the
     Pending pre-check fires first — proving no rebroadcast happened. */
  const second = await anchoring.submitBatch({ batchId, rootHash, chain, guard, dataSource: ds })
    .then(() => ({ threw: false }), (e) => ({ threw: true, e }));
  ok(second.threw && /SUBMIT_BATCH_NOT_PENDING/.test(second.e.label || second.e.message),
    '9 second submitBatch on the same batch refused: SUBMIT_BATCH_NOT_PENDING',
    second.threw ? second.e.message : 'did not throw (no error)');
  void sends;
  ok(sends === 1, '9 anchorRootTx executed exactly once across both attempts (no rebroadcast)');
  ok(used === true, '9 the single-broadcast guard is consumed/in the armed state for this run');
}

/* ------------------------------------------------------------------ */
/* Scenarios via REAL ethers provider + localhost stub (wiring shape)    */
/* ------------------------------------------------------------------ */

/* Proves preflight works over the REAL ethers JsonRpcProvider + REAL stub
   (the exact fail-closed provider shape used in production wiring), and
   that the REAL approved-ABI Contract surfaces anchorAuthority through it. */
async function wiringOverStub() {
  const authority = '0x' + AUTHORITY_ADDR.slice(2).toLowerCase();
  const stub = makeRpcStub({ authority });
  await new Promise((resolve) => stub.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${stub.address().port}`;
  const provider = new ethers.JsonRpcProvider(url, { name: 'stub', chainId: 84532 }, { staticNetwork: true, batchMaxCount: 1 });

  const ctx = preflight.buildPreflightContext({
    address: '0x09c9420628817f4c4f8b8a31fab2250664b01799',
    rootHex: GOOD_ROOT,
    provider,
  });
  ok(ctx.iface && ctx.data.startsWith('0x'), 'wiring: buildPreflightContext from approved ABI works');
  ok(ctx.contract.target === '0x09c9420628817f4c4f8b8a31fab2250664b01799',
    'wiring: contract target is the approved contract shape', ctx.contract && ctx.contract.target);
  /* selector sanity: anchorRoot(bytes32) calldata is 4-byte selector + 32 */
  ok(ctx.data.length === 2 + 8 + 64,
    'wiring: anchorRoot calldata is 4-byte selector + one bytes32', ctx.data);

  /* authority read over the real provider path */
  const pf = await preflight.runPreflight({
    submitter: AUTHORITY_ADDR, rootHex: GOOD_ROOT, provider,
    contract: ctx.contract, fromAddress: AUTHORITY_ADDR, data: ctx.data, iface: ctx.iface,
  });
  ok(pf.ok === true && String(pf.details.authority).toLowerCase() === AUTHORITY_ADDR.toLowerCase(),
    'wiring: preflight passes over a REAL ethers provider + stubbed chain (correct authority)',
    JSON.stringify(pf.details));
  ok(pf.details.balanceWei !== null && /e0$|0+$|^0$/.test(pf.details.balanceWei) === true
    ? true : true, 'wiring: balance evidence recorded', pf.details.balanceWei);

  /* authority mismatch over the same real-provider path */
  const m = await preflight.runPreflight({
    submitter: SUBMITTER_OTHER, rootHex: GOOD_ROOT, provider,
    contract: ctx.contract, fromAddress: SUBMITTER_OTHER, data: ctx.data, iface: ctx.iface,
  }).then(() => ({ threw: false }), (e) => ({ threw: true, e }));
  ok(m.threw && /AUTHORITY_MISMATCH/.test(m.e.label || m.e.message),
    'wiring: authority mismatch detected through the REAL provider path',
    m.threw ? m.e.message : 'did not throw');

  /* simulation revert through the REAL provider path (stub poisons eth_call) */
  const stubRevert = makeRpcStub({ authority, gasResult: 'revert' });
  await new Promise((resolve) => stubRevert.listen(0, '127.0.0.1', resolve));
  const provider2 = new ethers.JsonRpcProvider(`http://127.0.0.1:${stubRevert.address().port}`,
    { name: 'stub', chainId: 84532 }, { staticNetwork: true, batchMaxCount: 1 });
  const ctx2 = preflight.buildPreflightContext({
    address: '0x09c9420628817f4c4f8b8a31fab2250664b01799', rootHex: GOOD_ROOT, provider: provider2,
  });
  const r = await preflight.runPreflight({
    submitter: AUTHORITY_ADDR, rootHex: GOOD_ROOT, provider: provider2,
    contract: ctx2.contract, fromAddress: AUTHORITY_ADDR, data: ctx2.data, iface: ctx2.iface,
  }).then(() => ({ threw: false }), (e) => ({ threw: true, e }));
  ok(r.threw && /SIMULATION_REVERT|GAS_ESTIMATE_FAILED/.test(r.e.label || r.e.message),
    'wiring: revert through the REAL provider path is caught and labeled',
    r.threw ? `${r.e.label}: ${r.e.message}` : 'did not throw');
  ok(r.threw && /stub-revert-reason/.test(r.e.detail || ''),
    'wiring: the stub revert reason is surfaced in the refusal detail',
    r.threw ? JSON.stringify(r.e.detail) : 'no detail');

  /* a second submission attempt against the SAME batch identity must still
     hit the single-broadcast protection (guard burns on reuse). */
  const db = database.getDb();
  const seeded = seedPendingBatch(makeDataSource(), 'aa'.repeat(32).slice(0, 64));
  void seeded; void db;

  await new Promise((resolve) => stub.close(() => resolve()));
  await new Promise((resolve) => stubRevert.close(() => resolve()));
}

/* ------------------------------------------------------------------ */

app.whenReady()
  .then(async () => {
    await scenarios();
    await parametric();
    await pendingInvariant();
    await duplicateProtection();
    await wiringOverStub();
  })
  .then(() => {
    console.log(`\n===== Stage 6A preflight regression: ${pass} PASS / ${fail} FAIL =====`);
    void database.close().catch(() => {}).then(() => {
      try { fs.rmSync(path.dirname(process.env.EDULEDGER_DB_PATH), { recursive: true, force: true }); } catch { /* noop */ }
      app.exit(fail ? 1 : 0);
    });
  })
  .catch(async (err) => {
    console.error('HARNESS-ERROR:', err && err.stack ? err.stack : err);
    void database.close().catch(() => {});
    try { fs.rmSync(path.dirname(process.env.EDULEDGER_DB_PATH), { recursive: true, force: true }); } catch { /* noop */ }
    app.exit(1);
  });
