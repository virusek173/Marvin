import Database from "better-sqlite3";
import { foldForSearch } from "./db.js";
import { cutText, mapGlobalNameNameToRealName } from "../../utils/helpers.js";
import { formatWarsaw, parseWarsaw, WARSAW_TZ } from "./time.js";
import { renderBody } from "./context.js";
import { PhraseCount, PhraseCounter } from "./phrases.js";
import { emojiKeyFromInput, extractEmoji } from "./emoji.js";
import { CiteRegistry } from "./cites.js";

export const LIMITS = {
    searchDefault: 10,
    searchMax: 25,
    rangeDefault: 30,
    rangeMax: 100,
    aroundMax: 15,
    textChars: 500,
    /** Messages read in bulk (ranges, neighbours, conversations) are clipped harder than search hits. */
    rangeTextChars: 300,
    totalChars: 45000,
    queryTokens: 8,
    statsDefault: 20,
    statsMax: 60,
    conversationDefault: 40,
    conversationGapDefault: 30,
    conversationGapMax: 240,
    conversationScan: 300,
};

export interface ConversationInfo {
    start: string;
    end: string;
    /** Size of the whole conversation, of which `messages` in the result may be only a window around the requested one. */
    messages: number;
    gapMinutes: number;
    /** True when the scan limit was hit, so the conversation is at least this long. */
    atLeast?: boolean;
}

export interface HistoryMessage {
    id: string;
    channel: string;
    author: string;
    time: string;
    text: string;
    /** Short token (`{c3}`) the model pastes into its reply; `expandCites` turns it into `[dd.mm.yyyy hh:mm](<url>)`. Absent without a server id. */
    cite?: string;
    /** Reactions the message received (`:name:` or Unicode emoji → count); absent when it has none. */
    reactions?: Record<string, number>;
    /** Only in top_reacted: total reactions, or the count of the requested emoji. */
    reactionCount?: number;
}

export interface QueryResult {
    timezone: string;
    count: number;
    truncated: boolean;
    messages: HistoryMessage[];
    note?: string;
    /** `search` only: how the hits were ordered, how many messages match in total and the time span of the returned ones. */
    sort?: SearchSort;
    matches?: number;
    span?: { oldest: string; newest: string };
}

export type SearchSort = "relevance" | "newest";

export const STATS_GROUPS = ["author", "channel", "day", "month", "weekday", "hour", "emoji", "reaction"] as const;
export type StatsGroup = (typeof STATS_GROUPS)[number] | "none";

export interface StatsResult {
    timezone: string;
    /** Number of messages matching the filters (before grouping). */
    total: number;
    groupBy: StatsGroup;
    first?: string;
    last?: string;
    /** Average length of the non-empty text messages (only with `withLength`): characters, and words counted by spaces (approximate). */
    avgChars?: number;
    avgWords?: number;
    textMessages?: number;
    /** Total reactions received by the matching messages (only with `withReactions`); with a reaction filter only that emoji. */
    reactions?: number;
    /** For group_by emoji / reaction: total number of uses, the base of each group's share (`total` stays the number of messages). */
    totalUses?: number;
    /** With an `emoji` filter: how many times the emoji appears in the matching messages (`total` counts messages, one may hold several). */
    emojiUses?: number;
    groups: { key: string; count: number; share: number; avgChars?: number; avgWords?: number; textMessages?: number; reactions?: number }[];
    /** True when there were more groups than `limit`. */
    truncated: boolean;
    note?: string;
}

export interface PhrasesResult {
    words: PhraseCount[];
    pairs: PhraseCount[];
}

export interface PersonProfile {
    name: string;
    /** Generated, unofficial description based on the person's chat messages. */
    profile: string;
    basedOnMessages: number;
    /** Date of the last refresh (YYYY.MM.DD, Warsaw time). */
    updated: string;
}

export interface ProfilesResult {
    count: number;
    profiles: PersonProfile[];
    note?: string;
}

interface LengthSums {
    n: number;
    /** Characters, approximate words (spaces + 1) and number of non-empty text messages; image-only messages stay out of the averages. */
    chars: number;
    words: number;
    texts: number;
    /** Reactions received (only selected with `withReactions`). */
    rx?: number;
}

const LENGTH_COLUMNS = `SUM(LENGTH(m.content)) AS chars,
    SUM(CASE WHEN m.content <> '' THEN LENGTH(m.content) - LENGTH(REPLACE(m.content, ' ', '')) + 1 ELSE 0 END) AS words,
    SUM(m.content <> '') AS texts`;

const averages = (sum: LengthSums): { avgChars: number; avgWords: number; textMessages: number } => {
    const texts = sum.texts ?? 0;
    const round = (value: number) => Math.round(value * 10) / 10;
    return { avgChars: texts > 0 ? round((sum.chars ?? 0) / texts) : 0, avgWords: texts > 0 ? round((sum.words ?? 0) / texts) : 0, textMessages: texts };
};

const WEEKDAYS = ["poniedziałek", "wtorek", "środa", "czwartek", "piątek", "sobota", "niedziela"];

const timeBucket = (ms: number, groupBy: StatsGroup): string => {
    const [y, mo, d, hm] = formatWarsaw(ms).split(/[. ]/);
    if (groupBy === "month") return `${y}-${mo}`;
    if (groupBy === "hour") return `${hm.substring(0, 2)}:00`;
    if (groupBy === "weekday") return WEEKDAYS[(new Date(Date.UTC(+y, +mo - 1, +d)).getUTCDay() + 6) % 7];
    return `${y}-${mo}-${d}`;
};

export interface ChannelListing {
    id: string;
    name: string;
    parentName?: string;
    messages: number;
}

export interface QueryFilters {
    author?: string;
    /** Only messages that are explicit replies to a message written by this person. */
    replyTo?: string;
    /** Only messages whose text contains this emoji (Unicode, `:name:` or `<:name:id>`). */
    emoji?: string;
    /** Only messages that received this emoji as a reaction. */
    reaction?: string;
    /** Only voice messages (transcribed or not). */
    voice?: boolean;
    channel?: string;
    from?: string;
    to?: string;
}

export interface HistoryQueryOptions {
    excludedChannelIds: string[];
    selfId?: string;
    /** Server id for building jump links; without it results carry no `cite`. */
    guildId?: () => string | undefined;
}

const clamp = (value: number | undefined, fallback: number, max: number): number => {
    const n = Number.isFinite(value) ? Math.floor(value as number) : fallback;
    return Math.min(Math.max(n, 1), max);
};

/** Real name → every username/global name that maps to it (case-insensitive); unknown names match themselves. */
const nameEntries = (): [string, string][] => Object.entries(mapGlobalNameNameToRealName) as [string, string][];

const authorNamesFor = (input: string): string[] => {
    const wanted = input.trim().toLowerCase();
    const names = new Set<string>([input.trim()]);
    for (const [username, realName] of nameEntries()) {
        if (realName.toLowerCase() === wanted || username.toLowerCase() === wanted) {
            names.add(username);
            for (const [other, real] of nameEntries()) {
                if (real === realName) names.add(other);
            }
        }
    }
    return [...names];
};

const searchTokens = (text: string): string[] =>
    foldForSearch(text)
        .split(/[^\p{L}\p{N}]+/u)
        .filter(t => t.length > 0)
        .slice(0, LIMITS.queryTokens);

/** Turns free text into a safe FTS5 query: every word becomes a quoted prefix term, all must match. */
export const buildFtsQuery = (text: string, join: "AND" | "OR" = "AND"): string | null => {
    const tokens = searchTokens(text);
    return tokens.length ? tokens.map(t => `"${t}"*`).join(join === "OR" ? " OR " : " ") : null;
};

/** Lowercase, diacritics-free copy of the text with exactly the same length, for locating search terms. */
const foldSameLength = (text: string): string =>
    Array.from(text, c => (c.normalize("NFD").replace(/\p{M}/gu, "")[0] ?? c).toLowerCase().replace("ł", "l")[0] ?? c).join("");

/** Shortens a message to `textChars`; when `terms` are given and the first hit lies beyond the beginning, keeps the hit visible. */
const clip = (text: string, terms: string[], maxChars: number = LIMITS.textChars): string => {
    if (text.length <= maxChars) return text;
    const folded = foldSameLength(text);
    const hits = terms.map(t => folded.indexOf(foldSameLength(t))).filter(i => i >= 0);
    const first = hits.length ? Math.min(...hits) : 0;
    if (first < maxChars - 80) return `${cutText(text, maxChars)}…`;
    let start = Math.max(0, first - 150);
    if (/[\uDC00-\uDFFF]/.test(text[start] ?? "")) start++;
    const end = start + maxChars;
    return `…${cutText(text.substring(start), maxChars)}${end < text.length ? "…" : ""}`;
};

export interface AwardMessage {
    id: string;
    channelId: string;
    /** Real first name (nick map applied). */
    author: string;
    createdAt: number;
    text: string;
    /** Real name of the author of the message this one replies to (when that message is archived). */
    replyTo?: string;
    isVoice: boolean;
    /** Image descriptions / voice transcripts / attachment markers stored with the message ("" when none). */
    attachments?: string;
    /** Keys of the emoji used in the text. */
    emoji: string[];
}

/** What one person did before the window: used for "went quiet" and "came back" awards. */
export interface AwardActivity {
    /** Messages in the 30 days before the window. */
    prior30: number;
    /** Time of the last message before the window. */
    lastBefore: number;
}

export interface AwardSource {
    /** Start of the window, ms. */
    since: number;
    messages: AwardMessage[];
    activity: Map<string, AwardActivity>;
    /** Reaction counts per message id (emoji key → count). */
    reactions: Map<string, Record<string, number>>;
    /** Markdown link to a message, or undefined when the server id is unknown. */
    link: (m: AwardMessage) => string | undefined;
}

/**
 * Read-only access to the message archive for the model's tools. Opens its own `readonly` connection, runs only
 * parameterized SELECTs, caps result sizes and always hides excluded channels.
 */
export class HistoryQuery {
    private db: Database.Database;
    private excluded: string[];
    private selfId?: string;
    private guildId?: () => string | undefined;
    /** Messages with an id at or above this are hidden (the question being answered and anything newer). */
    private cutoffId?: bigint;
    /** Short tokens for the links handed to the model; one registry per scoped view (= per question). */
    private cites = new CiteRegistry();

    constructor(file: string, options: HistoryQueryOptions) {
        this.guildId = options.guildId;
        this.db = new Database(file, { readonly: true, fileMustExist: true });
        this.db.pragma("query_only = ON");
        this.db.pragma("busy_timeout = 5000");
        this.excluded = options.excludedChannelIds;
        this.selfId = options.selfId;
    }

    close(): void {
        this.db.close();
    }

    /**
     * A view over the same connection that hides the given message and everything newer (Discord ids grow with time).
     * The model already sees the question in its context; archived copies would only pollute search hits, links and counts.
     */
    scoped(beforeMessageId: string): HistoryQuery {
        const cites = { value: new CiteRegistry() };
        if (!/^\d+$/.test(beforeMessageId)) return Object.create(this, { cites }) as HistoryQuery;
        return Object.create(this, { cutoffId: { value: BigInt(beforeMessageId) }, cites }) as HistoryQuery;
    }

    /** Channel and attachment text of one message, or null when it is not in the archive or hidden (excluded channel, scoped cutoff, technical). */
    locate(id: string): { channelId: string; attachmentsText: string } | null {
        if (!/^\d+$/.test(id)) return null;
        const hidden = this.excludedClause("m");
        const row = this.db
            .prepare(`SELECT m.channel_id, m.attachments_text FROM messages m WHERE m.id = ? AND m.is_technical = 0 ${hidden.sql}`)
            .get(id, ...hidden.params) as { channel_id: string; attachments_text: string | null } | undefined;
        return row ? { channelId: row.channel_id, attachmentsText: row.attachments_text ?? "" } : null;
    }

    /** Turns the `{cN}` tokens the model pasted from tool results into message links. */
    expandCites(text: string): string {
        return this.cites.expand(text);
    }

    /** Words must all match; if nothing matches, falls back to any of the words. Bot messages are skipped unless an author is given or `includeBots` is set. */
    search(args: QueryFilters & { query: string; limit?: number; includeBots?: boolean; sort?: SearchSort }): QueryResult {
        const fts = buildFtsQuery(args.query ?? "");
        if (!fts) return this.empty("Puste zapytanie — podaj co najmniej jedno słowo do wyszukania.");
        const limit = clamp(args.limit, LIMITS.searchDefault, LIMITS.searchMax);
        const filter = this.filters(args, "m");
        if (typeof filter === "string") return this.empty(filter);
        const skipBots = !args.includeBots && !args.author?.trim() ? " AND m.is_bot = 0" : "";
        const sort: SearchSort = args.sort === "newest" ? "newest" : "relevance";
        const order = sort === "newest" ? "m.created_at DESC, CAST(m.id AS INTEGER) DESC" : "bm25(messages_fts), m.created_at DESC";
        const where = `messages_fts MATCH ? ${filter.sql}${skipBots}`;
        const run = (match: string) => this.db
            .prepare(`SELECT m.* FROM messages_fts f JOIN messages m ON m.seq = f.rowid WHERE ${where} ORDER BY ${order} LIMIT ?`)
            .all(match, ...filter.params, limit + 1) as any[];
        const countAll = (match: string) => (this.db
            .prepare(`SELECT COUNT(*) AS c FROM messages_fts f JOIN messages m ON m.seq = f.rowid WHERE ${where}`)
            .get(match, ...filter.params) as { c: number }).c;
        const terms = searchTokens(args.query);
        let match = fts;
        let rows = run(match);
        let note: string | undefined;
        if (rows.length === 0 && terms.length > 1) {
            match = buildFtsQuery(args.query, "OR")!;
            rows = run(match);
            if (rows.length > 0) note = "Żadna wiadomość nie zawiera wszystkich słów naraz — pokazuję wiadomości z którymkolwiek ze słów, najlepiej dopasowane najpierw.";
        }
        const result = this.render(rows, limit, terms);
        const matches = rows.length > limit ? countAll(match) : rows.length;
        const times = rows.slice(0, result.count).map(r => r.created_at as number);
        const span = times.length > 0 ? { oldest: formatWarsaw(Math.min(...times)), newest: formatWarsaw(Math.max(...times)) } : undefined;
        if (sort === "relevance" && matches > result.count) {
            note = `${note ? note + " " : ""}Wyniki są wg trafności, a nie wg daty (${result.count} z ${matches} pasujących). Pytanie o 'ostatnie/obecne/teraz' wymaga sort=newest albo zakresu dat.`;
        }
        return { ...result, ...(note ? { note } : null), sort, matches, ...(span ? { span } : null) };
    }

    /** Messages in a time range (Warsaw time), shown oldest first; when the range holds more than `limit`: the earliest ones, or with `newest` the latest ones. */
    range(args: QueryFilters & { limit?: number; newest?: boolean }): QueryResult {
        const limit = clamp(args.limit, LIMITS.rangeDefault, LIMITS.rangeMax);
        const filter = this.filters(args, "m");
        if (typeof filter === "string") return this.empty(filter);
        const direction = args.newest ? "DESC" : "ASC";
        const rows = this.db
            .prepare(`SELECT m.* FROM messages m WHERE 1 = 1 ${filter.sql}
                ORDER BY m.created_at ${direction}, CAST(m.id AS INTEGER) ${direction} LIMIT ?`)
            .all(...filter.params, limit + 1);
        const result = this.render(rows as any[], limit, [], LIMITS.rangeTextChars);
        if (args.newest) {
            // Older messages beyond the limit are expected here; flag only a cut caused by the size budget.
            result.truncated = result.count < Math.min(rows.length, limit);
            result.messages.reverse();
        } else if (rows.length > limit && result.count > 0) {
            const total = (this.db.prepare(`SELECT COUNT(*) AS c FROM messages m WHERE 1 = 1 ${filter.sql}`).get(...filter.params) as { c: number }).c;
            const last = (rows as any[])[result.count - 1].created_at as number;
            return {
                ...result,
                matches: total,
                span: { oldest: formatWarsaw((rows as any[])[0].created_at), newest: formatWarsaw(last) },
                note: `Zakres zawiera ${total} wiadomości, a pokazano tylko najwcześniejsze ${result.count} (do ${formatWarsaw(last)}). Reszta jest później i jej nie widzisz: zawęź from/to (z godziną, YYYY-MM-DDTHH:MM) albo kanał, żeby ją zobaczyć, i nie wyciągaj wniosków o końcu tego zakresu.`,
            };
        }
        return result;
    }

    /** `before` messages preceding and `after` following the given message in its channel, plus the message itself. */
    around(args: { messageId: string; before?: number; after?: number }): QueryResult {
        const before = Math.min(Math.max(Math.floor(args.before ?? 5), 0), LIMITS.aroundMax);
        const after = Math.min(Math.max(Math.floor(args.after ?? 5), 0), LIMITS.aroundMax);
        const hidden = this.excludedClause("m");
        const anchor = this.db
            .prepare(`SELECT m.* FROM messages m WHERE m.id = ? ${hidden.sql}`)
            .get(String(args.messageId), ...hidden.params) as any;
        if (!anchor) return this.empty("Nie znaleziono wiadomości o takim identyfikatorze.");
        const order = "ORDER BY m.created_at, CAST(m.id AS INTEGER)";
        const key = "(m.created_at < @t OR (m.created_at = @t AND CAST(m.id AS INTEGER) < @n))";
        const keyAfter = "(m.created_at > @t OR (m.created_at = @t AND CAST(m.id AS INTEGER) > @n))";
        const bind: Record<string, unknown> = { t: anchor.created_at, n: BigInt(anchor.id), c: anchor.channel_id };
        const cut = this.cutoffSql(bind);
        const prior = this.db
            .prepare(`SELECT * FROM (SELECT m.* FROM messages m WHERE m.channel_id = @c AND m.is_technical = 0 AND ${key} ${cut}
                ORDER BY m.created_at DESC, CAST(m.id AS INTEGER) DESC LIMIT ${before}) m ${order}`)
            .all(bind);
        const next = this.db
            .prepare(`SELECT m.* FROM messages m WHERE m.channel_id = @c AND m.is_technical = 0 AND ${keyAfter} ${cut}
                ${order} LIMIT ${after}`)
            .all(bind);
        return this.render([...prior, anchor, ...next] as any[], before + after + 1, [], LIMITS.rangeTextChars);
    }

    /**
     * The conversation a message belongs to: neighbouring messages of the same channel with no gap longer than `gapMinutes`.
     * When the conversation exceeds `limit`, a window centred on the message is returned; `conversation` always describes the whole thing.
     */
    conversation(args: { messageId: string; gapMinutes?: number; limit?: number }): QueryResult & { conversation?: ConversationInfo } {
        const gapMs = clamp(args.gapMinutes, LIMITS.conversationGapDefault, LIMITS.conversationGapMax) * 60_000;
        const limit = clamp(args.limit, LIMITS.conversationDefault, LIMITS.rangeMax);
        const hidden = this.excludedClause("m");
        const anchor = this.db.prepare(`SELECT m.* FROM messages m WHERE m.id = ? ${hidden.sql}`).get(String(args.messageId), ...hidden.params) as any;
        if (!anchor) return this.empty("Nie znaleziono wiadomości o takim identyfikatorze.");

        const bind: Record<string, unknown> = { t: anchor.created_at, n: BigInt(anchor.id), c: anchor.channel_id, cap: LIMITS.conversationScan };
        const cut = this.cutoffSql(bind);
        const side = (before: boolean): any[] => {
            const cmp = before ? "<" : ">";
            const dir = before ? "DESC" : "ASC";
            const rows = this.db
                .prepare(`SELECT m.* FROM messages m WHERE m.channel_id = @c AND m.is_technical = 0
                    AND (m.created_at ${cmp} @t OR (m.created_at = @t AND CAST(m.id AS INTEGER) ${cmp} @n)) ${cut}
                    ORDER BY m.created_at ${dir}, CAST(m.id AS INTEGER) ${dir} LIMIT @cap`)
                .all(bind) as any[];
            const kept: any[] = [];
            let prev = anchor.created_at;
            for (const r of rows) {
                if (Math.abs(r.created_at - prev) > gapMs) break;
                kept.push(r);
                prev = r.created_at;
            }
            return kept;
        };
        const prior = side(true);
        const next = side(false);

        const total = prior.length + 1 + next.length;
        let before = prior.length;
        let after = next.length;
        if (total > limit) {
            const others = limit - 1;
            before = Math.min(prior.length, Math.floor(others / 2));
            after = Math.min(next.length, others - before);
            before = Math.min(prior.length, others - after);
        }
        const first = prior.length ? prior[prior.length - 1] : anchor;
        const last = next.length ? next[next.length - 1] : anchor;
        const shown = [...prior.slice(0, before).reverse(), anchor, ...next.slice(0, after)];
        const result = this.render(shown, shown.length, [], LIMITS.rangeTextChars);
        const scanCut = prior.length >= LIMITS.conversationScan || next.length >= LIMITS.conversationScan;
        return {
            ...result,
            truncated: result.truncated || total > limit,
            conversation: { start: formatWarsaw(first.created_at), end: formatWarsaw(last.created_at), messages: total, gapMinutes: gapMs / 60_000, ...(scanCut ? { atLeast: true } : null) },
        };
    }

    /**
     * Message counts grouped by author, channel or Warsaw-time bucket. Counts only human messages unless `includeBots`
     * is set (or an author filter is given), and respects the same filters and hidden channels as the other queries.
     */
    stats(args: QueryFilters & { groupBy?: string; query?: string; includeBots?: boolean; sort?: string; limit?: number; withLength?: boolean; withReactions?: boolean }): StatsResult {
        const groupBy = (STATS_GROUPS as readonly string[]).includes(args.groupBy ?? "") ? (args.groupBy as StatsGroup) : "none";
        const limit = clamp(args.limit, LIMITS.statsDefault, LIMITS.statsMax);
        const filter = this.filters(args, "m");
        if (typeof filter === "string") return { timezone: WARSAW_TZ, total: 0, groupBy, groups: [], truncated: false, note: filter };

        let from = "messages m";
        const params: (string | number | bigint)[] = [];
        let match = "";
        if (args.query?.trim()) {
            const fts = buildFtsQuery(args.query);
            if (!fts) return { timezone: WARSAW_TZ, total: 0, groupBy, groups: [], truncated: false, note: "Puste zapytanie — podaj co najmniej jedno słowo albo pomiń query." };
            from = "messages_fts f JOIN messages m ON m.seq = f.rowid";
            match = "AND messages_fts MATCH ?";
            params.push(fts);
        }
        const skipBots = !args.includeBots && !args.author?.trim() ? " AND m.is_bot = 0" : "";
        const where = `WHERE 1 = 1 ${match} ${filter.sql}${skipBots}`;
        params.push(...filter.params);

        const withLength = args.withLength === true || args.sort === "length";
        const withReactions = args.withReactions === true || args.sort === "reactions";
        const reactionKey = args.reaction?.trim() ? emojiKeyFromInput(args.reaction) : null;
        const reactionsSql = `SUM((SELECT COALESCE(SUM(x.n), 0) FROM reactions x WHERE x.message_id = m.id${reactionKey ? " AND x.emoji = ? COLLATE NOCASE" : ""})) AS rx`;
        const columns = `${LENGTH_COLUMNS}${withReactions ? `, ${reactionsSql}` : ""}`;
        const columnParams = withReactions && reactionKey ? [reactionKey] : [];
        const totals = this.db.prepare(`SELECT COUNT(*) AS n, MIN(m.created_at) AS first, MAX(m.created_at) AS last, ${columns} FROM ${from} ${where}`).get(...columnParams, ...params) as LengthSums & { first: number | null; last: number | null };
        const emojiKey = args.emoji?.trim() ? emojiKeyFromInput(args.emoji) : null;
        const emojiUses = emojiKey && totals.n > 0 ? (this.db.prepare(`SELECT SUM((SELECT COALESCE(SUM(x.n), 0) FROM message_emoji x WHERE x.message_id = m.id AND x.emoji = ? COLLATE NOCASE)) AS uses FROM ${from} ${where}`).get(emojiKey, ...params) as { uses: number | null }).uses ?? 0 : undefined;
        const base = {
            timezone: WARSAW_TZ,
            total: totals.n,
            ...(emojiUses !== undefined ? { emojiUses } : null),
            groupBy,
            ...(totals.n > 0 ? { first: formatWarsaw(totals.first!), last: formatWarsaw(totals.last!) } : null),
            ...(withLength && totals.n > 0 ? averages(totals) : null),
            ...(withReactions && totals.n > 0 ? { reactions: totals.rx ?? 0 } : null),
        };
        if (groupBy === "none" || totals.n === 0) return { ...base, groups: [], truncated: false };

        if (groupBy === "emoji" || groupBy === "reaction") {
            const table = groupBy === "emoji" ? "message_emoji" : "reactions";
            const rows = this.db.prepare(`SELECT e.emoji AS key, SUM(e.n) AS uses FROM ${from} JOIN ${table} e ON e.message_id = m.id ${where} GROUP BY e.emoji`).all(...params) as { key: string; uses: number }[];
            const totalUses = rows.reduce((sum, r) => sum + r.uses, 0);
            const ranked = rows
                .map(r => ({ key: r.key, count: r.uses, share: Math.round((r.uses / totalUses) * 1000) / 10 }))
                .sort((a, b) => b.count - a.count || a.key.localeCompare(b.key));
            return { ...base, totalUses, groups: ranked.slice(0, limit), truncated: ranked.length > limit };
        }

        const sums = new Map<string, LengthSums>();
        const add = (key: string, row: LengthSums) => {
            const sum = sums.get(key) ?? { n: 0, chars: 0, words: 0, texts: 0, rx: 0 };
            sum.rx = (sum.rx ?? 0) + (row.rx ?? 0);
            sum.n += row.n;
            sum.chars += row.chars ?? 0;
            sum.words += row.words ?? 0;
            sum.texts += row.texts ?? 0;
            sums.set(key, sum);
        };

        if (groupBy === "author") {
            const rows = this.db.prepare(`SELECT m.author_id AS id, MAX(m.author_name) AS name, COUNT(*) AS n, ${columns} FROM ${from} ${where} GROUP BY m.author_id`).all(...columnParams, ...params) as (LengthSums & { id: string; name: string })[];
            for (const r of rows) add(r.id === this.selfId ? "Marvin" : mapGlobalNameNameToRealName[r.name], r);
        } else if (groupBy === "channel") {
            const rows = this.db.prepare(`SELECT m.channel_id AS id, COUNT(*) AS n, ${columns} FROM ${from} ${where} GROUP BY m.channel_id`).all(...columnParams, ...params) as (LengthSums & { id: string })[];
            const named = this.db.prepare("SELECT c.name, p.name AS parent FROM channels c LEFT JOIN channels p ON p.id = c.parent_id WHERE c.id = ?");
            for (const r of rows) {
                const c = named.get(r.id) as { name: string | null; parent: string | null } | undefined;
                add(c?.parent ? `${c.name ?? r.id} (wątek w #${c.parent})` : (c?.name ?? r.id), r);
            }
        } else {
            // Buckets are whole UTC hours (Warsaw offsets are whole hours), then folded into Warsaw-time days/months/etc.
            const rows = this.db.prepare(`SELECT m.created_at / 3600000 AS h, COUNT(*) AS n, ${columns} FROM ${from} ${where} GROUP BY h`).all(...columnParams, ...params) as (LengthSums & { h: number })[];
            for (const r of rows) add(timeBucket(r.h * 3600000, groupBy), r);
        }

        const sortBy = args.sort === "count" || args.sort === "key" || args.sort === "length" || args.sort === "reactions" ? args.sort : (["month", "weekday", "hour"].includes(groupBy) ? "key" : "count");
        let groups = [...sums].map(([key, sum]) => ({ key, count: sum.n, share: Math.round((sum.n / totals.n) * 1000) / 10, ...(withLength ? averages(sum) : null), ...(withReactions ? { reactions: sum.rx ?? 0 } : null) }));
        if (sortBy === "reactions") {
            groups.sort((a, b) => (b.reactions ?? 0) - (a.reactions ?? 0) || b.count - a.count || a.key.localeCompare(b.key));
        } else if (sortBy === "length") {
            groups.sort((a, b) => (b.avgChars ?? 0) - (a.avgChars ?? 0) || b.count - a.count || a.key.localeCompare(b.key));
        } else if (sortBy === "key") {
            groups.sort(groupBy === "weekday" ? (a, b) => WEEKDAYS.indexOf(a.key) - WEEKDAYS.indexOf(b.key) : (a, b) => a.key.localeCompare(b.key));
        } else {
            groups.sort((a, b) => b.count - a.count || a.key.localeCompare(b.key));
        }
        const truncated = groups.length > limit;
        groups = groups.slice(0, limit);
        return { ...base, groups, truncated };
    }

    /** Messages that received the most reactions (humans' messages unless an author or `includeBots` is given); with a `reaction` filter ranked by that emoji only. */
    topReacted(args: QueryFilters & { limit?: number; includeBots?: boolean }): QueryResult {
        const limit = clamp(args.limit, 5, 20);
        const filter = this.filters(args, "m");
        if (typeof filter === "string") return this.empty(filter);
        const key = args.reaction?.trim() ? emojiKeyFromInput(args.reaction) : null;
        const skipBots = !args.includeBots && !args.author?.trim() ? " AND m.is_bot = 0" : "";
        const rows = this.db
            .prepare(`SELECT m.*, SUM(r.n) AS rx FROM messages m JOIN reactions r ON r.message_id = m.id
                WHERE 1 = 1 ${filter.sql}${skipBots}${key ? " AND r.emoji = ? COLLATE NOCASE" : ""}
                GROUP BY m.id ORDER BY rx DESC, m.created_at DESC LIMIT ?`)
            .all(...filter.params, ...(key ? [key] : []), limit + 1) as any[];
        const counts = new Map<string, number>(rows.map(r => [r.id as string, r.rx as number]));
        const result = this.render(rows, limit);
        if (result.count === 0) return { ...result, note: "Nie znaleziono wiadomości z reakcjami dla tych filtrów (reakcje są zapisane tylko dla zaimportowanych wiadomości)." };
        return { ...result, messages: result.messages.map(m => ({ ...m, reactionCount: counts.get(m.id) })) };
    }

    /** Raw material for the summary awards: human messages of a time window with their reactions (excluded channels hidden). */
    awardSource(sinceMs: number, untilMs: number, limit = 3000): AwardSource {
        const hidden = this.excludedClause("m");
        const rows = this.db
            .prepare(`SELECT m.id, m.channel_id, m.author_name, m.content, m.attachments_text, m.created_at,
                    (SELECT r.author_name FROM messages r WHERE r.id = m.reply_to_id) AS reply_author
                FROM messages m
                WHERE m.is_bot = 0 AND m.is_technical = 0 AND m.created_at > ? AND m.created_at <= ? ${hidden.sql}
                ORDER BY m.created_at ASC LIMIT ?`)
            .all(sinceMs, untilMs, ...hidden.params, limit) as any[];
        const messages: AwardMessage[] = rows.map(r => ({
            id: r.id,
            channelId: r.channel_id,
            author: mapGlobalNameNameToRealName[r.author_name],
            createdAt: r.created_at,
            text: this.cleanText(r.content ?? ""),
            ...(r.reply_author ? { replyTo: mapGlobalNameNameToRealName[r.reply_author] } : null),
            isVoice: /\[Głosówka|voice-message\.ogg/.test(r.attachments_text ?? ""),
            attachments: (r.attachments_text ?? "").trim(),
            emoji: [...extractEmoji(r.content ?? "").keys()],
        }));
        const activity = new Map<string, AwardActivity>();
        const before = this.db
            .prepare(`SELECT m.author_name, COUNT(CASE WHEN m.created_at > ? THEN 1 END) AS prior30, MAX(m.created_at) AS last_before
                FROM messages m
                WHERE m.is_bot = 0 AND m.is_technical = 0 AND m.created_at <= ? ${hidden.sql}
                GROUP BY m.author_name`)
            .all(sinceMs - 30 * 86_400_000, sinceMs, ...hidden.params) as any[];
        for (const r of before) {
            const name = mapGlobalNameNameToRealName[r.author_name];
            const known = activity.get(name);
            activity.set(name, { prior30: (known?.prior30 ?? 0) + r.prior30, lastBefore: Math.max(known?.lastBefore ?? 0, r.last_before) });
        }
        const reactions = new Map<string, Record<string, number>>();
        for (let i = 0; i < messages.length; i += 500) {
            for (const [id, counts] of this.reactionsFor(messages.slice(i, i + 500).map(m => m.id))) reactions.set(id, counts);
        }
        const link = (m: AwardMessage): string | undefined => {
            const guild = this.guildId?.();
            if (!guild) return undefined;
            const [y, mo, d, hm] = formatWarsaw(m.createdAt).split(/[. ]/);
            return `[${d}.${mo}.${y} ${hm}](<https://discord.com/channels/${guild}/${m.channelId}/${m.id}>)`;
        };
        return { since: sinceMs, messages, activity, reactions, link };
    }

    /** Most common words and word pairs in human messages matching the filters (links, mentions and filler words ignored). */
    phrases(args: QueryFilters & { words?: number; pairs?: number }): PhrasesResult {
        const filter = this.filters(args, "m");
        if (typeof filter === "string") return { words: [], pairs: [] };
        const counter = new PhraseCounter();
        const rows = this.db.prepare(`SELECT m.content FROM messages m WHERE m.is_bot = 0 ${filter.sql}`).iterate(...filter.params) as IterableIterator<{ content: string }>;
        for (const r of rows) counter.add(r.content);
        return { words: counter.top("words", args.words ?? 10, 3), pairs: counter.top("pairs", args.pairs ?? 5, 3) };
    }

    /** Generated profile of one person (real name or any of their usernames), or of everyone when no person is given. */
    profiles(person?: string): ProfilesResult {
        const rows = this.db.prepare("SELECT name, summary, brief, message_count, updated_at FROM profiles ORDER BY message_count DESC").all() as any[];
        const all: PersonProfile[] = rows.map(r => ({ name: r.name, profile: r.summary, basedOnMessages: r.message_count, updated: formatWarsaw(r.updated_at).substring(0, 10) }));
        const wanted = person?.trim();
        if (!wanted) {
            if (all.length === 0) return { count: 0, profiles: [], note: "Profile osób jeszcze nie zostały wygenerowane." };
            // Everyone at once would be tens of thousands of characters; the short versions fit, the full one comes with a name.
            const briefs = all.map((p, i) => ({ ...p, profile: rows[i].brief || p.profile }));
            return { count: all.length, profiles: briefs, note: "To skrócone wersje; pełny profil jednej osoby dostaniesz, podając jej imię w parametrze person." };
        }
        const names = new Set([wanted, mapGlobalNameNameToRealName[wanted]].map(n => n.toLowerCase()));
        const found = all.filter(p => names.has(p.name.toLowerCase()));
        if (found.length > 0) return { count: found.length, profiles: found };
        return { count: 0, profiles: [], note: `Brak profilu dla "${wanted}". Profile mają: ${all.map(p => p.name).join(", ") || "nikt (jeszcze nie wygenerowano)"}.` };
    }

    listChannels(): ChannelListing[] {
        const hidden = this.excludedClause("c", "id");
        const rows = this.db
            .prepare(`SELECT c.id, c.name, p.name AS parent_name,
                    (SELECT COUNT(*) FROM messages m WHERE m.channel_id = c.id) AS n
                FROM channels c LEFT JOIN channels p ON p.id = c.parent_id
                WHERE 1 = 1 ${hidden.sql}
                ORDER BY n DESC LIMIT 200`)
            .all(...hidden.params) as any[];
        return rows
            .filter(r => r.n > 0)
            .map(r => ({ id: r.id, name: r.name ?? r.id, ...(r.parent_name ? { parentName: r.parent_name } : {}), messages: r.n }));
    }

    /** Date of the oldest archived message that tools can see (DD.MM.YYYY, Warsaw time), or undefined for an empty archive. */
    archiveStart(): string | undefined {
        const hidden = this.excludedClause("m");
        const row = this.db.prepare(`SELECT MIN(m.created_at) AS first FROM messages m WHERE m.is_technical = 0 ${hidden.sql}`).get(...hidden.params) as { first: number | null };
        if (row.first === null) return undefined;
        const [y, mo, d] = formatWarsaw(row.first).split(/[. ]/);
        return `${d}.${mo}.${y}`;
    }

    /** Discord id per real first name (nick map applied) of everyone recently active in the archive, for pinging; Marvin himself is left out. */
    personIds(options: { minMessages?: number; activeDays?: number; now?: number } = {}): Record<string, string> {
        const { minMessages = 30, activeDays = 180, now = Date.now() } = options;
        const hidden = this.excludedClause("m");
        const rows = this.db
            .prepare(`SELECT m.author_id, m.author_name, COUNT(*) AS n, MAX(m.created_at) AS last FROM messages m
                WHERE m.is_technical = 0 ${hidden.sql} GROUP BY m.author_id, m.author_name`)
            .all(...hidden.params) as { author_id: string; author_name: string; n: number; last: number }[];
        const perId = new Map<string, { name: string; n: number; last: number; top: number }>();
        for (const r of rows) {
            if (r.author_id === this.selfId || r.author_name === "Deleted User") continue;
            const entry = perId.get(r.author_id) ?? { name: r.author_name, n: 0, last: 0, top: 0 };
            entry.n += r.n;
            entry.last = Math.max(entry.last, r.last);
            if (r.n > entry.top) { entry.top = r.n; entry.name = r.author_name; }
            perId.set(r.author_id, entry);
        }
        const best = new Map<string, { id: string; n: number }>();
        for (const [id, e] of perId) {
            if (e.n < minMessages || e.last < now - activeDays * 86_400_000) continue;
            const name = mapGlobalNameNameToRealName[e.name];
            if (!best.has(name) || best.get(name)!.n < e.n) best.set(name, { id, n: e.n });
        }
        return Object.fromEntries([...best].map(([name, v]) => [name, v.id]));
    }

    private empty(note: string): QueryResult {
        return { timezone: WARSAW_TZ, count: 0, truncated: false, messages: [], note };
    }

    /** SQL fragment hiding excluded channels and threads of excluded channels. */
    private excludedClause(alias: string, idColumn = "channel_id"): { sql: string; params: (string | bigint)[] } {
        const sql: string[] = [];
        const params: (string | bigint)[] = [];
        if (this.excluded.length > 0) {
            const marks = this.excluded.map(() => "?").join(",");
            sql.push(`AND ${alias}.${idColumn} NOT IN (${marks}) AND (${alias}.parent_id IS NULL OR ${alias}.parent_id NOT IN (${marks}))`);
            params.push(...this.excluded, ...this.excluded);
        }
        if (this.cutoffId !== undefined && idColumn === "channel_id") {
            sql.push(`AND CAST(${alias}.id AS INTEGER) < ?`);
            params.push(this.cutoffId);
        }
        return { sql: sql.join(" "), params };
    }

    /** Extra condition (named parameter `@cut`) for queries that walk from an anchor message instead of using `excludedClause`. */
    private cutoffSql(bind: Record<string, unknown>, alias = "m"): string {
        if (this.cutoffId === undefined) return "";
        bind.cut = this.cutoffId;
        return `AND CAST(${alias}.id AS INTEGER) < @cut`;
    }

    /** WHERE fragment for author / channel / date filters; a string result is a message to show the model instead. */
    private filters(f: QueryFilters, alias: string): { sql: string; params: (string | number | bigint)[] } | string {
        const parts: string[] = [`${alias}.is_technical = 0`];
        const params: (string | number | bigint)[] = [];

        if (f.author?.trim()) {
            const names = authorNamesFor(f.author);
            parts.push(`${alias}.author_name COLLATE NOCASE IN (${names.map(() => "?").join(",")})`);
            params.push(...names);
        }
        if (f.replyTo?.trim()) {
            const names = authorNamesFor(f.replyTo);
            parts.push(`EXISTS (SELECT 1 FROM messages r WHERE r.id = ${alias}.reply_to_id AND r.author_name COLLATE NOCASE IN (${names.map(() => "?").join(",")}))`);
            params.push(...names);
        }
        for (const [value, table] of [[f.emoji, "message_emoji"], [f.reaction, "reactions"]] as const) {
            if (!value?.trim()) continue;
            const key = emojiKeyFromInput(value);
            if (!key) return `Nie rozpoznaję emoji "${value}". Podaj emoji (np. 😂) albo nazwę emoji serwera (np. :pepe:).`;
            parts.push(`EXISTS (SELECT 1 FROM ${table} x WHERE x.message_id = ${alias}.id AND x.emoji = ? COLLATE NOCASE)`);
            params.push(key);
        }
        if (f.voice === true) {
            parts.push(`(instr(${alias}.attachments_text, '[Głosówka') > 0 OR instr(${alias}.attachments_text, 'voice-message.ogg') > 0)`);
        }
        if (f.channel?.trim()) {
            const wanted = f.channel.trim().replace(/^#/, "");
            const key = foldSameLength(wanted);
            const all = this.db.prepare("SELECT id, name, parent_id FROM channels").all() as { id: string; name: string | null; parent_id: string | null }[];
            const direct = new Set(all.filter(c => c.id === wanted || (c.name !== null && foldSameLength(c.name) === key)).map(c => c.id));
            const ids = all.filter(c => direct.has(c.id) || (c.parent_id !== null && direct.has(c.parent_id))).map(c => c.id);
            if (ids.length === 0) return `Nie znam kanału "${wanted}". Użyj listy kanałów.`;
            parts.push(`${alias}.channel_id IN (${ids.map(() => "?").join(",")})`);
            params.push(...ids);
        }
        if (f.from) {
            const from = parseWarsaw(f.from);
            if (from === null) return `Niepoprawna data "from": "${f.from}". Format: YYYY-MM-DD lub YYYY-MM-DDTHH:MM (czas warszawski).`;
            parts.push(`${alias}.created_at >= ?`);
            params.push(from);
        }
        if (f.to) {
            const to = parseWarsaw(f.to, true);
            if (to === null) return `Niepoprawna data "to": "${f.to}". Format: YYYY-MM-DD lub YYYY-MM-DDTHH:MM (czas warszawski).`;
            parts.push(`${alias}.created_at < ?`);
            params.push(to);
        }

        const hidden = this.excludedClause(alias);
        return { sql: `AND ${parts.join(" AND ")} ${hidden.sql}`, params: [...params, ...hidden.params] };
    }

    private render(rows: any[], limit: number, terms: string[] = [], maxChars: number = LIMITS.textChars): QueryResult {
        const overLimit = rows.length > limit;
        const channelNames = new Map<string, string>();
        const nameOf = (id: string) => {
            if (!channelNames.has(id)) {
                const r = this.db.prepare("SELECT name FROM channels WHERE id = ?").get(id) as { name: string | null } | undefined;
                channelNames.set(id, r?.name ?? id);
            }
            return channelNames.get(id)!;
        };

        const guild = this.guildId?.();
        const reactions = this.reactionsFor(rows.slice(0, limit).map(r => r.id as string));
        const messages: HistoryMessage[] = [];
        let chars = 0;
        let budgetHit = false;
        for (const r of rows.slice(0, limit)) {
            const text = this.cleanText(renderBody({ content: r.content, embedsText: r.embeds_text, attachmentsText: r.attachments_text }));
            const clipped = clip(text, terms, maxChars);
            const time = formatWarsaw(r.created_at);
            const [y, mo, d, hm] = time.split(/[. ]/);
            const message: HistoryMessage = {
                id: r.id,
                channel: nameOf(r.channel_id),
                author: r.author_id === this.selfId ? "Marvin" : mapGlobalNameNameToRealName[r.author_name],
                time,
                text: clipped,
                ...(reactions.has(r.id) ? { reactions: reactions.get(r.id) } : null),
                ...(guild ? { cite: this.cites.add(`[${d}.${mo}.${y} ${hm}](<https://discord.com/channels/${guild}/${r.channel_id}/${r.id}>)`) } : null),
            };
            const size = JSON.stringify(message).length;
            if (chars + size > LIMITS.totalChars) { budgetHit = true; break; }
            chars += size;
            messages.push(message);
        }
        return { timezone: WARSAW_TZ, count: messages.length, truncated: overLimit || budgetHit, messages };
    }

    private reactionsFor(ids: string[]): Map<string, Record<string, number>> {
        const result = new Map<string, Record<string, number>>();
        if (ids.length === 0) return result;
        const rows = this.db.prepare(`SELECT message_id, emoji, n FROM reactions WHERE message_id IN (${ids.map(() => "?").join(",")}) ORDER BY n DESC, emoji`).all(...ids) as { message_id: string; emoji: string; n: number }[];
        for (const r of rows) result.set(r.message_id, { ...result.get(r.message_id), [r.emoji]: r.n });
        return result;
    }

    /** Replaces `<@id>` / `<@!id>` mentions with names and `<#id>` with channel names. */
    private cleanText(text: string): string {
        return text
            .replace(/<a?:(\w+):\d+>/g, ":$1:")
            .replace(/<@!?(\d+)>/g, (_, id: string) => {
                if (id === this.selfId) return "@Marvin";
                const r = this.db.prepare("SELECT author_name FROM messages WHERE author_id = ? LIMIT 1").get(id) as { author_name: string } | undefined;
                return `@${r ? mapGlobalNameNameToRealName[r.author_name] : "ktoś"}`;
            })
            .replace(/<#(\d+)>/g, (_, id: string) => {
                const r = this.db.prepare("SELECT name FROM channels WHERE id = ?").get(id) as { name: string | null } | undefined;
                return `#${r?.name ?? "kanał"}`;
            });
    }
}
