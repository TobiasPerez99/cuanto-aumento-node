// scrapper-script/scraper-tests/price-band.test.js
//
// La regla del precio publicado de un comercio con precios por sucursal (issue #38).
// Laravel tiene la misma regla en App\Services\Prices\PricePlausibility::headlineRow() y un
// test de allá corre este archivo con los mismos casos: si se separan, el scraper y el
// rollup se pisarían el precio todos los días.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { headlineRow, storeRowsWithinBand } from '../cores/priceBand.js';

const fila = (code, price, isAvailable = true) => ({ code, price, listPrice: price, isAvailable });
const online = (row) => row.code === '200';

test('sin tienda online configurada sigue siendo el mínimo dentro de la banda', () => {
  const filas = [fila('060', 4600), fila('200', 6350), fila('017', 6350), fila('010', 53)];
  assert.equal(headlineRow(filas).code, '060');
});

test('con tienda online publica el precio de la tienda online, no el mínimo', () => {
  // Coca-Cola 2,25 L: Flores (060) con la lista congelada, el resto al día.
  const filas = [fila('060', 4600), fila('061', 5450), fila('017', 6350), fila('200', 6350)];
  const elegida = headlineRow(filas, online);
  assert.equal(elegida.code, '200');
  assert.equal(elegida.price, 6350);
});

test('sin fila de la tienda online cae a la mediana entre sucursales', () => {
  const filas = [fila('060', 4600), fila('061', 5450), fila('017', 6350), fila('018', 6350), fila('019', 6400)];
  assert.equal(headlineRow(filas, online).price, 6350);
});

test('con cantidad par toma la mediana inferior, que es una fila real', () => {
  // Un promedio de las dos del medio fabricaría un precio que ninguna sucursal cobra.
  const filas = [fila('060', 4600), fila('061', 5450), fila('017', 6350), fila('018', 6400)];
  assert.equal(headlineRow(filas, online).price, 5450);
});

test('la tienda online con un precio fuera de banda no define el precio', () => {
  // BUG-073 sigue cubierto: una fila con basura no puede ser el precio publicado.
  const filas = [fila('200', 53.76), fila('017', 3859.99), fila('018', 3859.99), fila('019', 3709.99)];
  assert.equal(headlineRow(filas, online).price, 3859.99);
});

test('la tienda online muy por encima de la mediana no define el precio', () => {
  // Issue ahorrapp#70: un error de unidad (×10) en la única fila online no puede ser el precio.
  const filas = [fila('200', 38599.9), fila('017', 3859.99), fila('018', 3859.99), fila('019', 3709.99)];
  assert.equal(headlineRow(filas, online).price, 3859.99);
});

test('la tienda online por encima de la mediana pero dentro del techo sigue definiendo el precio', () => {
  const filas = [fila('200', 7500), fila('060', 4600), fila('017', 6350), fila('018', 6400)];
  assert.equal(headlineRow(filas, online).code, '200');
});

test('el techo se mide contra las otras sucursales, sin la tienda online', () => {
  // Con la online adentro, la mediana de dos filas es su promedio y el ×10 quedaría en ×1,8.
  assert.equal(headlineRow([fila('200', 38599.9), fila('017', 3859.99)], online).code, '017');
  assert.equal(headlineRow([fila('200', 6350), fila('017', null)], online).code, '200');
});

test('la tienda online sin stock igual define el precio si las demás tienen', () => {
  const filas = [fila('200', 6350, false), fila('060', 4600), fila('017', 6300)];
  assert.equal(headlineRow(filas, online).code, '200');
});

test('la mediana usa las sucursales con stock si hay alguna', () => {
  const filas = [fila('060', 4600, false), fila('061', 9000, false), fila('017', 6350), fila('018', 6400), fila('019', 6500)];
  assert.equal(headlineRow(filas, online).price, 6400);
});

test('ignora filas sin precio y devuelve null si no queda ninguna', () => {
  assert.equal(headlineRow([fila('200', null), fila('017', null)], online), null);
  assert.equal(headlineRow([fila('200', null), fila('017', 6350)], online).code, '017');
  assert.equal(headlineRow([]), null);
});

test('storeRowsWithinBand no cambió', () => {
  const dentro = storeRowsWithinBand([{ price: 53.76 }, { price: 3709.99 }, { price: 3859.99 }]);
  assert.equal(dentro.length, 2);
});
