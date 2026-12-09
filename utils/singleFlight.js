/**
 * Una sola ejecución en curso por clave: quien pide una clave que ya está corriendo
 * espera esa misma promesa en vez de arrancar otra. Terminada (bien o mal), la clave
 * se libera y el pedido siguiente corre de nuevo.
 *
 * Vive en memoria del proceso: el servicio corre en un solo proceso Node (index.js,
 * sin cluster). Con varios procesos haría falta un candado compartido (Redis).
 */
export function createSingleFlight() {
  const running = new Map();

  return {
    run(key, fn) {
      const current = running.get(key);
      if (current) return current;

      // `then` difiere el arranque a después del `set`: si `fn` tirara en el acto,
      // el `finally` correría antes de registrar la clave y la dejaría trabada.
      const promise = Promise.resolve()
        .then(fn)
        .finally(() => running.delete(key));
      running.set(key, promise);
      return promise;
    },

    isRunning(key) {
      return running.has(key);
    },
  };
}
