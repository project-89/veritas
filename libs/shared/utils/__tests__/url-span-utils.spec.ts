import {
  CANONICAL_ISO_COUNTRY_NAMES,
  resolveCountryIso2,
  safeDecodePercent,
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
    });
  });

  describe('safeDecodePercent / trimTrailingChars', () => {
    it('retains valid ASCII escapes adjacent to invalid UTF-8 bytes and trims trailing chars in O(n)', () => {
      expect(safeDecodePercent('%FF%3A%3Affff%3A8.8.8.8')).toBe('\uFFFD::ffff:8.8.8.8');
      expect(safeDecodePercent('whois+8.8.8.8%20ok')).toBe('whois 8.8.8.8 ok');
      const t0 = Date.now();
      expect(trimTrailingChars(`x${'.'.repeat(64_000)}`, '.,;')).toBe('x');
      expect(Date.now() - t0).toBeLessThan(50);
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
    });
  });
});
