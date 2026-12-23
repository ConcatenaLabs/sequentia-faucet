'use strict'
// Leaf payouts, with no coins moved: the leaf wallet is test/fake-arca.js,
// which answers as the `arca` command line does, and the treasury's balance
// comes from a stand-in node CLI.
//   npm test
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const net = require('node:net')
const { spawn } = require('node:child_process')
const { decode, toAtoms, toCoins } = require('../leaves')

const ROOT = path.join(__dirname, '..')
const OPERATOR = 'bc81bdb7c27b11a7e60c40129dc5a17c1e27334913fed4f5c9ce90d462775fbb'
const GENESIS = '3ce8ab6c8f9836c0cebca304f3cbed3e824e6c53f4cacd2822f6f8441eed1a3e'
const X = '750627c5778222a49fc785933f4636964f010092b460b9bd16bf8c424e14366f'
const Y = '7fb7b8b9c62e1333ff1d39293fa23c8793ac1718467cf7227766408bea1baf00'
const Z = 'ab'.repeat(32)
const MEDIAN = 1800000000
const TB1 = 'tb1q' + 'q'.repeat(38)

// A receive request as `arca receive` hands it out, its fields changed by `edit`
// (an older wallet's names itself with `arca_request: 1` in place of `kind`).
let n = 0
function request (edit = {}) {
  n++
  const k = String(n).padStart(64, '0')
  const v = { kind: 'request', genesis_hash: GENESIS, operator: OPERATOR, owner: k, owner_nonce: k, mailbox: 'aa'.repeat(31) + String(n % 100).padStart(2, '0'), exit_delay_units: 2, until: MEDIAN + 27 * 86400, ...edit }
  for (const key of Object.keys(v)) if (v[key] === undefined) delete v[key]
  return 'arca:' + Buffer.from(JSON.stringify(v)).toString('hex')
}

function freePort () {
  return new Promise((resolve, reject) => {
    const s = net.createServer()
    s.once('error', reject)
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)) })
  })
}
const base = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('FAUCET_') && !k.startsWith('FAKE_')))

// Each request comes through the front door from an address of its own unless
// the test names one: a request straight to the loopback is our own tooling's.
let ipSeq = 0
const nextIp = () => '198.51.100.' + (++ipSeq % 250 + 1)

async function start (t, env = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'faucet-leaves-'))
  // The treasury holds 20,000,000 tSEQ: the 20,000 tier.
  const cli = path.join(dir, 'cli')
  fs.writeFileSync(cli, '#!/bin/sh\necho 20000000\n', { mode: 0o755 })
  const state = path.join(dir, 'arca-state')
  const ledger = path.join(dir, 'claims.jsonl')
  const port = await freePort()
  const child = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    env: {
      ...base(), FAUCET_PORT: String(port), FAUCET_CLI: cli, FAUCET_DATADIR: '/nowhere', FAUCET_LEDGER: ledger,
      FAUCET_LEAF_ARCA: path.join(__dirname, 'fake-arca.js'), FAUCET_LEAF_DATADIR: path.join(dir, 'leaves'),
      FAUCET_LEAF_OPERATOR: OPERATOR, FAUCET_LEAF_ASSETS: `tSEQ=${X},USDX=${Y},EURX=${Z}`,
      FAKE_ARCA_STATE: state, FAKE_ARCA_OPERATOR: OPERATOR, FAKE_ARCA_MEDIAN: String(MEDIAN), ...env
    },
    stdio: ['ignore', 'pipe', 'pipe']
  })
  // The server stopped first, then its directory removed: a fake command it ran
  // may still be writing there as it goes.
  t.after(async () => {
    if (child.exitCode === null) { child.kill(); await new Promise(r => child.once('exit', r)) }
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })
  let log = ''
  child.stdout.on('data', d => { log += d })
  child.stderr.on('data', d => { log += d })
  await new Promise((resolve, reject) => {
    child.stdout.on('data', d => { if (String(d).includes('listening')) resolve() })
    child.once('exit', code => reject(new Error('the server exited ' + code + ': ' + log)))
  })
  const url = 'http://127.0.0.1:' + port
  const commands = () => { try { return fs.readFileSync(state + '.log', 'utf8').trim().split('\n').map(l => JSON.parse(l)) } catch (e) { return [] } }
  const s = {
    log: () => log,
    commands,
    ledger,
    stateFile: state,
    get: async p => (await fetch(url + p)).json(),
    post: async (body, ip) => {
      const r = await fetch(url + '/', { method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': ip || nextIp() }, body: JSON.stringify(body) })
      return { status: r.status, body: await r.json() }
    }
  }
  // Ready once the first sync has read the wallet's info and the treasury's tier is in.
  for (let i = 0; i < 100 && !(commands().some(c => c[0] === 'info') && (await s.get('/amount')).amount === '20000'); i++) await new Promise(r => setTimeout(r, 50))
  return s
}

test('amounts convert exactly between coins and atoms', () => {
  assert.equal(toAtoms('20000'), '2000000000000')
  assert.equal(toAtoms('0.01'), '1000000')
  assert.equal(toCoins('2000000000000'), '20000')
  assert.equal(toCoins('1000001'), '0.01000001')
  assert.throws(() => toAtoms('1.123456789'))
  assert.throws(() => decode('not a request'))
  assert.throws(() => decode('arca:zz'))
  assert.throws(() => decode('arca:' + Buffer.from('{"arca_swap_offer":1}').toString('hex')))
})

test('a receive request is paid as a leaf at the tier and amounts of on-chain payouts', async t => {
  const s = await start(t)
  // tSEQ: the treasury's tier, 20,000 tSEQ, into the request.
  const r = await s.post({ request: request() })
  assert.equal(r.status, 200, JSON.stringify(r.body))
  assert.deepEqual({ amount: r.body.amount, asset: r.body.asset, atoms: r.body.leaf.atoms }, { amount: '20000', asset: 'tSEQ', atoms: '2000000000000' })
  const send = s.commands().find(c => c[0] === 'send')
  assert.deepEqual(send.slice(2), ['--amount', '2000000000000', '--asset', X])
  // A request for less is paid what it asks.
  const less = await s.post({ request: request({ value: '5000' }) }, '10.0.0.2')
  assert.equal(less.body.leaf.atoms, '5000')
  // Below the operator's smallest leaf, refused.
  const tiny = await s.post({ request: request({ value: '10' }) }, '10.0.0.3')
  assert.equal(tiny.status, 400)
  assert.match(tiny.body.error, /below the operator's smallest leaf/)
  // A request an older wallet made, named by `arca_request`, is paid as well.
  const older = await s.post({ request: request({ kind: undefined, arca_request: 1 }) }, '10.0.0.4')
  assert.equal(older.status, 200, JSON.stringify(older.body))
})

test('the same limits as on-chain payouts: once per wallet, and per IP its count of wallets a day, the IP shared with on-chain requests', async t => {
  // One wallet per IP, so the second wallet from an IP reaches its count.
  const s = await start(t, { FAUCET_IP_WALLETS: '1' })
  const mailbox = 'cd'.repeat(32)
  assert.equal((await s.post({ request: request({ mailbox }) }, '10.0.1.1')).status, 200)
  // The same wallet (its mailbox key) from another IP, with a new request.
  let r = await s.post({ request: request({ mailbox }) }, '10.0.1.2')
  assert.equal(r.status, 429)
  // Another wallet from the same IP.
  r = await s.post({ request: request() }, '10.0.1.1')
  assert.equal(r.status, 429)
  // An on-chain tSEQ request from that IP, after its leaf.
  r = await s.post({ address: TB1 }, '10.0.1.1')
  assert.equal(r.status, 429)
  // Another asset is limited on its own.
  const before = s.commands().filter(c => c[0] === 'send').length
  r = await s.post({ request: request({ mailbox }), asset: 'USDX' }, '10.0.1.1')
  assert.notEqual(r.status, 429)
  assert.equal(s.commands().filter(c => c[0] === 'send').length, before + 1)
  // The wallet's id: a leaf and an on-chain payout of one asset count together.
  const w = '12'.repeat(32)
  r = await s.post({ wallet: w, request: request() }, '10.0.1.5')
  assert.equal(r.status, 200, JSON.stringify(r.body))
  r = await s.post({ wallet: w, address: 'tb1q' + 'p'.repeat(38) }, '10.0.1.6')
  assert.equal(r.status, 429)
  assert.equal(r.body.reason, 'wallet')
})

test('a leaf is paid once per owner, whichever mailbox the request carries', async t => {
  const s = await start(t)
  const owner = 'ab'.repeat(32)
  const mailbox = '11'.repeat(32)
  const sends = () => s.commands().filter(c => c[0] === 'send').length
  const paid = await s.post({ request: request({ owner, mailbox }) }, '10.4.0.1')
  assert.equal(paid.status, 200, JSON.stringify(paid.body))
  const lines = fs.readFileSync(s.ledger, 'utf8').trim().split('\n').map(l => JSON.parse(l))
  const kept = lines.find(l => l.asset === 'tSEQ' && l.keys.includes('o:' + owner))
  assert.ok(kept, 'the owner is recorded with the claim')
  assert.ok(kept.keys.includes('m:' + mailbox), 'and the mailbox beside it')
  const sent = sends()
  // A new mailbox, a new wallet id and another network: still this owner.
  const again = await s.post({ wallet: '20'.repeat(32), request: request({ owner, mailbox: '22'.repeat(32) }) }, '10.4.0.2')
  assert.equal(again.status, 429)
  assert.equal(again.body.reason, 'wallet')
  assert.equal(again.body.claimed, true)
  assert.match(again.body.error, /already received its tSEQ/)
  assert.equal(sends(), sent, 'a refused owner is not paid')
  // Another owner is another wallet.
  const other = await s.post({ request: request({ owner: 'cd'.repeat(32), mailbox: '33'.repeat(32) }) }, '10.4.0.3')
  assert.equal(other.status, 200, JSON.stringify(other.body))
  // Another asset is its own claim. The stand-in holds tSEQ only until a USDX coin is put in.
  const held = JSON.parse(fs.readFileSync(s.stateFile, 'utf8'))
  held.coins.push({ leaf_id: 'd'.repeat(64), asset: Y, value: '100000000000000', hops: 0, state: 'live', kind: 'board' })
  fs.writeFileSync(s.stateFile + '.edit', JSON.stringify(held))
  fs.renameSync(s.stateFile + '.edit', s.stateFile)
  const usdx = await s.post({ request: request({ owner, mailbox: '44'.repeat(32) }), asset: 'USDX' }, '10.4.0.4')
  assert.equal(usdx.status, 200, JSON.stringify(usdx.body))
  assert.equal(usdx.body.asset, 'USDX')
  const usdxAgain = await s.post({ request: request({ owner, mailbox: '55'.repeat(32) }), asset: 'USDX' }, '10.4.0.5')
  assert.equal(usdxAgain.status, 429)
  assert.equal(usdxAgain.body.reason, 'wallet')
  assert.equal(usdxAgain.body.claimed, true)
})

test('refused: a lapsed request, an unserved asset, another operator or chain, and malformed requests', async t => {
  const s = await start(t)
  const cases = [
    [{ request: request({ until: MEDIAN - 1 }) }, 400, /lapsed at 1799999999 .*chain's is 1800000000/],
    [{ request: request({ until: undefined }) }, 400, /names no lapse/],
    [{ request: request(), asset: 'EURX' }, 400, new RegExp(`operator does not serve EURX \\(${Z}\\)`)],
    [{ request: request(), asset: 'GOLD' }, 400, /does not pay GOLD into receive requests/],
    [{ request: request(), asset: 'NOPE' }, 400, /Unknown faucet asset/],
    [{ request: request({ asset: Y }) }, 400, /asks for asset 7fb7.*not tSEQ/],
    [{ request: request({ operator: 'ee'.repeat(32) }) }, 400, /is for operator eeee.*through operator bc81bdb7.* only/],
    [{ request: request({ genesis_hash: '00'.repeat(32) }) }, 400, /for another chain/],
    [{ request: request(), address: TB1 }, 400, /not both/],
    [{ request: 'arca:' + Buffer.from('{"kind":"request"}').toString('hex') }, 400, /has no operator/],
    [{ request: request({ kind: 'swap-offer' }) }, 400, /^Not a receive request\.$/],
    [{ request: 'hello' }, 400, /no prefix/]
  ]
  for (const [body, status, why] of cases) {
    const r = await s.post(body, '10.0.2.' + (cases.indexOf(cases.find(c => c[0] === body)) + 1))
    assert.equal(r.status, status, JSON.stringify(body) + ' ' + JSON.stringify(r.body))
    assert.match(r.body.error, why)
  }
  assert.equal(s.commands().filter(c => c[0] === 'send').length, 0, 'nothing refused reached the wallet')
})

test('the wallet\'s own lapse check, against the chain now, refuses what the faucet\'s last reading let through', async t => {
  // The faucet read the median time at its last sync; the chain is an hour on.
  const s = await start(t, { FAKE_ARCA_SEND_MEDIAN: String(MEDIAN + 3600) })
  const r = await s.post({ request: request({ until: MEDIAN + 600 }) })
  assert.equal(r.status, 400)
  assert.match(r.body.error, /^refused: the request lapsed at 1800000600 \(a median time; the chain's is 1800003600\)/)
  // Refused by the wallet, so nothing was paid and the wallet is not limited.
  assert.equal((await s.post({ request: request() })).status, 200)
  // The faucet's own margin: a request that lapses within a minute of its reading.
  const close = await s.post({ request: request({ until: MEDIAN + 60 }) }, '10.0.3.1')
  assert.equal(close.status, 400)
  assert.match(close.body.error, /lapsed at 1800000060/)
})

test('the leaf wallet syncs on its schedule, boards when low and refuses work on another operator', async t => {
  const s = await start(t, { FAUCET_LEAF_SYNC_MIN_MS: '100', FAUCET_LEAF_SYNC_MAX_MS: '200', FAKE_ARCA_NEXT: '0', FAKE_ARCA_LIVE: '0' })
  // Each pass runs sync, info, coin-places and balance.
  for (let i = 0; i < 40 && s.commands().filter(c => c[0] === 'sync').length < 3; i++) await new Promise(r => setTimeout(r, 100))
  const syncs = s.commands().filter(c => c[0] === 'sync').length
  assert.ok(syncs >= 3, `synced ${syncs} times`)
  // Boarded tSEQ (20 payouts of the tier) once, waited while it was pending,
  // and not again once it held 5 payouts or more.
  const boards = s.commands().filter(c => c[0] === 'board')
  assert.deepEqual(boards[0], ['board', X, String(20n * 2000000000000n)])
  assert.equal(boards.filter(b => b[1] === X).length, 1)
  // USDX's on-chain coins are none: nothing boarded, and the log says so.
  assert.equal(boards.filter(b => b[1] === Y).length, 0)
  assert.match(s.log(), /USDX in leaves is 0 and its on-chain coins \(0\) cannot board more/)

  const other = await start(t, { FAKE_ARCA_OPERATOR: 'ee'.repeat(32) })
  const r = await other.post({ request: request() })
  assert.equal(r.status, 503)
  assert.equal(other.commands().filter(c => c[0] === 'send').length, 0)
})

test('a low asset is looked at again soon, without a sync, and boarded once its coins arrive', async t => {
  const s = await start(t, { FAUCET_LEAF_SYNC_MIN_MS: '100', FAUCET_LEAF_SYNC_MAX_MS: '60000', FAKE_ARCA_NEXT: '3600' })
  await new Promise(r => setTimeout(r, 700))
  // The wallet's schedule asks for its next sync in an hour; USDX is short, so
  // the faucet reads its balance again at its shortest interval, and says so
  // only once. Coins sent on the chain show in the balance with no sync, so it
  // does not sync for them: the sync is the long command a payout would wait for.
  const balances = s.commands().filter(c => c[0] === 'balance').length
  assert.ok(balances >= 3, `read the balance ${balances} times`)
  assert.equal(s.commands().filter(c => c[0] === 'sync').length, 1)
  assert.equal((s.log().match(/USDX in leaves is 0 and its on-chain coins \(0\) cannot board more/g) || []).length, 1)
  // Its on-chain coins arrive: boarded at the next look, and the board taken
  // up by a sync soon after, not at the schedule's hour.
  let boarded = []
  for (let i = 0; i < 40 && !boarded.length; i++) {
    const st = JSON.parse(fs.readFileSync(s.stateFile, 'utf8'))
    if (!st.onchain[Y]) { st.onchain[Y] = '100000000000000000'; fs.writeFileSync(s.stateFile, JSON.stringify(st)) }
    await new Promise(r => setTimeout(r, 100))
    boarded = s.commands().filter(c => c[0] === 'board' && c[1] === Y)
  }
  assert.equal(boarded.length, 1)
  for (let i = 0; i < 20 && s.commands().filter(c => c[0] === 'sync').length < 2; i++) await new Promise(r => setTimeout(r, 100))
  assert.equal(s.commands().filter(c => c[0] === 'sync').length, 2)
})

// The commands the fake ran, with when each started and ended.
const times = s => { try { return fs.readFileSync(s.stateFile + '.times', 'utf8').trim().split('\n').map(l => JSON.parse(l)) } catch (e) { return [] } }

test('payouts asked together are all paid in turn, never refused as busy', async t => {
  const s = await start(t, { FAKE_ARCA_SEND_MS: '300' })
  const asked = Date.now()
  const all = await Promise.all([0, 1, 2, 3].map(() => s.post({ request: request() })))
  assert.deepEqual(all.map(r => r.status), [200, 200, 200, 200], JSON.stringify(all.map(r => r.body)))
  // One send at a time: the store is one wallet.
  const sends = times(s).filter(c => c.command === 'send').sort((a, b) => a.began - b.began)
  assert.equal(sends.length, 4)
  for (let i = 1; i < sends.length; i++) assert.ok(sends[i].began >= sends[i - 1].ended, 'two sends overlapped')
  assert.ok(Date.now() - asked < 4000)
  // Each payout's line says how long it waited and how long its send took.
  const lines = s.log().match(/leaf wallet: paid 20000 tSEQ into a receive request of owner [0-9a-f]+ \(waited \d+\.\d s behind .*, sent in \d+\.\d s\)$/gm) || []
  assert.equal(lines.length, 4, s.log())
  assert.match(s.log(), /and [123] payout\(s\), sent in/)
})

test('past the most payouts that may wait, one is refused as busy, with reason busy', async t => {
  const s = await start(t, { FAKE_ARCA_SEND_MS: '400', FAUCET_LEAF_MAX_WAITING: '1' })
  const all = await Promise.all([0, 1, 2].map(i => new Promise(r => setTimeout(r, i * 50)).then(() => s.post({ request: request() }))))
  const busy = all.filter(r => r.status === 429)
  assert.equal(busy.length, 1, JSON.stringify(all.map(r => [r.status, r.body])))
  assert.equal(busy[0].body.reason, 'busy')
  assert.equal(busy[0].body.claimed, false)
  assert.equal(all.filter(r => r.status === 200).length, 2)
})

test('a payout waits only for the command running, and no sync starts while payouts wait or just after one', async t => {
  // A sync is due all the time and takes 1.5 s.
  const s = await start(t, { FAUCET_LEAF_SYNC_MIN_MS: '100', FAUCET_LEAF_SYNC_MAX_MS: '200', FAKE_ARCA_NEXT: '0', FAKE_ARCA_SYNC_MS: '1500', FAUCET_LEAF_PAY_QUIET_MS: '1000' })
  // Asked once a sync has started.
  for (let i = 0; i < 200 && s.commands().filter(c => c[0] === 'sync').length < 2; i++) await new Promise(r => setTimeout(r, 10))
  const asked = Date.now()
  const r = await s.post({ request: request() })
  const answered = Date.now()
  assert.equal(r.status, 200, JSON.stringify(r.body))
  // It waited for that sync to end, and for nothing queued after it.
  const sync = times(s).filter(c => c.command === 'sync').pop()
  const send = times(s).find(c => c.command === 'send')
  assert.ok(send.began >= sync.ended, 'the send ran during a sync')
  assert.ok(send.began - sync.ended < 300, `the send started ${send.began - sync.ended} ms after the sync ended`)
  assert.ok(answered - asked < 1500 + 800, `answered after ${answered - asked} ms`)
  assert.match(s.log(), /waited \d+\.\d s behind sync \(running \d+\.\d s\), sent in/)
  // A second payout right after the first starts at once, and no sync starts
  // within the quiet second after the last payout.
  const asked2 = Date.now()
  assert.equal((await s.post({ request: request() })).status, 200)
  assert.ok(Date.now() - asked2 < 500, `the second payout took ${Date.now() - asked2} ms`)
  // The next sync then runs (1.5 s) and is on record once it ends.
  await new Promise(r => setTimeout(r, 3000))
  const sends = times(s).filter(c => c.command === 'send')
  const lastSend = sends[sends.length - 1]
  const nextSync = times(s).filter(c => c.command === 'sync' && c.began > send.began)[0]
  assert.ok(nextSync, 'the upkeep synced again after the payouts')
  assert.ok(nextSync.began - lastSend.ended >= 950, `a sync started ${nextSync.began - lastSend.ended} ms after a payout`)
})

test('without a leaf wallet, a receive request is refused and the page offers none', async t => {
  const port = await freePort()
  const ledger = path.join(os.tmpdir(), 'faucet-noside-' + port + '.jsonl')
  t.after(() => fs.rmSync(ledger, { force: true }))
  const child = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    env: { ...base(), FAUCET_PORT: String(port), FAUCET_CLI: '/bin/echo', FAUCET_DATADIR: '/nowhere', FAUCET_LEDGER: ledger }, stdio: ['ignore', 'pipe', 'pipe']
  })
  t.after(() => child.kill())
  await new Promise(resolve => child.stdout.on('data', d => { if (String(d).includes('listening')) resolve() }))
  const r = await fetch(`http://127.0.0.1:${port}/`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ request: request() }) })
  assert.equal(r.status, 400)
  assert.match((await r.json()).error, /does not pay receive requests/)
  const page = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8')
  assert.doesNotMatch(page, /arca|leaf|leaves|receive request/i)
})

test('an asset under FAUCET_LEAF_WARN payouts is said low once, before it runs out, and by /leaves', async t => {
  const s = await start(t, { FAUCET_LEAF_SYNC_MIN_MS: '100', FAUCET_LEAF_SYNC_MAX_MS: '60000', FAKE_ARCA_NEXT: '3600', FAUCET_LEAF_WARN: '8' })
  await new Promise(r => setTimeout(r, 600))
  // USDX holds nothing: low, said once however often it is read.
  let l = await s.get('/leaves')
  assert.equal(l.warn, 8)
  // One payout's amount comes with the counts: what deploy/faucet-topup.sh turns them back into coins with.
  assert.equal(l.assets.USDX.payout, '500000')
  const { leaves, boarding, onchain, low } = l.assets.USDX
  assert.deepEqual({ leaves, boarding, onchain, low }, { leaves: 0, boarding: 0, onchain: 0, low: true })
  assert.equal((s.log().match(/leaf wallet: USDX runs low: 0 payout\(s\) in leaves, 0 boarding, 0 more on chain \(warned under 8\)/g) || []).length, 1)
  // Funded on the chain with 20 payouts: no longer low, and the log says it holds them again.
  const st = JSON.parse(fs.readFileSync(s.stateFile, 'utf8'))
  st.onchain[Y] = String(20n * 50000000000000n * 10n / 9n + 1n); fs.writeFileSync(s.stateFile, JSON.stringify(st))
  for (let i = 0; i < 40 && (await s.get('/leaves')).assets.USDX.low; i++) await new Promise(r => setTimeout(r, 100))
  l = await s.get('/leaves')
  assert.equal(l.assets.USDX.low, false)
  assert.match(s.log(), /leaf wallet: USDX holds \d+ payouts again/)
})

// The leaf wallet's coins in the fake's state file, and a change to them.
const coinsOf = s => JSON.parse(fs.readFileSync(s.stateFile, 'utf8')).coins
const editCoins = (s, f) => {
  const st = JSON.parse(fs.readFileSync(s.stateFile, 'utf8'))
  f(st.coins)
  fs.writeFileSync(s.stateFile + '.edit', JSON.stringify(st))
  fs.renameSync(s.stateFile + '.edit', s.stateFile)
}
const sleep = ms => new Promise(r => setTimeout(r, ms))
// Waits for the upkeep's first look at the coins, after which a test changes them unseen.
async function looked (s) {
  for (let i = 0; i < 100 && !s.commands().some(c => c[0] === 'coin-places'); i++) await sleep(20)
  await sleep(50)
}
// Waits until no coin waits in a refresh (at most `ms`).
async function settled (s, ms = 4000) {
  for (let i = 0; i < ms / 50 && coinsOf(s).some(c => c.state === 'given'); i++) await sleep(50)
}
// The upkeep's quick pace: a pass a tenth of a second apart, a sync only on
// the schedule's hour unless a board or a refresh waits, and no low asset to
// board for (FAUCET_LEAF_LOW 0) so passes are not brought forward by one.
const QUICK = { FAUCET_LEAF_SYNC_MIN_MS: '100', FAUCET_LEAF_SYNC_MAX_MS: '60000', FAKE_ARCA_NEXT: '3600', FAUCET_LEAF_LOW: '0', FAUCET_LEAF_PAY_QUIET_MS: '200' }

test('five payouts in a row from one coin, and the sixth is paid as a leaf too: the coin is refreshed before the limit', async t => {
  const s = await start(t, QUICK)
  const paid = []
  for (let i = 0; i < 6; i++) {
    const r = await s.post({ request: request() })
    paid.push(r.status)
    assert.equal(r.status, 200, `payout ${i + 1}: ${JSON.stringify(r.body)}\n${s.log()}`)
    assert.ok(r.body.leaf, 'paid as a leaf')
    // Between payouts: the quiet moment, then any refresh's round.
    await sleep(500)
    await settled(s)
  }
  // Refreshed once the change was three reassignments deep (limit 5), and
  // never refused by the operator.
  const refreshes = s.commands().filter(c => c[0] === 'participate')
  assert.ok(refreshes.length >= 1, 'a refresh was given up')
  assert.doesNotMatch(s.log(), /depth_limit/)
  assert.match(s.log(), /leaf wallet: refreshing 9\d{5} tSEQ at 3 hops in the next round \(depth limit 5\)/)
  assert.ok(coinsOf(s).filter(c => c.state === 'live').every(c => c.hops < 3), JSON.stringify(coinsOf(s)))
})

test('a payout refused for depth starts the refresh at once, and the next payout is a leaf', async t => {
  // A sync waits 1.5 s after a payout; the refresh does not.
  const s = await start(t, { ...QUICK, FAUCET_LEAF_PAY_QUIET_MS: '1500' })
  // The wallet's coin is at the operator's limit, unseen by the faucet's last look.
  await looked(s)
  editCoins(s, cs => { cs[0].hops = 5 })
  const refused = await s.post({ request: request() })
  assert.equal(refused.status, 503, JSON.stringify(refused.body))
  assert.match(refused.body.error, /no tSEQ in leaves to pay now/)
  assert.match(s.log(), /422 depth_limit/)
  // The refresh started at once, not after the quiet moment, and a sync took its round up.
  for (let i = 0; i < 100 && !coinsOf(s).some(c => c.kind === 'round'); i++) await sleep(50)
  const send = times(s).find(c => c.command === 'send')
  const refresh = times(s).find(c => c.command === 'participate')
  assert.ok(refresh && refresh.began - send.ended < 500, 'refreshed at once: ' + JSON.stringify(times(s)))
  assert.ok(coinsOf(s).some(c => c.kind === 'round' && c.state === 'live'), 'the round gave the coin back with no depth: ' + JSON.stringify(s.commands()) + s.log())
  await sleep(300)
  const r = await s.post({ request: request() })
  assert.equal(r.status, 200, JSON.stringify(r.body) + '\n' + s.log())
  assert.ok(r.body.leaf)
})

test('a library that answers settle_first is answered the same way: its coins are refreshed, and the next payout is a leaf', async t => {
  const s = await start(t, { ...QUICK, FAUCET_LEAF_PAY_QUIET_MS: '1000', FAKE_ARCA_SETTLE_FIRST: '1' })
  await looked(s)
  editCoins(s, cs => { cs[0].hops = 5 })
  const deep = coinsOf(s)[0].leaf_id
  const refused = await s.post({ request: request() })
  assert.equal(refused.status, 503, JSON.stringify(refused.body))
  for (let i = 0; i < 100 && !coinsOf(s).some(c => c.kind === 'round'); i++) await sleep(50)
  const p = s.commands().find(c => c[0] === 'participate')
  assert.deepEqual(p && p.slice(1), ['--leaf', deep], 'the coin the refusal named was refreshed')
  await sleep(300)
  const r = await s.post({ request: request() })
  assert.equal(r.status, 200, JSON.stringify(r.body) + '\n' + s.log())
})

test('a coin the operator cannot fund the refresh of now is left until it can, said once', async t => {
  // A pass every half second, so the operator's info is read again soon.
  const s = await start(t, { ...QUICK, FAKE_ARCA_FUNDABLE: '1000', FAUCET_LEAF_SYNC_MAX_MS: '500' })
  await looked(s)
  editCoins(s, cs => { cs[0].hops = 3 })
  await s.post({ request: request() })
  await sleep(800)
  assert.equal(s.commands().filter(c => c[0] === 'participate').length, 0)
  assert.equal((s.log().match(/not refreshing .* tSEQ at 4 hops: the operator cannot fund its refresh now/g) || []).length, 1, s.log())
  // The operator can fund it: refreshed at the next look.
  fs.writeFileSync(s.stateFile + '.fundable', '100000000000000000')
  await s.post({ request: request() })
  for (let i = 0; i < 60 && !s.commands().some(c => c[0] === 'participate'); i++) await sleep(50)
  assert.ok(s.commands().some(c => c[0] === 'participate'), s.log())
})

test('the depth limit is read from the operator, never a constant', async t => {
  // A limit of 4: refreshed after the second payout (2 + 3 > 4).
  const four = await start(t, { ...QUICK, FAKE_ARCA_DEPTH_LIMIT: '4' })
  for (let i = 0; i < 2; i++) { assert.equal((await four.post({ request: request() })).status, 200); await sleep(500) }
  await settled(four)
  assert.equal(four.commands().filter(c => c[0] === 'participate').length, 1, four.log())
  assert.match(four.log(), /at 2 hops in the next round \(depth limit 4\)/)
  // A limit of 9: five payouts, no refresh (5 + 3 <= 9).
  const nine = await start(t, { ...QUICK, FAKE_ARCA_DEPTH_LIMIT: '9' })
  for (let i = 0; i < 5; i++) { assert.equal((await nine.post({ request: request() })).status, 200); await sleep(300) }
  await sleep(500)
  assert.equal(nine.commands().filter(c => c[0] === 'participate').length, 0, nine.log())
  assert.equal((await nine.get('/leaves')).depth_limit, 9)
  // None published: none refreshed by depth.
  const none = await start(t, { ...QUICK, FAKE_ARCA_DEPTH_LIMIT: 'none' })
  for (let i = 0; i < 4; i++) { assert.equal((await none.post({ request: request() })).status, 200); await sleep(300) }
  await sleep(500)
  assert.equal(none.commands().filter(c => c[0] === 'participate').length, 0, none.log())
})

test('while coins wait for their round, a payout is paid from another shallow coin or answered at once, the refresh never taken back', async t => {
  // The operator builds no round until the test lets it.
  const s = await start(t, { ...QUICK, FAUCET_LEAF_SYNC_MIN_MS: '200', FAUCET_LEAF_PAY_QUIET_MS: '300' })
  await looked(s)
  fs.writeFileSync(s.stateFile + '.hold', '')
  editCoins(s, cs => { cs[0].hops = 5 })
  assert.equal((await s.post({ request: request() })).status, 503)
  // The faucet has the refresh's answer once /leaves says it settles.
  for (let i = 0; i < 100 && !(await s.get('/leaves')).assets.tSEQ.settling; i++) await sleep(20)
  const deep = coinsOf(s).find(c => c.state === 'given')
  assert.ok(deep, 'the deep coin waits in a refresh')
  // /leaves says so: the coin given up, nothing to pay a leaf with now.
  const shown = (await s.get('/leaves')).assets.tSEQ
  assert.deepEqual({ coins: shown.coins, settling: shown.settling, leaf_now: shown.leaf_now },
    { coins: [{ value: '1000000', hops: 5, state: 'given' }], settling: true, leaf_now: false })
  // No other coin: answered at once, nothing sent, the refresh left alone.
  const sends = () => s.commands().filter(c => c[0] === 'send').length
  const before = sends()
  const asked = Date.now()
  const r = await s.post({ request: request() })
  assert.equal(r.status, 503, JSON.stringify(r.body))
  assert.ok(Date.now() - asked < 2000, 'answered at once, with no send')
  assert.equal(sends(), before, 'no send while the refresh waits')
  assert.match(s.log(), /its coins wait for a round/)
  // A shallow coin of 2.5 payouts arrives: the next payout is paid from it.
  editCoins(s, cs => cs.push({ leaf_id: 'e'.repeat(64), asset: X, value: '5000000000000', hops: 0, state: 'live', kind: 'round' }))
  await sleep(150)
  const paid = await s.post({ request: request() })
  assert.equal(paid.status, 200, JSON.stringify(paid.body) + '\n' + s.log())
  assert.equal(coinsOf(s).find(c => c.leaf_id === deep.leaf_id).state, 'given', 'the refresh was not taken back')
  // Then the round: the deep coin is back as a coin of no depth.
  fs.unlinkSync(s.stateFile + '.hold')
  for (let i = 0; i < 80 && coinsOf(s).some(c => c.state === 'given'); i++) await sleep(50)
  assert.ok(coinsOf(s).some(c => c.kind === 'round' && c.value === '100000000000000' && c.state === 'live'))
  // Every command ran alone.
  const ts = times(s).sort((a, b) => a.began - b.began)
  for (let i = 1; i < ts.length; i++) assert.ok(ts[i].began >= ts[i - 1].ended, `${ts[i - 1].command} and ${ts[i].command} overlapped`)
})
