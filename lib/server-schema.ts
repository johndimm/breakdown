// First guess at the role of each column in a server table, from its type and
// the number of distinct values in a sample. The user can change every one.

import { MAX_DIMENSION_CARDINALITY } from "./database";
import type { Column } from "./sql";

export type Role = "dimension" | "SUM" | "AVG" | "detail";

const SUMMABLE = /(amount|total|sales|revenue|gross|budget|deaths|population|votes|quantity|qty|units|sold|count$|^n$)/i;
const NOT_SUMMABLE = /(rate|avg|average|mean|pct|percent|share|price|score)/i;
const ID = /(^id$|_id$)/i;
const CALENDAR = /(^|_)(year|month|day|week|quarter|hour)$/i;
const FEW_VALUES = 20;

export function guessRole(c: Column, distinct: number): Role {
  const groupable = distinct <= MAX_DIMENSION_CARDINALITY;
  if (c.kind === "other") return "detail";
  if (!["number", "integer", "inexact"].includes(c.kind) || ID.test(c.name)) return groupable ? "dimension" : "detail";
  const sum = SUMMABLE.test(c.name) && !NOT_SUMMABLE.test(c.name);
  if (c.kind === "integer" && groupable && (CALENDAR.test(c.name) || (!sum && distinct <= FEW_VALUES))) {
    return "dimension";
  }
  return sum ? "SUM" : "AVG";
}

/** Best first: a few dozen values is ideal, and names read better than numbers. */
export function rankDimensions(dims: Column[], distinct: Record<string, number>): Column[] {
  const cost = (c: Column) => {
    const n = distinct[c.name] || 1;
    if (n <= 1) return 100;
    return Math.abs(Math.log(n / 15)) + (c.kind === "text" || c.kind === "enum" ? 0 : 1);
  };
  return [...dims].sort((a, b) => cost(a) - cost(b));
}

/** The order to try dimensions in: the top three, then fewest values first. */
export function fittingOrder(ranked: Column[], distinct: Record<string, number>): Column[] {
  return [...ranked.slice(0, 3), ...ranked.slice(3).sort((a, b) => distinct[a.name] - distinct[b.name])];
}
