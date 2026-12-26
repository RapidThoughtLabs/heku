/**
 * Word-based tool ranking. Names count for more than descriptions and rare
 * words for more than common ones.
 */

import type { RegisteredTool } from "../types.js";

const STOP_WORDS = new Set([
  "a", "an", "and", "are", "at", "be", "by", "can", "do", "for", "from", "i", "in", "into",
  "is", "it", "me", "my", "of", "on", "or", "please", "some", "that", "the", "this", "to",
  "want", "with",
]);

const SYNONYM_GROUPS = [
  ["create", "add", "new", "make", "open"],
  ["delete", "remove", "destroy"],
  ["update", "edit", "modify", "change", "set"],
  ["list", "all", "show"],
  ["get", "fetch", "read", "retrieve"],
  ["search", "find", "query", "lookup"],
  ["send", "post"],
  ["weather", "forecast"],
  ["repo", "repository"],
  ["message", "msg"],
];

const SYNONYMS = new Map<string, string[]>();
for (const group of SYNONYM_GROUPS) {
  for (const word of group) SYNONYMS.set(word, group.filter((w) => w !== word));
}

function stem(word: string): string {
  if (word.length > 4 && word.endsWith("ies")) return `${word.slice(0, -3)}y`;
  if (word.length > 3 && word.endsWith("s") && !word.endsWith("ss") && !word.endsWith("us")) {
    return word.slice(0, -1);
  }
  return word;
}

export function tokenize(text: string): string[] {
  return text
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w && !STOP_WORDS.has(w))
    .map(stem);
}

interface Doc {
  tool: RegisteredTool;
  name: Set<string>;
  scope: Set<string>;
  description: Set<string>;
}

/** Tools that match at least one query word, best first. */
export function rankTools(tools: RegisteredTool[], query: string): RegisteredTool[] {
  const words = [...new Set(tokenize(query))];
  if (words.length === 0) return [];

  const docs: Doc[] = tools.map((tool) => ({
    tool,
    name: new Set(tokenize(tool.tool.name)),
    scope: new Set(tokenize(tool.configId)),
    description: new Set(tokenize((tool.tool.description ?? "").slice(0, 400))),
  }));

  const frequency = new Map<string, number>();
  for (const d of docs) {
    for (const w of new Set([...d.name, ...d.scope, ...d.description])) {
      frequency.set(w, (frequency.get(w) ?? 0) + 1);
    }
  }
  const idf = (w: string) => Math.log(1 + docs.length / (1 + (frequency.get(w) ?? 0)));

  const scored: Array<{ tool: RegisteredTool; score: number; size: number }> = [];
  for (const d of docs) {
    let score = 0;
    let covered = 0;
    const nameHits = new Set<string>();

    for (const word of words) {
      const weight = idf(word);
      let best = 0;
      const alternatives = [word, ...(SYNONYMS.get(word) ?? [])];
      for (const [i, alt] of alternatives.entries()) {
        const discount = i === 0 ? 1 : 0.6;
        let value = 0;
        if (d.name.has(alt)) { value = 4; nameHits.add(alt); }
        else if (alt.length >= 4 && [...d.name].some((n) => n.startsWith(alt))) value = 2;
        else if (d.scope.has(alt)) value = 2;
        else if (d.description.has(alt)) value = 1;
        best = Math.max(best, value * discount);
      }
      if (best > 0) covered++;
      score += best * weight;
    }

    if (covered === 0) continue;
    score *= 0.5 + covered / words.length / 2;
    // Prefer "issueCreate" over "issueRelationCreate" for "create issue".
    score *= 0.7 + 0.3 * (nameHits.size / Math.max(1, d.name.size));
    scored.push({ tool: d.tool, score, size: d.name.size });
  }

  return scored
    .sort((a, b) => b.score - a.score || a.size - b.size || a.tool.tool.name.localeCompare(b.tool.tool.name))
    .map((s) => s.tool);
}
