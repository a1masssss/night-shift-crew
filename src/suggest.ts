/** The most edits a key can be away from a known one and still be suggested. */
const MAX_DISTANCE = 2;

/**
 * The next row of the edit-distance table: the distances from a prefix of the first string that
 * is one `character` longer than the prefix `previous` stands for, to every prefix of `to`.
 */
function nextRow(previous: readonly number[], character: string, to: string): number[] {
  const row: number[] = [];
  let diagonal = 0;
  let left = 0;
  for (const [column, above] of previous.entries()) {
    left =
      column === 0
        ? above + 1
        : Math.min(diagonal + (to.charAt(column - 1) === character ? 0 : 1), above + 1, left + 1);
    row.push(left);
    diagonal = above;
  }
  return row;
}

/** The Levenshtein distance: the fewest one-character inserts, deletes and substitutions. */
export function editDistance(from: string, to: string): number {
  let row = Array.from({ length: to.length + 1 }, (_, column) => column);
  for (const character of from.split("")) row = nextRow(row, character, to);
  // A row has one entry per prefix of `to`, the empty one included, so it is never empty.
  return row.at(-1) as number;
}

/**
 * The known key a mistyped one most likely stands for, or `undefined` when none is close. Case is
 * ignored; a key is close within two edits that also change less than half of what was typed. Of
 * equally close keys the first in `knownKeys` wins.
 */
export function closestKey(unknownKey: string, knownKeys: readonly string[]): string | undefined {
  const typed = unknownKey.toLowerCase();
  let closest: string | undefined;
  let closestDistance = Number.POSITIVE_INFINITY;
  for (const key of knownKeys) {
    const distance = editDistance(typed, key.toLowerCase());
    if (distance < closestDistance) {
      closest = key;
      closestDistance = distance;
    }
  }
  const close = closestDistance <= MAX_DISTANCE && closestDistance < typed.length / 2;
  return close ? closest : undefined;
}
