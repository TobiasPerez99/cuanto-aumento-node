import axios from 'axios';

/**
 * 🏷️ Scraper de las promociones MODO de BANCO MACRO
 *
 * Fuente (relevada el 2026-12-14, docs/superpowers/research/2026-12-14-modo-desde-bancos.md
 * en el repo de Laravel): la página pública www.macro.com.ar/beneficios (robots: Allow) arma
 * su listado con el JSON público del hub de MODO para bancos, servido por Play Digital:
 *
 *   GET https://rewards-handler.playdigital.com.ar/slots
 *       ?slots=web-banco-hub-promos_corriendo&source=web_bank&banks={uuid de Macro}
 *       &origin=web_bank&slot_info=false&fcalcstatus=running&limit=5000&page=1
 *
 * Responde `{ data: { cards: [...] }, metadata: { pagination: { total_pages, total_results } } }`
 * con la MISMA card que devolvía modo.com.ar (la que leía ModoService en Laravel). ~2.660
 * promos vigentes en ese relevamiento. Desde el 2026-12-22, `/slots/` devuelve 404.
 *
 * ⚠️ **Se pide todo en una sola página** (`limit=5000`, ~6 MB, ~3,5 s). El orden entre páginas
 * no es estable: de a 150 por página, 18 páginas trajeron 2.323 promos distintas de 2.664
 * (las demás eran repetidas, y otras tantas no salieron nunca). Si el hub pasa de 5000 promos,
 * la segunda página volvería a mezclar el orden y la guarda de cobertura (`MIN_COVERAGE`) haría
 * fallar la corrida en vez de publicar una lista con huecos: en ese caso, subir `PAGE_SIZE`
 * (probar antes que el hub acepte el límite nuevo y lo devuelva en una sola página).
 *
 * ⚠️ **"Bancos adheridos" no es Macro.** Cerca del 5% de las cards (141 de 2.664 el 2026-12-14,
 * fila 6 de la card = `Bancos adheridos` o `MODO`) son promos de MODO que valen con cualquier
 * banco adherido. Esas viajan con `bank: null` y `alcance` lo dice; si viajaran con Banco Macro,
 * la IA las cargaría como promos sólo de Macro y un usuario de otro banco no las vería.
 *
 * ⚠️ El parámetro es `slots=` (plural). Con `slot=` el servidor ignora los filtros y devuelve
 * las ~13.000 promos de MODO de todos los bancos.
 *
 * ⚠️ El host está detrás de Cloudflare, igual que modo.com.ar, que bloquea la IP del VPS.
 * **Nada de esquivarlo**: ante un bloqueo o un desafío de Cloudflare la corrida falla con un
 * error que lo dice, sin reintentar. Se identifica con un User-Agent propio; hoy es un solo
 * pedido por corrida (si alguna vez hay más páginas, van de a una, con pausa entre páginas).
 *
 * NO lanza excepciones al caller: ante error devuelve `{ success:false, ... }`.
 */

const MACRO_BANK_ID = '6a089c91-a7d3-4199-a578-2132a3733f69';
export const SLOTS_URL = 'https://rewards-handler.playdigital.com.ar/slots';
const SOURCE = 'macro';
const PAGE_SIZE = 5000;
/** Tope de páginas por corrida (hoy entra todo en una). */
const MAX_PAGES = 10;
/** Fracción mínima de promos distintas sobre el total que informa el hub. */
export const MIN_COVERAGE = 0.98;

const USER_AGENT = 'AhorrappBot/1.0 (+https://ahorrapp.com.ar)';
const ARGENTINA_OFFSET_MS = 3 * 3600 * 1000;

/** Segmentos (fila 6 de la card) de promos que valen con cualquier banco adherido a MODO. */
const ALL_BANKS_SEGMENTS = new Set(['bancos adheridos', 'modo']);

/** ¿La promo vale con cualquier banco adherido a MODO y no sólo con Macro? */
export function isForAllModoBanks(segmento) {
  return ALL_BANKS_SEGMENTS.has(String(segmento ?? '').trim().toLowerCase());
}

export const BASE_PARAMS = {
  slots: 'web-banco-hub-promos_corriendo',
  source: 'web_bank',
  banks: MACRO_BANK_ID,
  origin: 'web_bank',
  slot_info: 'false',
  fcalcstatus: 'running',
  limit: PAGE_SIZE,
};

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const defaultHttpGet = (url, params) =>
  axios.get(url, {
    params,
    headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
    timeout: 60000,
    validateStatus: () => true,
  });

/** Texto limpio o null. */
function text(value) {
  if (value === null || value === undefined) return null;
  const s = String(value).replace(/\s+/g, ' ').trim();
  return s === '' ? null : s;
}

/** Fecha argentina (UTC-3, sin horario de verano) de un instante ISO, o null. */
export function argentineDate(iso) {
  const ms = Date.parse(iso ?? '');
  if (Number.isNaN(ms)) return null;
  return new Date(ms - ARGENTINA_OFFSET_MS).toISOString().slice(0, 10);
}

/**
 * ¿Cloudflare cortó el pedido? Un bloqueo (403 con la página "Attention Required") o un
 * desafío de JavaScript no se arreglan reintentando ni con cabeceras: se informan y listo.
 */
export function cloudflareBlock(response) {
  const headers = response?.headers ?? {};
  const server = String(headers.server ?? headers.Server ?? '').toLowerCase();
  const body = typeof response?.data === 'string' ? response.data : '';
  const ray = headers['cf-ray'] ?? '';
  const isCloudflare = server.includes('cloudflare') || ray !== '';
  if (headers['cf-mitigated'] === 'challenge' || (isCloudflare && body.includes('Just a moment'))) {
    return `desafío de Cloudflare (pide un navegador), cf-ray ${ray}`;
  }
  if (response?.status === 406 && (response.data?.message === 'CF-1013' || body.includes('CF-1013'))) {
    return `bloqueo de Cloudflare (HTTP 406 CF-1013), cf-ray ${ray}`;
  }
  if (isCloudflare && response.status === 403) {
    return `bloqueo de Cloudflare (HTTP 403), cf-ray ${ray}`;
  }
  return null;
}

/**
 * Convierte una card del hub al contrato de `App\Services\PromotionsProviders\MacroService`.
 * Función pura. Deja afuera lo visual (colores, posiciones, banners) para que la IA lea
 * menos y la huella de contenido no cambie por una imagen.
 */
export function normalizeMacroCard(card) {
  const rows = Array.isArray(card?.content?.row) ? card.content.row.map((r) => text(r?.text)) : [];
  const tope = Number(rows[4]);
  const onlineTag = (card?.content?.tag_extras ?? []).find((t) => t?.type === 'online_store');
  const allBanks = isForAllModoBanks(rows[5]);

  return {
    external_id: `macro-${card.id}`,
    source: SOURCE,
    // Con qué se paga: MODO. El banco sólo cuando la promo es de Macro: las de "Bancos
    // adheridos" valen con cualquier banco que opere con MODO (bank null).
    bank: allBanks ? null : 'Banco Macro',
    alcance: allBanks ? 'Todos los bancos adheridos a MODO' : 'Sólo clientes de Banco Macro',
    wallet: 'MODO',
    payment_method: 'MODO',
    title: text(card.title),
    comercio: rows[0] ?? null,
    beneficio: rows[1] ?? null,
    detalle: [rows[2], rows[3]].filter(Boolean).join(' · ') || null,
    tope_reintegro: Number.isFinite(tope) && tope > 0 ? tope : null,
    segmento: rows[5] ?? null,
    where: text(card.where),
    short_description: text(card.short_description),
    promotion_type: text(card.promotion_type),
    trigger_type: text(card.trigger_type),
    payment_flow: text(card.payment_flow),
    online_store: onlineTag?.value === true,
    days_of_week: text(card.days_of_week),
    daily_start_time: text(card.daily_start_time),
    daily_stop_time: text(card.daily_stop_time),
    start_date: argentineDate(card.start_date),
    end_date: argentineDate(card.stop_date),
    search_tags: text(card.search_tags),
    debit_list: Array.isArray(card.debit_list) ? card.debit_list : [],
    credit_list: Array.isArray(card.credit_list) ? card.credit_list : [],
    categories: (card?.categories_whitelist?.categories ?? []).map((c) => c?.map_category).filter((c) => c != null),
    promo_id: text(card.promo_id ?? card?.extra_params?.promo_id),
    slug: text(card.slug),
    image_url: text(card?.content?.image?.primary_image),
    url_promo: card.slug ? `https://www.modo.com.ar/promos/${card.slug}` : 'https://www.macro.com.ar/beneficios',
  };
}

/** Lee una página. Lanza ante bloqueo, status no 2xx o un cuerpo que no es el JSON esperado. */
export function parsePage(response, page) {
  const blocked = cloudflareBlock(response);
  if (blocked) {
    const error = new Error(`página ${page}: ${blocked}`);
    error.blocked = true;
    throw error;
  }
  if (response.status < 200 || response.status >= 300) {
    const error = new Error(`página ${page}: HTTP ${response.status}`);
    error.status = response.status;
    throw error;
  }
  const data = typeof response.data === 'string' ? safeJson(response.data) : response.data;
  if (!data || !Array.isArray(data?.data?.cards)) {
    throw new Error(`página ${page}: la respuesta no trae data.cards (¿cambió el formato?)`);
  }
  return {
    cards: data.data.cards,
    totalPages: Number(data?.metadata?.pagination?.total_pages ?? 1) || 1,
    totalResults: Number(data?.metadata?.pagination?.total_results ?? 0) || 0,
  };
}

function safeJson(s) {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}

/**
 * 🎯 FUNCIÓN PRINCIPAL - Promociones MODO de Banco Macro
 *
 * Una página que falla se reintenta una vez, salvo 403, 404 o bloqueo de Cloudflare.
 * Si una página sigue fallando, la corrida entera falla: una lista con páginas de menos
 * se vería como promos que terminaron.
 */
export async function getMacroPromotions({
  httpGet = defaultHttpGet,
  sleep = defaultSleep,
  delayMs = 1000,
  retryDelayMs = 3000,
} = {}) {
  console.log('🏷️ Iniciando scraper de promociones MODO de Banco Macro...');

  try {
    const promotions = [];
    const seen = new Set();
    let totalPages = 1;
    let totalResults = 0;

    for (let page = 1; page <= totalPages; page++) {
      if (page > MAX_PAGES) {
        throw new Error(`más de ${MAX_PAGES} páginas (${totalResults} promos): revisar el filtro antes de seguir`);
      }

      let parsed = null;
      for (let attempt = 1; parsed === null; attempt++) {
        try {
          parsed = parsePage(await httpGet(SLOTS_URL, { ...BASE_PARAMS, page }), page);
        } catch (error) {
          if (error.blocked || error.status === 403 || error.status === 404 || attempt >= 2) throw error;
          console.warn(`⚠️ ${error.message}; reintento`);
          await sleep(retryDelayMs);
        }
      }

      totalPages = parsed.totalPages;
      totalResults = parsed.totalResults;
      for (const card of parsed.cards) {
        if (!card?.id || seen.has(card.id)) continue;
        seen.add(card.id);
        promotions.push(normalizeMacroCard(card));
      }

      if (page < totalPages) await sleep(delayMs);
    }

    if (totalResults > 0 && promotions.length < totalResults * MIN_COVERAGE) {
      throw new Error(
        `llegaron ${promotions.length} promos distintas de ${totalResults} (paginación inestable): no se publica una lista con huecos`
      );
    }

    console.log(`🎉 Macro (MODO): ${promotions.length} promos (el hub informa ${totalResults})`);

    return {
      success: true,
      source: SOURCE,
      total: promotions.length,
      total_reported: totalResults,
      promotions,
      timestamp: new Date().toISOString(),
    };
  } catch (error) {
    console.error('❌ Error en scraper de Macro (MODO):', error.message);
    return {
      success: false,
      source: SOURCE,
      total: 0,
      promotions: [],
      error: error.message,
      timestamp: new Date().toISOString(),
    };
  }
}
