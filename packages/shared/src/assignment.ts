/**
 * Optimal assignment (Kuhn–Munkres / Hungarian algorithm).
 *
 * Why this replaces greedy dispatch: assigning each order to its best courier in
 * arrival order is locally optimal and globally poor. The classic failure is two
 * orders and two couriers where the first order grabs the courier that the second
 * order needed, leaving the second with a courier on the far side of town. Solving
 * the batch jointly minimises total cost across every pairing at once.
 *
 * O(n²·m) with potentials. Dispatch batches are tens of orders, so this runs in
 * well under a millisecond and there is no reason to settle for an approximation.
 */

/**
 * Cost used for infeasible pairs. Finite on purpose: the algorithm subtracts
 * costs from each other, and Infinity − Infinity is NaN, which silently corrupts
 * every potential it touches.
 */
export const INFEASIBLE = 1e9;

export interface AssignmentResult {
  /** rowToCol[i] = the column row i is assigned to, or -1 if it has none. */
  rowToCol: number[];
  /** colToRow[j] = the row column j is assigned to, or -1 if it has none. */
  colToRow: number[];
  /** Sum over feasible assignments only. */
  totalCost: number;
}

/**
 * Minimise total cost over a rectangular cost matrix.
 *
 * Rows and columns can differ in count; the shorter side is fully assigned where
 * feasible. A pairing whose cost is >= INFEASIBLE is reported as unassigned
 * rather than as a real match — an order with no courier in range must stay in
 * the queue, not be handed to someone forty minutes away.
 */
export function solveAssignment(cost: number[][]): AssignmentResult {
  const rows = cost.length;
  const cols = rows > 0 ? cost[0]!.length : 0;

  if (rows === 0 || cols === 0) {
    return { rowToCol: new Array(rows).fill(-1), colToRow: new Array(cols).fill(-1), totalCost: 0 };
  }

  // The potentials formulation needs rows <= cols; transpose if not.
  const transposed = rows > cols;
  const a = transposed ? transpose(cost) : cost;
  const n = a.length;
  const m = a[0]!.length;

  // 1-indexed arrays, index 0 is the virtual column used to seed each row.
  const u = new Array<number>(n + 1).fill(0);
  const v = new Array<number>(m + 1).fill(0);
  const p = new Array<number>(m + 1).fill(0); // p[j] = row matched to column j
  const way = new Array<number>(m + 1).fill(0);

  for (let i = 1; i <= n; i++) {
    p[0] = i;
    let j0 = 0;
    const minv = new Array<number>(m + 1).fill(Number.POSITIVE_INFINITY);
    const used = new Array<boolean>(m + 1).fill(false);

    do {
      used[j0] = true;
      const i0 = p[j0]!;
      let delta = Number.POSITIVE_INFINITY;
      let j1 = 0;

      for (let j = 1; j <= m; j++) {
        if (used[j]) continue;
        const cur = clampCost(a[i0 - 1]![j - 1]!) - u[i0]! - v[j]!;
        if (cur < minv[j]!) {
          minv[j] = cur;
          way[j] = j0;
        }
        if (minv[j]! < delta) {
          delta = minv[j]!;
          j1 = j;
        }
      }

      for (let j = 0; j <= m; j++) {
        if (used[j]) {
          u[p[j]!] = u[p[j]!]! + delta;
          v[j] = v[j]! - delta;
        } else {
          minv[j] = minv[j]! - delta;
        }
      }
      j0 = j1;
    } while (p[j0] !== 0);

    // Augment along the alternating path.
    do {
      const j1 = way[j0]!;
      p[j0] = p[j1]!;
      j0 = j1;
    } while (j0 !== 0);
  }

  // Read the matching back out in the caller's orientation.
  const rowToColT = new Array<number>(n).fill(-1);
  for (let j = 1; j <= m; j++) {
    if (p[j]! > 0) rowToColT[p[j]! - 1] = j - 1;
  }

  const rowToCol = new Array<number>(rows).fill(-1);
  const colToRow = new Array<number>(cols).fill(-1);
  let totalCost = 0;

  for (let i = 0; i < n; i++) {
    const j = rowToColT[i]!;
    if (j < 0) continue;
    const originalRow = transposed ? j : i;
    const originalCol = transposed ? i : j;
    const c = cost[originalRow]![originalCol]!;
    // Forced into an infeasible slot only because every alternative was too:
    // that is "no assignment", not a bad one.
    if (!(c < INFEASIBLE)) continue;
    rowToCol[originalRow] = originalCol;
    colToRow[originalCol] = originalRow;
    totalCost += c;
  }

  return { rowToCol, colToRow, totalCost };
}

function clampCost(c: number): number {
  return Number.isFinite(c) && c < INFEASIBLE ? c : INFEASIBLE;
}

function transpose(matrix: number[][]): number[][] {
  const rows = matrix.length;
  const cols = matrix[0]!.length;
  const out: number[][] = [];
  for (let j = 0; j < cols; j++) {
    const row: number[] = [];
    for (let i = 0; i < rows; i++) row.push(matrix[i]![j]!);
    out.push(row);
  }
  return out;
}

/**
 * Exhaustive reference solver. Only for tests: it exists so the Hungarian
 * implementation can be checked against ground truth on random matrices rather
 * than against a handful of hand-picked examples.
 */
export function bruteForceAssignment(cost: number[][]): number {
  const rows = cost.length;
  const cols = rows > 0 ? cost[0]!.length : 0;
  const k = Math.min(rows, cols);
  let best = Number.POSITIVE_INFINITY;

  const usedCols = new Array<boolean>(cols).fill(false);
  const usedRows = new Array<boolean>(rows).fill(false);

  // Choose k rows and k columns and pair them; recursion over rows.
  const recurse = (row: number, placed: number, acc: number) => {
    if (placed === k) {
      best = Math.min(best, acc);
      return;
    }
    if (row >= rows) return;
    // Rows beyond the column count may go unassigned when rows > cols.
    const remainingRows = rows - row;
    if (remainingRows > k - placed) recurse(row + 1, placed, acc);

    for (let j = 0; j < cols; j++) {
      if (usedCols[j]) continue;
      const c = cost[row]![j]!;
      if (!(c < INFEASIBLE)) continue;
      usedCols[j] = true;
      usedRows[row] = true;
      recurse(row + 1, placed + 1, acc + c);
      usedCols[j] = false;
      usedRows[row] = false;
    }
  };

  recurse(0, 0, 0);
  return best;
}
