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

import { createSingleFlight, maxAgeMsFromEnv } from '../utils/singleFlight.js';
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

// --- Edad máxima: una corrida colgada no traba la fuente para siempre ---

function relojFalso(inicio = 1_000_000) {
  let t = inicio;
  return { now: () => t, avanzar: (ms) => { t += ms; } };
}

test('dentro de la edad máxima, el pedido se suma a la corrida en curso', async () => {
  const reloj = relojFalso();
  const flight = createSingleFlight({ maxAgeMs: 900_000, now: reloj.now });
  const gate = deferred();
  let calls = 0;
  const fn = () => { calls += 1; return gate.promise; };

  const a = flight.run('promotions:galicia', fn);
  reloj.avanzar(899_999);
  const b = flight.run('promotions:galicia', fn);
  assert.equal(flight.isRunning('promotions:galicia'), true);

  gate.resolve('ok');
  assert.equal(await a, 'ok');
  assert.equal(await b, 'ok');
  assert.equal(calls, 1);
});

test('pasada la edad máxima, el pedido siguiente arranca una corrida nueva', async () => {
  const reloj = relojFalso();
  const avisos = [];
  const flight = createSingleFlight({
    maxAgeMs: 900_000,
    now: reloj.now,
    onStale: (key, edad) => avisos.push([key, edad]),
  });
  const colgada = deferred();
  const nueva = deferred();
  let calls = 0;

  const vieja = flight.run('k', () => { calls += 1; return colgada.promise; });
  reloj.avanzar(900_000);
  assert.equal(flight.isRunning('k'), false, 'vencida no cuenta como en curso');

  const segunda = flight.run('k', () => { calls += 1; return nueva.promise; });
  await new Promise((r) => setImmediate(r)); // el arranque va diferido a un microtask
  assert.equal(calls, 2);
  assert.notStrictEqual(segunda, vieja);
  assert.deepEqual(avisos, [['k', 900_000]]);

  // Un tercer pedido se suma a la nueva, no a la colgada.
  reloj.avanzar(1_000);
  const tercera = flight.run('k', () => { calls += 1; return 'no debería correr'; });
  assert.strictEqual(tercera, segunda);
  await new Promise((r) => setImmediate(r));
  assert.equal(calls, 2);

  nueva.resolve('nueva');
  assert.equal(await tercera, 'nueva');
  colgada.resolve('vieja');
  assert.equal(await vieja, 'vieja');
});

test('la corrida vieja que termina tarde no libera la clave de la nueva', async () => {
  const reloj = relojFalso();
  const flight = createSingleFlight({ maxAgeMs: 900_000, now: reloj.now });
  const colgada = deferred();
  const nueva = deferred();
  let calls = 0;

  const vieja = flight.run('k', () => { calls += 1; return colgada.promise; });
  reloj.avanzar(901_000);
  const segunda = flight.run('k', () => { calls += 1; return nueva.promise; });

  // La vieja termina (mal) mientras la nueva sigue.
  colgada.reject(new Error('timeout de la vieja'));
  await assert.rejects(vieja, /timeout de la vieja/);

  assert.equal(flight.isRunning('k'), true, 'la nueva sigue registrada');
  const sumado = flight.run('k', () => { calls += 1; return 'no'; });
  assert.strictEqual(sumado, segunda);
  assert.equal(calls, 2);

  nueva.resolve('nueva');
  assert.equal(await segunda, 'nueva');
  assert.equal(flight.isRunning('k'), false, 'la nueva sí libera su clave al terminar');
});

test('sin edad máxima la entrada no vence (compatibilidad)', async () => {
  const reloj = relojFalso();
  const flight = createSingleFlight({ now: reloj.now });
  const gate = deferred();
  let calls = 0;
  const fn = () => { calls += 1; return gate.promise; };

  const a = flight.run('k', fn);
  reloj.avanzar(10 * 24 * 3600 * 1000);
  const b = flight.run('k', fn);
  assert.strictEqual(a, b);
  gate.resolve('x');
  await a;
  assert.equal(calls, 1);
});

test('la edad máxima se lee de la variable de entorno, con default ante valores inválidos', () => {
  assert.equal(maxAgeMsFromEnv(undefined, 900), 900_000);
  assert.equal(maxAgeMsFromEnv('', 900), 900_000);
  assert.equal(maxAgeMsFromEnv('  ', 900), 900_000);
  assert.equal(maxAgeMsFromEnv('abc', 900), 900_000);
  assert.equal(maxAgeMsFromEnv('0', 900), 900_000);
  assert.equal(maxAgeMsFromEnv('-5', 900), 900_000);
  assert.equal(maxAgeMsFromEnv('1200', 900), 1_200_000);
});

test('el default queda por encima de la corrida de Galicia y del ciclo de un intento de Laravel', async () => {
  const { SINGLE_FLIGHT_DEFAULT_MAX_AGE_SECONDS } = await import('../routes/dataRoutes.js');
  const GALICIA_CORRIDA_S = 6 * 60; // medida, ~6 min
  const LARAVEL_CLIENT_TIMEOUT_S = 480; // GaliciaService::clientTimeout()
  const LARAVEL_JOB_TIMEOUT_S = 570; // PullProviderPromotions::$timeout
  assert.ok(SINGLE_FLIGHT_DEFAULT_MAX_AGE_SECONDS >= 2 * GALICIA_CORRIDA_S);
  assert.ok(SINGLE_FLIGHT_DEFAULT_MAX_AGE_SECONDS > LARAVEL_CLIENT_TIMEOUT_S);
  assert.ok(SINGLE_FLIGHT_DEFAULT_MAX_AGE_SECONDS > LARAVEL_JOB_TIMEOUT_S);
});
