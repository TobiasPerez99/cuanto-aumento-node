/**
 * Precio de lista (tachado) de una oferta VTEX (ahorrapp#41).
 *
 * En las cuentas propias, un descuento cargado como precio de tabla deja
 * `PriceWithoutDiscount` igual a `Price` y la lista real sólo está en `ListPrice`
 * (Masonline, Dia). En Cencosud `ListPrice` viene multiplicado (×82 a ×100) y no se usa.
 *
 * `MAX_LIST_PRICE_RATIO`: muestra del 31/12/2026, 300 productos por cadena. Fuera de
 * Cencosud, `ListPrice / Price` llegó a 2,1 (un solo caso de 1.500 más arriba: 5,0);
 * 3 admite hasta 67% de descuento y queda lejos del multiplicador de Cencosud.
 *
 * Con dos listas creíbles vale la mayor (ahorrapp#195).
 */
export const MAX_LIST_PRICE_RATIO = 3;

const CENCOSUD = new Set(['disco', 'jumbo', 'vea']);

export function resolveListPrice(offer, price, source) {
  const listPrice = Number(offer?.ListPrice);
  const withoutDiscount = Number(offer?.PriceWithoutDiscount);
  const max = price * MAX_LIST_PRICE_RATIO;
  if (!CENCOSUD.has(source) && listPrice >= price && listPrice <= max) {
    return withoutDiscount > listPrice && withoutDiscount <= max ? withoutDiscount : listPrice;
  }

  return Number.isFinite(withoutDiscount) && withoutDiscount > 0 ? withoutDiscount : price;
}
