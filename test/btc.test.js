'use strict'
// Receive codes in place of an address, and BTC payouts from the faucet's
// Bitcoin side (test/fake-arca.js answers as Bark does).
//   npm test
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const net = require('node:net')
const { spawn } = require('node:child_process')
const { readReceiveCode, addressOf } = require('../receive-code')
const { tierFor, btc, spendableOf, parseSendResult, OFFBOARD_NOTE } = require('../btc')

const ROOT = path.join(__dirname, '..')
const ADDR = 'tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx'
const ARK = 'tark1pnglpcr3zqqpqrp6tlztdfmchlyn76tqvxhg8xguspymp8hg4f0jf445aq3yz4p3zqypejs78mq2ctzc8rzmdcclka7j4fe273dlxs87ud70zv3kxdzvl9nq3ywvye'
const CODE = `BITCOIN:${ADDR.toUpperCase()}?ark=${ARK.toUpperCase()}&sequentia=SQR1QQQQ`

test('a receive code is read for its parts, in lower case; anything else is not a code', () => {
  assert.deepEqual(readReceiveCode(CODE), { address: ADDR, ark: ARK, sequentia: 'sqr1qqqq' })
  assert.deepEqual(readReceiveCode('bitcoin:' + ADDR), { address: ADDR, ark: null, sequentia: null })
  assert.deepEqual(readReceiveCode(' bitcoin:?ark=' + ARK + ' '), { address: null, ark: ARK, sequentia: null })
  assert.equal(readReceiveCode(ADDR), null)
  assert.equal(addressOf(CODE), ADDR)
  assert.equal(addressOf(' ' + ADDR + ' '), ADDR)
  // a mixed-case (base58) address keeps its case
  assert.equal(addressOf('bitcoin:mipcBbFg9gMiCh81Kj8tqqdgoZub1ZJRfn'), 'mipcBbFg9gMiCh81Kj8tqqdgoZub1ZJRfn')
})

test('BTC tiers follow what the faucet can send, and amounts read as BTC', () => {
  assert.equal(tierFor(5_000_000), 100_000)
  assert.equal(tierFor(600_000), 50_000)
  assert.equal(tierFor(100_000), 20_000)
  assert.equal(tierFor(99_999), 0)
  assert.equal(btc(100000), '0.001')
  assert.equal(spendableOf({ spendable_sat: 123 }), 123)
  assert.equal(spendableOf({ ark: { spendable_sat: 7 } }), 7)
  assert.equal(spendableOf('nonsense'), 0)
})

function freePort () {
  return new Promise((resolve, reject) => {
    const s = net.createServer(); s.once('error', reject)
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)) })
  })
}
const base = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('FAUCET_') && !k.startsWith('FAKE_')))

// Each request comes through the front door from an address of its own unless
// the test names one: a request straight to the loopback is our own tooling's.
let ipSeq = 0
const nextIp = () => '198.51.100.' + (++ipSeq % 250 + 1)

async function start (t, env = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'faucet-btc-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const state = path.join(dir, 'state.json')
  const port = await freePort()
  const child = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    env: { ...base(), FAUCET_PORT: String(port), FAUCET_CLI: '/bin/echo', FAUCET_DATADIR: '/nowhere', FAUCET_LEDGER: path.join(dir, 'claims.jsonl'),
      FAUCET_BTC_ARCA: path.join(__dirname, 'fake-arca.js'), FAUCET_BTC_DATADIR: dir, FAKE_ARCA_STATE: state, ...env },
    stdio: ['ignore', 'pipe', 'pipe']
  })
  t.after(() => child.kill())
  await new Promise((resolve, reject) => {
    child.stdout.on('data', d => { if (String(d).includes('listening')) resolve() })
    child.once('exit', code => reject(new Error('the server exited ' + code)))
  })
  const url = 'http://127.0.0.1:' + port
  const commands = () => { try { return fs.readFileSync(state + '.log', 'utf8').trim().split('\n').map(l => JSON.parse(l)) } catch (e) { return [] } }
  const s = {
    commands,
    get: async p => (await fetch(url + p)).json(),
    post: async (body, ip) => {
      const r = await fetch(url + '/', { method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': ip || nextIp() }, body: JSON.stringify(body) })
      return { status: r.status, body: await r.json() }
    }
  }
  for (let i = 0; i < 100 && (await s.get('/amount?asset=BTC')).amount === '0'; i++) await new Promise(r => setTimeout(r, 50))
  return s
}

test('an asset asked for with a receive code goes to the code\'s address', async t => {
  const s = await start(t)
  const r = await s.post({ address: CODE, asset: 'USDX' })
  assert.equal(r.status, 200, JSON.stringify(r.body))
  assert.match(r.body.txid, new RegExp('address=' + ADDR))
  const bad = await s.post({ address: 'BITCOIN:?ark=' + ARK.toUpperCase(), asset: 'USDX' })
  assert.equal(bad.status, 400)
  assert.equal(bad.body.error, 'That receive code names no Sequentia address.')
})

test('BTC goes to a receive code\'s Bitcoin ark address, at the tier, once per wallet', async t => {
  const s = await start(t)
  assert.deepEqual(await s.get('/amount?asset=BTC'), { amount: '0.001', asset: 'BTC' })
  const r = await s.post({ address: CODE, asset: 'BTC' }, '10.0.0.1')
  assert.equal(r.status, 200, JSON.stringify(r.body))
  assert.deepEqual(r.body, { amount: '0.001', asset: 'BTC', ark: true, txid: null })
  const send = s.commands().find(c => c[0] === 'bitcoin' && c[2] === 'send')
  assert.deepEqual(send, ['bitcoin', '--quiet', 'send', ARK, '100000 sats'])
  assert.equal((await s.post({ address: CODE, asset: 'BTC' }, '10.0.0.2')).status, 429, 'the same code again')
  assert.equal((await s.post({ address: 'bitcoin:' + ADDR, asset: 'BTC' }, '10.0.0.1')).status, 429, 'the same IP again')
  // A wallet id is kept for BTC too: another address of the wallet is refused.
  const w = 'ef'.repeat(32)
  assert.equal((await s.post({ wallet: w, address: 'tb1q' + 'q'.repeat(38), asset: 'BTC' }, '10.0.0.8')).status, 200)
  const again = await s.post({ wallet: w, address: 'tb1q' + 'p'.repeat(38), asset: 'BTC' }, '10.0.0.9')
  assert.equal(again.status, 429)
  assert.match(again.body.error, /^This wallet has already received its BTC from the faucet\./)
})

test('BTC to a plain tb1 address is paid on chain; anything else is refused', async t => {
  const s = await start(t)
  const r = await s.post({ address: ADDR, asset: 'BTC' }, '10.0.0.3')
  assert.equal(r.status, 200, JSON.stringify(r.body))
  assert.equal(r.body.ark, false)
  assert.equal(r.body.txid, 'c'.repeat(64))
  assert.equal(r.body.offboard, true)
  assert.equal(r.body.pending, false)
  const blinded = await s.post({ address: 'tsqb1qqqqqqqqqqqqqqqqqqqqqqqqqqqqq', asset: 'BTC' }, '10.0.0.4')
  assert.equal(blinded.status, 400)
  assert.equal(blinded.body.error, 'BTC is paid to a receive code or to a tb1 address.')
})

test('parseSendResult reads broadcast txid, offboard identifiers, and pending offboard status', () => {
  const tx = 'd'.repeat(64)
  assert.deepEqual(parseSendResult({ amount_sat: 100000 }, { ark: true }), { ark: true, txid: null })
  assert.deepEqual(parseSendResult({ txid: tx }, { ark: false }), { ark: false, txid: tx, offboard: true, pending: false })
  assert.deepEqual(parseSendResult({ offboard_txid: tx }, { ark: false }), { ark: false, txid: tx, offboard: true, pending: false })
  assert.deepEqual(parseSendResult({ onchain: { txid: tx } }, { ark: false }), { ark: false, txid: tx, offboard: true, pending: false })
  assert.deepEqual(parseSendResult({ offboard: { txid: tx, movement_id: 7 } }, { ark: false }), {
    ark: false, txid: tx, movement_id: '7', offboard: true, pending: false
  })
  assert.deepEqual(parseSendResult({ movement_id: 0 }, { ark: false }), {
    ark: false, txid: null, movement_id: '0', offboard: true, pending: true, note: OFFBOARD_NOTE
  })
  assert.deepEqual(parseSendResult({ movement: { id: 42 }, round_state_id: 9 }, { ark: false }), {
    ark: false, txid: null, movement_id: '42', round_id: '9', offboard: true, pending: true, note: OFFBOARD_NOTE
  })
  assert.deepEqual(parseSendResult({ offboard_id: 'ob-1' }, { ark: false }), {
    ark: false, txid: null, offboard_id: 'ob-1', offboard: true, pending: true, note: OFFBOARD_NOTE
  })
  assert.deepEqual(parseSendResult(null, { ark: false }), {
    ark: false, txid: null, offboard: true, pending: true, note: OFFBOARD_NOTE
  })
  assert.deepEqual(parseSendResult([1, 2], { ark: false }), {
    ark: false, txid: null, offboard: true, pending: true, note: OFFBOARD_NOTE
  })
  assert.deepEqual(parseSendResult({ offboard: true, txid: '   ' }, { ark: false }), {
    ark: false, txid: null, offboard: true, pending: true, note: OFFBOARD_NOTE
  })
})

test('BTC to a plain tb1 address queued for the next round returns offboard metadata and note', async t => {
  const s = await start(t, { FAKE_BARK_SEND_JSON: JSON.stringify({ movement_id: 42, round_id: 'r-9' }) })
  const r = await s.post({ address: ADDR, asset: 'BTC' }, '10.0.0.11')
  assert.equal(r.status, 200, JSON.stringify(r.body))
  assert.deepEqual(r.body, {
    amount: '0.001',
    asset: 'BTC',
    ark: false,
    txid: null,
    offboard: true,
    pending: true,
    movement_id: '42',
    round_id: 'r-9',
    note: OFFBOARD_NOTE
  })
})

test('BTC to a plain tb1 address with offboard_txid returns it as txid', async t => {
  const tx = 'e'.repeat(64)
  const s = await start(t, { FAKE_BARK_SEND_JSON: JSON.stringify({ offboard_txid: tx }) })
  const r = await s.post({ address: ADDR, asset: 'BTC' }, '10.0.0.12')
  assert.equal(r.status, 200, JSON.stringify(r.body))
  assert.deepEqual(r.body, {
    amount: '0.001',
    asset: 'BTC',
    ark: false,
    txid: tx,
    offboard: true,
    pending: false
  })
})

test('BTC to a plain tb1 address when Bark prints nothing still explains the pending offboard', async t => {
  const s = await start(t, { FAKE_BARK_SEND_JSON: '' })
  const r = await s.post({ address: ADDR, asset: 'BTC' }, '10.0.0.13')
  assert.equal(r.status, 200, JSON.stringify(r.body))
  assert.deepEqual(r.body, {
    amount: '0.001',
    asset: 'BTC',
    ark: false,
    txid: null,
    offboard: true,
    pending: true,
    note: OFFBOARD_NOTE
  })
})

test('a send that finds Bark\'s wallet held by another process is tried again', async t => {
  const s = await start(t, { FAKE_BARK_HELD: '2', FAUCET_BTC_LOCK_WAIT_MS: '50' })
  const r = await s.post({ address: CODE, asset: 'BTC' }, '10.0.0.7')
  assert.equal(r.status, 200, JSON.stringify(r.body))
  assert.equal(s.commands().filter(c => c[0] === 'bitcoin' && c[2] === 'send').length, 3)
})

test('a faucet whose Ark coins expired says so, without the operator\'s error', async t => {
  const s = await start(t, { FAKE_BARK_EXPIRED: '1' })
  const r = await s.post({ address: ADDR, asset: 'BTC' })
  assert.equal(r.status, 503)
  assert.match(r.body.error, /coins need renewing/)
  assert.doesNotMatch(r.body.error, /vtxo|invalid argument/i)
})

test('the leaf wallet reads its balance without running Bark', () => {
  assert.match(require('node:fs').readFileSync(path.join(ROOT, 'leaves.js'), 'utf8'), /run\(\['balance', '--without-bitcoin'\]\)/)
})

test('a faucet low on BTC pays nothing, and says so', async t => {
  const s = await start(t, { FAKE_BARK_SATS: '50000' })
  await new Promise(r => setTimeout(r, 300))
  assert.deepEqual(await s.get('/amount?asset=BTC'), { amount: '0', asset: 'BTC' })
  const r = await s.post({ address: CODE, asset: 'BTC' }, '10.0.0.5')
  assert.equal(r.status, 503)
  assert.match(r.body.error, /no BTC to hand out right now/)
})

test('without a Bitcoin side, BTC is refused', async t => {
  const port = await freePort()
  const ledger = path.join(os.tmpdir(), 'faucet-noside-' + port + '.jsonl')
  t.after(() => fs.rmSync(ledger, { force: true }))
  const child = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    env: { ...base(), FAUCET_PORT: String(port), FAUCET_CLI: '/bin/echo', FAUCET_DATADIR: '/nowhere', FAUCET_LEDGER: ledger }, stdio: ['ignore', 'pipe', 'pipe']
  })
  t.after(() => child.kill())
  await new Promise(resolve => child.stdout.on('data', d => { if (String(d).includes('listening')) resolve() }))
  const r = await fetch('http://127.0.0.1:' + port + '/', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ address: CODE, asset: 'BTC' }) })
  assert.equal(r.status, 400)
  assert.equal((await r.json()).error, 'This faucet does not pay BTC.')
})
