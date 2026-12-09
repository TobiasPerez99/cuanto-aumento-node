/**
 * Guarda de plausibilidad entre sucursales del mismo comercio.
 *
 * Sin tienda online configurada, el headline de un comercio multi-tienda es el MIN entre
 * sus sucursales, así que UNA fila con basura define el precio que se publica. Caso real de Coto: 31 de 33 sucursales decían
 * $3.859,99 para la misma pasta dental y el headline salía $53,76.
 *
 * Acá hay consenso interno del que agarrarse —la mediana entre sucursales—, así que se
 * descartan las filas que caen muy por debajo de ella antes de tomar el mínimo. Con tienda
 * online, la banda decide si su fila puede ser el precio publicado (ver `headlineRow`).
 *
 * ⚠️ Este archivo es el espejo de `App\Services\Prices\PricePlausibility` del lado Laravel,
 * que reconcilia lo mismo en `merchant-store-prices:rollup`. Si se cambia el umbral acá,
 * cambiarlo allá: si no, cada corrida del scraper y cada rollup se pisarían con criterios
 * distintos y el precio publicado dependería de quién escribió último.
 */

/**
 * Fracción de la mediana entre sucursales por debajo de la cual una fila se descarta.
 *
 * Con 0.40 una sucursal puede estar hasta 60% por debajo de la mediana de su propia cadena
 * sin que se la descarte —eso cubre una promo local o una liquidación de una tienda— pero
 * un precio ×70 más barato queda afuera.
 */
export const BANDA_SUCURSAL = 0.4;

/**
 * Techo para la fila de la tienda online, como múltiplo de la mediana de las demás sucursales
 * (ahorrapp#70). Es el simétrico del piso (1 / 0,4 = 2,5×) y se deriva de él para que no se
 * puedan desalinear. Con el mínimo, una fila alta con basura nunca llegaba al precio publicado;
 * con la tienda online como fuente, un error de unidad (×10) sí.
 */
export const TECHO_ONLINE = 1 / BANDA_SUCURSAL;

/**
 * Cuántas OTRAS sucursales con precio hacen falta para juzgar la fila de la tienda online.
 *
 * Con una o dos, la mediana de las otras es una fila suelta (o el promedio de dos) y no hay
 * mayoría que diga cuál de las dos puntas es la basura: con 200 a $6.350 y 017 a $53,76 la banda
 * descartaba la tienda online y publicaba los $53,76. Con menos de este mínimo se publica la
 * tienda online sin juzgarla (decisión de producto). Queda sin cubrir un precio online absurdo
 * con menos de tres sucursales más.
 */
export const MIN_OTRAS_SUCURSALES = 3;

export function median(values) {
  const numbers = values.map(Number).filter((n) => Number.isFinite(n)).sort((a, b) => a - b);

  if (numbers.length === 0) {
    return 0;
  }

  const middle = Math.floor(numbers.length / 2);

  return numbers.length % 2 === 0
    ? (numbers[middle - 1] + numbers[middle]) / 2
    : numbers[middle];
}

/**
 * Filas de sucursal que pueden definir el headline.
 *
 * Si al filtrar no quedara ninguna —no debería, la mediana siempre está dentro de su propia
 * banda— se devuelven todas: quedarse sin precio es peor que quedarse con uno dudoso.
 */
export function storeRowsWithinBand(rows) {
  if (!Array.isArray(rows) || rows.length < 2) {
    return rows;
  }

  const floor = median(rows.map((r) => r.price)) * BANDA_SUCURSAL;
  const within = rows.filter((r) => Number(r.price) >= floor);

  return within.length > 0 ? within : rows;
}

const tienePrecio = (r) => r != null && r.price != null && Number.isFinite(Number(r.price)) && Number(r.price) > 0;

/**
 * La fila que define el precio publicado de un comercio con precios por sucursal (issue #38).
 *
 * - Sin tienda online configurada (`isOnlineRow` null): el mínimo dentro de la banda, como
 *   siempre.
 * - Con tienda online: su fila, si tiene precio y está dentro de la banda (piso `BANDA_SUCURSAL`,
 *   techo `TECHO_ONLINE`) respecto de la mediana de las OTRAS sucursales: con la online adentro,
 *   en una cadena de dos filas la mediana es su promedio y un ×10 quedaría en ×1,8. Con menos de
 *   `MIN_OTRAS_SUCURSALES` otras sucursales (las con stock, si hay alguna) no hay mayoría contra
 *   la que juzgarla y define el precio. El mínimo publicaba una sola sucursal con la lista congelada (Flores de Coto,
 *   ~20% por debajo de las otras 31 en más de la mitad del catálogo); la tienda online es el
 *   precio comparable con las demás cadenas, que también se leen de su tienda online.
 * - Con tienda online pero sin su fila (o fuera de banda): la mediana entre las demás
 *   sucursales dentro de la banda. Con
 *   cantidad par, la inferior: un promedio fabricaría un precio que ninguna sucursal cobra y
 *   rompería el par price/listPrice de la fila.
 *
 * La mediana y el mínimo usan las sucursales con stock si hay alguna; la tienda online define
 * el precio aunque esté sin stock (el precio sigue siendo el suyo).
 *
 * ⚠️ Espejo de `App\Services\Prices\PricePlausibility::headlineRow()`. Un test de Laravel
 * corre esta función con los mismos casos: si se separan, el scraper y el rollup se pisan.
 *
 * @param {Array<{price:number|null,isAvailable?:boolean}>} rows
 * @param {((row:object)=>boolean)|null} isOnlineRow
 * @returns {object|null}
 */
export function headlineRow(rows, isOnlineRow = null) {
  const priced = (Array.isArray(rows) ? rows : []).filter(tienePrecio);
  if (priced.length === 0) {
    return null;
  }

  const available = priced.filter((r) => r.isAvailable);
  const source = available.length > 0 ? available : priced;

  if (typeof isOnlineRow !== 'function') {
    const candidates = storeRowsWithinBand(source);
    return candidates.reduce((min, r) => (Number(r.price) < Number(min.price) ? r : min), candidates[0]);
  }

  const online = priced.find((r) => isOnlineRow(r));
  const others = source.filter((r) => r !== online);
  if (online) {
    if (others.length < MIN_OTRAS_SUCURSALES) {
      return online;
    }

    const med = median(others.map((r) => r.price));
    const price = Number(online.price);
    if (price >= med * BANDA_SUCURSAL && price <= med * TECHO_ONLINE) {
      return online;
    }
  }

  // La mediana de respaldo también se toma dentro de la banda (BUG-073), y sin la fila online
  // que se acaba de descartar: con pocas sucursales la arrastraría.
  const sorted = [...storeRowsWithinBand(others)].sort((a, b) => Number(a.price) - Number(b.price));
  return sorted[Math.floor((sorted.length - 1) / 2)];
}
