/**
 * Data Routes
 * Endpoints de PULL consumidos por Laravel para obtener el output de los
 * scrapers de promociones y sucursales (sin escribir en la base de datos).
 *
 * Todos requieren authMiddleware (Bearer API_TOKEN), igual que scraperRoutes.js.
 * Se aplica cacheMiddleware con TTL corto (~6h) para evitar scrapear en cada
 * request; si Redis falla, cacheMiddleware degrada a scrape on-demand.
 */

import { Router } from 'express';
import { authMiddleware } from '../middlewares/authMiddleware.js';
import { cacheMiddleware } from '../middlewares/cacheMiddleware.js';
import { createSingleFlight, maxAgeMsFromEnv } from '../utils/singleFlight.js';

import { getMercadoPagoPromotions } from '../scrapers/promos/mercadopago.js';
import { getPatagoniaPromotions } from '../scrapers/promos/patagonia.js';
import { getJumboPromotions } from '../scrapers/promos/jumbo_promos.js';
import { getCotoPromotions } from '../scrapers/promos/coto.js';
import { getSantanderPromotions } from '../scrapers/promos/santander.js';
import { getGaliciaPromotions } from '../scrapers/promos/galicia.js';
import { getDiaPromotions } from '../scrapers/promos/dia.js';
import { getVeaPromotions } from '../scrapers/promos/vea.js';
import { getDiscoPromotions } from '../scrapers/promos/disco.js';
import { getJosimarPromotions } from '../scrapers/promos/josimar.js';
import { getCarrefourPromotions } from '../scrapers/promos/carrefour.js';
import { getMasonlinePromotions } from '../scrapers/promos/masonline.js';
import { getFarmacityPromotions } from '../scrapers/promos/farmacity.js';
import { getNaranjaXPromotions } from '../scrapers/promos/naranjax.js';
import { getCuentaDniPromotions } from '../scrapers/promos/cuentadni.js';
import { getMacroPromotions } from '../scrapers/promos/macro.js';
import { getJumboStores } from '../scrapers/stores/jumbo_stores.js';
import { getCotoStores } from '../scrapers/stores/coto_stores.js';
import { getDiaStores } from '../scrapers/stores/dia_stores.js';
import { getJosimarStores } from '../scrapers/stores/josimar_stores.js';
import { getDiscoStores } from '../scrapers/stores/disco_stores.js';
import { getFarmacityStores } from '../scrapers/stores/farmacity_stores.js';

const router = Router();

// TTL de cache para estos endpoints: 6 horas
const DATA_CACHE_TTL = 6 * 60 * 60;

// Whitelist de fuentes válidas -> función scraper correspondiente.
// Se exportan para el test que verifica que todo scraper de promos/sucursales
// registrado en populate-db.js también se pueda pedir por acá.
export const PROMOTION_SOURCES = {
  mercadopago: getMercadoPagoPromotions,
  patagonia: getPatagoniaPromotions,
  jumbo: getJumboPromotions,
  coto: getCotoPromotions,
  santander: getSantanderPromotions,
  dia: getDiaPromotions,
  vea: getVeaPromotions,
  disco: getDiscoPromotions,
  josimar: getJosimarPromotions,
  galicia: getGaliciaPromotions,
  carrefour: getCarrefourPromotions,
  masonline: getMasonlinePromotions,
  farmacity: getFarmacityPromotions,
  naranjax: getNaranjaXPromotions,
  cuentadni: getCuentaDniPromotions,
  macro: getMacroPromotions,
};

// Una sola corrida en curso por fuente. El cache guarda la respuesta recién cuando la
// corrida termina: mientras tanto cada request era un miss y arrancaba otro scrape
// completo. Laravel corta el request a su timeout y el job reintenta a los 60/120/300 s,
// así que una corrida más larga que el timeout terminaba con varios scrapes simultáneos
// contra la misma fuente (Galicia, issue #39). El request que llega mientras la corrida
// sigue se suma a ella y recibe el mismo resultado.
//
// Edad máxima (PULL_SINGLE_FLIGHT_MAX_AGE_SECONDS, default 900 s = 15 min): una corrida
// colgada no traba la fuente hasta reiniciar el proceso; pasado ese tiempo el pedido
// siguiente arranca otra. Tiene que quedar holgada por encima de la corrida legítima más
// larga (Galicia, ~6 min) y del ciclo de un intento de Laravel (clientTimeout de Galicia
// 480 s, job 570 s): si no, se vuelven a permitir corridas en paralelo en el caso normal.
export const SINGLE_FLIGHT_DEFAULT_MAX_AGE_SECONDS = 900;
const inFlight = createSingleFlight({
  maxAgeMs: maxAgeMsFromEnv(process.env.PULL_SINGLE_FLIGHT_MAX_AGE_SECONDS, SINGLE_FLIGHT_DEFAULT_MAX_AGE_SECONDS),
  onStale: (key, ageMs) =>
    console.warn(`⚠️ [single-flight] ${key}: la corrida en curso lleva ${Math.round(ageMs / 1000)} s; se arranca otra`),
});

/**
 * Corre el scraper de una fuente, o se suma a la corrida que ya está en curso.
 * @param {'promotions'|'stores'} kind
 */
export function runSource(kind, source, scraperFn) {
  return inFlight.run(`${kind}:${source}`, scraperFn);
}

export const STORE_SOURCES = {
  jumbo: getJumboStores,
  coto: getCotoStores,
  dia: getDiaStores,
  disco: getDiscoStores,
  josimar: getJosimarStores,
  farmacity: getFarmacityStores,
};

/**
 * GET /api/promotions/:source
 * Corre (o devuelve del cache) el scraper de promociones de la fuente indicada.
 */
router.get(
  '/promotions/:source',
  authMiddleware,
  cacheMiddleware(DATA_CACHE_TTL),
  async (req, res) => {
    const source = req.params.source.toLowerCase();
    const scraperFn = PROMOTION_SOURCES[source];

    if (!scraperFn) {
      return res.status(404).json({
        success: false,
        error: 'Not Found',
        message: `Promotion source "${source}" not found`,
        availableSources: Object.keys(PROMOTION_SOURCES),
      });
    }

    try {
      const result = await runSource('promotions', source, scraperFn);
      // Un scraper que falla devuelve { success: false }. Con 200 el middleware lo
      // cacheaba 6 h y Laravel lo leía como "0 promos": 502 no se cachea y hace fallar el pull.
      if (result?.success === false) {
        return res.status(502).json(result);
      }
      res.json(result);
    } catch (error) {
      console.error(`Error scraping promotions for "${source}":`, error);
      res.status(500).json({
        success: false,
        error: 'Internal Error',
        message: error.message,
      });
    }
  }
);

/**
 * GET /api/stores/:source
 * Corre (o devuelve del cache) el scraper de sucursales de la fuente indicada.
 */
router.get(
  '/stores/:source',
  authMiddleware,
  cacheMiddleware(DATA_CACHE_TTL),
  async (req, res) => {
    const source = req.params.source.toLowerCase();
    const scraperFn = STORE_SOURCES[source];

    if (!scraperFn) {
      return res.status(404).json({
        success: false,
        error: 'Not Found',
        message: `Store source "${source}" not found`,
        availableSources: Object.keys(STORE_SOURCES),
      });
    }

    try {
      const result = await runSource('stores', source, scraperFn);
      res.json(result);
    } catch (error) {
      console.error(`Error scraping stores for "${source}":`, error);
      res.status(500).json({
        success: false,
        error: 'Internal Error',
        message: error.message,
      });
    }
  }
);

export default router;
