import { resolveCountryIso2 } from '@veritas/shared/utils';

export interface CountryCentroid {
  code: string;
  name: string;
  lat: number;
  lng: number;
}

/**
 * ISO-3166-1 alpha-2 centroid lookup for locating country-level internet
 * outage alerts and routing anomalies without external geocoding calls.
 */
export const ISO_COUNTRY_CENTROIDS: Readonly<Record<string, Omit<CountryCentroid, 'code'>>> = {
  AD: { name: 'Andorra', lat: 42.55, lng: 1.6 },
  AE: { name: 'United Arab Emirates', lat: 23.42, lng: 53.85 },
  AF: { name: 'Afghanistan', lat: 33.94, lng: 67.71 },
  AG: { name: 'Antigua and Barbuda', lat: 17.06, lng: -61.8 },
  AI: { name: 'Anguilla', lat: 18.22, lng: -63.07 },
  AL: { name: 'Albania', lat: 41.15, lng: 20.17 },
  AM: { name: 'Armenia', lat: 40.07, lng: 45.04 },
  AO: { name: 'Angola', lat: -11.2, lng: 17.87 },
  AQ: { name: 'Antarctica', lat: -82.86, lng: 135.0 },
  AR: { name: 'Argentina', lat: -38.42, lng: -63.62 },
  AS: { name: 'American Samoa', lat: -14.27, lng: -170.13 },
  AT: { name: 'Austria', lat: 47.52, lng: 14.55 },
  AU: { name: 'Australia', lat: -25.27, lng: 133.78 },
  AW: { name: 'Aruba', lat: 12.52, lng: -69.97 },
  AX: { name: 'Aland Islands', lat: 60.18, lng: 19.92 },
  AZ: { name: 'Azerbaijan', lat: 40.14, lng: 47.58 },
  BA: { name: 'Bosnia and Herzegovina', lat: 43.92, lng: 17.68 },
  BB: { name: 'Barbados', lat: 13.19, lng: -59.54 },
  BD: { name: 'Bangladesh', lat: 23.68, lng: 90.36 },
  BE: { name: 'Belgium', lat: 50.5, lng: 4.47 },
  BF: { name: 'Burkina Faso', lat: 12.24, lng: -1.56 },
  BG: { name: 'Bulgaria', lat: 42.73, lng: 25.49 },
  BH: { name: 'Bahrain', lat: 26.07, lng: 50.56 },
  BI: { name: 'Burundi', lat: -3.37, lng: 29.92 },
  BJ: { name: 'Benin', lat: 9.31, lng: 2.32 },
  BL: { name: 'Saint Barthelemy', lat: 17.9, lng: -62.83 },
  BM: { name: 'Bermuda', lat: 32.31, lng: -64.75 },
  BN: { name: 'Brunei', lat: 4.54, lng: 114.73 },
  BO: { name: 'Bolivia', lat: -16.29, lng: -63.59 },
  BQ: { name: 'Caribbean Netherlands', lat: 12.18, lng: -68.24 },
  BR: { name: 'Brazil', lat: -14.24, lng: -51.93 },
  BS: { name: 'Bahamas', lat: 25.03, lng: -77.4 },
  BT: { name: 'Bhutan', lat: 27.51, lng: 90.43 },
  BV: { name: 'Bouvet Island', lat: -54.42, lng: 3.36 },
  BW: { name: 'Botswana', lat: -22.33, lng: 24.68 },
  BY: { name: 'Belarus', lat: 53.71, lng: 27.95 },
  BZ: { name: 'Belize', lat: 17.19, lng: -88.5 },
  CA: { name: 'Canada', lat: 56.13, lng: -106.35 },
  CC: { name: 'Cocos Islands', lat: -12.16, lng: 96.87 },
  CD: { name: 'Democratic Republic of the Congo', lat: -4.04, lng: 21.76 },
  CF: { name: 'Central African Republic', lat: 6.61, lng: 20.94 },
  CG: { name: 'Republic of the Congo', lat: -0.23, lng: 15.83 },
  CH: { name: 'Switzerland', lat: 46.82, lng: 8.23 },
  CI: { name: "Cote d'Ivoire", lat: 7.54, lng: -5.55 },
  CK: { name: 'Cook Islands', lat: -21.24, lng: -159.78 },
  CL: { name: 'Chile', lat: -35.68, lng: -71.54 },
  CM: { name: 'Cameroon', lat: 7.37, lng: 12.35 },
  CN: { name: 'China', lat: 35.86, lng: 104.2 },
  CO: { name: 'Colombia', lat: 4.57, lng: -74.3 },
  CR: { name: 'Costa Rica', lat: 9.75, lng: -83.75 },
  CU: { name: 'Cuba', lat: 21.52, lng: -77.78 },
  CV: { name: 'Cape Verde', lat: 16.0, lng: -24.01 },
  CW: { name: 'Curacao', lat: 12.17, lng: -68.99 },
  CX: { name: 'Christmas Island', lat: -10.45, lng: 105.69 },
  CY: { name: 'Cyprus', lat: 35.13, lng: 33.43 },
  CZ: { name: 'Czechia', lat: 49.82, lng: 15.47 },
  DE: { name: 'Germany', lat: 51.17, lng: 10.45 },
  DJ: { name: 'Djibouti', lat: 11.83, lng: 42.59 },
  DK: { name: 'Denmark', lat: 56.26, lng: 9.5 },
  DM: { name: 'Dominica', lat: 15.41, lng: -61.37 },
  DO: { name: 'Dominican Republic', lat: 18.74, lng: -70.16 },
  DZ: { name: 'Algeria', lat: 28.03, lng: 1.66 },
  EC: { name: 'Ecuador', lat: -1.83, lng: -78.18 },
  EE: { name: 'Estonia', lat: 58.6, lng: 25.01 },
  EG: { name: 'Egypt', lat: 26.82, lng: 30.8 },
  EH: { name: 'Western Sahara', lat: 24.22, lng: -12.89 },
  ER: { name: 'Eritrea', lat: 15.18, lng: 39.78 },
  ES: { name: 'Spain', lat: 40.46, lng: -3.75 },
  ET: { name: 'Ethiopia', lat: 9.15, lng: 40.49 },
  FI: { name: 'Finland', lat: 61.92, lng: 25.75 },
  FJ: { name: 'Fiji', lat: -17.71, lng: 178.07 },
  FK: { name: 'Falkland Islands', lat: -51.8, lng: -59.52 },
  FM: { name: 'Micronesia', lat: 7.43, lng: 150.55 },
  FO: { name: 'Faroe Islands', lat: 61.89, lng: -6.91 },
  FR: { name: 'France', lat: 46.23, lng: 2.21 },
  GA: { name: 'Gabon', lat: -0.8, lng: 11.61 },
  GB: { name: 'United Kingdom', lat: 55.38, lng: -3.44 },
  GD: { name: 'Grenada', lat: 12.12, lng: -61.68 },
  GE: { name: 'Georgia', lat: 42.32, lng: 43.36 },
  GF: { name: 'French Guiana', lat: 3.93, lng: -53.13 },
  GG: { name: 'Guernsey', lat: 49.47, lng: -2.59 },
  GH: { name: 'Ghana', lat: 7.95, lng: -1.02 },
  GI: { name: 'Gibraltar', lat: 36.14, lng: -5.35 },
  GL: { name: 'Greenland', lat: 71.71, lng: -42.6 },
  GM: { name: 'Gambia', lat: 13.44, lng: -15.31 },
  GN: { name: 'Guinea', lat: 9.95, lng: -9.7 },
  GP: { name: 'Guadeloupe', lat: 16.27, lng: -61.55 },
  GQ: { name: 'Equatorial Guinea', lat: 1.65, lng: 10.27 },
  GR: { name: 'Greece', lat: 39.07, lng: 21.82 },
  GS: { name: 'South Georgia and the South Sandwich Islands', lat: -54.43, lng: -36.59 },
  GT: { name: 'Guatemala', lat: 15.78, lng: -90.23 },
  GU: { name: 'Guam', lat: 13.44, lng: 144.79 },
  GW: { name: 'Guinea-Bissau', lat: 11.8, lng: -15.18 },
  GY: { name: 'Guyana', lat: 4.86, lng: -58.93 },
  HK: { name: 'Hong Kong', lat: 22.32, lng: 114.17 },
  HM: { name: 'Heard Island and McDonald Islands', lat: -53.08, lng: 73.5 },
  HN: { name: 'Honduras', lat: 15.2, lng: -86.24 },
  HR: { name: 'Croatia', lat: 45.1, lng: 15.2 },
  HT: { name: 'Haiti', lat: 18.97, lng: -72.29 },
  HU: { name: 'Hungary', lat: 47.16, lng: 19.5 },
  ID: { name: 'Indonesia', lat: -0.79, lng: 113.92 },
  IE: { name: 'Ireland', lat: 53.41, lng: -8.24 },
  IL: { name: 'Israel', lat: 31.05, lng: 34.85 },
  IM: { name: 'Isle of Man', lat: 54.24, lng: -4.55 },
  IN: { name: 'India', lat: 20.59, lng: 78.96 },
  IO: { name: 'British Indian Ocean Territory', lat: -6.34, lng: 71.88 },
  IQ: { name: 'Iraq', lat: 33.22, lng: 43.68 },
  IR: { name: 'Iran', lat: 32.43, lng: 53.69 },
  IS: { name: 'Iceland', lat: 64.96, lng: -19.02 },
  IT: { name: 'Italy', lat: 41.87, lng: 12.57 },
  JE: { name: 'Jersey', lat: 49.21, lng: -2.13 },
  JM: { name: 'Jamaica', lat: 18.11, lng: -77.3 },
  JO: { name: 'Jordan', lat: 30.59, lng: 36.24 },
  JP: { name: 'Japan', lat: 36.2, lng: 138.25 },
  KE: { name: 'Kenya', lat: -0.02, lng: 37.91 },
  KG: { name: 'Kyrgyzstan', lat: 41.2, lng: 74.77 },
  KH: { name: 'Cambodia', lat: 12.57, lng: 104.99 },
  KI: { name: 'Kiribati', lat: -3.37, lng: -168.73 },
  KM: { name: 'Comoros', lat: -11.65, lng: 43.33 },
  KN: { name: 'Saint Kitts and Nevis', lat: 17.36, lng: -62.78 },
  KP: { name: 'North Korea', lat: 40.34, lng: 127.51 },
  KR: { name: 'South Korea', lat: 35.91, lng: 127.77 },
  KW: { name: 'Kuwait', lat: 29.31, lng: 47.48 },
  KY: { name: 'Cayman Islands', lat: 19.31, lng: -81.25 },
  KZ: { name: 'Kazakhstan', lat: 48.02, lng: 66.92 },
  LA: { name: 'Laos', lat: 19.86, lng: 102.5 },
  LB: { name: 'Lebanon', lat: 33.85, lng: 35.86 },
  LC: { name: 'Saint Lucia', lat: 13.91, lng: -60.98 },
  LI: { name: 'Liechtenstein', lat: 47.17, lng: 9.56 },
  LK: { name: 'Sri Lanka', lat: 7.87, lng: 80.77 },
  LR: { name: 'Liberia', lat: 6.43, lng: -9.43 },
  LS: { name: 'Lesotho', lat: -29.61, lng: 28.23 },
  LT: { name: 'Lithuania', lat: 55.17, lng: 23.88 },
  LU: { name: 'Luxembourg', lat: 49.82, lng: 6.13 },
  LV: { name: 'Latvia', lat: 56.88, lng: 24.6 },
  LY: { name: 'Libya', lat: 26.34, lng: 17.23 },
  MA: { name: 'Morocco', lat: 31.79, lng: -7.09 },
  MC: { name: 'Monaco', lat: 43.74, lng: 7.42 },
  MD: { name: 'Moldova', lat: 47.41, lng: 28.37 },
  ME: { name: 'Montenegro', lat: 42.71, lng: 19.37 },
  MF: { name: 'Saint Martin', lat: 18.08, lng: -63.05 },
  MG: { name: 'Madagascar', lat: -18.77, lng: 46.87 },
  MH: { name: 'Marshall Islands', lat: 7.13, lng: 171.18 },
  MK: { name: 'North Macedonia', lat: 41.61, lng: 21.75 },
  ML: { name: 'Mali', lat: 17.57, lng: -4.0 },
  MM: { name: 'Myanmar', lat: 21.91, lng: 95.96 },
  MN: { name: 'Mongolia', lat: 46.86, lng: 103.85 },
  MO: { name: 'Macao', lat: 22.2, lng: 113.54 },
  MP: { name: 'Northern Mariana Islands', lat: 15.1, lng: 145.67 },
  MQ: { name: 'Martinique', lat: 14.64, lng: -61.02 },
  MR: { name: 'Mauritania', lat: 21.01, lng: -10.94 },
  MS: { name: 'Montserrat', lat: 16.74, lng: -62.19 },
  MT: { name: 'Malta', lat: 35.94, lng: 14.38 },
  MU: { name: 'Mauritius', lat: -20.35, lng: 57.55 },
  MV: { name: 'Maldives', lat: 3.2, lng: 73.22 },
  MW: { name: 'Malawi', lat: -13.25, lng: 34.3 },
  MX: { name: 'Mexico', lat: 23.63, lng: -102.55 },
  MY: { name: 'Malaysia', lat: 4.21, lng: 101.98 },
  MZ: { name: 'Mozambique', lat: -18.67, lng: 35.53 },
  NA: { name: 'Namibia', lat: -22.96, lng: 18.49 },
  NC: { name: 'New Caledonia', lat: -20.9, lng: 165.62 },
  NE: { name: 'Niger', lat: 17.61, lng: 8.08 },
  NF: { name: 'Norfolk Island', lat: -29.04, lng: 167.95 },
  NG: { name: 'Nigeria', lat: 9.08, lng: 8.68 },
  NI: { name: 'Nicaragua', lat: 12.87, lng: -85.21 },
  NL: { name: 'Netherlands', lat: 52.13, lng: 5.29 },
  NO: { name: 'Norway', lat: 60.47, lng: 8.47 },
  NP: { name: 'Nepal', lat: 28.39, lng: 84.12 },
  NR: { name: 'Nauru', lat: -0.52, lng: 166.93 },
  NU: { name: 'Niue', lat: -19.05, lng: -169.87 },
  NZ: { name: 'New Zealand', lat: -40.9, lng: 174.89 },
  OM: { name: 'Oman', lat: 21.51, lng: 55.92 },
  PA: { name: 'Panama', lat: 8.54, lng: -80.78 },
  PE: { name: 'Peru', lat: -9.19, lng: -75.02 },
  PF: { name: 'French Polynesia', lat: -17.68, lng: -149.41 },
  PG: { name: 'Papua New Guinea', lat: -6.31, lng: 143.96 },
  PH: { name: 'Philippines', lat: 12.88, lng: 121.77 },
  PK: { name: 'Pakistan', lat: 30.38, lng: 69.35 },
  PL: { name: 'Poland', lat: 51.92, lng: 19.15 },
  PM: { name: 'Saint Pierre and Miquelon', lat: 46.89, lng: -56.32 },
  PN: { name: 'Pitcairn Islands', lat: -24.38, lng: -128.32 },
  PR: { name: 'Puerto Rico', lat: 18.22, lng: -66.59 },
  PS: { name: 'Palestine', lat: 31.95, lng: 35.23 },
  PT: { name: 'Portugal', lat: 39.4, lng: -8.22 },
  PW: { name: 'Palau', lat: 7.51, lng: 134.58 },
  PY: { name: 'Paraguay', lat: -23.44, lng: -58.44 },
  QA: { name: 'Qatar', lat: 25.35, lng: 51.18 },
  RE: { name: 'Reunion', lat: -21.12, lng: 55.54 },
  RO: { name: 'Romania', lat: 45.94, lng: 24.97 },
  RS: { name: 'Serbia', lat: 44.02, lng: 21.01 },
  RU: { name: 'Russia', lat: 61.52, lng: 105.32 },
  RW: { name: 'Rwanda', lat: -1.94, lng: 29.87 },
  SA: { name: 'Saudi Arabia', lat: 23.89, lng: 45.08 },
  SB: { name: 'Solomon Islands', lat: -9.65, lng: 160.16 },
  SC: { name: 'Seychelles', lat: -4.68, lng: 55.49 },
  SD: { name: 'Sudan', lat: 12.86, lng: 30.22 },
  SE: { name: 'Sweden', lat: 60.13, lng: 18.64 },
  SG: { name: 'Singapore', lat: 1.35, lng: 103.82 },
  SH: { name: 'Saint Helena', lat: -15.97, lng: -5.71 },
  SI: { name: 'Slovenia', lat: 46.15, lng: 14.99 },
  SJ: { name: 'Svalbard and Jan Mayen', lat: 77.55, lng: 23.67 },
  SK: { name: 'Slovakia', lat: 48.67, lng: 19.7 },
  SL: { name: 'Sierra Leone', lat: 8.46, lng: -11.78 },
  SM: { name: 'San Marino', lat: 43.94, lng: 12.46 },
  SN: { name: 'Senegal', lat: 14.5, lng: -14.45 },
  SO: { name: 'Somalia', lat: 5.15, lng: 46.2 },
  SR: { name: 'Suriname', lat: 3.92, lng: -56.03 },
  SS: { name: 'South Sudan', lat: 6.88, lng: 31.31 },
  ST: { name: 'Sao Tome and Principe', lat: 0.19, lng: 6.61 },
  SV: { name: 'El Salvador', lat: 13.79, lng: -88.9 },
  SX: { name: 'Sint Maarten', lat: 18.04, lng: -63.05 },
  SY: { name: 'Syria', lat: 34.8, lng: 39.0 },
  SZ: { name: 'Eswatini', lat: -26.52, lng: 31.47 },
  TC: { name: 'Turks and Caicos Islands', lat: 21.69, lng: -71.8 },
  TD: { name: 'Chad', lat: 15.45, lng: 18.73 },
  TF: { name: 'French Southern Territories', lat: -49.28, lng: 69.35 },
  TG: { name: 'Togo', lat: 8.62, lng: 0.82 },
  TH: { name: 'Thailand', lat: 15.87, lng: 100.99 },
  TJ: { name: 'Tajikistan', lat: 38.86, lng: 71.28 },
  TK: { name: 'Tokelau', lat: -9.2, lng: -171.85 },
  TL: { name: 'Timor-Leste', lat: -8.87, lng: 125.73 },
  TM: { name: 'Turkmenistan', lat: 38.97, lng: 59.56 },
  TN: { name: 'Tunisia', lat: 33.89, lng: 9.54 },
  TO: { name: 'Tonga', lat: -21.18, lng: -175.2 },
  TR: { name: 'Turkey', lat: 38.96, lng: 35.24 },
  TT: { name: 'Trinidad and Tobago', lat: 10.69, lng: -61.22 },
  TV: { name: 'Tuvalu', lat: -7.11, lng: 177.65 },
  TW: { name: 'Taiwan', lat: 23.7, lng: 120.96 },
  TZ: { name: 'Tanzania', lat: -6.37, lng: 34.89 },
  UA: { name: 'Ukraine', lat: 48.38, lng: 31.17 },
  UG: { name: 'Uganda', lat: 1.37, lng: 32.29 },
  UM: { name: 'United States Minor Outlying Islands', lat: 19.28, lng: 166.65 },
  US: { name: 'United States', lat: 37.09, lng: -95.71 },
  UY: { name: 'Uruguay', lat: -32.52, lng: -55.77 },
  UZ: { name: 'Uzbekistan', lat: 41.38, lng: 64.59 },
  VA: { name: 'Vatican City', lat: 41.9, lng: 12.45 },
  VC: { name: 'Saint Vincent and the Grenadines', lat: 12.98, lng: -61.29 },
  VE: { name: 'Venezuela', lat: 6.42, lng: -66.59 },
  VG: { name: 'British Virgin Islands', lat: 18.42, lng: -64.64 },
  VI: { name: 'U.S. Virgin Islands', lat: 18.34, lng: -64.9 },
  VN: { name: 'Vietnam', lat: 14.06, lng: 108.28 },
  VU: { name: 'Vanuatu', lat: -15.38, lng: 166.96 },
  WF: { name: 'Wallis and Futuna', lat: -13.77, lng: -177.16 },
  WS: { name: 'Samoa', lat: -13.76, lng: -172.1 },
  XK: { name: 'Kosovo', lat: 42.6, lng: 20.9 },
  YE: { name: 'Yemen', lat: 15.55, lng: 48.52 },
  YT: { name: 'Mayotte', lat: -12.83, lng: 45.17 },
  ZA: { name: 'South Africa', lat: -30.56, lng: 22.94 },
  ZM: { name: 'Zambia', lat: -13.13, lng: 27.85 },
  ZW: { name: 'Zimbabwe', lat: -19.02, lng: 29.15 },
};

const COUNTRY_NAME_ALIASES: Readonly<Record<string, string>> = {
  usa: 'US',
  'united states of america': 'US',
  uk: 'GB',
  'great britain': 'GB',
  england: 'GB',
  'czech republic': 'CZ',
  turkiye: 'TR',
  uae: 'AE',
  'ivory coast': 'CI',
  drc: 'CD',
  'dr congo': 'CD',
  'democratic republic of congo': 'CD',
  'republic of georgia': 'GE',
  'tbilisi georgia': 'GE',
  'republic of korea': 'KR',
  'russian federation': 'RU',
  'islamic republic of iran': 'IR',
  'iran, islamic republic of': 'IR',
  'syrian arab republic': 'SY',
  burma: 'MM',
  'state of palestine': 'PS',
  'palestinian territories': 'PS',
  'bolivarian republic of venezuela': 'VE',
  'taiwan, province of china': 'TW',
  'viet nam': 'VN',
  'us virgin islands': 'VI',
  'u s virgin islands': 'VI',
  'guinea bissau': 'GW',
  'timor leste': 'TL',
};

const NORMALIZED_NAME_TO_CODE = new Map<string, string>();
for (const [code, entry] of Object.entries(ISO_COUNTRY_CENTROIDS)) {
  NORMALIZED_NAME_TO_CODE.set(entry.name.toLowerCase(), code);
}
for (const [alias, code] of Object.entries(COUNTRY_NAME_ALIASES)) {
  NORMALIZED_NAME_TO_CODE.set(alias, code);
}

/**
 * Fallback HQ/country mapping for globally prominent ASNs when an upstream
 * outage alert omits explicit country attributes.
 */
export const WELL_KNOWN_ASN_COUNTRIES: Readonly<Record<string, string>> = {
  '14593': 'US', // SpaceX Starlink
  '13335': 'US', // Cloudflare
  '15169': 'US', // Google
  '16509': 'US', // Amazon AWS
  '8075': 'US', // Microsoft
  '32934': 'US', // Meta
  '20940': 'US', // Akamai
  '54113': 'US', // Fastly
  '3356': 'US', // Lumen
  '174': 'US', // Cogent
  '6939': 'US', // Hurricane Electric
  '1299': 'SE', // Arelion
  '3320': 'DE', // Deutsche Telekom
  '24940': 'DE', // Hetzner
  '16276': 'FR', // OVHcloud
  '12389': 'RU', // Rostelecom
  '4134': 'CN', // China Telecom
  '4837': 'CN', // China Unicom
  '9808': 'CN', // China Mobile
  '58224': 'IR', // TCI Iran
  '44244': 'IR', // Irancell
  '12880': 'IR', // DCI Iran
  '6849': 'UA', // Ukrtelecom
  '15895': 'UA', // Kyivstar
  '9121': 'TR', // Turk Telekom
  '8452': 'EG', // Telecom Egypt
  '36992': 'EG', // Etisalat Misr
  '24757': 'ET', // Ethio Telecom
  '8048': 'VE', // CANTV
  '3360': 'US', // DXC
};

function normalizeCountryText(raw: string): string {
  return raw
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[\u2018\u2019\u201A\u201B\u02BC\u2032`]/g, "'")
    .toLowerCase();
}

export function resolveCountryCentroid(input: string | null | undefined): CountryCentroid | null {
  if (typeof input !== 'string') return null;
  const trimmed = input.trim();
  if (!trimmed) return null;

  const upper = trimmed.toUpperCase();
  const direct = ISO_COUNTRY_CENTROIDS[upper];
  if (direct) {
    return { code: upper, name: direct.name, lat: direct.lat, lng: direct.lng };
  }

  const normalizedName = normalizeCountryText(trimmed).replace(/\s+/g, ' ');
  const aliasCode = NORMALIZED_NAME_TO_CODE.get(normalizedName);
  if (aliasCode) {
    const entry = ISO_COUNTRY_CENTROIDS[aliasCode];
    if (entry) {
      return { code: aliasCode, name: entry.name, lat: entry.lat, lng: entry.lng };
    }
  }

  const sharedCode = resolveCountryIso2(trimmed)?.toUpperCase();
  if (sharedCode) {
    const entry = ISO_COUNTRY_CENTROIDS[sharedCode];
    if (entry) {
      return { code: sharedCode, name: entry.name, lat: entry.lat, lng: entry.lng };
    }
  }

  return null;
}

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
];

const MAX_COUNTRY_SCAN_CHARS = 65_536;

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
  const normalized = sliceOnWhitespaceBoundary(normalizeCountryText(preBounded), MAX_COUNTRY_SCAN_CHARS);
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

const AMBIGUOUS_BY_FIRST = new Map<string, string[][]>();
for (const phrase of AMBIGUOUS_FREE_TEXT_PHRASES) {
  const phraseTokens = tokenizeCountryScanText(phrase);
  if (phraseTokens.length === 0) continue;
  const first = phraseTokens[0]!;
  const bucket = AMBIGUOUS_BY_FIRST.get(first) ?? [];
  bucket.push(phraseTokens);
  AMBIGUOUS_BY_FIRST.set(first, bucket);
}
for (const bucket of AMBIGUOUS_BY_FIRST.values()) {
  bucket.sort((a, b) => b.length - a.length || b.join(' ').length - a.join(' ').length);
}

const seenNormalizedCountryKeys = new Set<string>();
const COUNTRY_BY_FIRST = new Map<string, Array<{ tokens: string[]; code: string }>>();
for (const [name, code] of NORMALIZED_NAME_TO_CODE.entries()) {
  const phraseTokens = tokenizeCountryScanText(name);
  if (phraseTokens.length === 0) continue;
  const joined = phraseTokens.join(' ');
  if (joined === 'georgia') continue;
  if (!(joined.length >= 4 || joined === 'usa' || joined === 'uk' || joined === 'drc' || joined === 'uae')) {
    continue;
  }
  if (seenNormalizedCountryKeys.has(joined)) continue;
  seenNormalizedCountryKeys.add(joined);
  const first = phraseTokens[0]!;
  const bucket = COUNTRY_BY_FIRST.get(first) ?? [];
  bucket.push({ tokens: phraseTokens, code });
  COUNTRY_BY_FIRST.set(first, bucket);
}
for (const bucket of COUNTRY_BY_FIRST.values()) {
  bucket.sort(
    (a, b) =>
      b.tokens.length - a.tokens.length || b.tokens.join(' ').length - a.tokens.join(' ').length,
  );
}

export function extractMentionedCountryCodes(text: string): string[] {
  const found = new Set<string>();
  const tokens: Array<string | null> = tokenizeCountryScanText(text);

  // Pass 1: mask ambiguous sub-national / US-state phrases with null sentinels so
  // adjacent repeats are all consumed and surrounding tokens cannot stitch together.
  let i = 0;
  while (i < tokens.length) {
    const tok = tokens[i];
    const candidates = tok !== null && tok !== undefined ? AMBIGUOUS_BY_FIRST.get(tok) : undefined;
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

  // Pass 2: match longest country names first and null-consume matched spans so
  // repeated multi-word countries (e.g. "South Sudan, South Sudan") never leak shorter names.
  i = 0;
  while (i < tokens.length) {
    const tok = tokens[i];
    const candidates = tok !== null && tok !== undefined ? COUNTRY_BY_FIRST.get(tok) : undefined;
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
