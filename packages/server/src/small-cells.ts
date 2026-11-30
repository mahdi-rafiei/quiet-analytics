import type { CountsRow, DailyUniquesRow } from './types.js';

export interface SmallCellOptions {
  /** Smallest count shown, e.g. `5`, or `10` for a sensitive metric. At least 3. */
  threshold: number;
  /** Display value of every group field on a folded row; one no field can hold. Default `'$other'`. */
  other?: string;
}

/** A row as shown. `folded` marks a day's folded row; its `count` is `null` when hidden. */
export type ShownRow = Omit<CountsRow, 'count'> & { count: number | null; folded?: true };

/**
 * Hides small cells, day by day. Takes every row of a read grouped by `day`
 * (from `counts` or `dailyUniques`). A day with rows below `threshold` shows
 * its other rows and one folded row with their sum, or, when that sum is
 * below `threshold` or would pin the rows (all at 1, or all at
 * `threshold - 1`), only one folded row with the day's total, `null` if
 * that is below `threshold`. Each day depends only on its own counts.
 *
 * Never show or compute how many rows a folded row holds (e.g. input rows
 * minus shown rows): with that number its sum narrows every hidden row to a
 * value or two. Say only that rows were folded.
 */
export function suppressSmallCells(
  rows: readonly (CountsRow | DailyUniquesRow)[],
  options: SmallCellOptions,
): ShownRow[] {
  const { threshold, other = '$other' } = options ?? {};
  if (!Number.isInteger(threshold) || threshold < 3) {
    throw new TypeError('suppressSmallCells: threshold must be an integer of at least 3');
  }
  if (typeof other !== 'string') throw new TypeError('suppressSmallCells: other must be a string');
  const days = new Map<string, CountsRow[]>();
  for (const row of rows) {
    if (typeof row?.day !== 'string') {
      throw new TypeError('suppressSmallCells: every row needs its day; group by day');
    }
    const cells = days.get(row.day);
    if (cells) cells.push(row as CountsRow);
    else days.set(row.day, [row as CountsRow]);
  }
  return [...days].flatMap(([day, cells]) => suppressDay(day, cells, threshold, other));
}

const total = (rows: CountsRow[]) => rows.reduce((sum, row) => sum + row.count, 0);

function suppressDay(
  day: string,
  cells: CountsRow[],
  threshold: number,
  other: string,
): ShownRow[] {
  const small = cells.filter((c) => c.count < threshold);
  if (small.length === 0) return cells;
  // A sum strictly between `small.length` and `small.length * (threshold - 1)`
  // can always be split another way, so it never gives a small row back.
  const hidden = total(small);
  const foldSmall =
    hidden >= threshold && hidden > small.length && hidden < small.length * (threshold - 1);
  const shown = foldSmall ? cells.filter((c) => c.count >= threshold) : [];
  const count = foldSmall ? hidden : total(cells);
  const groups: Record<string, string> = {};
  for (const field of new Set(cells.flatMap(Object.keys))) {
    if (field !== 'day' && field !== 'count') groups[field] = other;
  }
  const row: ShownRow = { day, ...groups, count: count >= threshold ? count : null, folded: true };
  return [...shown, row];
}
