// scrapper-script/scraper-tests/macro-promos.test.js
//
// Tests del scraper de promos MODO de Banco Macro. Sin red: usan el fixture
// macro-modo-slots.json (snapshot real del hub de MODO del banco, 2026-12-14).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import {
  argentineDate,
  cloudflareBlock,
  normalizeMacroCard,
  isForAllModoBanks,
  getMacroPromotions,
  parsePage,
} from '../scrapers/promos/macro.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const fixture = JSON.parse(readFileSync(join(__dirname, 'fixtures/macro-modo-slots.json'), 'utf8'));
const allCards = fixture.pages.flatMap((p) => p.data.cards);
const NO_WAIT = { sleep: async () => {}, delayMs: 0, retryDelayMs: 0 };

/** `httpGet` falso que sirve las páginas del fixture; `overrides[page]` = lista de respuestas por intento. */
function fakeGet({ overrides = {}, calls = [] } = {}) {
  const attempts = {};
  return async (url, params) => {
    calls.push({ url, params });
    const page = params.page;
    attempts[page] = (attempts[page] ?? 0) + 1;
    const list = overrides[page];
    if (list && attempts[page] <= list.length) return list[attempts[page] - 1];
    const data = fixture.pages[page - 1];
    return { status: 200, headers: { server: 'cloudflare', 'cf-ray': 'x' }, data };
  };
}

test('argentineDate: el fin 02:59:59Z es el día anterior en Argentina', () => {
  assert.equal(argentineDate('2026-11-01T03:00:00.000Z'), '2026-11-01');
  assert.equal(argentineDate('2027-03-01T02:59:59.999Z'), '2027-02-28');
  assert.equal(argentineDate('no es fecha'), null);
  assert.equal(argentineDate(null), null);
});

test('normalizeMacroCard: COTO de bancos adheridos', () => {
  const coto = allCards.find((c) => c.title === '25% en COTO');
  const p = normalizeMacroCard(coto);
  assert.equal(p.external_id, `macro-${coto.id}`);
  // "Bancos adheridos": vale con cualquier banco de MODO, no sólo con Macro.
  assert.equal(p.bank, null);
  assert.equal(p.alcance, 'Todos los bancos adheridos a MODO');
  assert.equal(p.wallet, 'MODO');
  assert.equal(p.comercio, 'COTO');
  assert.equal(p.beneficio, '25% de reintegro');
  assert.equal(p.tope_reintegro, null); // "0" = sin tope informado
  assert.equal(p.segmento, 'Bancos adheridos');
  assert.equal(p.days_of_week, 'M');
  assert.equal(p.start_date, '2026-11-01');
  assert.equal(p.end_date, '2027-02-28');
  assert.deepEqual(p.categories, [1]);
  assert.equal(p.url_promo, 'https://www.modo.com.ar/promos/coto-noviembre26');
  // Lo visual no viaja: no altera la huella ni gasta tokens.
  assert.equal(p.content, undefined);
  assert.equal(JSON.stringify(p).includes('forecolor'), false);
});

test('normalizeMacroCard: una promo del segmento Macro sí lleva Banco Macro', () => {
  const card = allCards.find((c) => c.title.startsWith('10% en Get the'));
  const p = normalizeMacroCard(card);
  assert.equal(p.segmento, 'Macro');
  assert.equal(p.bank, 'Banco Macro');
  assert.equal(p.alcance, 'Sólo clientes de Banco Macro');
  assert.equal(p.wallet, 'MODO');
});

test('isForAllModoBanks: sólo "Bancos adheridos" y "MODO", sin importar mayúsculas ni espacios', () => {
  assert.equal(isForAllModoBanks('Bancos adheridos'), true);
  assert.equal(isForAllModoBanks(' bancos ADHERIDOS '), true);
  assert.equal(isForAllModoBanks('MODO'), true);
  for (const s of ['Macro', 'Macro Selecta', 'Banco Macro ', 'Macro Platinum', null, undefined, '']) {
    assert.equal(isForAllModoBanks(s), false, String(s));
  }
});

test('getMacroPromotions: pagina con slots= (plural) y el uuid de Macro, y emite todas las cards', async () => {
  const calls = [];
  const result = await getMacroPromotions({ ...NO_WAIT, httpGet: fakeGet({ calls }) });
  assert.equal(result.success, true);
  assert.equal(result.total, 6);
  assert.equal(result.total_reported, 6);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, 'https://rewards-handler.playdigital.com.ar/slots');
  assert.equal(calls[0].params.slots, 'web-banco-hub-promos_corriendo');
  assert.equal(calls[0].params.slot, undefined);
  assert.equal(calls[0].params.banks, '6a089c91-a7d3-4199-a578-2132a3733f69');
  assert.equal(calls[0].params.fcalcstatus, 'running');
  assert.deepEqual(calls.map((c) => c.params.page), [1, 2]);
  assert.equal(new Set(result.promotions.map((p) => p.external_id)).size, 6);
});

test('un bloqueo de Cloudflare corta la corrida sin reintentar', async () => {
  const blocked = { status: 403, headers: { server: 'cloudflare', 'cf-ray': 'abc' }, data: '<html>Attention Required</html>' };
  const calls = [];
  const result = await getMacroPromotions({ ...NO_WAIT, httpGet: fakeGet({ overrides: { 1: [blocked] }, calls }) });
  assert.equal(result.success, false);
  assert.match(result.error, /bloqueo de Cloudflare/);
  assert.equal(calls.length, 1);
});

test('un desafío de Cloudflare también corta sin reintentar', () => {
  const r = { status: 403, headers: { server: 'cloudflare', 'cf-ray': 'r', 'cf-mitigated': 'challenge' }, data: 'Just a moment...' };
  assert.match(cloudflareBlock(r), /desafío/);
  assert.equal(cloudflareBlock({ status: 200, headers: { server: 'cloudflare', 'cf-ray': 'r' }, data: {} }), null);
});

test('parsePage lee el JSON del listado y conserva los totales del hub', () => {
  const page = fixture.pages[0];
  assert.deepEqual(parsePage({ status: 200, data: JSON.stringify(page) }, 1), {
    cards: page.data.cards,
    totalPages: 2,
    totalResults: 6,
  });
});

test('un 404 de la primera página falla sin reintentar ni seguir paginando', async () => {
  const calls = [];
  const missing = { status: 404, data: { statusCode: 404, message: 'Cannot GET /slots/' } };
  const result = await getMacroPromotions({ ...NO_WAIT, httpGet: fakeGet({ overrides: { 1: [missing] }, calls }) });
  assert.equal(result.success, false);
  assert.equal(result.error, 'página 1: HTTP 404');
  assert.deepEqual(result.promotions, []);
  assert.equal(calls.length, 1);
});

test('un 403 sin Cloudflare y un 406 CF-1013 detienen la corrida', async () => {
  for (const response of [
    { status: 403, data: { message: 'Forbidden' } },
    { status: 406, data: { message: 'CF-1013' } },
  ]) {
    const calls = [];
    const result = await getMacroPromotions({ ...NO_WAIT, httpGet: fakeGet({ overrides: { 1: [response] }, calls }) });
    assert.equal(result.success, false);
    assert.match(result.error, response.status === 403 ? /HTTP 403/ : /CF-1013/);
    assert.deepEqual(result.promotions, []);
    assert.equal(calls.length, 1);
  }
});

test('un 500 pasajero se reintenta una vez; si sigue, la corrida falla (nunca lista parcial)', async () => {
  const err = { status: 500, headers: {}, data: 'boom' };
  const ok = await getMacroPromotions({ ...NO_WAIT, httpGet: fakeGet({ overrides: { 2: [err] } }) });
  assert.equal(ok.success, true);
  assert.equal(ok.total, 6);

  const bad = await getMacroPromotions({ ...NO_WAIT, httpGet: fakeGet({ overrides: { 2: [err, err] } }) });
  assert.equal(bad.success, false);
  assert.deepEqual(bad.promotions, []);
  assert.match(bad.error, /página 2: HTTP 500/);
});

test('si llegan menos promos distintas que las que informa el hub, la corrida falla', async () => {
  const page1 = structuredClone(fixture.pages[0]);
  page1.metadata.pagination.total_pages = 1;
  page1.metadata.pagination.total_results = 10;
  const r = await getMacroPromotions({
    ...NO_WAIT,
    httpGet: async () => ({ status: 200, headers: {}, data: page1 }),
  });
  assert.equal(r.success, false);
  assert.match(r.error, /llegaron 3 promos distintas de 10/);
});

test('pide todo de una (limit alto): el orden entre páginas del hub no es estable', async () => {
  const calls = [];
  await getMacroPromotions({ ...NO_WAIT, httpGet: fakeGet({ calls }) });
  assert.ok(calls[0].params.limit >= 5000);
});

test('una respuesta sin data.cards es un error, no "0 promos"', async () => {
  const weird = { status: 200, headers: {}, data: { foo: 1 } };
  const r = await getMacroPromotions({ ...NO_WAIT, httpGet: fakeGet({ overrides: { 1: [weird, weird] } }) });
  assert.equal(r.success, false);
  assert.match(r.error, /data\.cards/);
});
