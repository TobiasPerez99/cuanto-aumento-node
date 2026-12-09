/**
 * Una sola corrida en curso por fuente en los endpoints de PULL (routes/dataRoutes.js).
 *
 * El cache (cacheMiddleware) sólo guarda la respuesta cuando la corrida TERMINA: mientras
 * tanto, cada request nuevo era un miss y arrancaba otro scrape completo en paralelo.
 * Laravel corta el request a su timeout y el job reintenta a los 60/120/300 s, así que una
 * corrida de Galicia más larga que el timeout terminaba con 2 o 3 scrapes simultáneos
 * contra el BFF del banco (issue #39). Ahora el request que llega mientras la corrida
 * sigue se suma a ella.
 *
 * Correr: node --test scraper-tests/data-routes-single-flight.test.js
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createSingleFlight } from '../utils/singleFlight.js';
import { PROMOTION_SOURCES, STORE_SOURCES, runSource } from '../routes/dataRoutes.js';

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test('dos pedidos simultáneos de la misma clave corren la función una sola vez', async () => {
  const flight = createSingleFlight();
  const gate = deferred();
  let calls = 0;
  const fn = () => {
    calls += 1;
    return gate.promise;
  };

  const a = flight.run('promotions:galicia', fn);
  const b = flight.run('promotions:galicia', fn);
  assert.equal(flight.isRunning('promotions:galicia'), true);

  gate.resolve({ success: true, promotions: [1, 2] });
  const [ra, rb] = await Promise.all([a, b]);

  assert.equal(calls, 1);
  assert.deepEqual(ra, { success: true, promotions: [1, 2] });
  assert.strictEqual(ra, rb);
  assert.equal(flight.isRunning('promotions:galicia'), false);
});

test('terminada la corrida, el pedido siguiente arranca una nueva', async () => {
  const flight = createSingleFlight();
  let calls = 0;
  const fn = async () => {
    calls += 1;
    return calls;
  };

  assert.equal(await flight.run('k', fn), 1);
  assert.equal(await flight.run('k', fn), 2);
  assert.equal(calls, 2);
});

test('una falla llega a todos los que esperaban y no deja la clave trabada', async () => {
  const flight = createSingleFlight();
  const gate = deferred();
  let calls = 0;
  const fn = () => {
    calls += 1;
    return gate.promise;
  };

  const a = flight.run('k', fn);
  const b = flight.run('k', fn);
  gate.reject(new Error('BFF caído'));

  await assert.rejects(a, /BFF caído/);
  await assert.rejects(b, /BFF caído/);
  assert.equal(flight.isRunning('k'), false);

  assert.equal(await flight.run('k', async () => 'ok'), 'ok');
  assert.equal(calls, 1);
});

test('una función que tira en el acto tampoco deja la clave trabada', async () => {
  const flight = createSingleFlight();
  await assert.rejects(
    flight.run('k', () => {
      throw new Error('sincrónico');
    }),
    /sincrónico/
  );
  assert.equal(flight.isRunning('k'), false);
});

test('claves distintas corren en paralelo', async () => {
  const flight = createSingleFlight();
  const gate = deferred();
  let calls = 0;
  const fn = () => {
    calls += 1;
    return gate.promise;
  };

  const a = flight.run('promotions:galicia', fn);
  const b = flight.run('promotions:santander', fn);
  const c = flight.run('stores:galicia', fn);
  gate.resolve('x');
  await Promise.all([a, b, c]);

  assert.equal(calls, 3);
});

test('el route de promociones suma el reintento a la corrida en curso de la fuente', async () => {
  const gate = deferred();
  let calls = 0;
  PROMOTION_SOURCES.__test_lenta = () => {
    calls += 1;
    return gate.promise;
  };

  try {
    // El primer pedido (Laravel lo corta a su timeout) y el reintento del job.
    const primero = runSource('promotions', '__test_lenta', PROMOTION_SOURCES.__test_lenta);
    const reintento = runSource('promotions', '__test_lenta', PROMOTION_SOURCES.__test_lenta);
    gate.resolve({ success: true, promotions: [] });
    await Promise.all([primero, reintento]);

    assert.equal(calls, 1);
  } finally {
    delete PROMOTION_SOURCES.__test_lenta;
  }
});

test('promociones y sucursales de la misma fuente no comparten corrida', async () => {
  const gate = deferred();
  let calls = 0;
  const fn = () => {
    calls += 1;
    return gate.promise;
  };
  PROMOTION_SOURCES.__test_mixta = fn;
  STORE_SOURCES.__test_mixta = fn;

  try {
    const a = runSource('promotions', '__test_mixta', fn);
    const b = runSource('stores', '__test_mixta', fn);
    gate.resolve({ success: true });
    await Promise.all([a, b]);

    assert.equal(calls, 2);
  } finally {
    delete PROMOTION_SOURCES.__test_mixta;
    delete STORE_SOURCES.__test_mixta;
  }
});

test('por HTTP: el reintento que llega con la corrida en curso no arranca otro scrape', async () => {
  // Sin Redis: el test no debe tocar un cache real aunque el entorno lo tenga configurado.
  const savedEnv = { ...process.env };
  delete process.env.UPSTASH_REDIS_REST_URL;
  delete process.env.UPSTASH_REDIS_REST_TOKEN;
  process.env.API_TOKEN = 'token-de-test';

  const { default: express } = await import('express');
  const { default: router } = await import('../routes/dataRoutes.js');

  const gate = deferred();
  let calls = 0;
  PROMOTION_SOURCES.__test_http = () => {
    calls += 1;
    return gate.promise;
  };

  const app = express();
  app.use('/api', router);
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}/api/promotions/__test_http`;
  const pedir = () => fetch(base, { headers: { Authorization: 'Bearer token-de-test' } });

  try {
    const primero = pedir();
    // Esperar a que el primer request esté adentro del scraper antes de mandar el segundo.
    while (calls === 0) await new Promise((r) => setTimeout(r, 5));
    const reintento = pedir();
    await new Promise((r) => setTimeout(r, 50));
    gate.resolve({ success: true, promotions: [{ external_id: 'x' }] });

    const [ra, rb] = await Promise.all([primero, reintento]);
    assert.equal(ra.status, 200);
    assert.equal(rb.status, 200);
    assert.deepEqual(await rb.json(), { success: true, promotions: [{ external_id: 'x' }] });
    assert.equal(calls, 1);
  } finally {
    delete PROMOTION_SOURCES.__test_http;
    server.close();
    process.env = savedEnv;
  }
});
