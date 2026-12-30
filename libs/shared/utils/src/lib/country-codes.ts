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
  'hong kong sar': 'HK',
  'hong kong sar china': 'HK',
  'hong kong special administrative region': 'HK',
  'macao sar': 'MO',
  'macau sar': 'MO',
  'macao sar china': 'MO',
  'macau sar china': 'MO',
  'macao special administrative region': 'MO',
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

export const ISO3_TO_ISO2: Readonly<Record<string, string>> = {
  ABW: 'AW',
  AFG: 'AF',
  AGO: 'AO',
  AIA: 'AI',
  ALA: 'AX',
  ALB: 'AL',
  AND: 'AD',
  ARE: 'AE',
  ARG: 'AR',
  ARM: 'AM',
  ASM: 'AS',
  ATA: 'AQ',
  ATF: 'TF',
  ATG: 'AG',
  AUS: 'AU',
  AUT: 'AT',
  AZE: 'AZ',
  BDI: 'BI',
  BEL: 'BE',
  BEN: 'BJ',
  BES: 'BQ',
  BFA: 'BF',
  BGD: 'BD',
  BGR: 'BG',
  BHR: 'BH',
  BHS: 'BS',
  BIH: 'BA',
  BLM: 'BL',
  BLR: 'BY',
  BLZ: 'BZ',
  BMU: 'BM',
  BOL: 'BO',
  BRA: 'BR',
  BRB: 'BB',
  BRN: 'BN',
  BTN: 'BT',
  BVT: 'BV',
  BWA: 'BW',
  CAF: 'CF',
  CAN: 'CA',
  CCK: 'CC',
  CHE: 'CH',
  CHL: 'CL',
  CHN: 'CN',
  CIV: 'CI',
  CMR: 'CM',
  COD: 'CD',
  COG: 'CG',
  COK: 'CK',
  COL: 'CO',
  COM: 'KM',
  CPV: 'CV',
  CRI: 'CR',
  CUB: 'CU',
  CUW: 'CW',
  CXR: 'CX',
  CYM: 'KY',
  CYP: 'CY',
  CZE: 'CZ',
  DEU: 'DE',
  DJI: 'DJ',
  DMA: 'DM',
  DNK: 'DK',
  DOM: 'DO',
  DZA: 'DZ',
  ECU: 'EC',
  EGY: 'EG',
  ERI: 'ER',
  ESH: 'EH',
  ESP: 'ES',
  EST: 'EE',
  ETH: 'ET',
  FIN: 'FI',
  FJI: 'FJ',
  FLK: 'FK',
  FRA: 'FR',
  FRO: 'FO',
  FSM: 'FM',
  GAB: 'GA',
  GBR: 'GB',
  GEO: 'GE',
  GGY: 'GG',
  GHA: 'GH',
  GIB: 'GI',
  GIN: 'GN',
  GLP: 'GP',
  GMB: 'GM',
  GNB: 'GW',
  GNQ: 'GQ',
  GRC: 'GR',
  GRD: 'GD',
  GRL: 'GL',
  GTM: 'GT',
  GUF: 'GF',
  GUM: 'GU',
  GUY: 'GY',
  HKG: 'HK',
  HMD: 'HM',
  HND: 'HN',
  HRV: 'HR',
  HTI: 'HT',
  HUN: 'HU',
  IDN: 'ID',
  IMN: 'IM',
  IND: 'IN',
  IOT: 'IO',
  IRL: 'IE',
  IRN: 'IR',
  IRQ: 'IQ',
  ISL: 'IS',
  ISR: 'IL',
  ITA: 'IT',
  JAM: 'JM',
  JEY: 'JE',
  JOR: 'JO',
  JPN: 'JP',
  KAZ: 'KZ',
  KEN: 'KE',
  KGZ: 'KG',
  KHM: 'KH',
  KIR: 'KI',
  KNA: 'KN',
  KOR: 'KR',
  KWT: 'KW',
  LAO: 'LA',
  LBN: 'LB',
  LBR: 'LR',
  LBY: 'LY',
  LCA: 'LC',
  LIE: 'LI',
  LKA: 'LK',
  LSO: 'LS',
  LTU: 'LT',
  LUX: 'LU',
  LVA: 'LV',
  MAC: 'MO',
  MAF: 'MF',
  MAR: 'MA',
  MCO: 'MC',
  MDA: 'MD',
  MDG: 'MG',
  MDV: 'MV',
  MEX: 'MX',
  MHL: 'MH',
  MKD: 'MK',
  MLI: 'ML',
  MLT: 'MT',
  MMR: 'MM',
  MNE: 'ME',
  MNG: 'MN',
  MNP: 'MP',
  MOZ: 'MZ',
  MRT: 'MR',
  MSR: 'MS',
  MTQ: 'MQ',
  MUS: 'MU',
  MWI: 'MW',
  MYS: 'MY',
  MYT: 'YT',
  NAM: 'NA',
  NCL: 'NC',
  NER: 'NE',
  NFK: 'NF',
  NGA: 'NG',
  NIC: 'NI',
  NIU: 'NU',
  NLD: 'NL',
  NOR: 'NO',
  NPL: 'NP',
  NRU: 'NR',
  NZL: 'NZ',
  OMN: 'OM',
  PAK: 'PK',
  PAN: 'PA',
  PCN: 'PN',
  PER: 'PE',
  PHL: 'PH',
  PLW: 'PW',
  PNG: 'PG',
  POL: 'PL',
  PRI: 'PR',
  PRK: 'KP',
  PRT: 'PT',
  PRY: 'PY',
  PSE: 'PS',
  PYF: 'PF',
  QAT: 'QA',
  REU: 'RE',
  ROU: 'RO',
  RUS: 'RU',
  RWA: 'RW',
  SAU: 'SA',
  SDN: 'SD',
  SEN: 'SN',
  SGP: 'SG',
  SGS: 'GS',
  SHN: 'SH',
  SJM: 'SJ',
  SLB: 'SB',
  SLE: 'SL',
  SLV: 'SV',
  SMR: 'SM',
  SOM: 'SO',
  SPM: 'PM',
  SRB: 'RS',
  SSD: 'SS',
  STP: 'ST',
  SUR: 'SR',
  SVK: 'SK',
  SVN: 'SI',
  SWE: 'SE',
  SWZ: 'SZ',
  SXM: 'SX',
  SYC: 'SC',
  SYR: 'SY',
  TCA: 'TC',
  TCD: 'TD',
  TGO: 'TG',
  THA: 'TH',
  TJK: 'TJ',
  TKL: 'TK',
  TKM: 'TM',
  TLS: 'TL',
  TON: 'TO',
  TTO: 'TT',
  TUN: 'TN',
  TUR: 'TR',
  TUV: 'TV',
  TWN: 'TW',
  TZA: 'TZ',
  UGA: 'UG',
  UKR: 'UA',
  UMI: 'UM',
  URY: 'UY',
  USA: 'US',
  UZB: 'UZ',
  VAT: 'VA',
  VCT: 'VC',
  VEN: 'VE',
  VGB: 'VG',
  VIR: 'VI',
  VNM: 'VN',
  VUT: 'VU',
  WLF: 'WF',
  WSM: 'WS',
  XKS: 'XK',
  XKX: 'XK',
  YEM: 'YE',
  ZAF: 'ZA',
  ZMB: 'ZM',
  ZWE: 'ZW',
};

const AMBIGUOUS_COUNTRY_CANDIDATES: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ['korea', new Set(['kr', 'kp'])],
  ['congo', new Set(['cd', 'cg'])],
  ['republic of congo', new Set(['cd', 'cg'])],
]);

const COUNTRY_DEMONYMS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ['iraqi', new Set(['iq'])],
  ['iranian', new Set(['ir'])],
  ['korean', new Set(['kr', 'kp'])],
  ['north korean', new Set(['kp'])],
  ['south korean', new Set(['kr'])],
  ['congolese', new Set(['cd', 'cg'])],
  ['russian', new Set(['ru'])],
  ['chinese', new Set(['cn'])],
  ['ukrainian', new Set(['ua'])],
  ['syrian', new Set(['sy'])],
  ['turkish', new Set(['tr'])],
  ['israeli', new Set(['il'])],
  ['american', new Set(['us'])],
  ['british', new Set(['gb'])],
  ['french', new Set(['fr'])],
  ['german', new Set(['de'])],
  ['italian', new Set(['it'])],
  ['japanese', new Set(['jp'])],
  ['taiwanese', new Set(['tw'])],
  ['egyptian', new Set(['eg'])],
  ['sudanese', new Set(['sd'])],
  ['south sudanese', new Set(['ss'])],
  ['venezuelan', new Set(['ve'])],
  ['pakistani', new Set(['pk'])],
  ['indian', new Set(['in'])],
  ['bangladeshi', new Set(['bd'])],
  ['sri lankan', new Set(['lk'])],
  ['nepalese', new Set(['np'])],
  ['nepali', new Set(['np'])],
  ['cambodian', new Set(['kh'])],
  ['laotian', new Set(['la'])],
  ['mongolian', new Set(['mn'])],
  ['uzbek', new Set(['uz'])],
  ['turkmen', new Set(['tm'])],
  ['turkmenistani', new Set(['tm'])],
  ['kyrgyz', new Set(['kg'])],
  ['tajik', new Set(['tj'])],
  ['brazilian', new Set(['br'])],
  ['canadian', new Set(['ca'])],
  ['australian', new Set(['au'])],
  ['mexican', new Set(['mx'])],
  ['spanish', new Set(['es'])],
  ['polish', new Set(['pl'])],
  ['dutch', new Set(['nl'])],
  ['swedish', new Set(['se'])],
  ['norwegian', new Set(['no'])],
  ['finnish', new Set(['fi'])],
  ['danish', new Set(['dk'])],
  ['swiss', new Set(['ch'])],
  ['austrian', new Set(['at'])],
  ['belgian', new Set(['be'])],
  ['greek', new Set(['gr'])],
  ['portuguese', new Set(['pt'])],
  ['irish', new Set(['ie'])],
  ['czech', new Set(['cz'])],
  ['slovak', new Set(['sk'])],
  ['hungarian', new Set(['hu'])],
  ['romanian', new Set(['ro'])],
  ['bulgarian', new Set(['bg'])],
  ['serbian', new Set(['rs'])],
  ['croatian', new Set(['hr'])],
  ['slovenian', new Set(['si'])],
  ['bosnian', new Set(['ba'])],
  ['albanian', new Set(['al'])],
  ['macedonian', new Set(['mk'])],
  ['montenegrin', new Set(['me'])],
  ['kosovar', new Set(['xk'])],
  ['moldovan', new Set(['md'])],
  ['estonian', new Set(['ee'])],
  ['latvian', new Set(['lv'])],
  ['lithuanian', new Set(['lt'])],
  ['icelandic', new Set(['is'])],
  ['maltese', new Set(['mt'])],
  ['cypriot', new Set(['cy'])],
  ['luxembourgish', new Set(['lu'])],
  ['saudi', new Set(['sa'])],
  ['emirati', new Set(['ae'])],
  ['qatari', new Set(['qa'])],
  ['kuwaiti', new Set(['kw'])],
  ['bahraini', new Set(['bh'])],
  ['jordanian', new Set(['jo'])],
  ['lebanese', new Set(['lb'])],
  ['yemeni', new Set(['ye'])],
  ['omani', new Set(['om'])],
  ['afghan', new Set(['af'])],
  ['kazakh', new Set(['kz'])],
  ['belarusian', new Set(['by'])],
  ['georgian', new Set(['ge'])],
  ['armenian', new Set(['am'])],
  ['azerbaijani', new Set(['az'])],
  ['nigerian', new Set(['ng'])],
  ['nigerien', new Set(['ne'])],
  ['ghanaian', new Set(['gh'])],
  ['senegalese', new Set(['sn'])],
  ['cameroonian', new Set(['cm'])],
  ['kenyan', new Set(['ke'])],
  ['ugandan', new Set(['ug'])],
  ['tanzanian', new Set(['tz'])],
  ['ethiopian', new Set(['et'])],
  ['zimbabwean', new Set(['zw'])],
  ['zambian', new Set(['zm'])],
  ['angolan', new Set(['ao'])],
  ['mozambican', new Set(['mz'])],
  ['somali', new Set(['so'])],
  ['rwandan', new Set(['rw'])],
  ['eritrean', new Set(['er'])],
  ['ivorian', new Set(['ci'])],
  ['malian', new Set(['ml'])],
  ['chadian', new Set(['td'])],
  ['burkinabe', new Set(['bf'])],
  ['namibian', new Set(['na'])],
  ['botswanan', new Set(['bw'])],
  ['malawian', new Set(['mw'])],
  ['gabonese', new Set(['ga'])],
  ['beninese', new Set(['bj'])],
  ['togolese', new Set(['tg'])],
  ['liberian', new Set(['lr'])],
  ['guinean', new Set(['gn'])],
  ['papua new guinean', new Set(['pg'])],
  ['mauritanian', new Set(['mr'])],
  ['gambian', new Set(['gm'])],
  ['madagascan', new Set(['mg'])],
  ['malagasy', new Set(['mg'])],
  ['mauritian', new Set(['mu'])],
  ['south african', new Set(['za'])],
  ['moroccan', new Set(['ma'])],
  ['algerian', new Set(['dz'])],
  ['tunisian', new Set(['tn'])],
  ['libyan', new Set(['ly'])],
  ['cuban', new Set(['cu'])],
  ['peruvian', new Set(['pe'])],
  ['colombian', new Set(['co'])],
  ['chilean', new Set(['cl'])],
  ['argentine', new Set(['ar'])],
  ['argentinian', new Set(['ar'])],
  ['ecuadorian', new Set(['ec'])],
  ['bolivian', new Set(['bo'])],
  ['paraguayan', new Set(['py'])],
  ['uruguayan', new Set(['uy'])],
  ['guatemalan', new Set(['gt'])],
  ['honduran', new Set(['hn'])],
  ['salvadoran', new Set(['sv'])],
  ['nicaraguan', new Set(['ni'])],
  ['costa rican', new Set(['cr'])],
  ['panamanian', new Set(['pa'])],
  ['dominican', new Set(['do', 'dm'])],
  ['haitian', new Set(['ht'])],
  ['jamaican', new Set(['jm'])],
  ['puerto rican', new Set(['pr'])],
  ['trinidadian', new Set(['tt'])],
  ['barbadian', new Set(['bb'])],
  ['bahamian', new Set(['bs'])],
  ['guyanese', new Set(['gy'])],
  ['surinamese', new Set(['sr'])],
  ['belizean', new Set(['bz'])],
  ['vietnamese', new Set(['vn'])],
  ['thai', new Set(['th'])],
  ['indonesian', new Set(['id'])],
  ['malaysian', new Set(['my'])],
  ['filipino', new Set(['ph'])],
  ['philippine', new Set(['ph'])],
  ['singaporean', new Set(['sg'])],
  ['burmese', new Set(['mm'])],
  ['palestinian', new Set(['ps'])],
  ['hong konger', new Set(['hk'])],
  ['macanese', new Set(['mo'])],
  ['bruneian', new Set(['bn'])],
  ['bhutanese', new Set(['bt'])],
  ['maldivian', new Set(['mv'])],
  ['timorese', new Set(['tl'])],
  ['fijian', new Set(['fj'])],
  ['papuan', new Set(['pg'])],
  ['samoan', new Set(['ws'])],
  ['tongan', new Set(['to'])],
  ['swede', new Set(['se'])],
  ['danes', new Set(['dk'])],
  ['poles', new Set(['pl'])],
  ['turk', new Set(['tr'])],
  ['finns', new Set(['fi'])],
  ['spaniard', new Set(['es'])],
  ['briton', new Set(['gb'])],
  ['brits', new Set(['gb'])],
  ['icelander', new Set(['is'])],
  ['new zealander', new Set(['nz'])],
  ['serb', new Set(['rs'])],
  ['croat', new Set(['hr'])],
  ['slovene', new Set(['si'])],
  ['bosniak', new Set(['ba'])],
  ['luxembourger', new Set(['lu'])],
  ['sammarinese', new Set(['sm'])],
  ['filipina', new Set(['ph'])],
  ['saudi arabian', new Set(['sa'])],
  ['uzbekistani', new Set(['uz'])],
  ['kazakhstani', new Set(['kz'])],
  ['tajikistani', new Set(['tj'])],
  ['kyrgyzstani', new Set(['kg'])],
  ['azeri', new Set(['az'])],
]);

/**
 * Resolve a country name, alias, or (when enabled) canonical ISO-3166-1 alpha-2 / alpha-3
 * code to its lowercase two-letter canonical code.
 */
export function resolveCountryIso2(
  input: string | null | undefined,
  options: { allowTwoLetterCode?: boolean; allowThreeLetterCode?: boolean } = {},
): string | null {
  if (typeof input !== 'string') return null;
  const trimmed = input.trim();
  if (!trimmed) return null;

  if (options.allowTwoLetterCode && /^[A-Za-z]{2}$/.test(trimmed)) {
    const upper = trimmed.toUpperCase();
    if (Object.prototype.hasOwnProperty.call(CANONICAL_ISO_COUNTRY_NAMES, upper)) {
      return upper.toLowerCase();
    }
  }

  if (options.allowThreeLetterCode && /^[A-Za-z]{3}$/.test(trimmed)) {
    const upper3 = trimmed.toUpperCase();
    const iso2 = Object.prototype.hasOwnProperty.call(ISO3_TO_ISO2, upper3)
      ? ISO3_TO_ISO2[upper3]
      : undefined;
    if (iso2) return iso2.toLowerCase();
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

  const stripped = withoutThe
    .replace(OFFICIAL_PREFIX_RE, '')
    .replace(/^the\s+/, '')
    .trim();
  if (stripped && stripped !== withoutThe && !AMBIGUOUS_PREFIX_STRIP_BASES.has(stripped)) {
    return map.get(stripped) ?? null;
  }
  return null;
}

/**
 * Resolve a country name, alias, code, ambiguous name (e.g. Korea -> {kr, kp}, Congo -> {cd, cg}),
 * or optional demonym (e.g. Iraqi -> {iq}) into its set of canonical lowercase ISO-2 candidates.
 */
export function resolveCountryIso2Candidates(
  input: string | null | undefined,
  options: {
    allowTwoLetterCode?: boolean;
    allowThreeLetterCode?: boolean;
    includeDemonyms?: boolean;
  } = {},
): ReadonlySet<string> | null {
  if (typeof input !== 'string') return null;
  const trimmed = input.trim();
  if (!trimmed) return null;

  const key = normalizeCountryLookupKey(trimmed);
  const withoutThe = key.replace(/^the\s+/, '');

  const ambiguous = AMBIGUOUS_COUNTRY_CANDIDATES.get(withoutThe);
  if (ambiguous) return ambiguous;

  const direct = resolveCountryIso2(trimmed, {
    allowTwoLetterCode: options.allowTwoLetterCode,
    allowThreeLetterCode: options.allowThreeLetterCode,
  });
  if (direct) return new Set([direct]);

  if (options.includeDemonyms) {
    const demonym = COUNTRY_DEMONYMS.get(withoutThe);
    if (demonym) return demonym;
    if (withoutThe.length >= 4 && withoutThe.endsWith('s')) {
      const singular = COUNTRY_DEMONYMS.get(withoutThe.slice(0, -1));
      if (singular) return singular;
    }
  }

  return null;
}

const MAX_COUNTRY_SCAN_CHARS = 65_536;

// Phrases masked before free-text country extraction to prevent US state / city / street false hits.
const AMBIGUOUS_FREE_TEXT_PHRASES = [
  'jersey city',
  'new jersey',
  'new mexico',
  'new britain',
  'northern ireland',
  'west virginia',
  'new england',
  'georgia tech',
  'atlanta georgia',
  'savannah georgia',
  'state of georgia',
  'georgia usa',
  'georgia us',
  'saint martin luther',
  'martin luther king',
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

function normalizeShortCountryInitialisms(raw: string): string {
  const step1 = raw.replace(
    /(?<![A-Za-z0-9_.-])u\.s\.a\.?(?=(?:'s\b|\s|$|[-,;:!?)}\]'"\u2013\u2014\u201d\u2019/]))/gi,
    'usa',
  );
  const step2 = step1.replace(
    /(?<![A-Za-z0-9_.-])u\.s\.(?!\s+(?:virgin\s+islands|dollars?|cents?|treasur(?:y|ies)|gdp)\b)(?=(?:'s\b|\s|$|[-,;:!?)}\]'"\u2013\u2014\u201d\u2019/]))/gi,
    'usa',
  );
  const step3 = step2
    .replace(
      /(?<![A-Za-z0-9_.-])u\.k\.(?=(?:'s\b|\s|$|[-,;:!?)}\]'"\u2013\u2014\u201d\u2019/]))/gi,
      'uk',
    )
    .replace(
      /(?<![A-Za-z0-9_.-])u\.a\.e\.(?=(?:'s\b|\s|$|[-,;:!?)}\]'"\u2013\u2014\u201d\u2019/]))/gi,
      'uae',
    );
  const hasLowercase = /[a-z]/.test(raw);
  return step3.replace(
    /(?<![A-Za-z0-9_.$])US(?![A-Za-z0-9_$]|\.[A-Za-z0-9])/g,
    (match, offset: number, source: string) => {
      const after = source.slice(offset + match.length);
      if (/^\s+(?:virgin\s+islands|dollars?|cents?|treasur(?:y|ies)|gdp)\b/i.test(after)) {
        return match;
      }
      if (hasLowercase) return 'usa';
      const before = source.slice(0, offset);
      if (/(?:^|[\s([,:;-])(?:IN|THE|ACROSS)\s+$/.test(before)) {
        return 'usa';
      }
      return match;
    },
  );
}

function tokenizeCountryScanText(raw: string): string[] {
  const preBounded = sliceOnWhitespaceBoundary(raw, MAX_COUNTRY_SCAN_CHARS);
  const withInitialisms = normalizeShortCountryInitialisms(preBounded);
  const normalized = sliceOnWhitespaceBoundary(
    normalizeCountryBaseText(withInitialisms)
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
 * Scan free text for canonical lowercase ISO-3166-1 alpha-2 country codes, masking
 * ambiguous sub-national / regional phrases and consuming matched country name spans
 * so remaining tokens can be checked safely for demonyms or fragments without double-matching.
 */
export function scanMentionedCountries(text: string): {
  codes: string[];
  unmatchedTokens: string[];
} {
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

  const unmatchedTokens: string[] = [];
  for (const tok of tokens) {
    if (tok !== null) unmatchedTokens.push(tok);
  }
  return { codes: [...found], unmatchedTokens };
}

/**
 * Extract canonical lowercase ISO-3166-1 alpha-2 country codes mentioned in free text,
 * masking ambiguous sub-national / regional phrases and matching longest country names first.
 */
export function extractMentionedCountryIso2(text: string): string[] {
  return scanMentionedCountries(text).codes;
}
