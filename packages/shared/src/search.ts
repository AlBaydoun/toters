/**
 * Product search matching.
 *
 * German shoppers type "kase" on a phone keyboard as often as "Käse", and
 * "kaese" when they were taught to. A search that only finds the exact
 * spelling finds nothing for a third of them. Both sides are folded to the same
 * plain form before comparing: lower case, umlauts and accents stripped, ß as
 * ss — and a query written with ae/oe/ue is tried as the umlaut too.
 *
 * Matching happens in SQL with the same folding (see foldSql); ranking happens
 * here, so it is testable and identical everywhere.
 */

const FOLD: Record<string, string> = {
  ä: "a", ö: "o", ü: "u", à: "a", á: "a", â: "a", é: "e", è: "e", ê: "e",
  ë: "e", ï: "i", î: "i", ô: "o", ó: "o", ç: "c", ñ: "n",
};

export function fold(input: string): string {
  return input
    .toLowerCase()
    .replace(/ß/g, "ss")
    .replace(/[äöüàáâéèêëïîôóçñ]/g, (c) => FOLD[c] ?? c)
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * The folded forms a query should match. "kaese" also searches as "kase",
 * because that is how "Käse" folds; the original is kept too, so "Michael" is
 * still found as written.
 */
export function queryVariants(query: string): string[] {
  const base = fold(query);
  const umlaut = base.replace(/ae/g, "a").replace(/oe/g, "o").replace(/ue/g, "u");
  return [...new Set([base, umlaut])].filter((q) => q.length > 0);
}

/** The SQL expression that folds a column the same way `fold` does. */
export const FOLD_FROM = "äöüàáâéèêëïîôóçñ";
export const FOLD_TO = "aouaaaeeeeiioocn";

export const MIN_QUERY_LENGTH = 2;
export const MAX_QUERY_LENGTH = 60;

export interface Candidate {
  productId: string;
  name: string;
  description: string | null;
  categoryName: string | null;
  distanceKm: number;
}

/**
 * Relevance of one product for one query, or 0 for no match.
 *
 * Name beats category beats description, and a match at the start of a word
 * beats one in the middle: "Milch" should rank Hafermilch's neighbour "Milch
 * 3,5%" above "Buttermilch-Kuchen". Distance breaks ties, and only ties — a
 * nearer shop's worse match does not jump a better one.
 */
export function relevance(candidate: Candidate, query: string): number {
  const variants = queryVariants(query);
  const name = fold(candidate.name);
  const category = fold(candidate.categoryName ?? "");
  const description = fold(candidate.description ?? "");

  let best = 0;
  for (const q of variants) {
    if (name === q) best = Math.max(best, 100);
    else if (name.startsWith(q)) best = Math.max(best, 80);
    else if (name.split(/[\s\-,/]+/).some((word) => word.startsWith(q))) best = Math.max(best, 60);
    else if (name.includes(q)) best = Math.max(best, 40);
    else if (category.includes(q)) best = Math.max(best, 25);
    else if (description.includes(q)) best = Math.max(best, 10);
  }
  return best;
}

export function rankResults<T extends Candidate>(candidates: T[], query: string, limit = 40): (T & { score: number })[] {
  return candidates
    .map((c) => ({ ...c, score: relevance(c, query) }))
    .filter((c) => c.score > 0)
    .sort((a, b) => b.score - a.score || a.distanceKm - b.distanceKm || a.name.localeCompare(b.name, "de"))
    .slice(0, limit);
}
