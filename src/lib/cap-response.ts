/**
 * Keep one response from flooding the caller. Whole array items are dropped
 * from the end; JSON is never cut in the middle.
 */

export const DEFAULT_MAX_RESPONSE_CHARS = 32_000;

interface Marker {
  _heku: "array-truncated";
  shown: number;
  total: number;
}

const isMarker = (v: unknown): v is Marker =>
  !!v && typeof v === "object" && (v as Marker)._heku === "array-truncated";

const size = (v: unknown): number => JSON.stringify(v)?.length ?? 0;

function largestArray(value: unknown, best: { array?: unknown[]; size: number }): void {
  if (Array.isArray(value)) {
    const items = value.filter((v) => !isMarker(v));
    if (items.length > 1 && size(value) > best.size) {
      best.array = value;
      best.size = size(value);
    }
  }
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) largestArray(child, best);
  }
}

function shrink(array: unknown[], excess: number): void {
  const last = array[array.length - 1];
  const total = isMarker(last) ? (array.pop() as Marker).total : array.length;
  let removed = 0;
  while (array.length > 1 && removed < excess + 80) removed += size(array.pop()) + 1;
  array.push({ _heku: "array-truncated", shown: array.length, total } satisfies Marker);
}

export function capResponse(data: unknown, maxChars = DEFAULT_MAX_RESPONSE_CHARS): unknown {
  if (maxChars <= 0 || size(data) <= maxChars) return data;

  if (typeof data === "string") {
    return `${data.slice(0, maxChars - 80)}⟦heku: +${data.length - maxChars + 80} chars truncated⟧`;
  }

  const copy = structuredClone(JSON.parse(JSON.stringify(data))) as unknown;
  while (size(copy) > maxChars) {
    const best: { array?: unknown[]; size: number } = { size: 0 };
    largestArray(copy, best);
    if (!best.array) break;
    shrink(best.array, size(copy) - maxChars);
  }
  if (size(copy) <= maxChars) return copy;

  // No arrays left to trim: hand back the start of it, clearly labelled.
  const text = JSON.stringify(data);
  return {
    _heku: "response-too-large",
    chars: text.length,
    ...(data && typeof data === "object" ? { keys: Object.keys(data).slice(0, 30) } : {}),
    preview: text.slice(0, Math.floor(maxChars / 2)),
  };
}
