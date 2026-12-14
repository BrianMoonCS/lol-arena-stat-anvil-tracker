// How the review table's Fortune and Shard fields turn into what the sheet draws.
import type { StatPair } from "./output-format";

/** The game's shard stack count starts at 100; the sheet shows what it adds ("215" -> 115%). */
export const SHARD_BASE = 100;

/** "1,450" or "215%" as a number; undefined for blank or anything else. */
export function numberOf(raw: string): number | undefined {
  const text = raw.trim().replace(/[,%]/g, "");
  if (text === "") return undefined;
  const value = Number(text);
  return Number.isFinite(value) ? value : undefined;
}

/** A shard count as the sheet shows it: 215 -> "115". Text that isn't a number passes through. */
export function shardToSheet(raw: string): string {
  const value = numberOf(raw);
  return value === undefined ? raw.trim() : String(value - SHARD_BASE);
}

/** A sheet's shard value back to the game's count, for values read off a finished sheet: "115%" -> "215". */
export function shardFromSheet(raw: string): string {
  const value = numberOf(raw);
  return value === undefined ? raw.trim() : String(value + SHARD_BASE);
}

/**
 * A row's two fields as the sheet draws them:
 * - fortune: Before is the current Fortune, After the increment; drawn "4000 (+2000)";
 * - shard: game counts less 100, a blank After meaning no change (After = Before);
 * - anvilCount: a blank After (not entered yet) draws as no change (After = Before);
 * - anything else: as entered.
 */
export function sheetPair(id: string, before: string, after: string): StatPair {
  const from = before.trim();
  const to = after.trim();
  if (id === "fortune") {
    const increment = numberOf(to);
    if (increment === undefined || increment === 0) return { before: from, after: from };
    const total = numberOf(from) ?? 0;
    return { before: String(total - increment), after: String(total) };
  }
  if (id === "shard") return { before: shardToSheet(from), after: shardToSheet(to || from) };
  if (id === "anvilCount") return { before: from, after: to || from };
  return { before: from, after: to };
}
