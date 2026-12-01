import { useEffect, useState } from 'react';

/**
 * The time, re-read every `everyMs` (a minute by default). For rules that
 * read the clock — a person's step whose start date passes turns from
 * Later to "Needs you" — so a board left open follows without a node change.
 */
export function useClock(everyMs = 60_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), everyMs);
    return () => clearInterval(id);
  }, [everyMs]);
  return now;
}
