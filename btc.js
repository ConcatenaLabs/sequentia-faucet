'use strict'
// BTC payouts: testnet4 bitcoin, paid from the Bitcoin side of the faucet's
// own `arca` wallet (Bark's wallet for the Bitcoin ark, in <datadir>/bitcoin,
// made once by `arca bitcoin create`). A receive code with an `ark` part is
// paid there, where a web wallet holds its BTC, and arrives in seconds; a
// plain address is paid on chain.
//
// The wallet is the faucet's alone and holds only what it hands out: the
// operator tops it up from the testnet4 service wallet that funds the site's
// other services (sequentia-testnet-ops, consumer `faucet-btc`), never from a
// reserve, bridge or treasury wallet.
//
// One Bark command at a time: Bark's wallet takes an exclusive lock.
const { execFile } = require('child_process')

// What a request pays, by what the wallet can send now: each row is the least
// it must hold (sats) for that payout. Enough for a few trades at the top,
// and stingier as it drains, so it slows down before it runs dry.
const TIERS = [
  [2_000_000, 100_000],
  [500_000, 50_000],
  [100_000, 20_000],
]
const tierFor = sats => { const row = TIERS.find(([floor]) => sats >= floor); return row ? row[1] : 0 }

// Sats as BTC, the way wallets show it ("0.001").
function btc (sats) {
  const n = BigInt(sats)
  const frac = (n % 100000000n).toString().padStart(8, '0').replace(/0+$/, '')
  return (n / 100000000n).toString() + (frac ? '.' + frac : '')
}

const refuse = (status, error) => Object.assign(new Error(error), { status })

// What Bark says it can send now, in sats, from its balance JSON: its
// `spendable_sat` when it gives one, else nothing (the faucet then pays
// nothing rather than guess).
function spendableOf (b) {
  if (!b || typeof b !== 'object') return 0
  const ark = b.ark && typeof b.ark === 'object' ? b.ark : b
  const v = ark.spendable_sat !== undefined ? ark.spendable_sat : ark.spendable
  const n = Number(v)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0
}

const OFFBOARD_NOTE = 'On-chain BTC payment is queued for the next Bitcoin round and usually goes out within minutes.'

function strId (v) {
  if (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0) return String(v)
  if (typeof v === 'string') { const s = v.trim(); if (s) return s }
  return null
}

// Reads what Bark's `send` answered: the broadcast txid when it has one, else
// whatever identifier Bark knows (movement, round, or offboard id) for an
// on-chain offboard waiting for the next Bitcoin round.
function parseSendResult (out, { ark } = {}) {
  const o = out && typeof out === 'object' ? out : null
  const onchain = o && o.onchain && typeof o.onchain === 'object' ? o.onchain : null
  const offboard = o && o.offboard && typeof o.offboard === 'object' ? o.offboard : null
  const movement = o && o.movement && typeof o.movement === 'object' ? o.movement : null
  const round = o && o.round && typeof o.round === 'object' ? o.round : null
  const txid = (o && (
    strId(o.txid) ||
    strId(o.offboard_txid) ||
    (onchain && strId(onchain.txid)) ||
    (offboard && (strId(offboard.txid) || strId(offboard.offboard_txid)))
  )) || null
  const movementId = (o && (
    strId(o.movement_id) ||
    (movement && strId(movement.id)) ||
    (offboard && strId(offboard.movement_id))
  )) || null
  const roundId = (o && (
    strId(o.round_id) ||
    strId(o.round_state_id) ||
    (round && strId(round.id)) ||
    (offboard && (strId(offboard.round_id) || strId(offboard.round_state_id)))
  )) || null
  const offboardId = (o && (
    strId(o.offboard_id) ||
    (offboard && strId(offboard.id))
  )) || null
  const isArk = !!ark
  const res = { ark: isArk, txid }
  if (movementId) res.movement_id = movementId
  if (roundId) res.round_id = roundId
  if (offboardId) res.offboard_id = offboardId
  if (!isArk) {
    res.offboard = true
    res.pending = !txid
    if (!txid) res.note = OFFBOARD_NOTE
  }
  return res
}

function init ({ arca, datadir, refreshMs = 60000, lockRetries = 5, lockWaitMs = 3000, log = console }) {
  const once = (args, timeout) => new Promise(resolve => {
    execFile(arca, ['--datadir', datadir, 'bitcoin', '--quiet', ...args], { timeout, maxBuffer: 1 << 22 }, (err, stdout, stderr) => {
      let out = null
      try { out = JSON.parse(stdout) } catch (e) {}
      resolve({ err, out, stdout: String(stdout || ''), stderr: String(stderr || '') })
    })
  })
  // Bark lets one process at a time open its wallet, and the operator's top-up
  // runs it now and then too: a command that finds the wallet held is tried
  // again a few times before it counts as failed.
  const held = r => r.err && /lock/i.test(r.stderr + ' ' + (r.err.message || ''))
  async function run (args, timeout = 120000) {
    let r = await once(args, timeout)
    for (let i = 0; i < lockRetries && held(r); i++) {
      await new Promise(ok => setTimeout(ok, lockWaitMs))
      r = await once(args, timeout)
    }
    return r
  }
  let queue = Promise.resolve()
  const serial = f => { const p = queue.then(f, f); queue = p.catch(() => {}); return p }
  const why = r => (r.out && r.out.error && (r.out.error.message || r.out.error)) || r.stderr.trim().split('\n').pop() || (r.err && r.err.message) || 'Bark did not answer'

  // Last known spendable sats, read on a timer: a burst of requests costs one
  // read a minute. Until the first reading the faucet pays nothing.
  const state = { sats: 0, at: 0, error: 'not read yet' }
  async function refresh () {
    const r = await serial(() => run(['balance'], 300000))
    if (r.err || !r.out) { state.error = 'bark balance: ' + why(r); return state }
    state.sats = spendableOf(r.out); state.at = Date.now(); state.error = null
    return state
  }
  let timer = null
  function start () {
    const loop = () => refresh().catch(e => { state.error = e.message }).then(() => { timer = setTimeout(loop, refreshMs); timer.unref() })
    loop()
  }

  // What a request pays now, in sats (0: nothing to pay).
  const amount = () => tierFor(state.sats)

  let busy = false
  // Pays `sats` to the ark address when there is one, else on chain to the
  // address. -> { amount (BTC), sats, ark, txid? }
  function pay ({ address, ark }) {
    const sats = amount()
    if (!sats) throw refuse(503, 'The faucet has no BTC to hand out right now; please try again in an hour.')
    if (busy) throw refuse(429, 'The faucet is paying another request; please try again in a moment.')
    busy = true
    const dest = ark || address
    return serial(async () => {
      try {
        const r = await run(['send', dest, sats + ' sats'], 300000)
        if (r.err) {
          const m = String(why(r))
          if (/insufficient|not enough|balance/i.test(m)) throw refuse(503, 'The faucet has no BTC to hand out right now; please try again in an hour.')
          // A coin of the faucet's own past its Ark expiry: the operator's
          // business, not the tester's. Say so plainly and log the detail.
          if (/expired/i.test(m)) {
            log.error(`btc: a VTXO of the faucet's wallet has expired; exit or renew it: ${m}`)
            throw refuse(503, 'The faucet cannot pay BTC right now: its own Bitcoin ark coins need renewing. Please try again later.')
          }
          throw refuse(502, m)
        }
        state.sats = Math.max(0, state.sats - sats)
        const parsed = parseSendResult(r.out, { ark })
        if (ark) {
          log.log(`btc: paid ${sats} sats on the Bitcoin ark`)
        } else if (parsed.txid) {
          log.log(`btc: paid ${sats} sats on chain (txid ${parsed.txid})`)
        } else {
          const refs = [
            parsed.movement_id && `movement_id ${parsed.movement_id}`,
            parsed.round_id && `round_id ${parsed.round_id}`,
            parsed.offboard_id && `offboard_id ${parsed.offboard_id}`,
          ].filter(Boolean)
          log.log(`btc: queued ${sats} sats on-chain offboard for the next Bitcoin round${refs.length ? ` (${refs.join(', ')})` : ''}`)
        }
        return { amount: btc(sats), sats, ...parsed }
      } finally { busy = false }
    })
  }

  return { start, refresh, amount, pay, state }
}

module.exports = { init, tierFor, btc, spendableOf, parseSendResult, OFFBOARD_NOTE, TIERS }
