'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')

const ROOT = path.join(__dirname, '..')
const PAGE = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8')
const README = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8')

function loadPageFormatter () {
  const script = PAGE.match(/<script>([\s\S]*?)<\/script>/)
  assert.ok(script, 'public/index.html contains an inline script')
  const escMatch = script[1].match(/function esc\([\s\S]*?\n\}/)
  const fmtMatch = script[1].match(/function formatPayoutMessage\([\s\S]*?\n\}/)
  assert.ok(escMatch && fmtMatch, 'esc and formatPayoutMessage exist in public/index.html')
  const ctx = {}
  vm.runInNewContext(`${escMatch[0]}\n${fmtMatch[0]}`, ctx)
  return ctx.formatPayoutMessage
}

test('faucet page copy names all supported wallets and exact Core button text', () => {
  assert.match(PAGE, /Receive &rarr; Create new receiving address/)
  assert.doesNotMatch(PAGE, /Receive &rarr; Create new address\b/)
  assert.match(PAGE, /web wallet/i)
  assert.match(PAGE, /href="\/wallet\/"/)
  assert.match(PAGE, /Ambra mobile/)
  assert.match(PAGE, /browser extension/)
  assert.match(PAGE, /Sequentia Core/)
  assert.match(PAGE, /sequentia-cli getnewaddress/)
  assert.match(PAGE, /Sequence token/)
  // Shared topbar stays intact with the four public links.
  assert.match(PAGE, /<header class="seq-topbar">/)
  const nav = PAGE.match(/<nav class="seq-topbar-nav"[\s\S]*?<\/nav>/)
  assert.ok(nav)
  const links = [...nav[0].matchAll(/href="([^"]+)"/g)].map(m => m[1])
  assert.deepEqual(links, ['/wallet/', '/pools/', '/explorer/', '/faucet'])
})

test('faucet UI renders pending BTC offboard, broadcast txids, and escapes untrusted fields', () => {
  const formatPayoutMessage = loadPageFormatter()
  const pending = formatPayoutMessage({
    amount: '0.001',
    asset: 'BTC',
    ark: false,
    txid: null,
    offboard: true,
    pending: true,
    movement_id: '42',
    note: 'On-chain BTC payment is queued for the next Bitcoin round and usually goes out within minutes.'
  })
  assert.match(pending, /0\.001 BTC/)
  assert.match(pending, /Movement <code>42<\/code>/)
  assert.match(pending, /next Bitcoin round/)
  assert.doesNotMatch(pending, /<a href=/)
  assert.doesNotMatch(pending, /null/)

  const pendingNoId = formatPayoutMessage({ amount: '0.001', asset: 'BTC', ark: false, txid: null })
  assert.match(pendingNoId, /next Bitcoin round/)
  assert.doesNotMatch(pendingNoId, /<a href=/)
  assert.doesNotMatch(pendingNoId, /null/)

  const pendingRound = formatPayoutMessage({ amount: '0.001', asset: 'BTC', ark: false, txid: null, round_id: 'r-9' })
  assert.match(pendingRound, /Round <code>r-9<\/code>/)

  const pendingRef = formatPayoutMessage({ amount: '0.001', asset: 'BTC', ark: false, txid: null, offboard_id: 'ob-1' })
  assert.match(pendingRef, /Reference <code>ob-1<\/code>/)
  assert.doesNotMatch(pendingRef, /Offboard/)

  const btcArk = formatPayoutMessage({ amount: '0.001', asset: 'BTC', ark: true, txid: null })
  assert.match(btcArk, /Sent 0\.001 BTC\. It is in your wallet in seconds\./)

  const instantAsset = formatPayoutMessage({ amount: '500000', asset: 'USDX' })
  assert.match(instantAsset, /Sent 500,000 USDX\. It is in your wallet in seconds\./)

  const tx = 'a'.repeat(64)
  const broadcast = formatPayoutMessage({ amount: '0.001', asset: 'BTC', ark: false, txid: tx })
  assert.match(broadcast, new RegExp(`href="https://mempool\\.space/testnet4/tx/${tx}"`))

  const seq = formatPayoutMessage({ amount: '500000', asset: 'USDX', txid: tx })
  assert.match(seq, new RegExp(`href="/explorer/tx/${tx}"`))

  const xss = formatPayoutMessage({
    amount: '0.001',
    asset: 'BTC',
    ark: false,
    txid: null,
    movement_id: '<img src=x onerror=alert(1)>',
    note: '"><script>alert(1)</script>'
  })
  assert.doesNotMatch(xss, /<img|<script/i)
  assert.match(xss, /&lt;img src=x onerror=alert\(1\)&gt;/)
  assert.match(xss, /&quot;&gt;&lt;script&gt;alert\(1\)&lt;\/script&gt;/)

  const badTx = formatPayoutMessage({ amount: '0.001', asset: 'BTC', ark: false, txid: 'javascript:alert(1)' })
  assert.doesNotMatch(badTx, /<a href=/)
})

test('README documents request: format for leaves and tb1 BTC offboard response', () => {
  const leafSection = README.split('### Asking for a leaf')[1].split('### BTC')[0]
  const hexMatch = leafSection.match(/"request":\s*"request:([0-9a-f]+)/)
  assert.ok(hexMatch, 'Asking for a leaf example uses request:<hex>')
  const prefixJson = Buffer.from(hexMatch[1], 'hex').toString('utf8')
  assert.match(prefixJson, /^\{"kind":"request",/)
  assert.match(leafSection, /"arca_request":\s*1/)
  assert.match(leafSection, /still accepted/i)

  const btcSection = README.split('### BTC')[1].split('## Running it')[0]
  assert.match(btcSection, /"offboard":\s*true/)
  assert.match(btcSection, /"pending":\s*true/)
  assert.match(btcSection, /"movement_id"/)
  assert.match(btcSection, /next Bitcoin round/)
})
