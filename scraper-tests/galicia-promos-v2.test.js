// scrapper-script/scraper-tests/galicia-promos-v2.test.js
//
// El BFF de Galicia cambió hacia el 31/10/2026 (issue #39 del repo Laravel):
//   - toda respuesta trae `errors: []` (vacío) y el scraper lo leía como un error;
//   - el detalle se mudó a /personalizacion/v1/promociones/idPromocion/{id} (el viejo
//     /catalogo/v1/... responde 403 del WAF) y su forma es otra: `financiero`,
//     `vigencia`, `leyendas`, `tarjetas`, `condiciones`.
// Fixture: galicia-promos-v2.json, snapshot real del 2026-12-08 (Fiter Masivo/Eminent
// y El Cascanueces, sólo cuotas). Sin red.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import {
  adaptDetail,
  detailUrl,
  groupDetails,
  normalizeGaliciaGroup,
  parseBffResponse,
  getGaliciaPromotions,
} from '../scrapers/promos/galicia.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const fixture = JSON.parse(readFileSync(join(__dirname, 'fixtures/galicia-promos-v2.json'), 'utf8'));
const listById = new Map(fixture.list.data.list.map((i) => [i.id, i]));
const adapted = Object.values(fixture.details).map(adaptDetail);

const json = (data) => ({ status: 200, body: JSON.stringify({ data, errors: [] }), contentType: 'application/json' });

test('errors vacío no es un error', () => {
  assert.deepEqual(parseBffResponse(json({ ok: 1 }), 'u'), { ok: 1 });
});

test('errors con contenido sí es un error', () => {
  const r = { status: 200, body: JSON.stringify({ data: null, errors: [{ code: 'X' }] }), contentType: 'application/json' };
  assert.throws(() => parseBffResponse(r, 'u'), /Galicia devolvió errores/);
});

test('el detalle se pide a la ruta nueva', () => {
  assert.equal(
    detailUrl(170215),
    'https://loyalty.bff.bancogalicia.com.ar/api/portal/personalizacion/v1/promociones/idPromocion/170215',
  );
});

test('adaptDetail lleva el detalle nuevo a los campos de siempre', () => {
  const d = adaptDetail(fixture.details['170215']);
  assert.equal(d.porcentajeAhorro, 10);
  assert.equal(d.cuotaSinInteresDesde, 2);
  assert.equal(d.cuotaSinInteresHasta, 12);
  assert.equal(d.fechaDesde, '01/07/2026');
  assert.equal(d.fechaHasta, '31/12/2026');
  assert.equal(d.diasAplicacion, 'Lu;Ma;Mi;Ju;Vi;Sa;Do');
  assert.equal(d.flagQR, true);
  assert.equal(d.tiendaFisica, true);
  assert.equal(d.tiendaOnline, false);
  assert.ok(d.legales.startsWith('CARTERA DE CONSUMO'));
  assert.deepEqual(
    d.mediosDePago.map((m) => m.tipoTarjeta),
    ['Debito', 'Credito', 'Credito', 'Credito'],
  );
});

test('un detalle con la forma vieja pasa sin cambios', () => {
  const viejo = { id: 1, porcentajeAhorro: 20, fechaDesde: '01/01/2026', mediosDePago: [] };
  assert.equal(adaptDetail(viejo), viejo);
});

test('Masivo y Eminent de Fiter siguen siendo UNA promo con dos niveles aunque el Eminent sume tarjetas', () => {
  const g = groupDetails(adapted).filter((x) => x.members.some((m) => m.marca?.id === 3475));
  assert.equal(g.length, 1);
  const p = normalizeGaliciaGroup(g[0], listById);
  assert.deepEqual(p.segments.map((s) => [s.segment, s.discount_percent]), [['Masivo', 10], ['Eminent', 15]]);
  assert.equal(p.start_date, '2026-07-01');
  assert.equal(p.end_date, '2026-12-31');
  assert.equal(p.payment.qr, true);
  assert.equal(p.channels.physical, true);
});

test('una promo sólo de cuotas: sin porcentaje, con cuotas', () => {
  const g = groupDetails(adapted).find((x) => x.members[0].id === 150672);
  const p = normalizeGaliciaGroup(g, listById);
  assert.equal(p.segments[0].discount_percent, null);
  assert.equal(p.segments[0].installments_to, 6);
  assert.equal(p.days, 'Lu;Ma;Mi;Ju;Vi;Sa;Do');
});

test('corrida completa contra el BFF nuevo', async () => {
  const get = async (url) => {
    if (url.includes('/promociones/catalogo')) return json(fixture.list.data);
    assert.ok(url.includes('/personalizacion/v1/promociones/idPromocion/'), `ruta vieja: ${url}`);
    return json(fixture.details[url.split('/').pop()]);
  };
  const r = await getGaliciaPromotions({ get, concurrency: 2, retryDelaysMs: [0, 0], finalPassDelayMs: 0 });
  assert.equal(r.success, true, r.error);
  assert.equal(r.listed, 3);
  assert.equal(r.total, 2); // Fiter (2 niveles) y El Cascanueces
  assert.equal(r.failed_details, 0);
});
