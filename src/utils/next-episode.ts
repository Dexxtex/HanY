/**
 * L'episodio successivo nello stesso id, incrementando il numero finale.
 * `tt123:1:5` -> `tt123:1:6`. null se l'id non finisce con un numero.
 */
export function nextEpisodeId(id: string): string | null {
  // L'id senza episodio (es. "tt123") non ha un "successivo": incrementare
  // l'ultimo numero salterebbe a un'altra opera. Serve la componente episodio.
  if (String(id || '').split(':').length < 3) return null;
  const next = String(id || '').replace(/(\d+)$/, (n) => String(Number(n) + 1));
  return next !== id ? next : null;
}
