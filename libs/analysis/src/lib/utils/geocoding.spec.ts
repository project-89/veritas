import { geocodeFromText, resolveCountryCode, resolveCountryIso2 } from './geocoding';

describe('geocodeFromText', () => {
  it('finds a country named in a headline and returns coordinates', () => {
    const r = geocodeFromText('Protests erupt across France after new law');
    expect(r).not.toBeNull();
    expect(r?.label).toBe('France');
    expect(Number.isFinite(r?.lat)).toBe(true);
    expect(Number.isFinite(r?.lng)).toBe(true);
  });

  it('prefers the more specific (longer) country name', () => {
    const r = geocodeFromText('South Korea and North Korea resume talks');
    // Longest-first ordering means a multi-word name wins over a bare "Korea".
    expect(r?.label === 'South Korea' || r?.label === 'North Korea').toBe(true);
  });

  it('matches whole words only, not substrings', () => {
    // "Chinatown" must not match "China".
    expect(geocodeFromText('A festival in Chinatown')).toBeNull();
  });

  it('returns null when no country is present', () => {
    expect(geocodeFromText('Markets rally on tech earnings')).toBeNull();
    expect(geocodeFromText('')).toBeNull();
  });
});

describe('resolveCountryCode and resolveCountryIso2', () => {
  it('returns canonical ISO-2 codes for direct codes, full names, and aliases', () => {
    expect(resolveCountryCode('US')).toMatchObject({ code: 'US', label: 'United States' });
    expect(resolveCountryCode('Democratic Republic of Congo')).toMatchObject({
      code: 'CD',
      label: 'Democratic Republic of the Congo',
    });
    expect(resolveCountryCode('United Arab Emirates')).toMatchObject({
      code: 'AE',
      label: 'United Arab Emirates',
    });
    expect(resolveCountryIso2('us')).toBe('US');
    expect(resolveCountryIso2('Democratic Republic of Congo')).toBe('CD');
    expect(resolveCountryIso2('United Arab Emirates')).toBe('AE');
    expect(resolveCountryIso2('Unlisted Long Country Name Here')).toBeUndefined();
  });
});
