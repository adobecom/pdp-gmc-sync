const { differences, listingView } = require('../../scripts/compare-listings')

const NOW = new Date('2026-11-16T12:00:00Z')
const expected = { priceMicros: '25000000', salePriceMicros: '21250000', saleStart: null, saleEnd: '2026-11-26T07:59:00.000Z', availability: 'IN_STOCK', shippingMicros: ['9140000'] }

describe('compare-listings', () => {
  test('reads the managed fields from a processed product', () => {
    const v = listingView({
      productAttributes: {
        price: { amountMicros: '25000000' },
        salePrice: { amountMicros: '21250000' },
        salePriceEffectiveDate: { endTime: { seconds: String(Date.parse(expected.saleEnd) / 1000) } },
        availability: 'IN_STOCK',
        shipping: [{ price: { amountMicros: '9140000' } }]
      },
      productStatus: { lastUpdateDate: { seconds: '1794444480' } }
    })
    expect(differences(expected, v, NOW)).toEqual([])
  })

  test('reports each mismatch, treats an ended sale as no sale, and flags missing listings', () => {
    const listing = { priceMicros: '1000000', salePriceMicros: '850000', saleEnd: '2026-10-13T06:59:00.000Z', availability: 'IN_STOCK', shippingMicros: [] }
    expect(differences(expected, listing, NOW)).toEqual(['price $1.00 ≠ $25.00', 'sale price — ≠ $21.25', 'shipping — ≠ $9.14'])
    expect(differences(expected, null, NOW)).toEqual(['not in this account'])
  })
})
