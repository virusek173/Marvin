import { Message } from "../services/openai.js";
import { ERROR_MESSAGE_PREFIX } from "../services/history/technical.js";
import { getNicks } from "./people.js";

/**
 * Maps Discord global usernames to real first names used in conversation context.
 * The map lives in data/people.json (see people.ts), not in the repo, and is re-read when the file changes.
 * If the username is not in the map, the Proxy returns the username itself as fallback.
 */
export const mapGlobalNameNameToRealName: Record<string, string> = new Proxy({} as Record<string, string>, {
  get: (_target, prop: any) => {
    const nicks = getNicks();
    return (typeof prop === "string" && Object.prototype.hasOwnProperty.call(nicks, prop) && nicks[prop]) || prop || "";
  },
  has: (_target, prop) => typeof prop === "string" && Object.prototype.hasOwnProperty.call(getNicks(), prop),
  ownKeys: () => Reflect.ownKeys(getNicks()),
  getOwnPropertyDescriptor: (_target, prop) =>
    typeof prop === "string" && Object.prototype.hasOwnProperty.call(getNicks(), prop)
      ? { value: getNicks()[prop], enumerable: true, configurable: true, writable: true }
      : undefined,
});

/**
 * Handles errors from AI service calls by logging and replying to the Discord message.
 * Safe to call when `message` is either a Discord Message or a Channel object.
 */
/** Strips image_url content parts from context messages — Discord CDN URLs are not accessible by OpenAI servers. */
export const stripImages = (context: Message[]): Message[] =>
  context.map(msg => {
    if (!Array.isArray(msg.content)) return msg;
    const textParts = (msg.content as any[]).filter(p => p.type === 'text').map(p => p.text as string);
    const imageCount = (msg.content as any[]).filter(p => p.type === 'image_url').length;
    const imageNote = imageCount > 0 ? (imageCount > 1 ? ` [${imageCount} obrazy]` : ' [obraz]') : '';
    return { ...msg, content: textParts.join(' ') + imageNote };
  });

/**
 * Strips a leading "Name (YYYY.MM.DD HH:MM): " (or the older "[YYYY.MM.DD HH:MM] Name: ") prefix from a model response.
 * Context messages are stored with this prefix so the model has time/sender
 * awareness, but the model sometimes imitates the pattern and echoes it back
 * at the start of its own reply — this removes it before the text reaches Discord.
 */
export const stripLeadingTimestampPrefix = (content: string): string =>
  content.replace(/^\s*(?:\[\d{4}\.\d{2}\.\d{2} \d{2}:\d{2}\]\s*[^\]\n:]+|[^()\n:]{1,40}\(\d{4}\.\d{2}\.\d{2} \d{2}:\d{2}\)|Marvin):\s*/, "");

const TRAILING_CITE = /^(\s*(?:[-*•]|\d+[.)])\s+)?(.*?)\s*(\[\d{2}\.\d{2}\.\d{4} \d{2}:\d{2}\]\(<https?:\/\/[^>\s]+>\))\s*$/;
const LEADING_CITE = /^\s*(?:(?:[-*•]|\d+[.)])\s+)?\[\d{2}\.\d{2}\.\d{4} \d{2}:\d{2}\]\(</;

/** The model keeps putting message links at the end of a line; moves a single trailing `cite` link to the start of the line (after the bullet). */
export const moveCitesToLineStart = (text: string): string =>
  text.split("\n").map(line => {
    if (LEADING_CITE.test(line)) return line;
    const m = TRAILING_CITE.exec(line);
    if (!m || !m[2].trim()) return line;
    return `${m[1] ?? ""}${m[3]} ${m[2].trim()}`;
  }).join("\n");

/** Web search appends sources as "([domain](https://long-url?utm_source=openai))"; keeps just the domain so replies stay short and Discord does not unfurl links. */
export const shortenWebCitations = (text: string): string =>
  text.replace(/\s*\(\[([^\]\n]+)\]\(https?:\/\/[^)\s]+\)\)/g, " ($1)");

/** Removes the 🌐/🔗 icons the system itself puts in front of a reply, in case the model wrote them too. */
export const stripSystemIcons = (text: string): string => text.replace(/^(?:\s*(?:🌐|🔗|📦)\s*)+/u, "");

/** Removes any leading source icon (🌐 🔗 🖼️) from Marvin's earlier replies so the model does not imitate them in the context. */
export const stripSourceIcons = (text: string): string => text.replace(/^(?:\s*(?:🌐|🔗|📦|🖼\uFE0F?)\s*)+/u, "");

/** Splits a long reply into Discord-sized parts, preferring paragraph, line, then word boundaries; the last part is cut if `maxParts` is exceeded. */
export const splitForDiscord = (text: string, maxLength = 1950, maxParts = 4): string[] => {
  const parts: string[] = [];
  let rest = text.trim();
  while (rest.length > maxLength && parts.length < maxParts - 1) {
    const window = rest.slice(0, maxLength);
    const boundary = ["\n\n", "\n", " "].map(s => window.lastIndexOf(s)).find(i => i >= maxLength / 2);
    const cut = boundary ?? maxLength;
    parts.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).trimStart();
  }
  if (rest) parts.push(rest.slice(0, maxLength));
  return parts;
};

/** Parses the timestamp of a context line, "Name (YYYY.MM.DD HH:MM): ..." or the older "[YYYY.MM.DD HH:MM] Name: ..." (process-local time); null if absent. */
export const parseContextTimestamp = (content: unknown): Date | null => {
  if (typeof content !== "string") return null;
  const m = content.match(/^\s*(?:\[|[^()\n:]{1,40}\()(\d{4})\.(\d{2})\.(\d{2}) (\d{2}):(\d{2})[\])]/);
  return m ? new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]) : null;
};

export const exceptionHandler = (error: any, message: any) => {
  console.log("err: ", error?.message);

  const text = `${ERROR_MESSAGE_PREFIX} POWÓD: ${error?.message?.substring(0, 1800)}\nZapytaj mnie proszę ponownie.`;
  const payload = { content: text, files: ['assets/mila_kawka.png'] };

  const send = message.reply?.bind(message) ?? message.send?.bind(message);
  send?.(payload)?.catch(() => send?.(text)?.catch(() => {}));
}

/**
 * Adds an item to an array while keeping it within a maximum size (FIFO).
 * If the array is at capacity, removes the oldest item before pushing.
 * Ignores null/undefined items (does not push them).
 *
 * @param array - The mutable array to push into
 * @param item - Item to add (null/undefined are skipped)
 * @param limit - Maximum array size (default: 10). For context windows use ContextService which defaults to 30.
 */
/**
 * Marvin is called by a mention of his user or of his own managed bot role: Discord creates that role with the bot's name, so the
 * "@" list shows two "@Marvin" entries and people pick the role by accident. Mentions of other roles do not count.
 */
export const isSelfMentioned = (content: string, selfId: string | undefined, selfRoleId?: string | null): boolean =>
  (!!selfId && content.includes(selfId)) || (!!selfRoleId && content.includes(`<@&${selfRoleId}>`));

export const pushWithLimit = (array: any[], item: any, limit: number = 10) => {
  if (array.length >= limit) {
    array.shift();
  }

  item && array.push(item);
  return array;
};

/** First `max` UTF-16 units of the text, without leaving half of an emoji (a lone surrogate makes the OpenAI API reject the request). */
export const cutText = (text: string, max: number): string => {
  if (text.length <= max) return text;
  const end = /[\uD800-\uDBFF]/.test(text[max - 1] ?? "") ? max - 1 : max;
  return text.substring(0, end);
};
