#!/usr/bin/env node
// Read-only check of the price sync: for a sample of products, shows what
// Zazzle's getbulkpricing says now, what the test Merchant Center account
// shows (kept in step by price-sync on stage), and what production shows
// (not synced while prod's PRICE_SYNC_MODE is off). Writes nothing anywhere.
//
// Usage (from the repo root, with .env.stage / .env.prod filled in):
//   node scripts/compare-listings.js                    # 10 products from Zazzle's first page
//   node scripts/compare-listings.js --sample 20 --after 1000000000   # a later page
//   node scripts/compare-listings.js --sale-only        # prefer products on sale
//   node scripts/compare-listings.js --offers <offerId>,<offerId>     # specific products
// Options: --stage-env <file> (default .env.stage), --prod-env <file> (default .env.prod)
//
// Google shows changes a few minutes after a write, so a product written in
// the last few minutes may still show the old values.

const { makeClients } = require('../actions/lib/gmcClients')
const { resolveAccount } = require('../actions/lib/config')
const { normalizeProduct, productInputName } = require('../actions/lib/priceMapping')
const { fetchBulkPricingPage } = require('../actions/lib/zazzleBulkPricing')
const fs = require('fs')
const path = require('path')
const { parseEnvContent } = require('./seed-test-account')
const defaults = require('../config/defaults.json')

const LANG = defaults.contentLanguage || 'en'
const FEED = defaults.feedLabel || 'US'
const CURRENCY = defaults.currency || 'USD'

const parseEnvFile = file => parseEnvContent(fs.readFileSync(path.resolve(process.cwd(), file), 'utf-8'))

function parseArgs (argv) {
  const a = { stageEnv: '.env.stage', prodEnv: '.env.prod', sample: 10, after: '0', saleOnly: false, offers: null }
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i]
    if (k === '--stage-env') a.stageEnv = argv[++i]
    else if (k === '--prod-env') a.prodEnv = argv[++i]
    else if (k === '--sample') a.sample = Number(argv[++i])
    else if (k === '--after') a.after = String(argv[++i])
    else if (k === '--sale-only') a.saleOnly = true
    else if (k === '--offers') a.offers = String(argv[++i]).split(',').map(s => s.trim()).filter(Boolean)
    else throw new Error(`unknown argument ${k}`)
  }
  if (!Number.isInteger(a.sample) || a.sample < 1 || a.sample > 100) throw new Error('--sample must be 1-100')
  return a
}

const plain = m => (m && typeof m.toJSON === 'function' ? m.toJSON() : m)

function toIso (t) {
  if (!t) return null
  if (typeof t === 'string') return new Date(t).toISOString()
  if (t.seconds != null) return new Date(Number(t.seconds) * 1000).toISOString()
  return null
}

const micros = m => (m?.amountMicros == null ? null : String(m.amountMicros))
const money = v => (v == null ? '—' : `$${(Number(v) / 1e6).toFixed(2)}`)
const day = iso => (iso ? iso.slice(0, 16).replace('T', ' ') + 'Z' : '—')

// The fields price-sync manages, from a processed Merchant Center product.
function listingView (product) {
  if (!product) return null
  const p = plain(product)
  const attrs = p.productAttributes || {}
  const status = p.productStatus || {}
  return {
    priceMicros: micros(attrs.price),
    salePriceMicros: micros(attrs.salePrice),
    saleStart: toIso(attrs.salePriceEffectiveDate?.startTime),
    saleEnd: toIso(attrs.salePriceEffectiveDate?.endTime),
    availability: attrs.availability ? String(attrs.availability) : null,
    shippingMicros: (attrs.shipping || []).map(s => micros(s.price)).filter(Boolean),
    lastUpdate: toIso(status.lastUpdateDate),
    expires: toIso(status.googleExpirationDate || status.expirationDate)
  }
}

// What the listing should show, from Zazzle's current data (normalizeProduct
// applies the same rules price-sync writes with).
function expectedView (zazzleProduct, now = new Date()) {
  const n = normalizeProduct(zazzleProduct, { currency: CURRENCY, now, shipping: true })
  if (!n.ok) return { invalid: n.reason }
  const s = n.state
  return {
    priceMicros: s.priceMicros,
    salePriceMicros: s.salePriceMicros,
    saleStart: s.saleStart ? new Date(s.saleStart).toISOString() : null,
    saleEnd: s.saleEnd ? new Date(s.saleEnd).toISOString() : null,
    availability: s.availability,
    shippingMicros: Array.isArray(s.shipping) ? s.shipping.map(m => m.priceMicros) : null
  }
}

// Field-by-field differences between what Zazzle says and a listing. A sale
// that has already ended counts as no sale.
function differences (expected, listing, now = new Date()) {
  if (!expected || expected.invalid) return []
  if (!listing) return ['not in this account']
  const out = []
  const saleLive = l => l.salePriceMicros != null && !(l.saleEnd && Date.parse(l.saleEnd) <= now.getTime())
  if (String(expected.priceMicros) !== String(listing.priceMicros)) out.push(`price ${money(listing.priceMicros)} ≠ ${money(expected.priceMicros)}`)
  const want = expected.salePriceMicros
  const got = saleLive(listing) ? listing.salePriceMicros : null
  if (String(want ?? '') !== String(got ?? '')) out.push(`sale price ${money(got)} ≠ ${money(want)}`)
  else if (want != null && (expected.saleEnd || null) !== (listing.saleEnd || null)) out.push(`sale ends ${day(listing.saleEnd)} ≠ ${day(expected.saleEnd)}`)
  if (expected.availability !== listing.availability) out.push(`availability ${listing.availability} ≠ ${expected.availability}`)
  if (expected.shippingMicros && expected.shippingMicros.length && String(expected.shippingMicros[0]) !== String(listing.shippingMicros[0] ?? '')) {
    out.push(`shipping ${money(listing.shippingMicros[0])} ≠ ${money(expected.shippingMicros[0])}`)
  }
  return out
}

async function getProduct (products, accountId, offerId) {
  const name = productInputName(accountId, LANG, FEED, offerId).replace('/productInputs/', '/products/')
  try {
    const [p] = await products.getProduct({ name })
    return p
  } catch (e) {
    if (e.code === 5) return null
    throw e
  }
}

function mcLink (accountId, offerId) {
  return `https://merchants.google.com/mc/products/list?a=${accountId}&q=${encodeURIComponent(offerId)}`
}

function row (label, v) {
  if (!v) return `  ${label.padEnd(9)} not found`
  if (v.invalid) return `  ${label.padEnd(9)} invalid: ${v.invalid}`
  const sale = v.salePriceMicros != null ? `${money(v.salePriceMicros)} until ${day(v.saleEnd)}` : 'none'
  const ship = v.shippingMicros?.length ? money(v.shippingMicros[0]) : '—'
  const extra = v.lastUpdate !== undefined ? `  updated ${day(v.lastUpdate)}  expires ${day(v.expires)}` : ''
  return `  ${label.padEnd(9)} price ${money(v.priceMicros).padEnd(8)} sale ${sale.padEnd(30)} ${String(v.availability).padEnd(12)} ship ${ship}${extra}`
}

async function main () {
  const args = parseArgs(process.argv.slice(2))
  const stageEnv = parseEnvFile(args.stageEnv)
  const prodEnv = parseEnvFile(args.prodEnv)
  if (stageEnv.GMC_ENV !== 'test') throw new Error(`${args.stageEnv} must have GMC_ENV=test`)
  const test = { accountId: resolveAccount(stageEnv), products: makeClients(stageEnv).products }
  const prod = { accountId: resolveAccount(prodEnv), products: makeClients(prodEnv).products }

  let items
  if (args.offers) {
    items = args.offers.map(offerId => ({ offerId, expected: null }))
  } else {
    const page = await fetchBulkPricingPage(args.after, { query: { zcur: CURRENCY, lang: LANG, region: FEED.toLowerCase() } })
    let picks = page.products
    if (args.saleOnly) picks = [...picks.filter(p => p.salePrice != null), ...picks.filter(p => p.salePrice == null)]
    items = picks.slice(0, args.sample).map(p => {
      const n = normalizeProduct(p, { currency: page.currency, now: new Date(), shipping: true })
      return { offerId: n.offerId, productId: p.productId, expected: expectedView(p) }
    })
    console.log(`Zazzle page after=${args.after}: ${page.products.length} products (totalCount ${page.totalCount}); checking ${items.length}\n`)
  }

  const tally = { checked: 0, testOk: 0, testMissing: 0, prodOk: 0, prodMissing: 0 }
  for (const it of items) {
    const [t, p] = await Promise.all([getProduct(test.products, test.accountId, it.offerId), getProduct(prod.products, prod.accountId, it.offerId)])
    const tv = listingView(t)
    const pv = listingView(p)
    const td = differences(it.expected, tv)
    const pd = differences(it.expected, pv)
    tally.checked++
    if (!tv) tally.testMissing++
    else if (it.expected && !td.length) tally.testOk++
    if (!pv) tally.prodMissing++
    else if (it.expected && !pd.length) tally.prodOk++

    console.log(`${it.offerId}${it.productId ? `  (Zazzle product ${it.productId})` : ''}`)
    if (it.expected) console.log(row('Zazzle', it.expected))
    console.log(row('Test', tv) + (it.expected && tv ? (td.length ? `   ✗ ${td.join('; ')}` : '   ✓ matches Zazzle') : ''))
    console.log(row('Prod', pv) + (it.expected && pv ? (pd.length ? `   ✗ ${pd.join('; ')}` : '   ✓ matches Zazzle') : ''))
    console.log(`  view: test ${mcLink(test.accountId, it.offerId)}\n        prod ${mcLink(prod.accountId, it.offerId)}\n`)
  }

  if (!args.offers) {
    console.log(`Summary: ${tally.checked} checked`)
    console.log(`  Test: ${tally.testOk} match Zazzle, ${tally.checked - tally.testOk - tally.testMissing} differ, ${tally.testMissing} not in the account`)
    console.log(`  Prod: ${tally.prodOk} match Zazzle, ${tally.checked - tally.prodOk - tally.prodMissing} differ, ${tally.prodMissing} not in the account`)
  }
}

if (require.main === module) {
  main().catch(e => {
    console.error(e.message)
    process.exit(1)
  })
}

module.exports = { listingView, expectedView, differences, parseArgs }
