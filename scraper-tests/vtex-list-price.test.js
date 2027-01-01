// scraper-tests/vtex-list-price.test.js
//
// Precio de lista (ahorrapp#41). Fixture: respuestas reales del 31/12/2026, recortadas
// a lo que se lee. Los valores "del issue" (05/12) se arman pisando la oferta.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { normalizeCatalogProduct } from '../cores/vtexCatalog.js';
import { normalizeProduct } from '../cores/vtex.js';

const records = JSON.parse(readFileSync(new URL('./fixtures/vtex-list-price.json', import.meta.url), 'utf8'));
const fixture = (source, ean) =>
  structuredClone(records.find((p) => p.source === source && p.items[0].ean === ean));

const withOffer = (offer) => {
  const raw = fixture('masonline', '7793704000928');
  Object.assign(raw.items[0].sellers[0].commertialOffer, offer);
  return raw;
};
const listOf = (raw, source) => [
  normalizeCatalogProduct(raw, { baseUrl: 'https://x', source }).list_price,
  normalizeProduct({ ...raw, priceRange: { sellingPrice: {} } }, 'https://x', source).list_price,
];

test('Masonline: el precio tachado sale de ListPrice', () => {
  assert.deepEqual(listOf(fixture('masonline', '7793704000928'), 'masonline'), [5559, 5559]);
  // Los valores del issue: descuento cargado como precio de tabla.
  assert.deepEqual(listOf(withOffer({ Price: 3966.75, ListPrice: 5289, PriceWithoutDiscount: 3966.75 }), 'masonline'), [5289, 5289]);
});

test('Dia: el precio tachado sale de ListPrice', () => {
  assert.deepEqual(listOf(fixture('dia', '7792360097747'), 'dia'), [11110, 11110]);
});

test('Cencosud no cambia: ListPrice viene multiplicado', () => {
  const raw = fixture('disco', '7793704000928');
  for (const source of ['disco', 'jumbo', 'vea']) {
    assert.deepEqual(listOf(raw, source), [6498.37, 6498.37]);
  }
});

test('Cencosud no usa ListPrice ni siquiera cuando parece creíble', () => {
  assert.deepEqual(listOf(withOffer({ Price: 100, ListPrice: 150, PriceWithoutDiscount: 100 }), 'vea'), [100, 100]);
});

test('un ListPrice increíble cae a PriceWithoutDiscount', () => {
  const caso = (ListPrice) => listOf(withOffer({ Price: 100, ListPrice, PriceWithoutDiscount: 120 }), 'carrefour');
  assert.deepEqual(caso(300), [300, 300]);       // tope: 3 veces el precio
  assert.deepEqual(caso(300.01), [120, 120]);
  assert.deepEqual(caso(99), [120, 120]);        // menor que el precio
  assert.deepEqual(caso(0), [120, 120]);
  assert.deepEqual(caso(undefined), [120, 120]);
});

test('sin ListPrice creíble ni PriceWithoutDiscount, la lista es el precio', () => {
  assert.deepEqual(listOf(withOffer({ Price: 100, ListPrice: 9000, PriceWithoutDiscount: 0 }), 'dia'), [100, 100]);
});

test('con dos listas creíbles se queda con la mayor', () => {
  const caso = (ListPrice, PriceWithoutDiscount) =>
    listOf(withOffer({ Price: 100, ListPrice, PriceWithoutDiscount }), 'carrefour');
  assert.deepEqual(caso(120, 150), [150, 150]);
  assert.deepEqual(caso(150, 120), [150, 150]);
  assert.deepEqual(caso(120, 900), [120, 120]);  // PriceWithoutDiscount increíble: no gana
});
