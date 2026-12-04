/** a mention is the token <@uuid> with a lowercase uuid; anything else in the text is plain text */
const mentionPattern = /<@([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})>/g;

/** ids of all mentioned users, without duplicates, in the order of their first appearance; a deleted comment (null) mentions nobody */
export function extractMentionIds(text: string | null): string[] {
  if (text === null) return [];
  const ids = new Set<string>();
  for (const match of text.matchAll(mentionPattern)) {
    ids.add(match[1]);
  }
  return [...ids];
}

/**
 * The text of a comment as one line for a notice: every token becomes @username (@? for an unknown id), whitespace
 * including line breaks becomes a single space. A text longer than max is cut to a window of at most max characters
 * around the first mention of mentionedUserId, with … where it was cut.
 */
export function mentionExcerpt(
  text: string,
  mentionedUserId: string,
  usernames: ReadonlyMap<string, string>,
  max = 80,
): string {
  const oneLine = text.replace(/\s+/g, " ").trim();

  let result = "";
  let mentionStart = -1;
  let mentionLength = 0;
  let last = 0;
  for (const match of oneLine.matchAll(mentionPattern)) {
    result += oneLine.slice(last, match.index);
    const name = `@${usernames.get(match[1]) ?? "?"}`;
    if (mentionStart === -1 && match[1] === mentionedUserId) {
      mentionStart = result.length;
      mentionLength = name.length;
    }
    result += name;
    last = match.index + match[0].length;
  }
  result += oneLine.slice(last);
  if (result.length <= max) return result;

  // a window of max characters with the mention in the middle, moved back inside the text at either end
  const anchor = Math.max(mentionStart, 0);
  let start = Math.max(0, anchor - Math.floor((max - mentionLength) / 2));
  let end = Math.min(result.length, start + max);
  start = Math.max(0, end - max);
  // room for the ellipses
  if (start > 0) start += 1;
  if (end < result.length) end -= 1;
  // never split a surrogate pair (emoji)
  if (start > 0 && /[\uDC00-\uDFFF]/.test(result[start])) start += 1;
  if (end < result.length && /[\uD800-\uDBFF]/.test(result[end - 1])) end -= 1;

  return `${start > 0 ? "…" : ""}${result.slice(start, end).trim()}${end < result.length ? "…" : ""}`;
}
