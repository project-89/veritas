/**
 * Canonical ISO-3166-1 alpha-2 country name table shared across plugins and analysis services.
 * Avoids relying on raw Intl.DisplayNames enumeration alone (which emits retired/alias codes
 * like UK, FX, YU, DY, HV, and TP that collide with canonical GB, FR, RS, BJ, BF, and TL).
 */
export const CANONICAL_ISO_COUNTRY_NAMES: Readonly<Record<string, string>> = {
  AD: 'Andorra',
  AE: 'United Arab Emirates',
  AF: 'Afghanistan',
  AG: 'Antigua and Barbuda',
  AI: 'Anguilla',
  AL: 'Albania',
  AM: 'Armenia',
  AO: 'Angola',
  AQ: 'Antarctica',
  AR: 'Argentina',
  AS: 'American Samoa',
  AT: 'Austria',
  AU: 'Australia',
  AW: 'Aruba',
  AX: 'Aland Islands',
  AZ: 'Azerbaijan',
  BA: 'Bosnia and Herzegovina',
  BB: 'Barbados',
  BD: 'Bangladesh',
  BE: 'Belgium',
  BF: 'Burkina Faso',
  BG: 'Bulgaria',
  BH: 'Bahrain',
  BI: 'Burundi',
  BJ: 'Benin',
  BL: 'Saint Barthelemy',
  BM: 'Bermuda',
  BN: 'Brunei',
  BO: 'Bolivia',
  BQ: 'Caribbean Netherlands',
  BR: 'Brazil',
  BS: 'Bahamas',
  BT: 'Bhutan',
  BV: 'Bouvet Island',
  BW: 'Botswana',
  BY: 'Belarus',
  BZ: 'Belize',
  CA: 'Canada',
  CC: 'Cocos Islands',
  CD: 'Democratic Republic of the Congo',
  CF: 'Central African Republic',
  CG: 'Republic of the Congo',
  CH: 'Switzerland',
  CI: "Cote d'Ivoire",
  CK: 'Cook Islands',
  CL: 'Chile',
  CM: 'Cameroon',
  CN: 'China',
  CO: 'Colombia',
  CR: 'Costa Rica',
  CU: 'Cuba',
  CV: 'Cape Verde',
  CW: 'Curacao',
  CX: 'Christmas Island',
  CY: 'Cyprus',
  CZ: 'Czechia',
  DE: 'Germany',
  DJ: 'Djibouti',
  DK: 'Denmark',
  DM: 'Dominica',
  DO: 'Dominican Republic',
  DZ: 'Algeria',
  EC: 'Ecuador',
  EE: 'Estonia',
  EG: 'Egypt',
  EH: 'Western Sahara',
  ER: 'Eritrea',
  ES: 'Spain',
  ET: 'Ethiopia',
  FI: 'Finland',
  FJ: 'Fiji',
  FK: 'Falkland Islands',
  FM: 'Micronesia',
  FO: 'Faroe Islands',
  FR: 'France',
  GA: 'Gabon',
  GB: 'United Kingdom',
  GD: 'Grenada',
  GE: 'Georgia',
  GF: 'French Guiana',
  GG: 'Guernsey',
  GH: 'Ghana',
  GI: 'Gibraltar',
  GL: 'Greenland',
  GM: 'Gambia',
  GN: 'Guinea',
  GP: 'Guadeloupe',
  GQ: 'Equatorial Guinea',
  GR: 'Greece',
  GS: 'South Georgia and the South Sandwich Islands',
  GT: 'Guatemala',
  GU: 'Guam',
  GW: 'Guinea-Bissau',
  GY: 'Guyana',
  HK: 'Hong Kong',
  HM: 'Heard Island and McDonald Islands',
  HN: 'Honduras',
  HR: 'Croatia',
  HT: 'Haiti',
  HU: 'Hungary',
  ID: 'Indonesia',
  IE: 'Ireland',
  IL: 'Israel',
  IM: 'Isle of Man',
  IN: 'India',
  IO: 'British Indian Ocean Territory',
  IQ: 'Iraq',
  IR: 'Iran',
  IS: 'Iceland',
  IT: 'Italy',
  JE: 'Jersey',
  JM: 'Jamaica',
  JO: 'Jordan',
  JP: 'Japan',
  KE: 'Kenya',
  KG: 'Kyrgyzstan',
  KH: 'Cambodia',
  KI: 'Kiribati',
  KM: 'Comoros',
  KN: 'Saint Kitts and Nevis',
  KP: 'North Korea',
  KR: 'South Korea',
  KW: 'Kuwait',
  KY: 'Cayman Islands',
  KZ: 'Kazakhstan',
  LA: 'Laos',
  LB: 'Lebanon',
  LC: 'Saint Lucia',
  LI: 'Liechtenstein',
  LK: 'Sri Lanka',
  LR: 'Liberia',
  LS: 'Lesotho',
  LT: 'Lithuania',
  LU: 'Luxembourg',
  LV: 'Latvia',
  LY: 'Libya',
  MA: 'Morocco',
  MC: 'Monaco',
  MD: 'Moldova',
  ME: 'Montenegro',
  MF: 'Saint Martin',
  MG: 'Madagascar',
  MH: 'Marshall Islands',
  MK: 'North Macedonia',
  ML: 'Mali',
  MM: 'Myanmar',
  MN: 'Mongolia',
  MO: 'Macao',
  MP: 'Northern Mariana Islands',
  MQ: 'Martinique',
  MR: 'Mauritania',
  MS: 'Montserrat',
  MT: 'Malta',
  MU: 'Mauritius',
  MV: 'Maldives',
  MW: 'Malawi',
  MX: 'Mexico',
  MY: 'Malaysia',
  MZ: 'Mozambique',
  NA: 'Namibia',
  NC: 'New Caledonia',
  NE: 'Niger',
  NF: 'Norfolk Island',
  NG: 'Nigeria',
  NI: 'Nicaragua',
  NL: 'Netherlands',
  NO: 'Norway',
  NP: 'Nepal',
  NR: 'Nauru',
  NU: 'Niue',
  NZ: 'New Zealand',
  OM: 'Oman',
  PA: 'Panama',
  PE: 'Peru',
  PF: 'French Polynesia',
  PG: 'Papua New Guinea',
  PH: 'Philippines',
  PK: 'Pakistan',
  PL: 'Poland',
  PM: 'Saint Pierre and Miquelon',
  PN: 'Pitcairn Islands',
  PR: 'Puerto Rico',
  PS: 'Palestine',
  PT: 'Portugal',
  PW: 'Palau',
  PY: 'Paraguay',
  QA: 'Qatar',
  RE: 'Reunion',
  RO: 'Romania',
  RS: 'Serbia',
  RU: 'Russia',
  RW: 'Rwanda',
  SA: 'Saudi Arabia',
  SB: 'Solomon Islands',
  SC: 'Seychelles',
  SD: 'Sudan',
  SE: 'Sweden',
  SG: 'Singapore',
  SH: 'Saint Helena',
  SI: 'Slovenia',
  SJ: 'Svalbard and Jan Mayen',
  SK: 'Slovakia',
  SL: 'Sierra Leone',
  SM: 'San Marino',
  SN: 'Senegal',
  SO: 'Somalia',
  SR: 'Suriname',
  SS: 'South Sudan',
  ST: 'Sao Tome and Principe',
  SV: 'El Salvador',
  SX: 'Sint Maarten',
  SY: 'Syria',
  SZ: 'Eswatini',
  TC: 'Turks and Caicos Islands',
  TD: 'Chad',
  TF: 'French Southern Territories',
  TG: 'Togo',
  TH: 'Thailand',
  TJ: 'Tajikistan',
  TK: 'Tokelau',
  TL: 'Timor-Leste',
  TM: 'Turkmenistan',
  TN: 'Tunisia',
  TO: 'Tonga',
  TR: 'Turkey',
  TT: 'Trinidad and Tobago',
  TV: 'Tuvalu',
  TW: 'Taiwan',
  TZ: 'Tanzania',
  UA: 'Ukraine',
  UG: 'Uganda',
  UM: 'United States Minor Outlying Islands',
  US: 'United States',
  UY: 'Uruguay',
  UZ: 'Uzbekistan',
  VA: 'Vatican City',
  VC: 'Saint Vincent and the Grenadines',
  VE: 'Venezuela',
  VG: 'British Virgin Islands',
  VI: 'U.S. Virgin Islands',
  VN: 'Vietnam',
  VU: 'Vanuatu',
  WF: 'Wallis and Futuna',
  WS: 'Samoa',
  XK: 'Kosovo',
  YE: 'Yemen',
  YT: 'Mayotte',
  ZA: 'South Africa',
  ZM: 'Zambia',
  ZW: 'Zimbabwe',
};

export const SHARED_COUNTRY_NAME_ALIASES: Readonly<Record<string, string>> = {
  usa: 'US',
  us: 'US',
  'u s': 'US',
  'u s a': 'US',
  'united states of america': 'US',
  america: 'US',
  uk: 'GB',
  britain: 'GB',
  'great britain': 'GB',
  england: 'GB',
  'czech republic': 'CZ',
  turkiye: 'TR',
  uae: 'AE',
  holland: 'NL',
  'ivory coast': 'CI',
  'cote d ivoire': 'CI',
  drc: 'CD',
  'dr congo': 'CD',
  'democratic republic of congo': 'CD',
  'congo democratic republic of the': 'CD',
  'congo republic of the': 'CG',
  'congo kinshasa': 'CD',
  'congo brazzaville': 'CG',
  'republic of georgia': 'GE',
  'tbilisi georgia': 'GE',
  'republic of iraq': 'IQ',
  'republic of korea': 'KR',
  'korea republic of': 'KR',
  "democratic people's republic of korea": 'KP',
  'democratic peoples republic of korea': 'KP',
  "korea democratic people's republic of": 'KP',
  'korea democratic peoples republic of': 'KP',
  dprk: 'KP',
  'russian federation': 'RU',
  'islamic republic of iran': 'IR',
  'iran islamic republic of': 'IR',
  'syrian arab republic': 'SY',
  burma: 'MM',
  myanmar: 'MM',
  macau: 'MO',
  swaziland: 'SZ',
  'cabo verde': 'CV',
  'holy see': 'VA',
  vatican: 'VA',
  palestine: 'PS',
  'state of palestine': 'PS',
  'palestinian territories': 'PS',
  'hong kong': 'HK',
  'brunei darussalam': 'BN',
  'moldova republic of': 'MD',
  'tanzania united republic of': 'TZ',
  'united republic of tanzania': 'TZ',
  'bolivarian republic of venezuela': 'VE',
  'venezuela bolivarian republic of': 'VE',
  'bolivia plurinational state of': 'BO',
  'plurinational state of bolivia': 'BO',
  'micronesia federated states of': 'FM',
  'federated states of micronesia': 'FM',
  "lao people's democratic republic": 'LA',
  'lao peoples democratic republic': 'LA',
  macedonia: 'MK',
  'republic of north macedonia': 'MK',
  'taiwan province of china': 'TW',
  'republic of china': 'TW',
  "people's republic of china": 'CN',
  'peoples republic of china': 'CN',
  'viet nam': 'VN',
  'us virgin islands': 'VI',
  'u s virgin islands': 'VI',
  'guinea bissau': 'GW',
  'timor leste': 'TL',
};

const AMBIGUOUS_PREFIX_STRIP_BASES = new Set(['congo', 'korea', 'china', 'georgia']);
const OFFICIAL_PREFIX_RE =
  /^(?:islamic republic of|bolivarian republic of|federative republic of|federal republic of|peoples republic of|republic of|kingdom of|state of|commonwealth of)\s+/;

function normalizeCountryBaseText(raw: string): string {
  return raw
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[\u2018\u2019\u201A\u201B\u02BC\u2032`]/g, "'")
    .toLowerCase();
}

export function normalizeCountryLookupKey(raw: string): string {
  return normalizeCountryBaseText(raw.trim())
    .replace(/'/g, '')
    .replace(/&/g, ' and ')
    .replace(/(?<![a-z0-9])st\.?(?![a-z0-9])/g, 'saint')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

let cachedNameToIso2: Map<string, string> | null = null;

function getCountryNameToIso2Map(): Map<string, string> {
  if (cachedNameToIso2) return cachedNameToIso2;
  const map = new Map<string, string>();
  for (const [code, name] of Object.entries(CANONICAL_ISO_COUNTRY_NAMES)) {
    map.set(normalizeCountryLookupKey(name), code.toLowerCase());
  }
  for (const [alias, code] of Object.entries(SHARED_COUNTRY_NAME_ALIASES)) {
    map.set(normalizeCountryLookupKey(alias), code.toLowerCase());
  }

  // Supplement from Intl.DisplayNames strictly for canonical codes not already mapped.
  const displayNames =
    typeof Intl !== 'undefined' && typeof Intl.DisplayNames === 'function'
      ? new Intl.DisplayNames(['en'], { type: 'region' })
      : null;
  const hasLocale = typeof Intl !== 'undefined' && typeof Intl.Locale === 'function';
  if (displayNames && hasLocale) {
    for (let a = 65; a <= 90; a++) {
      for (let b = 65; b <= 90; b++) {
        const code = String.fromCharCode(a, b);
        try {
          if (new Intl.Locale(`und-${code}`).region !== code) continue;
        } catch {
          continue;
        }
        if (!(code in CANONICAL_ISO_COUNTRY_NAMES)) continue;
        const name = displayNames.of(code);
        if (!name || name.toUpperCase() === code) continue;
        const key = normalizeCountryLookupKey(name);
        if (key && !map.has(key)) {
          map.set(key, code.toLowerCase());
        }
      }
    }
  }

  cachedNameToIso2 = map;
  return map;
}

/**
 * Resolve a country name, alias, or (when `allowTwoLetterCode` is true) canonical ISO-3166-1 alpha-2
 * code to its lowercase two-letter canonical code.
 */
export function resolveCountryIso2(
  input: string | null | undefined,
  options: { allowTwoLetterCode?: boolean } = {},
): string | null {
  if (typeof input !== 'string') return null;
  const trimmed = input.trim();
  if (!trimmed) return null;

  if (options.allowTwoLetterCode && /^[A-Za-z]{2}$/.test(trimmed)) {
    const upper = trimmed.toUpperCase();
    if (upper in CANONICAL_ISO_COUNTRY_NAMES) {
      return upper.toLowerCase();
    }
  }

  const key = normalizeCountryLookupKey(trimmed);
  if (!key) return null;
  const map = getCountryNameToIso2Map();
  const direct = map.get(key);
  if (direct) return direct;

  const withoutThe = key.replace(/^the\s+/, '');
  if (withoutThe !== key) {
    const directNoThe = map.get(withoutThe);
    if (directNoThe) return directNoThe;
  }

  const stripped = withoutThe.replace(OFFICIAL_PREFIX_RE, '').replace(/^the\s+/, '').trim();
  if (stripped && stripped !== withoutThe && !AMBIGUOUS_PREFIX_STRIP_BASES.has(stripped)) {
    return map.get(stripped) ?? null;
  }
  return null;
}

const MAX_COUNTRY_SCAN_CHARS = 65_536;

// Phrases masked before free-text country extraction to prevent US state / region false hits.
const AMBIGUOUS_FREE_TEXT_PHRASES = [
  'jersey city',
  'new jersey',
  'new mexico',
  'northern ireland',
  'west virginia',
  'new england',
  'georgia tech',
  'atlanta georgia',
  'savannah georgia',
  'state of georgia',
  'georgia usa',
  'georgia us',
  'north america',
  'south america',
  'central america',
  'latin america',
  'bank of america',
];

const FREE_TEXT_EXCLUDED_COUNTRY_KEYS = new Set(['georgia', 'america', 'korea']);
const FREE_TEXT_ALLOWED_SHORT_KEYS = new Set(['usa', 'uk', 'drc', 'uae', 'dprk']);

function sliceOnWhitespaceBoundary(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  let end = maxLen;
  if (end > 0 && !/\s/.test(text[end - 1]!) && !/\s/.test(text[end]!)) {
    while (end > 0 && !/\s/.test(text[end - 1]!)) end--;
  }
  return text.slice(0, end);
}

function tokenizeCountryScanText(raw: string): string[] {
  const preBounded = sliceOnWhitespaceBoundary(raw, MAX_COUNTRY_SCAN_CHARS);
  const normalized = sliceOnWhitespaceBoundary(
    normalizeCountryBaseText(preBounded)
      .replace(/&/g, ' and ')
      .replace(/(?<![a-z0-9])st\.?(?![a-z0-9])/g, 'saint'),
    MAX_COUNTRY_SCAN_CHARS,
  );
  const rawTokens = normalized.match(/[a-z']+/g);
  if (!rawTokens) return [];
  const tokens: string[] = [];
  for (const tok of rawTokens) {
    let start = 0;
    let end = tok.length;
    while (start < end && tok[start] === "'") start++;
    while (end > start && tok[end - 1] === "'") end--;
    if (start >= end) continue;
    let cleaned = start === 0 && end === tok.length ? tok : tok.slice(start, end);
    if (cleaned.length > 2 && cleaned.endsWith("'s")) {
      cleaned = cleaned.slice(0, -2);
      let trimmedEnd = cleaned.length;
      while (trimmedEnd > 0 && cleaned[trimmedEnd - 1] === "'") trimmedEnd--;
      cleaned = trimmedEnd === cleaned.length ? cleaned : cleaned.slice(0, trimmedEnd);
    }
    cleaned = cleaned.replace(/'/g, '');
    if (cleaned) tokens.push(cleaned);
  }
  return tokens;
}

function matchesTokenSequenceAt(
  tokens: ReadonlyArray<string | null>,
  idx: number,
  phrase: ReadonlyArray<string>,
): boolean {
  if (idx + phrase.length > tokens.length) return false;
  for (let j = 0; j < phrase.length; j++) {
    if (tokens[idx + j] !== phrase[j]) return false;
  }
  return true;
}

let cachedAmbiguousByFirst: Map<string, string[][]> | null = null;
let cachedCountryByFirst: Map<string, Array<{ tokens: string[]; code: string }>> | null = null;

function getFreeTextCountryIndexes(): {
  ambiguousByFirst: Map<string, string[][]>;
  countryByFirst: Map<string, Array<{ tokens: string[]; code: string }>>;
} {
  if (cachedAmbiguousByFirst && cachedCountryByFirst) {
    return { ambiguousByFirst: cachedAmbiguousByFirst, countryByFirst: cachedCountryByFirst };
  }

  const ambiguousByFirst = new Map<string, string[][]>();
  for (const phrase of AMBIGUOUS_FREE_TEXT_PHRASES) {
    const phraseTokens = tokenizeCountryScanText(phrase);
    if (phraseTokens.length === 0) continue;
    const first = phraseTokens[0]!;
    const bucket = ambiguousByFirst.get(first) ?? [];
    bucket.push(phraseTokens);
    ambiguousByFirst.set(first, bucket);
  }
  for (const bucket of ambiguousByFirst.values()) {
    bucket.sort((a, b) => b.length - a.length || b.join(' ').length - a.join(' ').length);
  }

  const seenNormalizedCountryKeys = new Set<string>();
  const countryByFirst = new Map<string, Array<{ tokens: string[]; code: string }>>();
  const registerEntry = (name: string, code: string) => {
    const phraseTokens = tokenizeCountryScanText(name);
    if (phraseTokens.length === 0) return;
    const joined = phraseTokens.join(' ');
    if (FREE_TEXT_EXCLUDED_COUNTRY_KEYS.has(joined)) return;
    if (!(joined.length >= 4 || FREE_TEXT_ALLOWED_SHORT_KEYS.has(joined))) return;
    if (seenNormalizedCountryKeys.has(joined)) return;
    seenNormalizedCountryKeys.add(joined);
    const first = phraseTokens[0]!;
    const bucket = countryByFirst.get(first) ?? [];
    bucket.push({ tokens: phraseTokens, code: code.toLowerCase() });
    countryByFirst.set(first, bucket);
  };

  for (const [code, name] of Object.entries(CANONICAL_ISO_COUNTRY_NAMES)) {
    registerEntry(name, code);
  }
  for (const [alias, code] of Object.entries(SHARED_COUNTRY_NAME_ALIASES)) {
    registerEntry(alias, code);
  }
  for (const bucket of countryByFirst.values()) {
    bucket.sort(
      (a, b) =>
        b.tokens.length - a.tokens.length || b.tokens.join(' ').length - a.tokens.join(' ').length,
    );
  }

  cachedAmbiguousByFirst = ambiguousByFirst;
  cachedCountryByFirst = countryByFirst;
  return { ambiguousByFirst, countryByFirst };
}

/**
 * Extract canonical lowercase ISO-3166-1 alpha-2 country codes mentioned in free text,
 * masking ambiguous sub-national / regional phrases and matching longest country names first.
 */
export function extractMentionedCountryIso2(text: string): string[] {
  const { ambiguousByFirst, countryByFirst } = getFreeTextCountryIndexes();
  const found = new Set<string>();
  const tokens: Array<string | null> = tokenizeCountryScanText(text);

  // Pass 1: mask ambiguous sub-national / US-state / continental phrases with null sentinels.
  let i = 0;
  while (i < tokens.length) {
    const tok = tokens[i];
    const candidates = tok !== null && tok !== undefined ? ambiguousByFirst.get(tok) : undefined;
    let consumed = 0;
    if (candidates) {
      for (const phrase of candidates) {
        if (matchesTokenSequenceAt(tokens, i, phrase)) {
          consumed = phrase.length;
          break;
        }
      }
    }
    if (consumed > 0) {
      for (let j = 0; j < consumed; j++) tokens[i + j] = null;
      i += consumed;
    } else {
      i += 1;
    }
  }

  // Pass 2: match longest country names first and null-consume matched spans.
  i = 0;
  while (i < tokens.length) {
    const tok = tokens[i];
    const candidates = tok !== null && tok !== undefined ? countryByFirst.get(tok) : undefined;
    let matched: { tokens: string[]; code: string } | null = null;
    if (candidates) {
      for (const candidate of candidates) {
        if (matchesTokenSequenceAt(tokens, i, candidate.tokens)) {
          matched = candidate;
          break;
        }
      }
    }
    if (matched) {
      found.add(matched.code);
      for (let j = 0; j < matched.tokens.length; j++) tokens[i + j] = null;
      i += matched.tokens.length;
    } else {
      i += 1;
    }
  }

  return [...found];
}
