/**
 * Compact, one-line signatures for tool parameters:
 *
 *   teamId:string, title?:string, priority?:number, +29 more
 *
 * Only declared params are rendered — never queries, SQL, paths or templates.
 */

import type { ParamDef } from "../types.js";

export interface SignatureOptions {
  /** How many levels of object fields to expand. */
  depth: number;
  /** Hard cap on the rendered text. */
  maxChars: number;
}

const MAX_ENUM_VALUES = 8;

function renderType(p: ParamDef, depth: number, budget: number): string {
  if (p.enum?.length) {
    const shown = p.enum.slice(0, MAX_ENUM_VALUES).map(String).join("|");
    return p.enum.length > MAX_ENUM_VALUES ? `${shown}|…` : shown;
  }
  if (p.type === "array") {
    return p.items ? `${renderType(p.items, depth, budget)}[]` : "array";
  }
  if (p.type === "object" && p.properties && depth > 0) {
    const fields = Object.values(p.properties);
    if (fields.length) return `{${renderList(fields, depth - 1, budget)}}`;
  }
  return p.format ?? p.type;
}

function renderList(params: ParamDef[], depth: number, budget: number): string {
  const ordered = [...params].sort((a, b) => Number(b.required) - Number(a.required));
  const parts: string[] = [];
  let used = 0;

  for (const [i, p] of ordered.entries()) {
    const part = `${p.name}${p.required ? "" : "?"}:${renderType(p, depth, Math.max(60, budget - used))}`;
    if (used + part.length > budget && parts.length > 0) {
      parts.push(`+${ordered.length - i} more`);
      break;
    }
    parts.push(part);
    used += part.length + 2;
  }
  return parts.join(", ");
}

export function renderArgs(params: ParamDef[], opts: SignatureOptions): string {
  const text = renderList(params, opts.depth, opts.maxChars);
  return text.length > opts.maxChars ? `${text.slice(0, opts.maxChars - 1)}…` : text;
}

export function summarize(description: string, maxChars: number): string {
  const line = description.replace(/\s+/g, " ").trim();
  return line.length > maxChars ? `${line.slice(0, maxChars - 1)}…` : line;
}
