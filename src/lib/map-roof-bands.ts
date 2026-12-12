type Point = { x: number; y: number };
type Edge = { start: Point; end: Point };

function xAtY({ start, end }: Edge, y: number) {
  return start.x + ((y - start.y) / (end.y - start.y)) * (end.x - start.x);
}

/** Split a polygon into horizontal bands. Pair crossings using even-odd fill,
 * so concave outlines and interior courtyards keep their shape. */
export function roofBands(rings: readonly Point[][]) {
  const levels = [...new Set(rings.flatMap((ring) => ring.map(({ y }) => y)))];
  levels.sort((a, b) => a - b);
  const edges = rings.flatMap((ring) =>
    ring.flatMap((start, index) => {
      const end = ring[(index + 1) % ring.length];
      return start.y === end.y ? [] : [{ start, end }];
    }),
  );
  const bands: [Point, Point, Point, Point][] = [];
  for (let row = 1; row < levels.length; row++) {
    const top = levels[row - 1];
    const bottom = levels[row];
    const middle = (top + bottom) / 2;
    const crossings = edges
      .filter(({ start, end }) => start.y < middle !== end.y < middle)
      .sort((a, b) => xAtY(a, middle) - xAtY(b, middle));
    for (let i = 1; i < crossings.length; i += 2) {
      const left = crossings[i - 1];
      const right = crossings[i];
      const a = { x: xAtY(left, top), y: top };
      const b = { x: xAtY(right, top), y: top };
      const c = { x: xAtY(right, bottom), y: bottom };
      const d = { x: xAtY(left, bottom), y: bottom };
      if (a.x < b.x || d.x < c.x) bands.push([a, b, c, d]);
    }
  }
  return bands;
}
