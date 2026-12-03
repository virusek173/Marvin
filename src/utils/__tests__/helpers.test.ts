import { pushWithLimit, parseContextTimestamp, splitForDiscord, moveCitesToLineStart, stripLeadingTimestampPrefix, shortenWebCitations, stripSystemIcons, stripSourceIcons, isSelfMentioned } from '../helpers';

describe('stripLeadingTimestampPrefix', () => {
    it('removes an echoed context prefix in the new and the old format', () => {
        expect(stripLeadingTimestampPrefix('Marvin (2026.10.03 12:17): Nic.')).toBe('Nic.');
        expect(stripLeadingTimestampPrefix('[2026.10.03 12:17] Marvin: Nic.')).toBe('Nic.');
        expect(stripLeadingTimestampPrefix('Marvin: Bo tak.')).toBe('Bo tak.');
        expect(stripLeadingTimestampPrefix('Marvinowi: tak')).toBe('Marvinowi: tak');
    });

    it('leaves ordinary replies alone', () => {
        expect(stripLeadingTimestampPrefix('Nic. A u Ciebie (dziś): spokój')).toBe('Nic. A u Ciebie (dziś): spokój');
        expect(stripLeadingTimestampPrefix('Zwykła odpowiedź')).toBe('Zwykła odpowiedź');
    });
});

describe('moveCitesToLineStart', () => {
    const link = '[01.10.2026 22:02](<https://discord.com/channels/1/2/3>)';

    it('moves a trailing link to the start of a bullet', () => {
        expect(moveCitesToLineStart(`- Olek kupił zebrafisza. Konkret dnia. ${link}`)).toBe(`- ${link} Olek kupił zebrafisza. Konkret dnia.`);
        expect(moveCitesToLineStart(`1. Coś się stało ${link}`)).toBe(`1. ${link} Coś się stało`);
        expect(moveCitesToLineStart(`Zwykła linia ${link}`)).toBe(`${link} Zwykła linia`);
    });

    it('leaves lines that already start with a link, have no link, or are only a link', () => {
        const ok = `- ${link} Olek pytał o rowery`;
        expect(moveCitesToLineStart(ok)).toBe(ok);
        expect(moveCitesToLineStart('- bez linku')).toBe('- bez linku');
        expect(moveCitesToLineStart(`- ${link}`)).toBe(`- ${link}`);
    });

    it('does not touch links in the middle of a sentence', () => {
        const mid = `- Zobacz ${link} i dalej tekst`;
        expect(moveCitesToLineStart(mid)).toBe(mid);
    });
});

describe('shortenWebCitations', () => {
    it('reduces web source links to the domain and leaves other text and message links alone', () => {
        expect(shortenWebCitations('Pada. ([tvp.info](https://www.tvp.info/1?utm_source=openai))  \nDalej ([wp.pl](http://wp.pl/a))')).toBe('Pada. (tvp.info)  \nDalej (wp.pl)');
        const cite = '- [01.10.2026 22:02](<https://discord.com/channels/1/2/3>) Olek';
        expect(shortenWebCitations(cite)).toBe(cite);
        expect(shortenWebCitations('Zwykły [link](https://x.pl) w tekście')).toBe('Zwykły [link](https://x.pl) w tekście');
    });
});

describe('source icons', () => {
    it('stripSystemIcons removes leading 🌐/🔗 but keeps 🖼️ and icons later in the text', () => {
        expect(stripSystemIcons('🌐 🔗 📦 Poznań')).toBe('Poznań');
        expect(stripSystemIcons('🖼️ Jeż')).toBe('🖼️ Jeż');
        expect(stripSystemIcons('Mapa 🌐 świata')).toBe('Mapa 🌐 świata');
    });

    it('stripSourceIcons removes all leading icons', () => {
        expect(stripSourceIcons('🌐 🔗 📦 🖼️ Poznań')).toBe('Poznań');
        expect(stripSourceIcons('Zwykły tekst')).toBe('Zwykły tekst');
    });
});

describe('splitForDiscord', () => {
    it('leaves a short reply untouched', () => {
        expect(splitForDiscord('krótko')).toEqual(['krótko']);
    });

    it('splits at line boundaries instead of mid-word, keeping every part within the limit', () => {
        const lines = Array.from({ length: 40 }, (_, i) => `- punkt ${i} ${'x'.repeat(40)}`);
        const parts = splitForDiscord(lines.join('\n'), 500, 10);
        expect(parts.length).toBeGreaterThan(1);
        expect(parts.every(p => p.length <= 500)).toBe(true);
        expect(parts.join('\n')).toBe(lines.join('\n'));
    });

    it('cuts a text without any boundary and caps the number of parts', () => {
        const parts = splitForDiscord('a'.repeat(5000), 1000, 3);
        expect(parts).toHaveLength(3);
        expect(parts.every(p => p.length <= 1000)).toBe(true);
    });
});

describe('parseContextTimestamp', () => {
    it('parses the leading timestamp prefix', () => {
        expect(parseContextTimestamp('[2026.09.29 18:53] Cezary: hej')).toEqual(new Date(2026, 8, 29, 18, 53));
        expect(parseContextTimestamp('Cezary (2026.09.29 18:53): hej')).toEqual(new Date(2026, 8, 29, 18, 53));
    });

    it('returns null when there is no prefix', () => {
        expect(parseContextTimestamp('bez daty')).toBeNull();
        expect(parseContextTimestamp(undefined)).toBeNull();
    });
});

describe('pushWithLimit', () => {
    it('should add items to array up to the limit', () => {
        const array: number[] = [];

        pushWithLimit(array, 1);
        expect(array).toEqual([1]);

        pushWithLimit(array, 2);
        expect(array).toEqual([1, 2]);
    });

    it('should remove oldest item when limit is reached', () => {
        const array: number[] = [];
        const limit = 3;

        pushWithLimit(array, 1, limit);
        pushWithLimit(array, 2, limit);
        pushWithLimit(array, 3, limit);
        pushWithLimit(array, 4, limit);

        expect(array).toEqual([2, 3, 4]);
    });

    it('should handle undefined/null items', () => {
        const array: any[] = [];

        pushWithLimit(array, undefined);
        expect(array).toEqual([]);

        pushWithLimit(array, null);
        expect(array).toEqual([]);
    });

    it('should use default limit of 10', () => {
        const array: number[] = [];

        for (let i = 1; i <= 11; i++) {
            pushWithLimit(array, i);
        }

        expect(array).toEqual([2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
    });
});

describe('isSelfMentioned', () => {
    it('reacts to the bot user and to its own bot role, not to other roles', () => {
        expect(isSelfMentioned('<@900> hej', '900', '555')).toBe(true);
        expect(isSelfMentioned('<@&555> ustaw przypomnienie', '900', '555')).toBe(true);
        expect(isSelfMentioned('<@900> <@&555> hej', '900', '555')).toBe(true);
        expect(isSelfMentioned('<@&777> zapraszamy', '900', '555')).toBe(false);
        expect(isSelfMentioned('<@&555> hej', '900', null)).toBe(false);
        expect(isSelfMentioned('zwykła wiadomość', '900', '555')).toBe(false);
    });
});
