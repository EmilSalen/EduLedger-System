/* EduLedger — provider network-identity tests (plain node, LOCAL ONLY).
   Run: node scripts/test-provider-rpc.js

   Post-audit corrected harness: all checks are async and awaited, rejected
   async bodies are recorded as FAIL (T0 self-tests prove it), the tally is
   computed only after everything settles, and exit is nonzero on any
   failure. Spins up an HTTP stub on 127.0.0.1:<random port> that answers
   eth_chainId with configurable scenarios. NEVER contacts an external
   network. */

const http = require('http');
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const provider = require('../src/main/blockchain/provider');

const results = [];

/* Same contract as test-blockchain.js: body executes, promises settle,
   rejections land in catch. A non-function body is a FAIL, never a pass.
   `sink` defaults to the real tally; T0 self-tests pass an isolated array
   so their deliberate failures never pollute the suite result. */
async function check(name, body, sink = results) {
  let entry;
  if (typeof body !== 'function') {
    entry = { name, pass: false, detail: 'HARNESS_MISUSE: check body is not a function' };
  } else {
    try {
      const out = body();
      if (out instanceof Promise) await out;
      entry = { name, pass: true, detail: '' };
    } catch (err) {
      entry = { name, pass: false, detail: String((err && err.message) || err) };
    }
  }
  sink.push(entry);
  if (sink === results) {
    console.log(`${entry.pass ? 'PASS' : 'FAIL'}  ${name}${entry.pass ? '' : '  -- ' + entry.detail}`);
  }
  return entry;
}

/* Track stub servers so even a mid-test crash cannot leak sockets. */
const openServers = new Set();
function track(server) {
  openServers.add(server);
  return () => { openServers.delete(server); };
}
process.on('exit', () => { for (const s of openServers) { try { s.close(); } catch { /* Exiting */ } } });

function makeStub(mode) {
  const server = http.createServer((req, res) => {
    let data = '';
    req.on('data', (c) => { data += c; });
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      if (mode === 'correct') {
        res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: '0x14a34' })); /* 84532 */
      } else if (mode === 'wrong') {
        res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: '0x1' })); /* Ethereum mainnet */
      } else if (mode === 'garbage') {
        res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: 'not-hex' }));
      } else if (mode === 'missing-result') {
        res.end(JSON.stringify({ jsonrpc: '2.0', id: 1 }));
      } else if (mode === 'http-500') {
        res.statusCode = 500; res.end('boom');
      } else if (mode === 'hang') {
        /* never respond — fetch aborts at the timeout */
      }
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
    track(server);
    resolve({ server, url: `http://127.0.0.1:${server.address().port}` });
  }));
}

async function writeConfig(url, extras = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eduledger-rpc-'));
  fs.writeFileSync(path.join(dir, 'rpc.json'), JSON.stringify({
    schemaVersion: 1, network: 'base-sepolia', chainId: 84532, rpcUrl: url, ...extras,
  }));
  return dir;
}

async function closeServer(server) {
  await new Promise((resolve) => { server.close(() => resolve()); });
}

/* ------------------------------------------------------------------ */

async function main() {
  /* T0 — harness self-tests (deliberate failures in isolated sinks) */
  await check('T0a harness records async rejection as FAIL', async () => {
    const sink = [];
    const entry = await check('(inner) deliberate async failure', async () => {
      await new Promise((resolve) => setTimeout(resolve, 1));
      throw new Error('deliberate-async-rejection');
    }, sink);
    assert.strictEqual(sink.length, 1, 'entry missing from isolated sink');
    assert.strictEqual(entry.pass, false, 'rejected async body recorded as pass');
    assert.ok(entry.detail.includes('deliberate-async-rejection'), entry.detail);
  });
  await check('T0b harness records sync throw as FAIL', async () => {
    const sink = [];
    const entry = await check('(inner) deliberate sync failure', () => { assert.strictEqual(1, 2); }, sink);
    assert.strictEqual(entry.pass, false, 'throwing body recorded as pass');
  });
  await check('T0c harness records resolved async body as PASS', async () => {
    const sink = [];
    const entry = await check('(inner) deliberate async success', async () => {
      await new Promise((resolve) => setTimeout(resolve, 1));
    }, sink);
    assert.strictEqual(entry.pass, true, 'resolved async body not recorded as pass');
  });

  /* config validation (no network) */
  check('P1 config missing fails closed', () => {
    const r = provider.loadConfig(fs.mkdtempSync(path.join(os.tmpdir(), 'empty-')));
    assert(r.configured === false && r.error.startsWith('RPC_NOT_CONFIGURED'),
      JSON.stringify(r));
  });
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'badcfg-')); const f = path.join(dir, 'rpc.json');
    fs.writeFileSync(f, JSON.stringify({ schemaVersion: 1, network: 'ethereum', chainId: 1, rpcUrl: 'http://x' }));
    await check('P2 wrong network name rejected', async () => {
      assert(provider.loadConfig(dir).error.startsWith('RPC_CONFIG_NETWORK_MISMATCH'));
    });
    fs.writeFileSync(f, JSON.stringify({ schemaVersion: 1, network: 'base-sepolia', chainId: 1, rpcUrl: 'http://x' }));
    await check('P3 wrong config chainId rejected', async () => {
      assert(provider.loadConfig(dir).error.startsWith('RPC_CONFIG_CHAIN_MISMATCH'));
    });
  }

  /* initialize() against stubs */
  provider.resetForTest();
  {
    const { server, url } = await makeStub('wrong');
    const dir = await writeConfig(url);
    const r = await provider.initialize({ dataDir: dir });
    await check('P4 wrong-chain RPC blocked with CHAIN_MISMATCH', async () => {
      assert(r.ok === false && r.blockedReason.startsWith('CHAIN_MISMATCH'), r.blockedReason);
      assert(r.blockedReason.includes('chainId 1,') || r.blockedReason.includes('chainId 1, expected'),
        r.blockedReason);
    });
    await check('P5 no provider handed out after mismatch', async () => {
      assert.throws(() => provider.getProvider(), /CHAIN_MISMATCH/);
    });
    await check('P6 status reports blocked', async () => {
      const s = provider.currentStatus();
      assert(s.connected === false && s.blockedReason.startsWith('CHAIN_MISMATCH'),
        JSON.stringify(s));
      assert(s.chainId === '1', `chainId ${s.chainId}`);
    });
    await closeServer(server);
  }

  provider.resetForTest();
  {
    const { server, url } = await makeStub('garbage');
    const dir = await writeConfig(url);
    const r = await provider.initialize({ dataDir: dir });
    await check('P7 malformed chainId blocked (RPC_UNREACHABLE after retries)', async () => {
      assert(r.ok === false && r.blockedReason.startsWith('RPC_UNREACHABLE'), r.blockedReason);
    });
    await closeServer(server);
  }

  provider.resetForTest();
  {
    const { server, url } = await makeStub('missing-result');
    const dir = await writeConfig(url);
    const r = await provider.initialize({ dataDir: dir });
    await check('P8 missing result blocked', async () => { assert(r.ok === false, JSON.stringify(r)); });
    await closeServer(server);
  }

  provider.resetForTest();
  {
    const { server, url } = await makeStub('http-500');
    const dir = await writeConfig(url);
    const r = await provider.initialize({ dataDir: dir });
    await check('P9 HTTP 500 blocked with labeled reason', async () => {
      assert(r.ok === false && r.blockedReason.startsWith('RPC_UNREACHABLE'), r.blockedReason);
    });
    await closeServer(server);
  }

  provider.resetForTest();
  {
    /* assertNetworkIdentity() reads config from the production path
       (%APPDATA%\EduLedger\rpc.json) — no dataDir param — so point APPDATA
       at a temp dir for this block. This exercises the REAL production
       resolution on both initialize() and the re-check, no monkeypatching. */
    const { server, url } = await makeStub('correct');
    const appDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eduledger-rpc-app-'));
    fs.mkdirSync(path.join(appDataDir, 'EduLedger'), { recursive: true });
    fs.writeFileSync(path.join(appDataDir, 'EduLedger', 'rpc.json'), JSON.stringify({
      schemaVersion: 1, network: 'base-sepolia', chainId: 84532, rpcUrl: url,
    }));
    const prevAppData = process.env.APPDATA;
    process.env.APPDATA = appDataDir;
    try {
      const r = await provider.initialize(); /* resolves via APPDATA like production */
      await check('P10 correct-chain RPC initializes', async () => {
        assert(r.ok === true && r.chainId === '84532' && r.networkName === 'base-sepolia',
          JSON.stringify(r));
      });
      await check('P11 provider handed out when healthy', async () => {
        assert(provider.getProvider() !== null, 'provider is null when healthy');
      });
      await check('P12 assertNetworkIdentity passes on healthy stub via production config path', async () => {
        const chainId = await provider.assertNetworkIdentity(); /* rejection would FAIL via harness */
        assert.strictEqual(chainId, 84532n, `identity returned ${chainId}`);
      });
    } finally {
      process.env.APPDATA = prevAppData;
      await closeServer(server);
      fs.rmSync(appDataDir, { recursive: true, force: true });
    }
  }

  /* explicit raw function against a fresh stub */
  await check('P13 rawEthChainId parses 0x14a34 as 84532', async () => {
    const { server, url } = await makeStub('correct');
    try {
      const v = await provider.rawEthChainId(url);
      assert.strictEqual(v, 84532n, `parsed ${v}`);
    } finally {
      await closeServer(server);
    }
  });

  /* explicit raw function rejects garbage responses */
  await check('P14 rawEthChainId rejects garbage result', async () => {
    const { server, url } = await makeStub('garbage');
    try {
      await assert.rejects(() => provider.rawEthChainId(url), (e) => {
        assert.ok(String(e.message).length > 0, 'error has no message');
        return true;
      });
    } finally {
      await closeServer(server);
    }
  });

  provider.resetForTest();
}

main().then(() => {
  const failedCount = results.filter((r) => !r.pass).length;
  console.log(`\ntest-provider-rpc: ${results.length - failedCount}/${results.length} passed${failedCount ? `  (${failedCount} FAILED)` : ''}`);
  process.exit(failedCount === 0 ? 0 : 1);
}).catch((err) => {
  console.error(`\nHARNESS CRASH (unhandled): ${(err && err.stack) || err}`);
  process.exit(2);
});
