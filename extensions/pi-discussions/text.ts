/** Offsets are UTF-16 indices, lengths requested by callers count Unicode code points.
 * Binary search visits only code-point boundaries, so serialized size is monotonic even for emoji.
 */
export function fitText(text: string, offset: number, maxChars: number, fits: (value: string) => boolean): { value: string; nextOffset: number | null } {
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > text.length) throw new Error("Смещение текста за пределами поля");
  if (offset > 0 && offset < text.length && /[\uD800-\uDBFF]/.test(text[offset - 1]) && /[\uDC00-\uDFFF]/.test(text[offset])) throw new Error("Смещение внутри Unicode символа");
  const ends = [offset];
  for (const point of text.slice(offset)) {
    if (ends.length > maxChars) break;
    ends.push(ends[ends.length - 1] + point.length);
  }
  let low = 0, high = ends.length - 1;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (fits(text.slice(offset, ends[mid]))) low = mid;
    else high = mid - 1;
  }
  const end = ends[low];
  if (end === offset && offset < text.length) throw new Error("Лимит ответа не вмещает один символ поля");
  return { value: text.slice(offset, end), nextOffset: end < text.length ? end : null };
}
export const jsonBytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value));
export function byteText(text: string, offset = 0, maxChars = 2000, budget = 4000) {
  return fitText(text, offset, maxChars, (value) => jsonBytes(value) <= budget);
}
