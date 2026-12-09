/**
 * Una sola ejecución en curso por clave: quien pide una clave que ya está corriendo
 * espera esa misma promesa en vez de arrancar otra. Terminada (bien o mal), la clave
 * se libera y el pedido siguiente corre de nuevo.
 *
 * Edad máxima: una corrida que nunca termina (un request sin timeout que queda colgado)
 * trabaría la clave hasta reiniciar el proceso, porque todo pedido siguiente se sumaría
 * a ella. Pasados `maxAgeMs` desde que arrancó, el pedido siguiente deja de sumarse y
 * arranca una corrida nueva. La vieja sigue suelta (no hay forma de cancelarla) y, si
 * algún día termina, no libera la clave de la nueva.
 *
 * Vive en memoria del proceso: el servicio corre en un solo proceso Node (index.js,
 * sin cluster). Con varios procesos haría falta un candado compartido (Redis).
 *
 * @param {{ maxAgeMs?: number, now?: () => number, onStale?: (key: string, ageMs: number) => void }} [options]
 *   `maxAgeMs`: sin valor (o no positivo) la entrada no vence. `now`: reloj, para los tests.
 *   `onStale`: aviso cuando una corrida vencida es reemplazada.
 */
export function createSingleFlight({ maxAgeMs, now = Date.now, onStale } = {}) {
  const running = new Map();
  const vence = Number.isFinite(maxAgeMs) && maxAgeMs > 0;

  const vigente = (entry) => !vence || now() - entry.startedAt < maxAgeMs;

  return {
    run(key, fn) {
      const current = running.get(key);
      if (current) {
        if (vigente(current)) return current.promise;
        onStale?.(key, now() - current.startedAt);
      }

      const entry = { startedAt: now(), promise: null };
      // `then` difiere el arranque a después del `set`: si `fn` tirara en el acto,
      // el `finally` correría antes de registrar la clave y la dejaría trabada.
      // Sólo borra la clave si sigue siendo la suya: una corrida vencida que termina
      // tarde no puede liberar la de la corrida que la reemplazó.
      entry.promise = Promise.resolve()
        .then(fn)
        .finally(() => {
          if (running.get(key) === entry) running.delete(key);
        });
      running.set(key, entry);
      return entry.promise;
    },

    /** Hay una corrida en curso a la que un pedido nuevo se sumaría. */
    isRunning(key) {
      const current = running.get(key);
      return Boolean(current) && vigente(current);
    },
  };
}

/**
 * Lee una edad máxima en segundos (variable de entorno) y la devuelve en ms.
 * Vacío, no numérico o ≤ 0 cae al default.
 */
export function maxAgeMsFromEnv(raw, defaultSeconds) {
  const seconds = Number(raw);
  if (raw === undefined || raw === null || String(raw).trim() === '' || !Number.isFinite(seconds) || seconds <= 0) {
    return defaultSeconds * 1000;
  }
  return seconds * 1000;
}
