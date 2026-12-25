/** Random numbers from a seed: the same seed gives the same numbers. */
export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Random picks from one seed. */
export function dice(seed) {
  const rng = mulberry32(seed);
  const int = (n) => Math.floor(rng() * n);
  const hex = (n) => Array.from({ length: n }, () => int(16).toString(16)).join("");
  return {
    int, hex, chance: (p) => rng() < p, pick: (xs) => xs[int(xs.length)], some: (xs) => xs.filter(() => rng() < 0.5),
    uuid: () => [8, 4, 4, 4, 12].map(hex).join("-"),
    shuffle: (xs) => xs.map((x) => [rng(), x]).sort((a, b) => a[0] - b[0]).map((x) => x[1]),
  };
}
