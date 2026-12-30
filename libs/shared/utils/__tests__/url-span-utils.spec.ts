import {
  CANONICAL_ISO_COUNTRY_NAMES,
  ISO3_TO_ISO2,
  extractMentionedCountryIso2,
  resolveCountryIso2,
  resolveCountryIso2Candidates,
  safeDecodePercent,
  scanMentionedCountries,
  scanUrlSpans,
  stripUrlSpans,
  trimTrailingChars,
} from '../src/lib';

describe('url-span-utils and country-codes', () => {
  describe('scanUrlSpans / stripUrlSpans', () => {
    it('handles userinfo before bracketed IPv6, IDN, percent-encoded hosts, and CJK/symbol delimiters', () => {
      const sample = 'See https://user@[2606:4700::1]/$IT and https://b\u00fccher.de/Iran';
      const spans = scanUrlSpans(sample);
      expect(spans.map((s) => sample.slice(s.start, s.end))).toEqual([
        'https://user@[2606:4700::1]/$IT',
        'https://b\u00fccher.de/Iran',
      ]);
      expect(stripUrlSpans('https://user@[2606:4700::1]/$IT')).toBe(' ');
      expect(stripUrlSpans('https://example.com,$BTC')).toBe(' ,$BTC');
      expect(stripUrlSpans('[chart](https://x.com/a)$PEPE')).toBe('[chart]( )$PEPE');
      expect(
        scanUrlSpans('https://example.com\u3001https://cloudflare.com').map((s) =>
          'https://example.com\u3001https://cloudflare.com'.slice(s.start, s.end),
        ),
      ).toEqual(['https://example.com', 'https://cloudflare.com']);
      expect(
        scanUrlSpans('https://example.com%2Fpath').map((s) =>
          'https://example.com%2Fpath'.slice(s.start, s.end),
        ),
      ).toEqual(['https://example.com']);
      // RFC 3986 userinfo '!', Unicode/symbol IDN labels, full-width/CJK path breaks, and balanced []/{}.
      expect(
        scanUrlSpans('https://a!b@example.com/Iran/$IT').map((s) =>
          'https://a!b@example.com/Iran/$IT'.slice(s.start, s.end),
        ),
      ).toEqual(['https://a!b@example.com/Iran/$IT']);
      expect(
        scanUrlSpans('https://\u2603.net/$IT').map((s) =>
          'https://\u2603.net/$IT'.slice(s.start, s.end),
        ),
      ).toEqual(['https://\u2603.net/$IT']);
      for (const sep of ['\uFF1B', '\uFF01', '\uFF1F', '\u3011', '\u300B', '\u300F', '\u3001']) {
        const text = `https://example.com/a${sep}https://site.net/path`;
        expect(scanUrlSpans(text).map((s) => text.slice(s.start, s.end))).toEqual([
          'https://example.com/a',
          'https://site.net/path',
        ]);
      }
      expect(stripUrlSpans('https://example.com/api?filter[a]=1&q={id}')).toBe(' ');
      expect(stripUrlSpans('[https://example.com/a]')).toBe('[ ]');
      expect(stripUrlSpans('{https://example.com/a}')).toBe('{ }');
      // Trailing emojis/symbols stop bare-host URLs cleanly while symbol IDNs keep working (Claude P2-4).
      for (const [input, expected] of [
        ['https://example.com\u{1F6A8}', ['https://example.com']],
        ['https://1.1.1.1\u{1F6A8}', ['https://1.1.1.1']],
        ['https://example.com\u2705Iran outage', ['https://example.com']],
        [
          'https://reuters.com\u{1F449}https://site.net',
          ['https://reuters.com', 'https://site.net'],
        ],
        ['https://\u2603.net/$IT', ['https://\u2603.net/$IT']],
        ["https://example.org/O'Reilly/Iran/$IT", ["https://example.org/O'Reilly/Iran/$IT"]],
        ["'https://example.org/path'", ['https://example.org/path']],
        ["'https://example.org/path'$BTC", ['https://example.org/path']],
      ] as const) {
        expect(scanUrlSpans(input).map((s) => input.slice(s.start, s.end))).toEqual(expected);
      }
      // O(n) trailing symbol trimming (Codex P2-7) while keeping symbol IDN labels intact.
      const emojiBurst = `https://1.1.1.1${'\u{1F6A8}'.repeat(8_000)}`;
      const tSymStart = Date.now();
      expect(scanUrlSpans(emojiBurst)).toEqual([{ start: 0, end: 15 }]);
      expect(Date.now() - tSymStart).toBeLessThan(1500);
      expect(
        scanUrlSpans('https://\u2764\uFE0F.ws/path').map((s) =>
          'https://\u2764\uFE0F.ws/path'.slice(s.start, s.end),
        ),
      ).toEqual(['https://\u2764\uFE0F.ws/path']);
    });
  });

  describe('safeDecodePercent / trimTrailingChars', () => {
    it('retains valid ASCII escapes adjacent to invalid UTF-8 bytes and trims trailing chars in O(n)', () => {
      expect(safeDecodePercent('%FF%3A%3Affff%3A8.8.8.8')).toBe('\uFFFD::ffff:8.8.8.8');
      expect(safeDecodePercent('whois+8.8.8.8%20ok')).toBe('whois 8.8.8.8 ok');
      const t0 = Date.now();
      expect(trimTrailingChars(`x${'.'.repeat(64_000)}`, '.,;')).toBe('x');
      expect(Date.now() - t0).toBeLessThan(1500);
    });
  });

  describe('resolveCountryIso2', () => {
    it('maps every canonical country name without retired-code overwrites and resolves common aliases', () => {
      for (const [code, name] of Object.entries(CANONICAL_ISO_COUNTRY_NAMES)) {
        expect(resolveCountryIso2(name)).toBe(code.toLowerCase());
      }
      expect(resolveCountryIso2('United Kingdom')).toBe('gb');
      expect(resolveCountryIso2('France')).toBe('fr');
      expect(resolveCountryIso2('Serbia')).toBe('rs');
      expect(resolveCountryIso2('Benin')).toBe('bj');
      expect(resolveCountryIso2('Burkina Faso')).toBe('bf');
      expect(resolveCountryIso2('Timor-Leste')).toBe('tl');
      expect(resolveCountryIso2('Myanmar')).toBe('mm');
      expect(resolveCountryIso2('Palestine')).toBe('ps');
      expect(resolveCountryIso2('Hong Kong')).toBe('hk');
      expect(resolveCountryIso2('Czech Republic')).toBe('cz');
      expect(resolveCountryIso2('Ivory Coast')).toBe('ci');
      expect(resolveCountryIso2('Bosnia & Herzegovina')).toBe('ba');
      expect(resolveCountryIso2('Bosnia and Herzegovina')).toBe('ba');
      expect(resolveCountryIso2('Trinidad & Tobago')).toBe('tt');
      expect(resolveCountryIso2('Trinidad and Tobago')).toBe('tt');
      expect(resolveCountryIso2('Republic of Iraq')).toBe('iq');
      expect(resolveCountryIso2('IQ')).toBeNull();
      expect(resolveCountryIso2('IQ', { allowTwoLetterCode: true })).toBe('iq');
      expect(resolveCountryIso2('Republic of Congo')).toBeNull();
      expect(resolveCountryIso2('Republic of Korea')).toBe('kr');
      expect(resolveCountryIso2('The Netherlands')).toBe('nl');
      expect(resolveCountryIso2('The Gambia')).toBe('gm');
      expect(resolveCountryIso2('The Bahamas')).toBe('bs');
      expect(resolveCountryIso2("People's Republic of China")).toBe('cn');
      expect(resolveCountryIso2('Britain')).toBe('gb');
      expect(resolveCountryIso2('America')).toBe('us');
      expect(resolveCountryIso2('Macau')).toBe('mo');
      expect(resolveCountryIso2('Swaziland')).toBe('sz');
      expect(resolveCountryIso2('Cabo Verde')).toBe('cv');
      expect(resolveCountryIso2('Holy See')).toBe('va');
      expect(resolveCountryIso2('Korea, Republic of')).toBe('kr');
      expect(resolveCountryIso2('St. Lucia')).toBe('lc');
      expect(resolveCountryIso2('St Kitts and Nevis')).toBe('kn');
      expect(resolveCountryIso2('State of Georgia')).toBeNull();
      expect(resolveCountryIso2('The State of Georgia')).toBeNull();
      expect(resolveCountryIso2('Republic of Georgia')).toBe('ge');

      expect(extractMentionedCountryIso2('Republic of China')).toEqual(['tw']);
      expect(extractMentionedCountryIso2("People's Republic of China")).toEqual(['cn']);
      expect(extractMentionedCountryIso2('Congo-Kinshasa')).toEqual(['cd']);
      expect(extractMentionedCountryIso2('Bosnia & Herzegovina')).toEqual(['ba']);
      expect(extractMentionedCountryIso2('St. Lucia')).toEqual(['lc']);
      expect(extractMentionedCountryIso2('Trinidad & Tobago')).toEqual(['tt']);
      expect(extractMentionedCountryIso2('State of Georgia')).toEqual([]);
      expect(extractMentionedCountryIso2('South America')).toEqual([]);
      expect(extractMentionedCountryIso2('Korea')).toEqual([]);
      expect(extractMentionedCountryIso2('America')).toEqual([]);
      expect(extractMentionedCountryIso2('DPRK')).toEqual(['kp']);
      expect(extractMentionedCountryIso2('Main St. Martin Luther King')).toEqual([]);
      expect(extractMentionedCountryIso2('New Britain, Connecticut outage')).toEqual([]);

      // Alpha-3 round-trip and candidate-set resolution (Codex P1-4, Claude P2-3).
      for (const [iso3, iso2] of Object.entries(ISO3_TO_ISO2)) {
        expect(resolveCountryIso2(iso3, { allowThreeLetterCode: true })).toBe(iso2.toLowerCase());
      }
      expect(resolveCountryIso2('IRQ', { allowThreeLetterCode: true })).toBe('iq');
      expect([...(resolveCountryIso2Candidates('Korea') ?? [])].sort()).toEqual(['kp', 'kr']);
      expect([...(resolveCountryIso2Candidates('Congo') ?? [])].sort()).toEqual(['cd', 'cg']);
      expect([...(resolveCountryIso2Candidates('Iraqi', { includeDemonyms: true }) ?? [])]).toEqual(
        ['iq'],
      );
      expect(resolveCountryIso2('Hong Kong SAR China')).toBe('hk');
      expect(resolveCountryIso2('Macao SAR China')).toBe('mo');

      // Prototype-safe lookups (Codex P2-15), expanded demonyms, and span-consuming scanMentionedCountries.
      for (const protoKey of ['constructor', 'toString', '__proto__']) {
        expect(
          resolveCountryIso2Candidates(protoKey, {
            allowTwoLetterCode: true,
            allowThreeLetterCode: true,
            includeDemonyms: true,
          }),
        ).toBeNull();
      }
      expect([
        ...(resolveCountryIso2Candidates('Bangladeshi', { includeDemonyms: true }) ?? []),
      ]).toEqual(['bd']);
      for (const [territory, iso] of [
        ['French Polynesia', 'pf'],
        ['American Samoa', 'as'],
        ['British Indian Ocean Territory', 'io'],
        ['French Southern Territories', 'tf'],
        ['British Virgin Islands', 'vg'],
        ['French Guiana', 'gf'],
      ] as const) {
        expect(scanMentionedCountries(territory)).toEqual({ codes: [iso], unmatchedTokens: [] });
      }
      // R17 demonyms & plural demonyms (Claude P2-5).
      expect(
        [...(resolveCountryIso2Candidates('Dominican', { includeDemonyms: true }) ?? [])].sort(),
      ).toEqual(['dm', 'do']);
      expect([
        ...(resolveCountryIso2Candidates('Papua New Guinean', { includeDemonyms: true }) ?? []),
      ]).toEqual(['pg']);
      expect([
        ...(resolveCountryIso2Candidates('Philippine', { includeDemonyms: true }) ?? []),
      ]).toEqual(['ph']);
      expect([
        ...(resolveCountryIso2Candidates('Turkmenistani', { includeDemonyms: true }) ?? []),
      ]).toEqual(['tm']);
      expect([
        ...(resolveCountryIso2Candidates('Iraqis', { includeDemonyms: true }) ?? []),
      ]).toEqual(['iq']);
      // R18 noun & variant demonyms (plural lookup supported automatically).
      for (const [term, expected] of [
        ['Swedes', ['se']],
        ['Danes', ['dk']],
        ['Poles', ['pl']],
        ['Turks', ['tr']],
        ['Finns', ['fi']],
        ['Spaniards', ['es']],
        ['Britons', ['gb']],
        ['Brits', ['gb']],
        ['Icelanders', ['is']],
        ['Koreans', ['kp', 'kr']],
        ['Congolese', ['cd', 'cg']],
      ] as const) {
        expect(
          [...(resolveCountryIso2Candidates(term, { includeDemonyms: true }) ?? [])].sort(),
        ).toEqual(expected);
      }
      for (const excluded of ['English', 'Dane', 'pole', 'Finn', 'Brit']) {
        expect(resolveCountryIso2Candidates(excluded, { includeDemonyms: true })).toBeNull();
      }
      // R20 short initialisms & standalone uppercase US (Codex P2-13).
      expect(extractMentionedCountryIso2('Internet outage in the U.S.')).toEqual(['us']);
      expect(extractMentionedCountryIso2('U.S.A. routing update')).toEqual(['us']);
      expect(extractMentionedCountryIso2('U.K. broadband disruption')).toEqual(['gb']);
      expect(extractMentionedCountryIso2('U.A.E. telecom outage')).toEqual(['ae']);
      expect(extractMentionedCountryIso2('Internet outage in the US')).toEqual(['us']);
      expect(extractMentionedCountryIso2('OUTAGE IN THE US')).toEqual(['us']);
      expect(extractMentionedCountryIso2('U.S. Virgin Islands internet outage')).toEqual(['vi']);
      expect(extractMentionedCountryIso2('Georgia US')).toEqual([]);
      expect(extractMentionedCountryIso2('Georgia U.S.')).toEqual([]);
      expect(extractMentionedCountryIso2('Tell us about Iran')).toEqual(['ir']);
      expect(extractMentionedCountryIso2('TELL US ABOUT OUTAGE')).toEqual([]);
      expect(extractMentionedCountryIso2('$US 50')).toEqual([]);
      expect(extractMentionedCountryIso2('US$50')).toEqual([]);
      expect(extractMentionedCountryIso2('50 million US dollars')).toEqual([]);
      // R21 punctuation & case-insensitive US suffix guards (Codex P2-4, Claude P2-7).
      expect(extractMentionedCountryIso2('The outage hit the US.')).toEqual(['us']);
      expect(extractMentionedCountryIso2('Internet outage in the US.')).toEqual(['us']);
      expect(extractMentionedCountryIso2('Internet outage in US Virgin Islands')).toEqual(['vi']);
      expect(extractMentionedCountryIso2('Internet outage cost 50 million US Dollars')).toEqual([]);
      expect(extractMentionedCountryIso2('Internet outage, US GDP unchanged')).toEqual([]);
    });
  });
});
