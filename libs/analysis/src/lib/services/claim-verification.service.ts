import { createHash } from 'node:crypto';
import { GoogleGenerativeAI } from '@google/generative-ai';
import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  DETERMINISTIC_JSON_CONFIG,
  extractFirstJsonObject,
  geminiChatModel,
  LlmBudgetExceededError,
  LlmGateway,
} from '@veritas/content-classification/llm';
import { PLUGIN_EVIDENCE_ADAPTERS } from '@veritas/shared/types';
import {
  resolveCountryIso2,
  resolveCountryIso2Candidates,
  safeDecodePercent,
  scanMentionedCountries,
  scanUrlSpans,
  stripUrlSpans,
  trimTrailingChars,
} from '@veritas/shared/utils';
import { parse as parseDomain } from 'tldts';
import { DexScreenerEvidenceAdapter } from './evidence-adapters/dexscreener.evidence-adapter';
import { EtherscanEvidenceAdapter } from './evidence-adapters/etherscan.evidence-adapter';
import type {
  EvidenceAdapter,
  EvidenceSource,
  InvestigativeLead,
} from './evidence-adapters/evidence-adapter.interface';
import { GitHubEvidenceAdapter } from './evidence-adapters/github.evidence-adapter';
import { SecEdgarEvidenceAdapter } from './evidence-adapters/sec-edgar.evidence-adapter';
import {
  type IdentityRecordLookup,
  SocialGraphEvidenceAdapter,
} from './evidence-adapters/social-graph.evidence-adapter';
import { WaybackEvidenceAdapter } from './evidence-adapters/wayback.evidence-adapter';
import { PlatformCredibilityService } from './platform-credibility.service';
import type { AnalysisMode, ExtractedClaim } from './propaganda.service';

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

/**
 * Bumped whenever the verification prompt changes in a way that affects
 * verdicts. v2 added citation grounding: exact-quote excerpts, no outside
 * knowledge for the status decision.
 */
export const CLAIM_VERIFICATION_PROMPT_VERSION = 2;

/** Appended when a verdict is downgraded because its citations failed grounding. */
export const GROUNDING_DOWNGRADE_CAVEAT =
  'Original verdict was not supported by verifiable evidence citations and was downgraded.';

export interface EvidenceItem {
  source: string;
  url?: string;
  excerpt: string;
  credibility: 'high' | 'medium' | 'low';
  timestamp?: string;
}

export interface VerificationResult {
  claim: string;
  status: 'verified' | 'disputed' | 'unverified' | 'mixed' | 'false';
  confidence: number;
  /** How the verdict was produced — heuristic verdicts are keyword-matching, not reasoning. */
  analysisMode: AnalysisMode;

  evidence: {
    supporting: EvidenceItem[];
    contradicting: EvidenceItem[];
  };

  reasoning: string;
  caveats: string[];
  sourcesChecked: string[];
  evidenceSources?: EvidenceSource[];
  investigativeLeads?: InvestigativeLead[];
  /**
   * Grounded cited excerpts / total cited excerpts (0-1). Null when the
   * verdict cited nothing, so there was nothing to ground.
   */
  groundingScore?: number | null;
  /** Citations dropped because their excerpts were not found in the retrieved evidence. */
  droppedUngroundedCitations?: number;
  /** Version of the verification prompt that produced this result. */
  promptVersion?: number;
  /** Model that produced the verdict ('heuristic' for the keyword fallback). */
  model?: string;
}

export interface ClaimVerificationBatchResult {
  /** 'heuristic' when GEMINI_API_KEY is missing — verdicts are keyword matches, not reasoning. */
  analysisMode: AnalysisMode;
  results: VerificationResult[];
  summary: string;
  verifiedCount: number;
  disputedCount: number;
  unverifiedCount: number;
  investigativeLeads?: InvestigativeLead[];
}

// ---------------------------------------------------------------------------
// Internal types for API responses
// ---------------------------------------------------------------------------

interface WikiSearchResult {
  title: string;
  snippet: string;
  pageid: number;
  timestamp?: string;
}

interface WikiSearchResponse {
  query?: {
    search?: WikiSearchResult[];
  };
}

interface GdeltArticle {
  url?: string;
  title?: string;
  seendate?: string;
  domain?: string;
  tone?: string;
}

interface GdeltResponse {
  articles?: GdeltArticle[];
}

/** A single retrieved evidence snippet, normalized across wiki/GDELT/adapters. */
interface RetrievedSnippet {
  text: string;
  source: string;
  url?: string;
  timestamp?: string;
  credibility: 'high' | 'medium' | 'low';
  stance?: 'supports' | 'contradicts' | 'neutral';
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const USER_AGENT = 'Mozilla/5.0 (compatible; Veritas/2.0; +https://github.com/project-89/veritas)';

const WIKIPEDIA_API = 'https://en.wikipedia.org/w/api.php';
const GDELT_API = 'https://api.gdeltproject.org/api/v2/doc/doc';

/** Max evidence snippets sent to the LLM after relevance ranking. */
const MAX_PROMPT_SNIPPETS = 12;

/** Minimum token-overlap ratio for a cited excerpt to count as grounded. */
const GROUNDING_OVERLAP_THRESHOLD = 0.7;

/** Max time allowed for a single evidence adapter call during claim verification. */
const EVIDENCE_ADAPTER_TIMEOUT_MS = 15_000;

/** Grace period between soft abort signal and hard timeout rejection so cooperative adapters can return partial results. */
const EVIDENCE_ADAPTER_GRACE_MS = 1_000;

/** Confidence ceiling for verdicts downgraded by the grounding check. */
const DOWNGRADED_CONFIDENCE_CAP = 0.3;

const MAX_GROUNDING_SNIPPET_CHARS = 8_000;
const MAX_GROUNDING_TOTAL_SNIPPET_CHARS = MAX_PROMPT_SNIPPETS * MAX_GROUNDING_SNIPPET_CHARS;
const MAX_GROUNDING_CITATIONS_PER_SIDE = 25;
const GROUNDING_PASS1_PER_CITATION_OPS = 50_000;
const GROUNDING_PASS2_PER_CITATION_OPS = 25_000;
const GROUNDING_PASS2_GLOBAL_OPS = 250_000;
const IPV4_EXACT_RE = /^(?:\d{1,3}\.){3}\d{1,3}$/;
const SLASH_RATE_DENOM_RE =
  /^(?:s|sec|secs|second|seconds|min|mins|minute|minutes|hr|hrs|hour|hours|day|days)$/i;
const UNIT_EXP_BASE_SRC =
  '(?:ns|us|\\u00b5s|\\u03bcs|ms|sec|secs|second|seconds|min|mins|hr|hrs|mm|cm|dm|km|nm|\\u00b5m|\\u03bcm|m|in|ft|yd|mi|mg|kg|g|lb|oz|hz|khz|mhz|ghz|thz|pa|kpa|mpa|gpa|n|kn|mn|j|kj|mj|gj|w|kw|mw|gw|tw|ah|mah|kah|uah|\\u00b5ah|\\u03bcah|nah|gah|va|mva|kva|gva|var|kvar|mvar|db|dbm|dbw|dbi|dbc|dbv|v|mv|kv|a|ma|ka|k|c|f|mol|cd|rad|sr|bit|bits|byte|bytes|kb|mb|gb|tb|pb|kib|mib|gib|tib|ml|l|mt|uf|nf|pf|mh|mc|wb|gy|sv|bq|lm|lx|bar|mbar|ev|kev|mev|gev|ohm|\\u03a9|siemens|tesla|s|h|d|t)';
const UNIT_EXP_BASE_RE = new RegExp(`^${UNIT_EXP_BASE_SRC}$`, 'iu');
const UNIT_EXP_NORMALIZE_RE = new RegExp(
  `(?<!\\p{L})((?:[\\p{L}\\u00b5\\u03bc]+\\/)?${UNIT_EXP_BASE_SRC})([\\u2070\\u00b9\\u00b2\\u00b3\\u2074-\\u2079]+)(?![\\p{L}\\p{N}])`,
  'giu',
);
const UNIT_WITH_EXP_TOKEN_RE =
  /^(?:[\p{L}\u00b5\u03bc]+\/)?([\p{L}\u00b5\u03bc]+)\^([+-]?\p{Nd}+)$/iu;
const RECIPROCAL_UNIT_TOKEN_RE = /^[\p{L}\u00b5\u03bc]+\^-\p{Nd}+$/iu;
const UNIT_PRODUCT_SEP_RE = /^[\t\p{Zs}]*[\u00b7\u22c5*\u00d7]?[\t\p{Zs}]*$/u;
const EXPLICIT_UNIT_PRODUCT_SEP_RE = /^[\t\p{Zs}]*[\u00b7\u22c5*\u00d7][\t\p{Zs}]*$/u;
const SPACE_PRODUCT_UNIT_FACTOR_RE =
  /^(?:h|s|m|K|C|V|A|W|J|N|F|H|T|S|g|L|\u03a9|ms|ns|\u03bcs|mm|cm|km|kg|mg|Hz|kHz|MHz|GHz|Pa|kPa|MPa|kW|MW|GW|mW|mAh|MAh|kAh|uAh|\u03bcAh|Ah|mVA|MVA|kVA|GVA|VA|dBm|dBW|dBi|dBc|dB|kV|mV|mA|kA|kJ|MJ|kN|mol|rad|sr|cd|lm|lx|Wb|Gy|Sv|Bq|ohm|hr|sec|min)(?:\^[+-]?\p{Nd}+)?$/u;
const ATTACHED_SI_UNIT_NO_MERIDIEM_SRC =
  '(?:Mbps|Gbps|Tbps|Kbps|kbps|mbps|gbps|tbps|KiB|MiB|GiB|TiB|PiB|kib|mib|gib|tib|pib|kWh|MWh|GWh|TWh|Wh|kAh|MAh|mAh|uAh|\u03bcAh|nAh|GAh|Ah|kVA|MVA|mVA|GVA|VA|dBm|dBW|dBi|dBc|dB|kHz|MHz|GHz|THz|Hz|kPa|MPa|GPa|Pa|kW|MW|GW|TW|mW|kV|mV|GV|kA|mA|kJ|MJ|GJ|kN|mN|ms|ns|\u03bcs|us|mm|cm|dm|km|nm|\u03bcm|mg|kg|mL|ml|KB|MB|GB|TB|PB|kB|mb|gb|tb|pb|mbar|bar|keV|MeV|GeV|eV|mol|ohm|rad|sr|cd|lm|lx|Wb|Gy|Sv|Bq|kat|hr|hrs|sec|secs|min|mins)';
const ATTACHED_SI_UNIT_NO_MERIDIEM_RE = new RegExp(`^${ATTACHED_SI_UNIT_NO_MERIDIEM_SRC}$`);
const SPLIT_ATTACHED_UNIT_RE = new RegExp(
  `https?:\\/\\/\\S+|(?<![\\p{L}\\p{Nd}_])0x[0-9a-f]+|(?<![\\p{L}_])(\\p{Nd})(${ATTACHED_SI_UNIT_NO_MERIDIEM_SRC}|am|AM|pm|PM)(?![\\p{L}\\p{Nd}_-])`,
  'gu',
);
const splitAttachedSiUnits = (text: string): string =>
  text.replace(SPLIT_ATTACHED_UNIT_RE, (full, digit?: string, unit?: string) =>
    digit !== undefined && unit !== undefined ? `${digit} ${unit}` : full,
  );

type NestedJsonSpan = {
  start: number;
  end: number;
  canonical: string;
};

type JsonSpan = {
  start: number;
  end: number;
  lexEnd?: number;
  canonical: string;
  nestedCanonicals: Set<string>;
  nestedSpans: NestedJsonSpan[];
  isTruncated?: boolean;
  exceededDepthLimit?: boolean;
};

type JsonLexToken = { start: number; end: number; tok: string };

const matchJsonNumberPrefix = (
  text: string,
  pos: number,
  end: number,
  allowTruncatedTail: boolean,
): { kind: 'ok'; end: number; raw: string } | { kind: 'eof' } | { kind: 'invalid' } => {
  const tail = text.slice(pos, end);
  const full = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(tail);
  if (full) {
    const afterPos = pos + full[0].length;
    if (afterPos === end) {
      return { kind: 'ok', end, raw: full[0] };
    }
    const nextCh = text[afterPos]!;
    if (allowTruncatedTail) {
      if (
        (nextCh === '.' &&
          !full[0].includes('.') &&
          !/[eE]/.test(full[0]) &&
          afterPos + 1 === end) ||
        ((nextCh === 'e' || nextCh === 'E') &&
          !/[eE]/.test(full[0]) &&
          /^[+-]?$/.test(text.slice(afterPos + 1, end)))
      ) {
        return { kind: 'eof' };
      }
    }
    if (/[\p{L}\p{Nd}_.]/u.test(nextCh)) return { kind: 'invalid' };
    return { kind: 'ok', end: afterPos, raw: full[0] };
  }
  if (allowTruncatedTail && tail === '-') {
    return { kind: 'eof' };
  }
  return { kind: 'invalid' };
};

const findFirstSpanEndingAfter = <T extends { end: number }>(
  spans: ReadonlyArray<T>,
  pos: number,
): number => {
  let lo = 0;
  let hi = spans.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (spans[mid]!.end <= pos) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo;
};

const findOverlappingSpans = <T extends { start: number; end: number }>(
  spans: ReadonlyArray<T>,
  start: number,
  end: number,
): T[] => {
  if (spans.length === 0) return [];
  const out: T[] = [];
  for (let idx = findFirstSpanEndingAfter(spans, start); idx < spans.length; idx += 1) {
    const sp = spans[idx]!;
    if (sp.start >= end) break;
    out.push(sp);
  }
  return out;
};

const findEnclosingSpan = <T extends { start: number; end: number }>(
  spans: ReadonlyArray<T>,
  start: number,
  end: number,
): T | null => {
  if (spans.length === 0) return null;
  const idx = findFirstSpanEndingAfter(spans, start);
  if (idx < spans.length) {
    const sp = spans[idx]!;
    if (sp.start <= start && end <= sp.end) return sp;
  }
  return null;
};

const findFirstLexAtOrAfter = (lex: ReadonlyArray<JsonLexToken>, pos: number): number => {
  let lo = 0;
  let hi = lex.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (lex[mid]!.start < pos) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo;
};

const findOverlappingLexRange = (
  lex: ReadonlyArray<JsonLexToken>,
  start: number,
  end: number,
): { lo: number; hi: number } => {
  const lo = findFirstSpanEndingAfter(lex, start);
  const hi = findFirstLexAtOrAfter(lex, end);
  return { lo, hi: hi < lo ? lo : hi };
};

const findPrevBoundaryEnd = <T extends { end: number }>(
  items: ReadonlyArray<T>,
  pos: number,
): number => {
  let lo = 0;
  let hi = items.length;
  let best = 0;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    const end = items[mid]!.end;
    if (end <= pos) {
      best = end;
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return best;
};

const findNextBoundaryStart = <T extends { start: number }>(
  items: ReadonlyArray<T>,
  pos: number,
  fallback: number,
): number => {
  let lo = 0;
  let hi = items.length;
  let best = fallback;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    const start = items[mid]!.start;
    if (start >= pos) {
      best = start;
      hi = mid;
    } else {
      lo = mid + 1;
    }
  }
  return best;
};

const findFirstNestedAtOrAfter = (
  nestedSpans: ReadonlyArray<NestedJsonSpan>,
  pos: number,
): number => {
  let lo = 0;
  let hi = nestedSpans.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (nestedSpans[mid]!.start < pos) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo;
};

type QuotedLineSpan = { openIdx: number; closeIdx: number; lineStart: number };

const extractQuotedLineSpans = (text: string): QuotedLineSpan[] => {
  const out: QuotedLineSpan[] = [];
  const len = text.length;
  let lineStart = 0;
  while (lineStart < len) {
    let lineEnd = lineStart;
    while (lineEnd < len) {
      const ch = text[lineEnd];
      if (ch === '\n' || ch === '\r') break;
      lineEnd += 1;
    }
    let i = lineStart;
    while (i < lineEnd) {
      const quote = text[i];
      if (quote !== '"' && quote !== "'") {
        i += 1;
        continue;
      }
      const openIdx = i;
      let j = openIdx + 1;
      let closeIdx = -1;
      while (j < lineEnd) {
        const c = text[j];
        if (c === '\\') {
          j += 2;
          continue;
        }
        if (c === quote) {
          closeIdx = j;
          break;
        }
        j += 1;
      }
      if (closeIdx === -1) break;
      out.push({ openIdx, closeIdx, lineStart });
      i = closeIdx + 1;
    }
    lineStart = lineEnd + 1;
  }
  return out;
};

const findContainingQuotedLineSpan = (
  spans: ReadonlyArray<QuotedLineSpan>,
  start: number,
  end: number,
): QuotedLineSpan | null => {
  let lo = 0;
  let hi = spans.length;
  let best = -1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (spans[mid]!.openIdx <= start) {
      best = mid;
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  if (best < 0) return null;
  const sp = spans[best]!;
  return end <= sp.closeIdx + 1 ? sp : null;
};

const canonicalJsonValue = (val: unknown, depth = 0): string => {
  if (depth > 32) return String(val);
  if (val === null) return 'null';
  if (typeof val === 'boolean') return val ? 'true' : 'false';
  if (typeof val === 'number') return JSON.stringify(Object.is(val, -0) ? 0 : val);
  if (typeof val === 'string') return JSON.stringify(val);
  if (Array.isArray(val)) {
    return `[${val.map((item) => canonicalJsonValue(item, depth + 1)).join(',')}]`;
  }
  if (typeof val === 'object') {
    const rec = val as Record<string, unknown>;
    const keys = Object.keys(rec).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJsonValue(rec[k], depth + 1)}`).join(',')}}`;
  }
  return JSON.stringify(String(val));
};

const collectNestedJsonCanonicals = (val: unknown, out: Set<string>, depth = 0): void => {
  if (depth > 32 || val === null || typeof val !== 'object') return;
  if (Array.isArray(val)) {
    for (const item of val) {
      if (item !== null && typeof item === 'object') {
        out.add(canonicalJsonValue(item, depth + 1));
        collectNestedJsonCanonicals(item, out, depth + 1);
      }
    }
    return;
  }
  for (const v of Object.values(val as Record<string, unknown>)) {
    if (v !== null && typeof v === 'object') {
      out.add(canonicalJsonValue(v, depth + 1));
      collectNestedJsonCanonicals(v, out, depth + 1);
    }
  }
};

const collectNestedJsonSpans = (
  text: string,
  outerStart: number,
  outerEnd: number,
): NestedJsonSpan[] => {
  const out: NestedJsonSpan[] = [];
  const stack: Array<{ close: string; start: number }> = [];
  let inStr = false;
  let esc = false;
  for (let idx = outerStart; idx < outerEnd; idx++) {
    const c = text[idx]!;
    if (inStr) {
      if (esc) {
        esc = false;
      } else if (c === '\\') {
        esc = true;
      } else if (c === '"') {
        inStr = false;
      }
      continue;
    }
    if (c === '"') {
      inStr = true;
    } else if (c === '{' || c === '[') {
      stack.push({ close: c === '{' ? '}' : ']', start: idx });
    } else if (c === '}' || c === ']') {
      const top = stack[stack.length - 1];
      if (top && top.close === c) {
        stack.pop();
        const slice = text.slice(top.start, idx + 1);
        try {
          const parsed: unknown = JSON.parse(slice);
          if (parsed !== null && typeof parsed === 'object') {
            out.push({
              start: top.start,
              end: idx + 1,
              canonical: canonicalJsonValue(parsed),
            });
          }
        } catch {
          // ignore malformed nested segment
        }
      }
    }
  }
  return out.sort((a, b) => a.start - b.start || a.end - b.end);
};

const decodeJsonStringFragment = (rawFragment: string): string => {
  if (!rawFragment.includes('\\')) return rawFragment;
  try {
    return String(JSON.parse(`"${rawFragment}"`));
  } catch {
    return rawFragment.replace(
      /\\(?:u([0-9a-fA-F]{4})|(["\\/bfnrt]))/g,
      (_m, hex: string | undefined, esc: string | undefined) => {
        if (hex !== undefined) return String.fromCharCode(parseInt(hex, 16));
        switch (esc) {
          case 'b':
            return '\b';
          case 'f':
            return '\f';
          case 'n':
            return '\n';
          case 'r':
            return '\r';
          case 't':
            return '\t';
          default:
            return esc ?? '';
        }
      },
    );
  }
};

const parseTruncatedJsonSpan = (text: string, start: number): JsonSpan | null => {
  const openCh = text[start];
  if (openCh !== '{' && openCh !== '[') return null;
  const n = text.length;
  const stack: Array<{
    kind: '{' | '[';
    expect: 'key_or_end' | 'key_only' | 'colon' | 'value' | 'value_or_end' | 'comma_or_end';
  }> = [{ kind: openCh, expect: openCh === '{' ? 'key_or_end' : 'value_or_end' }];
  let pos = start + 1;
  let completeLexemes = 0;
  let hasKeyValue = false;
  let hasArrayComma = false;
  let hasNestedContainer = false;

  const skipWs = (): void => {
    while (pos < n) {
      const ch = text[pos]!;
      if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
        pos += 1;
      } else {
        break;
      }
    }
  };

  const readString = (): 'ok' | 'eof' | 'invalid' => {
    pos += 1;
    while (pos < n) {
      const c = text[pos]!;
      const code = c.charCodeAt(0);
      if (code < 0x20) return 'invalid';
      if (c === '\\') {
        if (pos + 1 >= n) return 'eof';
        const esc = text[pos + 1]!;
        if (esc === 'u') {
          const hex = text.slice(pos + 2, pos + 6);
          if (hex.length < 4) {
            return /^[0-9a-fA-F]*$/.test(hex) ? 'eof' : 'invalid';
          }
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) return 'invalid';
          pos += 6;
        } else if ('"\\/bfnrt'.includes(esc)) {
          pos += 2;
        } else {
          return 'invalid';
        }
        continue;
      }
      if (c === '"') {
        pos += 1;
        return 'ok';
      }
      pos += 1;
    }
    return 'eof';
  };

  const readKeyword = (kw: string): 'ok' | 'eof' | 'invalid' => {
    const rem = text.slice(pos, pos + kw.length);
    if (rem === kw) {
      const nextCh = text[pos + kw.length];
      if (nextCh !== undefined && /[\p{L}\p{Nd}_]/u.test(nextCh)) return 'invalid';
      pos += kw.length;
      return 'ok';
    }
    if (pos + rem.length === n && kw.startsWith(rem)) {
      pos = n;
      return 'eof';
    }
    return 'invalid';
  };

  const readNumber = (): 'ok' | 'eof' | 'invalid' => {
    const res = matchJsonNumberPrefix(text, pos, n, true);
    if (res.kind === 'ok') {
      pos = res.end;
      return 'ok';
    }
    if (res.kind === 'eof') {
      pos = n;
      return 'eof';
    }
    return 'invalid';
  };

  let exceededDepthLimit = false;
  let depthLimitEnd = n;
  let endedInTruncatedString = false;
  let endedInTruncatedNumber = false;
  let topArrayFirstStringCompleted = false;

  while (pos < n && stack.length > 0) {
    skipWs();
    if (pos >= n) break;
    const top = stack[stack.length - 1]!;
    const ch = text[pos]!;
    if (top.expect === 'key_or_end' || top.expect === 'key_only') {
      if (ch === '}' && top.expect === 'key_or_end') {
        stack.pop();
        pos += 1;
        completeLexemes += 1;
        if (stack.length > 0) stack[stack.length - 1]!.expect = 'comma_or_end';
        continue;
      }
      if (ch !== '"') return null;
      const sr = readString();
      if (sr === 'invalid') return null;
      if (sr === 'eof') break;
      completeLexemes += 1;
      top.expect = 'colon';
      continue;
    }
    if (top.expect === 'colon') {
      if (ch !== ':') return null;
      pos += 1;
      hasKeyValue = true;
      top.expect = 'value';
      continue;
    }
    if (top.expect === 'comma_or_end') {
      if (ch === (top.kind === '{' ? '}' : ']')) {
        stack.pop();
        pos += 1;
        completeLexemes += 1;
        if (stack.length > 0) stack[stack.length - 1]!.expect = 'comma_or_end';
        continue;
      }
      if (ch !== ',') return null;
      pos += 1;
      if (top.kind === '[') hasArrayComma = true;
      top.expect = top.kind === '{' ? 'key_only' : 'value';
      continue;
    }
    if (ch === ']' && top.expect === 'value_or_end') {
      stack.pop();
      pos += 1;
      completeLexemes += 1;
      if (stack.length > 0) stack[stack.length - 1]!.expect = 'comma_or_end';
      continue;
    }
    if (ch === '{' || ch === '[') {
      if (stack.length >= 32) {
        exceededDepthLimit = true;
        depthLimitEnd = pos;
        break;
      }
      hasNestedContainer = true;
      stack.push({ kind: ch, expect: ch === '{' ? 'key_or_end' : 'value_or_end' });
      pos += 1;
      continue;
    }
    if (ch === '"') {
      const sr = readString();
      if (sr === 'invalid') return null;
      if (sr === 'eof') {
        endedInTruncatedString = true;
        break;
      }
      if (openCh === '[' && stack.length === 1 && completeLexemes === 0) {
        topArrayFirstStringCompleted = true;
      }
      completeLexemes += 1;
      top.expect = 'comma_or_end';
      continue;
    }
    if (ch === 't') {
      const kr = readKeyword('true');
      if (kr === 'invalid') return null;
      if (kr === 'eof') break;
      completeLexemes += 1;
      top.expect = 'comma_or_end';
      continue;
    }
    if (ch === 'f') {
      const kr = readKeyword('false');
      if (kr === 'invalid') return null;
      if (kr === 'eof') break;
      completeLexemes += 1;
      top.expect = 'comma_or_end';
      continue;
    }
    if (ch === 'n') {
      const kr = readKeyword('null');
      if (kr === 'invalid') return null;
      if (kr === 'eof') break;
      completeLexemes += 1;
      top.expect = 'comma_or_end';
      continue;
    }
    if (ch === '-' || (ch >= '0' && ch <= '9')) {
      const nr = readNumber();
      if (nr === 'invalid') return null;
      if (nr === 'eof') {
        endedInTruncatedNumber = true;
        break;
      }
      completeLexemes += 1;
      top.expect = 'comma_or_end';
      continue;
    }
    return null;
  }

  if (exceededDepthLimit) {
    let depth = stack.length;
    let inStr = false;
    let esc = false;
    let outerEnd = n;
    for (let k = depthLimitEnd; k < n; k += 1) {
      const c = text[k]!;
      if (inStr) {
        if (esc) esc = false;
        else if (c === '\\') esc = true;
        else if (c === '"') inStr = false;
        continue;
      }
      if (c === '"') {
        inStr = true;
      } else if (c === '{' || c === '[') {
        depth += 1;
      } else if (c === '}' || c === ']') {
        depth -= 1;
        if (depth === 0) {
          outerEnd = k + 1;
          break;
        }
      }
    }
    return {
      start,
      end: outerEnd,
      lexEnd: depthLimitEnd,
      canonical: '',
      nestedCanonicals: new Set<string>(),
      nestedSpans: collectNestedJsonSpans(text, start, depthLimitEnd),
      isTruncated: true,
      exceededDepthLimit: true,
    };
  }

  if (stack.length === 0) return null;
  const validTruncated =
    (hasKeyValue && completeLexemes >= 1) ||
    (hasArrayComma && completeLexemes >= 1) ||
    (openCh === '[' &&
      (endedInTruncatedString || endedInTruncatedNumber || topArrayFirstStringCompleted)) ||
    (completeLexemes >= 2 && hasNestedContainer);
  if (!validTruncated) {
    return null;
  }
  return {
    start,
    end: n,
    canonical: '',
    nestedCanonicals: new Set<string>(),
    nestedSpans: collectNestedJsonSpans(text, start, n),
    isTruncated: true,
  };
};

const extractJsonSpans = (text: string, options?: { allowTruncated?: boolean }): JsonSpan[] => {
  const spans: JsonSpan[] = [];
  if (!text.includes('{') && !text.includes('[')) return spans;
  const n = text.length;
  for (let i = 0; i < n && spans.length < 4_000; i++) {
    const ch = text[i];
    if (ch !== '{' && ch !== '[') continue;
    const stack: string[] = [ch === '{' ? '}' : ']'];
    let inStr = false;
    let esc = false;
    let matchedEnd = -1;
    let exceededDepth = false;
    let j = i + 1;
    for (; j < n && j - i <= 16_000; j++) {
      const c = text[j]!;
      if (inStr) {
        if (esc) {
          esc = false;
        } else if (c === '\\') {
          esc = true;
        } else if (c === '"') {
          inStr = false;
        }
        continue;
      }
      if (c === '"') {
        inStr = true;
      } else if (c === '{' || c === '[') {
        if (stack.length >= 32) {
          exceededDepth = true;
          break;
        }
        stack.push(c === '{' ? '}' : ']');
      } else if (c === '}' || c === ']') {
        if (stack[stack.length - 1] !== c) break;
        stack.pop();
        if (stack.length === 0) {
          matchedEnd = j + 1;
          break;
        }
      }
    }
    const hitScanCap = j < n && j - i > 16_000;
    if (matchedEnd === -1) {
      if (options?.allowTruncated && (j === n || exceededDepth || hitScanCap) && stack.length > 0) {
        const trunc = parseTruncatedJsonSpan(text, i);
        if (trunc) {
          spans.push(trunc);
          i = trunc.end - 1;
        }
      }
      continue;
    }
    const slice = text.slice(i, matchedEnd);
    try {
      const parsed: unknown = JSON.parse(slice);
      if (parsed !== null && typeof parsed === 'object') {
        const nestedCanonicals = new Set<string>();
        collectNestedJsonCanonicals(parsed, nestedCanonicals);
        spans.push({
          start: i,
          end: matchedEnd,
          canonical: canonicalJsonValue(parsed),
          nestedCanonicals,
          nestedSpans: collectNestedJsonSpans(text, i, matchedEnd),
        });
        i = matchedEnd - 1;
      }
    } catch {
      // Not valid JSON; keep scanning.
    }
  }
  return spans;
};

const lexJsonSlice = (slice: string): string[] | null => {
  const out: string[] = [];
  const n = slice.length;
  for (let i = 0; i < n; ) {
    const ch = slice[i]!;
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      i += 1;
      continue;
    }
    if (ch === '{' || ch === '}' || ch === '[' || ch === ']' || ch === ':' || ch === ',') {
      out.push(ch);
      i += 1;
      continue;
    }
    if (ch === '"') {
      let j = i + 1;
      let esc = false;
      while (j < n) {
        const c = slice[j]!;
        if (esc) {
          esc = false;
        } else if (c === '\\') {
          esc = true;
        } else if (c === '"') {
          break;
        }
        j += 1;
      }
      if (j >= n) return null;
      try {
        out.push(`STR:${JSON.parse(slice.slice(i, j + 1))}`);
      } catch {
        return null;
      }
      i = j + 1;
      continue;
    }
    if (slice.startsWith('true', i) && !/[\p{L}\p{Nd}_]/u.test(slice[i + 4] ?? '')) {
      out.push('PRIM:true');
      i += 4;
      continue;
    }
    if (slice.startsWith('false', i) && !/[\p{L}\p{Nd}_]/u.test(slice[i + 5] ?? '')) {
      out.push('PRIM:false');
      i += 5;
      continue;
    }
    if (slice.startsWith('null', i) && !/[\p{L}\p{Nd}_]/u.test(slice[i + 4] ?? '')) {
      out.push('PRIM:null');
      i += 4;
      continue;
    }
    const numMatch = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(slice.slice(i));
    if (numMatch && !/[\p{L}\p{Nd}_]/u.test(slice[i + numMatch[0].length] ?? '')) {
      const val = Number(numMatch[0]);
      out.push(`NUM:${Number.isFinite(val) ? (Object.is(val, -0) ? 0 : val) : numMatch[0]}`);
      i += numMatch[0].length;
      continue;
    }
    return null;
  }
  return out.length > 0 ? out : null;
};

const lexJsonWithOffsets = (
  text: string,
  baseStart: number,
  baseEnd: number,
  allowTruncatedTail = false,
): Array<{ start: number; end: number; tok: string }> | null => {
  const out: Array<{ start: number; end: number; tok: string }> = [];
  for (let i = baseStart; i < baseEnd; ) {
    const ch = text[i]!;
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      i += 1;
      continue;
    }
    if (ch === '{' || ch === '}' || ch === '[' || ch === ']' || ch === ':' || ch === ',') {
      out.push({ start: i, end: i + 1, tok: ch });
      i += 1;
      continue;
    }
    if (ch === '"') {
      let j = i + 1;
      let esc = false;
      let hasCtrl = false;
      while (j < baseEnd) {
        const c = text[j]!;
        if (c.charCodeAt(0) < 0x20) {
          hasCtrl = true;
          break;
        }
        if (esc) {
          esc = false;
        } else if (c === '\\') {
          esc = true;
        } else if (c === '"') {
          break;
        }
        j += 1;
      }
      if (hasCtrl) return null;
      if (j >= baseEnd) {
        if (!allowTruncatedTail) return null;
        out.push({
          start: i,
          end: baseEnd,
          tok: `TRUNC_STR:${decodeJsonStringFragment(text.slice(i + 1, baseEnd))}`,
        });
        break;
      }
      try {
        out.push({ start: i, end: j + 1, tok: `STR:${JSON.parse(text.slice(i, j + 1))}` });
      } catch {
        return null;
      }
      i = j + 1;
      continue;
    }
    if (text.startsWith('true', i) && !/[\p{L}\p{Nd}_]/u.test(text[i + 4] ?? '')) {
      out.push({ start: i, end: i + 4, tok: 'PRIM:true' });
      i += 4;
      continue;
    }
    if (text.startsWith('false', i) && !/[\p{L}\p{Nd}_]/u.test(text[i + 5] ?? '')) {
      out.push({ start: i, end: i + 5, tok: 'PRIM:false' });
      i += 5;
      continue;
    }
    if (text.startsWith('null', i) && !/[\p{L}\p{Nd}_]/u.test(text[i + 4] ?? '')) {
      out.push({ start: i, end: i + 4, tok: 'PRIM:null' });
      i += 4;
      continue;
    }
    if (ch === '-' || (ch >= '0' && ch <= '9')) {
      const numRes = matchJsonNumberPrefix(text, i, baseEnd, allowTruncatedTail);
      if (numRes.kind === 'ok') {
        const val = Number(numRes.raw);
        out.push({
          start: i,
          end: numRes.end,
          tok: `NUM:${Number.isFinite(val) ? (Object.is(val, -0) ? 0 : val) : numRes.raw}`,
        });
        i = numRes.end;
        continue;
      }
      if (numRes.kind === 'eof') {
        out.push({ start: i, end: baseEnd, tok: `TRUNC_NUM:${text.slice(i, baseEnd)}` });
        break;
      }
      return null;
    }
    if (allowTruncatedTail) {
      const tail = text.slice(i, baseEnd);
      if (
        (tail.length < 4 && 'true'.startsWith(tail)) ||
        (tail.length < 5 && 'false'.startsWith(tail)) ||
        (tail.length < 4 && 'null'.startsWith(tail))
      ) {
        break;
      }
    }
    return null;
  }
  return out.length > 0 ? out : null;
};

const lexRelaxedJsonSlice = (slice: string): string[] | null => {
  const out: string[] = [];
  const n = slice.length;
  for (let i = 0; i < n; ) {
    const ch = slice[i]!;
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      i += 1;
      continue;
    }
    if (ch === '{' || ch === '}' || ch === '[' || ch === ']' || ch === ':' || ch === ',') {
      out.push(ch);
      i += 1;
      continue;
    }
    if (ch === '"') {
      let j = i + 1;
      let esc = false;
      while (j < n) {
        const c = slice[j]!;
        if (esc) {
          esc = false;
        } else if (c === '\\') {
          esc = true;
        } else if (c === '"') {
          break;
        }
        j += 1;
      }
      if (j >= n) return null;
      try {
        out.push(`STR:${JSON.parse(slice.slice(i, j + 1))}`);
      } catch {
        return null;
      }
      i = j + 1;
      continue;
    }
    if (slice.startsWith('true', i) && !/[\p{L}\p{Nd}_]/u.test(slice[i + 4] ?? '')) {
      out.push('PRIM:true');
      i += 4;
      continue;
    }
    if (slice.startsWith('false', i) && !/[\p{L}\p{Nd}_]/u.test(slice[i + 5] ?? '')) {
      out.push('PRIM:false');
      i += 5;
      continue;
    }
    if (slice.startsWith('null', i) && !/[\p{L}\p{Nd}_]/u.test(slice[i + 4] ?? '')) {
      out.push('PRIM:null');
      i += 4;
      continue;
    }
    const numMatch = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(slice.slice(i));
    if (numMatch && !/[\p{L}\p{Nd}_]/u.test(slice[i + numMatch[0].length] ?? '')) {
      const val = Number(numMatch[0]);
      out.push(`NUM:${Number.isFinite(val) ? (Object.is(val, -0) ? 0 : val) : numMatch[0]}`);
      i += numMatch[0].length;
      continue;
    }
    const keyMatch = /^([A-Za-z_][A-Za-z0-9_.-]*)(?=[\t\r\n\p{Zs}]*:)/u.exec(slice.slice(i));
    if (keyMatch) {
      out.push(`UNQUOTED_KEY:${keyMatch[1]!}`);
      i += keyMatch[1]!.length;
      continue;
    }
    return null;
  }
  return out.length > 0 ? out : null;
};

const jsonLexMatches = (sLex: ReadonlyArray<string>, cLex: ReadonlyArray<string>): boolean => {
  if (sLex.length !== cLex.length) return false;
  for (let idx = 0; idx < cLex.length; idx++) {
    const sTok = sLex[idx]!;
    const cTok = cLex[idx]!;
    if (sTok === cTok) continue;
    if (
      sTok.startsWith('STR:') &&
      sLex[idx + 1] === ':' &&
      cTok.startsWith('UNQUOTED_KEY:') &&
      sTok.slice(4) === cTok.slice('UNQUOTED_KEY:'.length)
    ) {
      continue;
    }
    return false;
  }
  return true;
};

const extractRawQuotedStrings = (text: string): string[] => {
  const out: string[] = [];
  const n = text.length;
  for (let i = 0; i < n; ) {
    if (text[i] !== '"') {
      i += 1;
      continue;
    }
    let j = i + 1;
    let esc = false;
    while (j < n) {
      const c = text[j]!;
      if (esc) {
        esc = false;
      } else if (c === '\\') {
        esc = true;
      } else if (c === '"') {
        break;
      }
      j += 1;
    }
    if (j >= n) break;
    try {
      out.push(String(JSON.parse(text.slice(i, j + 1))));
    } catch {
      out.push(text.slice(i + 1, j));
    }
    i = j + 1;
  }
  return out;
};

const semVerCaseKey = (rawValue: string): string | null => {
  const m =
    /^(v?)(\d+\.\d+(?:\.\d+)*)(?:(-[0-9a-z-]+(?:\.[0-9a-z-]+)*)?(\+[0-9a-z-]+(?:\.[0-9a-z-]+)*)|(-(?=[0-9a-z.-]*[a-z])[0-9a-z-]+(?:\.[0-9a-z-]+)*))$/i.exec(
      rawValue,
    );
  if (!m) return null;
  return `${m[1]!.toLowerCase()}${m[2]!}${m[3] ?? ''}${m[4] ?? ''}${m[5] ?? ''}`;
};

const readAttachedTokenPrefix = (text: string, start: number): string => {
  if (
    start >= 2 &&
    text.slice(start - 2, start) === '*.' &&
    (start === 2 || /[\s([{"':,;=<>]/.test(text[start - 3]!))
  ) {
    return '*.';
  }
  if (start >= 1) {
    const ch = text[start - 1]!;
    if (ch === '_') {
      return start >= 2 && /[\p{L}\p{Nd}]/u.test(text[start - 2]!) ? 'id_' : 'lead_';
    }
    if (
      (ch === '!' || ch === '\u00ac') &&
      (start === 1 || /[\s([{"':,;=&|]/.test(text[start - 2]!))
    ) {
      return ch;
    }
  }
  return '';
};

const readAttachedTokenSuffix = (text: string, end: number): string => {
  if (end < text.length && text[end] === '_') {
    return end + 1 < text.length && /[\p{L}\p{Nd}]/u.test(text[end + 1]!) ? '_id' : '_trail';
  }
  return '';
};
const PER_RATE_TIME_UNIT_RE =
  /^(?:ns|us|\u00b5s|\u03bcs|ms|s|sec|secs|second|seconds|min|mins|minute|minutes|hr|hrs|hour|hours|h|d|day|days|wk|wks|week|weeks|mo|mos|month|months|yr|yrs|year|years)$/i;
const RATIO_DENOM_COUNT_NOUN_RE =
  /^(?:packets?|requests?|routes?|prefixes|hosts?|nodes?|servers?|users?|connections?|sessions?|samples?|events?|probes?|tests?|cases?|patients?|people|records?|blocks?|frames?|cells?|queries|attempts?|trials?|units?|items?|devices?|clients?|peers?|links?|paths?|asns?|domains?|ips?|drops?|errors?|failures?|outages?|incidents?|alerts?|messages?|calls?|jobs?|tasks?|runs?|cycles?|steps?|hits?|misses|checks?|scans?|pings?|hops?|ports?|flows?|streams?|chunks?|segments?|shards?|replicas?|instances?|workers?|threads?|processes|cores?|rows?|entries|files?|lines?|words?|chars?|characters?|tokens?|pages?|views?|clicks?|visits?|orders?|trades?|transactions?|accounts?|customers?|subscribers?|members?|citizens?|residents?|voters?|students?|households?|vehicles?|flights?|vessels?|ships?|satellites?|sensors?|sites?|regions?|countries|cities|zones?|networks?|isps?|carriers?|providers?|operators?)$/i;
const CHANGE_AMOUNT_VERB_RE =
  /^(?:rose|risen|rises|rising|grew|grown|grows|growing|increased|increases|increasing|jumped|jumps|jumping|surged|surges|surging|climbed|climbs|climbing|gained|gains|gaining|expanded|expands|expanding|fell|fallen|falls|falling|dropped|drops|dropping|decreased|decreases|decreasing|declined|declines|declining|slipped|slips|slipping|plunged|plunges|plunging|tumbled|tumbles|tumbling|shrank|shrunk|shrinks|shrinking|lost|loses|losing|added|adds|adding|cut|cuts|cutting|trimmed|trims|reduced|reduces|reducing|up|down)$/i;
const SPACED_SLASH_BETWEEN_RE = /^[\t\p{Zs}]*\/[\t\p{Zs}]*$/u;
const SCHEMELESS_MATCH_URL_RE =
  /(?<![a-z0-9@._/:=-])((?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:xn--[a-z0-9-]{2,59}|[a-z]{2,24})(?::\d{1,5})?(?:\/[^\s<>()"'[\]]*|\?[^\s<>()"'[\]]+|#[^\s<>()"'[\]]+))/gi;

type GroundingToken = {
  value: string;
  rawValue: string;
  start: number;
  end: number;
  sentenceIdx: number;
  skippableCountryCodeParen: boolean;
  hasLeadingLineBullet: boolean;
  unitCaseKey: string | null;
  bareBNeutralized: boolean;
  inNumericUnitChain?: boolean;
  prevNumSep: string;
};

type TokenizedGroundingText = {
  normalized: string;
  rawText: string;
  tokens: GroundingToken[];
};

type NormalizedUrlSpan = {
  start: number;
  end: number;
  hostEnd: number;
  normalized: string;
};

const extractJsonStringValues = (text: string): string[] => {
  const spans = extractJsonSpans(text);
  if (spans.length === 0) return [];
  const out: string[] = [];
  const collect = (val: unknown, depth: number): void => {
    if (depth > 32 || out.length >= 200) return;
    if (typeof val === 'string') {
      if (val.trim().length > 0) out.push(val);
      return;
    }
    if (Array.isArray(val)) {
      for (const item of val) collect(item, depth + 1);
      return;
    }
    if (val !== null && typeof val === 'object') {
      for (const v of Object.values(val as Record<string, unknown>)) {
        collect(v, depth + 1);
      }
    }
  };
  for (const sp of spans) {
    try {
      collect(JSON.parse(text.slice(sp.start, sp.end)), 0);
    } catch {
      // ignore unparseable span
    }
  }
  return out;
};

const STANDALONE_TECH_PATH_SPAN_RE = /(?:^|(?<=[\s([{"':,=]))((?:\.\.?\/|\/)[^\s"'<>()[\]{}]+)/g;

const extractStandaloneTechnicalPathSpans = (
  text: string,
): Array<{ start: number; end: number }> => {
  const spans: Array<{ start: number; end: number }> = [];
  if (!text.includes('/')) return spans;
  STANDALONE_TECH_PATH_SPAN_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = STANDALONE_TECH_PATH_SPAN_RE.exec(text)) !== null) {
    const raw = m[1]!;
    // Never treat `//host/path` inside `https://host/path` URL schemes as a standalone path;
    // URL host case is intentionally case-insensitive while URL path case is checked separately.
    if (raw.startsWith('//') && m.index > 0 && text[m.index - 1] === ':') {
      continue;
    }
    const trimmed = trimTrailingChars(raw, '.,;:!?)]}');
    if (trimmed.length >= 2 && /[A-Za-z]/.test(trimmed)) {
      spans.push({ start: m.index, end: m.index + trimmed.length });
    }
  }
  return spans;
};

const tokenOverlapsSpan = (
  tok: { start: number; end: number },
  spans: ReadonlyArray<{ start: number; end: number }>,
): boolean => spans.some((sp) => tok.end > sp.start && tok.start < sp.end);

type CachedGroundingSnippet = TokenizedGroundingText & {
  urlSpans?: NormalizedUrlSpan[];
  combinedUrlSpans?: NormalizedUrlSpan[];
  technicalPathSpans?: Array<{ start: number; end: number }>;
  jsonStringValues?: string[];
  jsonSpans?: JsonSpan[];
  jsonSpanLexCache?: WeakMap<JsonSpan, JsonLexToken[] | null>;
  quotedLineSpans?: ReadonlyArray<QuotedLineSpan>;
  tokenSet: Set<string>;
  hasSkippableTokens: boolean;
};

type PreparedGroundingSourceMeta = {
  parsedSnippets: Array<{
    provider: string;
    identifier: string | null;
    full: string;
    fullPreserveCase: string;
  }>;
  knownProviders: string[];
  sentFullSet: Set<string>;
  repoProviders: Set<string>;
  hasAnyRepoProvider: boolean;
  isSnippetRepoProvider: (provider: string) => boolean;
  normalizedSnippetUrls: Array<string | null>;
  normalizedSnippetUrlSet: Set<string>;
  anySnippetHasUrl: boolean;
  snippetOwnedIds: Set<string>[];
};

type PreparedGroundingContext = {
  boundedSnippetTexts: string[];
  tokenizedSnippets: Array<CachedGroundingSnippet | undefined>;
  citationResultCache: Map<string, RetrievedSnippet | null>;
  matchCache: Map<string, { verbatim: boolean; overlap: number } | null>;
  pass2GlobalBudget: { remaining: number };
  getSourceMeta: () => PreparedGroundingSourceMeta;
};

const GENERIC_PROVIDER_SUFFIXES = new Set([
  'api',
  'article',
  'articles',
  'bgp',
  'bgp health',
  'bgp routing',
  'country',
  'country code',
  'ct log',
  'ct logs',
  'certificate transparency',
  'certificate transparency logs',
  'certificates',
  'certs',
  'data',
  'database',
  'en',
  'encyclopedia',
  'english',
  'feed',
  'filing',
  'filings',
  'free encyclopedia',
  'global news',
  'iso code',
  'iso-2',
  'iso2',
  'national',
  'news',
  'outage data',
  'page',
  'pages',
  'project',
  'records',
  'region',
  'registry',
  'report',
  'reports',
  'ripe ncc',
  'ripe ris',
  'ris',
  'routing',
  'routing data',
  'search',
  'service',
  'telemetry',
  'the free encyclopedia',
  'tv',
  'web',
]);

const MAX_CITATION_SOURCE_CHARS = 2_048;
const MAX_CITATION_EXCERPT_CHARS = 2_048;

const ITEM_URL_PLACEHOLDERS = new Set([
  'n/a',
  'na',
  'null',
  'none',
  'nil',
  'unknown',
  'not available',
  'not applicable',
  'not specified',
  'unavailable',
  'not provided',
  'no url',
  'none available',
  '-',
  '--',
  '\u2014',
  '#',
  'tbd',
  'undefined',
  'unspecified',
  'url not available',
  'url if available',
]);

const RESERVED_PROVIDER_NAMES = new Set([
  'wikipedia',
  'gdelt',
  'ripestat',
  'ripestat country routing',
  'ioda',
  'cloudflare radar',
  'sec edgar',
  'github',
  'etherscan',
  'dexscreener',
  'wayback machine',
  'veritas identity',
  'social graph',
  'infra pivot',
  'infra pivot (rdap domain)',
  'infra pivot (crt.sh)',
  'infra pivot (ripestat ip)',
  'infra pivot (rdap ip)',
  'infra pivot (ripestat asn)',
  'infra pivot (rdap asn)',
  'rdap',
  'crt.sh',
]);

const KNOWN_PROVIDER_DOMAINS: ReadonlyArray<{ match: RegExp; domains: ReadonlyArray<string> }> = [
  { match: /\bripestat\b/i, domains: ['stat.ripe.net', 'ripe.net'] },
  {
    match: /\bioda\b/i,
    domains: ['ioda.inetintel.cc.gatech.edu', 'api.ioda.inetintel.cc.gatech.edu'],
  },
  { match: /\bcloudflare\s+radar\b/i, domains: ['radar.cloudflare.com', 'api.cloudflare.com'] },
  { match: /\bwikipedia\b/i, domains: ['wikipedia.org'] },
  { match: /\bgithub\b/i, domains: ['github.com'] },
  { match: /\bsec\s+edgar\b/i, domains: ['sec.gov'] },
  { match: /\betherscan\b/i, domains: ['etherscan.io'] },
  { match: /\bdexscreener\b/i, domains: ['dexscreener.com'] },
  { match: /\bwayback\s+machine\b/i, domains: ['web.archive.org'] },
  { match: /\bcrt\.sh\b/i, domains: ['crt.sh'] },
  { match: /\brdap\b/i, domains: ['rdap.org'] },
];

const UNICODE_RELATIONAL_OP_CLASS =
  '\\u2208-\\u220d\\u2223-\\u2226\\u223c-\\u2292\\u22a2-\\u22b5\\u22cd-\\u22ed\\u22f2-\\u22ff\\u2a66-\\u2afa';

const UNICODE_RELATIONAL_OP_TOKEN_SRC = `[${UNICODE_RELATIONAL_OP_CLASS}]\\u0338?`;

const UNICODE_RELATIONAL_OP_RE = new RegExp(`^${UNICODE_RELATIONAL_OP_TOKEN_SRC}$`);

const SOFT_WS_SRC = '(?:[\\t\\p{Zs}]|\\r?\\n(?![\\t\\p{Zs}]*\\r?\\n))';

const ISO_CURRENCY_CODE_NO_ETH_SRC =
  '(?:usd|eur|gbp|jpy|chf|cad|aud|nzd|cny|rmb|hkd|sgd|krw|inr|rub|brl|mxn|zar|sek|nok|dkk|pln|ils|sar|aed|irr|uah|twd|thb|idr|myr|php|vnd|ngn|egp|pkr|czk|huf|usdt|usdc|btc)';

const ISO_CURRENCY_CODE_SRC = `(?:${ISO_CURRENCY_CODE_NO_ETH_SRC}|eth)`;

const ISO_NUM_GUARD_SRC =
  '(?!0x[0-9a-f]|\\d{1,3}(?:\\.\\d{1,3}){2,3}(?![\\d.])|\\d{4}-\\d{2}-\\d{2})';

const PHP_SCALE_WORDS_SRC =
  '(?:thousand|million|billion|trillion|bn|bln|mn|mln|mm|mio|bio|tn|trn|k|m|b|t)';

const PHP_VERSION_GUARD_SRC = `(?!php[\\t\\p{Zs}]+(?:[1-9]\\.\\d(?!\\d|${PHP_SCALE_WORDS_SRC}(?![a-z0-9])|-[\\t\\p{Zs}]*${PHP_SCALE_WORDS_SRC}\\b|[\\t\\p{Zs}]*(?:[-\\u2013~]|to\\b)[\\t\\p{Zs}]*\\d+(?:\\.\\d+)?[\\t\\p{Zs}]*(?:-[\\t\\p{Zs}]*)?${PHP_SCALE_WORDS_SRC}\\b|/[a-z]|[\\t\\p{Zs}]+(?:${PHP_SCALE_WORDS_SRC}|per)\\b)|[1-9]\\.\\d+\\.\\d+(?!\\d)|[1-9](?=[\\t\\p{Zs}]+(?:or\\b|and\\b|is\\b|was\\b|runtime\\b|version\\b|release\\b|upgrade\\b|support|eol\\b|compat|required|recommended|deprecated|affected|installed|enabled|only\\b))))`;

const RANGE_SCALE_TOKEN_RE =
  /^(?:thousand|million|billion|trillion|bn|bln|mn|mln|mio|bio|tn|trn|k|m|b|t)$/i;

const CURRENCY_RANGE_SCALE_TOKEN_RE =
  /^(?:thousand|million|billion|trillion|bn|bln|mn|mln|mm|mio|bio|tn|trn|k|m|b|t)$/i;

const isRangeScaleTokenForDim = (tok: string, dim: string): boolean =>
  dim.startsWith('currency:')
    ? CURRENCY_RANGE_SCALE_TOKEN_RE.test(tok)
    : RANGE_SCALE_TOKEN_RE.test(tok);

const RANGE_SCALE_MULTIPLIER: ReadonlyMap<string, number> = new Map([
  ['k', 1e3],
  ['thousand', 1e3],
  ['m', 1e6],
  ['mn', 1e6],
  ['mln', 1e6],
  ['mm', 1e6],
  ['mio', 1e6],
  ['million', 1e6],
  ['b', 1e9],
  ['bn', 1e9],
  ['bln', 1e9],
  ['bio', 1e9],
  ['billion', 1e9],
  ['t', 1e12],
  ['tn', 1e12],
  ['trn', 1e12],
  ['trillion', 1e12],
]);

const RANGE_RATE_PREPOSITION_RE = /^(?:per|each|every)$/i;

const RANGE_RELATIVE_TIME_ADVERB_RE = /^(?:ago|later|earlier|prior|before|after|old)$/i;

const SHARED_REGULAR_COUNT_NOUN_STEMS = [
  'user',
  'customer',
  'citizen',
  'resident',
  'victim',
  'worker',
  'troop',
  'soldier',
  'subscriber',
  'account',
  'share',
  'view',
  'download',
  'request',
  'message',
  'email',
  'transaction',
  'parameter',
  'token',
] as const;

const SHARED_COUNT_NOUN_NON_UNIT_SRC = `people|quer(?:y|ies)|${SHARED_REGULAR_COUNT_NOUN_STEMS.map((s) => `${s}s?`).join('|')}`;

const SHARED_COUNT_NOUN_PLURAL_SRC = `people|queries|${SHARED_REGULAR_COUNT_NOUN_STEMS.map((s) => `${s}s`).join('|')}`;

const RANGE_NON_UNIT_COUNT_NOUN_RE = new RegExp(
  `^(?:${SHARED_COUNT_NOUN_NON_UNIT_SRC}|countries|nations?|cities|provinces?|regions?|districts?|states|homes?|sites?|stations?|servers?|nodes?|routers?|networks?|cables?|operators?|providers?|isps?|planes?|ships?|vessels?|hospitals?|schools?|companies|firms|banks|protesters?|officials?|asns?|prefixes?|exchanges?|routes?|subnets?|endpoints?|domains?|ips?|alerts?|events?|incidents?|outages?|suspects?|devices?|connections?|packets?|frames?|flows?|sessions?|streams?|links?|ports?|peers?|hops?|paths?|tunnels?|probes?|sensors?|monitors?|targets?|hosts?|clusters?|instances?|containers?|services?|gateways?|switches?|firewalls?|prox(?:y|ies)|relays?|towers?|antennas?|satellites?|transponders?|channels?|carriers?|blocks?|records?|entr(?:y|ies)|files?|chunks?|shards?|jobs?|tasks?|threads?|processes?|errors?|failures?|drops?|timeouts?|retr(?:y|ies)|attacks?|breaches?|vulnerabilit(?:y|ies)|leaks?|hijacks?|disruptions?|blackouts?|shutdowns?)$`,
  'i',
);

const BILLION_SCALE_COUNT_NOUN_RE = new RegExp(
  `^(?:${SHARED_COUNT_NOUN_PLURAL_SRC}|dollars|euros|pounds|yen|yuan|pesos|rupees)$`,
  'i',
);

const MONTH_NAME_RE =
  /^(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)$/i;

const ISO_CURRENCY_EXACT_RE = new RegExp(`^${ISO_CURRENCY_CODE_SRC}$`, 'iu');

const CANONICAL_CURRENCY_DIM_MAP: ReadonlyMap<string, string> = new Map([
  ['$', 'currency:usd'],
  ['us$', 'currency:usd'],
  ['usd', 'currency:usd'],
  ['ca$', 'currency:cad'],
  ['c$', 'currency:cad'],
  ['cad', 'currency:cad'],
  ['au$', 'currency:aud'],
  ['a$', 'currency:aud'],
  ['aud', 'currency:aud'],
  ['nz$', 'currency:nzd'],
  ['nzd', 'currency:nzd'],
  ['hk$', 'currency:hkd'],
  ['hkd', 'currency:hkd'],
  ['sg$', 'currency:sgd'],
  ['s$', 'currency:sgd'],
  ['sgd', 'currency:sgd'],
  ['nt$', 'currency:twd'],
  ['twd', 'currency:twd'],
  ['\u20ac', 'currency:eur'],
  ['eur', 'currency:eur'],
  ['\u00a3', 'currency:gbp'],
  ['gbp', 'currency:gbp'],
  ['\u00a5', 'currency:jpy'],
  ['jp\u00a5', 'currency:jpy'],
  ['jpy', 'currency:jpy'],
  ['cn\u00a5', 'currency:cny'],
  ['cny', 'currency:cny'],
  ['rmb', 'currency:cny'],
  ['\u20b9', 'currency:inr'],
  ['inr', 'currency:inr'],
  ['\u20a9', 'currency:krw'],
  ['krw', 'currency:krw'],
  ['\u20bd', 'currency:rub'],
  ['rub', 'currency:rub'],
  ['r$', 'currency:brl'],
  ['brl', 'currency:brl'],
  ['\u20aa', 'currency:ils'],
  ['ils', 'currency:ils'],
  ['\u20b1', 'currency:php'],
  ['php', 'currency:php'],
  ['\u0e3f', 'currency:thb'],
  ['thb', 'currency:thb'],
  ['\u20ab', 'currency:vnd'],
  ['vnd', 'currency:vnd'],
  ['\u20a6', 'currency:ngn'],
  ['ngn', 'currency:ngn'],
  ['\u20b4', 'currency:uah'],
  ['uah', 'currency:uah'],
  ['\u20bf', 'currency:btc'],
  ['btc', 'currency:btc'],
  ['eth', 'eth'],
]);

const canonicalCurrencyDim = (raw: string): string => {
  const key = raw.toLowerCase();
  return CANONICAL_CURRENCY_DIM_MAP.get(key) ?? `currency:${key}`;
};

const RANGE_TIME_UNIT_SECONDS: ReadonlyMap<string, number> = new Map([
  ['ns', 1e-9],
  ['us', 1e-6],
  ['\u00b5s', 1e-6],
  ['\u03bcs', 1e-6],
  ['\u00b5sec', 1e-6],
  ['\u03bcsec', 1e-6],
  ['\u00b5secs', 1e-6],
  ['\u03bcsecs', 1e-6],
  ['usec', 1e-6],
  ['usecs', 1e-6],
  ['microsecond', 1e-6],
  ['microseconds', 1e-6],
  ['ms', 1e-3],
  ['s', 1],
  ['sec', 1],
  ['secs', 1],
  ['second', 1],
  ['seconds', 1],
  ['min', 60],
  ['mins', 60],
  ['minute', 60],
  ['minutes', 60],
  ['hr', 3600],
  ['hrs', 3600],
  ['h', 3600],
  ['hour', 3600],
  ['hours', 3600],
  ['d', 86400],
  ['day', 86400],
  ['days', 86400],
  ['wk', 604800],
  ['wks', 604800],
  ['week', 604800],
  ['weeks', 604800],
  ['mo', 2592000],
  ['mos', 2592000],
  ['month', 2592000],
  ['months', 2592000],
  ['yr', 31536000],
  ['yrs', 31536000],
  ['year', 31536000],
  ['years', 31536000],
]);

const RANGE_UNIT_DIM_MAP: ReadonlyMap<string, string> = new Map([
  ['ns', 'time'],
  ['us', 'time'],
  ['\u00b5s', 'time'],
  ['\u03bcs', 'time'],
  ['\u00b5sec', 'time'],
  ['\u03bcsec', 'time'],
  ['\u00b5secs', 'time'],
  ['\u03bcsecs', 'time'],
  ['usec', 'time'],
  ['usecs', 'time'],
  ['microsecond', 'time'],
  ['microseconds', 'time'],
  ['ms', 'time'],
  ['s', 'time'],
  ['sec', 'time'],
  ['secs', 'time'],
  ['second', 'time'],
  ['seconds', 'time'],
  ['min', 'time'],
  ['mins', 'time'],
  ['minute', 'time'],
  ['minutes', 'time'],
  ['hr', 'time'],
  ['hrs', 'time'],
  ['h', 'time'],
  ['hour', 'time'],
  ['hours', 'time'],
  ['d', 'time'],
  ['day', 'time'],
  ['days', 'time'],
  ['wk', 'time'],
  ['wks', 'time'],
  ['week', 'time'],
  ['weeks', 'time'],
  ['mo', 'time'],
  ['mos', 'time'],
  ['month', 'time'],
  ['months', 'time'],
  ['yr', 'time'],
  ['yrs', 'time'],
  ['year', 'time'],
  ['years', 'time'],
  ['%', 'percent'],
  ['percent', 'percent'],
  ['pct', 'percent'],
  ['ppm', 'percent'],
  ['ppb', 'percent'],
  ['ppt', 'percent'],
  ['x', 'multiplier'],
  ['\u00d7', 'multiplier'],
  ['b', 'data'],
  ['kb', 'data'],
  ['mb', 'data'],
  ['gb', 'data'],
  ['tb', 'data'],
  ['pb', 'data'],
  ['kib', 'data'],
  ['mib', 'data'],
  ['gib', 'data'],
  ['tib', 'data'],
  ['byte', 'data'],
  ['bytes', 'data'],
  ['bit', 'data'],
  ['bits', 'data'],
  ['kbit', 'data'],
  ['kbits', 'data'],
  ['mbit', 'data'],
  ['mbits', 'data'],
  ['gbit', 'data'],
  ['gbits', 'data'],
  ['tbit', 'data'],
  ['tbits', 'data'],
  ['pbit', 'data'],
  ['pbits', 'data'],
  ['kibit', 'data'],
  ['kibits', 'data'],
  ['mibit', 'data'],
  ['mibits', 'data'],
  ['gibit', 'data'],
  ['gibits', 'data'],
  ['tibit', 'data'],
  ['tibits', 'data'],
  ['kbyte', 'data'],
  ['kbytes', 'data'],
  ['mbyte', 'data'],
  ['mbytes', 'data'],
  ['gbyte', 'data'],
  ['gbytes', 'data'],
  ['tbyte', 'data'],
  ['tbytes', 'data'],
  ['pbyte', 'data'],
  ['pbytes', 'data'],
  ['kibyte', 'data'],
  ['kibytes', 'data'],
  ['mibyte', 'data'],
  ['mibytes', 'data'],
  ['gibyte', 'data'],
  ['gibytes', 'data'],
  ['tibyte', 'data'],
  ['tibytes', 'data'],
  ['bps', 'rate'],
  ['kbps', 'rate'],
  ['mbps', 'rate'],
  ['gbps', 'rate'],
  ['tbps', 'rate'],
  ['pbps', 'rate'],
  ['kibps', 'rate'],
  ['mibps', 'rate'],
  ['gibps', 'rate'],
  ['tibps', 'rate'],
  ['pps', 'rate'],
  ['kpps', 'rate'],
  ['mpps', 'rate'],
  ['gpps', 'rate'],
  ['rps', 'rate'],
  ['krps', 'rate'],
  ['mrps', 'rate'],
  ['qps', 'rate'],
  ['kqps', 'rate'],
  ['mqps', 'rate'],
  ['tps', 'rate'],
  ['ktps', 'rate'],
  ['iops', 'rate'],
  ['fps', 'rate'],
  ['cps', 'rate'],
  ['eps', 'rate'],
  ['b/s', 'rate'],
  ['kb/s', 'rate'],
  ['mb/s', 'rate'],
  ['gb/s', 'rate'],
  ['tb/s', 'rate'],
  ['pb/s', 'rate'],
  ['kib/s', 'rate'],
  ['mib/s', 'rate'],
  ['gib/s', 'rate'],
  ['tib/s', 'rate'],
  ['b/sec', 'rate'],
  ['kb/sec', 'rate'],
  ['mb/sec', 'rate'],
  ['gb/sec', 'rate'],
  ['tb/sec', 'rate'],
  ['pb/sec', 'rate'],
  ['kib/sec', 'rate'],
  ['mib/sec', 'rate'],
  ['gib/sec', 'rate'],
  ['tib/sec', 'rate'],
  ['b/second', 'rate'],
  ['kb/second', 'rate'],
  ['mb/second', 'rate'],
  ['gb/second', 'rate'],
  ['tb/second', 'rate'],
  ['pb/second', 'rate'],
  ['bit/s', 'rate'],
  ['bits/s', 'rate'],
  ['kbit/s', 'rate'],
  ['mbit/s', 'rate'],
  ['gbit/s', 'rate'],
  ['tbit/s', 'rate'],
  ['pbit/s', 'rate'],
  ['kibit/s', 'rate'],
  ['mibit/s', 'rate'],
  ['gibit/s', 'rate'],
  ['tibit/s', 'rate'],
  ['byte/s', 'rate'],
  ['bytes/s', 'rate'],
  ['kbyte/s', 'rate'],
  ['mbyte/s', 'rate'],
  ['gbyte/s', 'rate'],
  ['tbyte/s', 'rate'],
  ['pbyte/s', 'rate'],
  ['kibyte/s', 'rate'],
  ['mibyte/s', 'rate'],
  ['gibyte/s', 'rate'],
  ['tibyte/s', 'rate'],
  ['bit/sec', 'rate'],
  ['bits/sec', 'rate'],
  ['kbit/sec', 'rate'],
  ['mbit/sec', 'rate'],
  ['gbit/sec', 'rate'],
  ['tbit/sec', 'rate'],
  ['pbit/sec', 'rate'],
  ['byte/sec', 'rate'],
  ['bytes/sec', 'rate'],
  ['kbyte/sec', 'rate'],
  ['mbyte/sec', 'rate'],
  ['gbyte/sec', 'rate'],
  ['tbyte/sec', 'rate'],
  ['pbyte/sec', 'rate'],
  ['bit/second', 'rate'],
  ['bits/second', 'rate'],
  ['kbit/second', 'rate'],
  ['mbit/second', 'rate'],
  ['gbit/second', 'rate'],
  ['tbit/second', 'rate'],
  ['pbit/second', 'rate'],
  ['byte/second', 'rate'],
  ['bytes/second', 'rate'],
  ['kbyte/second', 'rate'],
  ['mbyte/second', 'rate'],
  ['gbyte/second', 'rate'],
  ['tbyte/second', 'rate'],
  ['pbyte/second', 'rate'],
  ['w', 'power'],
  ['mw', 'power'],
  ['kw', 'power'],
  ['gw', 'power'],
  ['tw', 'power'],
  ['watt', 'power'],
  ['watts', 'power'],
  ['milliwatt', 'power'],
  ['milliwatts', 'power'],
  ['kilowatt', 'power'],
  ['kilowatts', 'power'],
  ['megawatt', 'power'],
  ['megawatts', 'power'],
  ['gigawatt', 'power'],
  ['gigawatts', 'power'],
  ['wh', 'energy'],
  ['mwh', 'energy'],
  ['kwh', 'energy'],
  ['gwh', 'energy'],
  ['twh', 'energy'],
  ['ah', 'charge'],
  ['mah', 'charge'],
  ['kah', 'charge'],
  ['uah', 'charge'],
  ['\u00b5ah', 'charge'],
  ['\u03bcah', 'charge'],
  ['nah', 'charge'],
  ['gah', 'charge'],
  ['va', 'apparent-power'],
  ['mva', 'apparent-power'],
  ['kva', 'apparent-power'],
  ['gva', 'apparent-power'],
  ['var', 'apparent-power'],
  ['kvar', 'apparent-power'],
  ['mvar', 'apparent-power'],
  ['db', 'log-ratio'],
  ['dbm', 'log-ratio'],
  ['dbw', 'log-ratio'],
  ['dbi', 'log-ratio'],
  ['dbc', 'log-ratio'],
  ['dbv', 'log-ratio'],
  ['dbuv', 'log-ratio'],
  ['db\u00b5v', 'log-ratio'],
  ['db\u03bcv', 'log-ratio'],
  ['j', 'energy'],
  ['kj', 'energy'],
  ['mj', 'energy'],
  ['gj', 'energy'],
  ['joule', 'energy'],
  ['joules', 'energy'],
  ['v', 'voltage'],
  ['mv', 'voltage'],
  ['kv', 'voltage'],
  ['volt', 'voltage'],
  ['volts', 'voltage'],
  ['a', 'current'],
  ['ma', 'current'],
  ['ka', 'current'],
  ['amp', 'current'],
  ['amps', 'current'],
  ['ampere', 'current'],
  ['amperes', 'current'],
  ['ohm', 'resistance'],
  ['ohms', 'resistance'],
  ['mohm', 'resistance'],
  ['kohm', 'resistance'],
  ['k\u03a9', 'resistance'],
  ['m\u03a9', 'resistance'],
  ['\u03a9', 'resistance'],
  ['hz', 'freq'],
  ['khz', 'freq'],
  ['mhz', 'freq'],
  ['ghz', 'freq'],
  ['mm', 'length'],
  ['cm', 'length'],
  ['km', 'length'],
  ['ft', 'length'],
  ['yd', 'length'],
  ['mi', 'length'],
  ['meter', 'length'],
  ['meters', 'length'],
  ['mile', 'length'],
  ['miles', 'length'],
  ['kilometer', 'length'],
  ['kilometers', 'length'],
  ['mg', 'mass'],
  ['g', 'mass'],
  ['kg', 'mass'],
  ['lb', 'mass'],
  ['lbs', 'mass'],
  ['oz', 'mass'],
  ['ton', 'mass'],
  ['tons', 'mass'],
  ['gram', 'mass'],
  ['grams', 'mass'],
  ['kilogram', 'mass'],
  ['kilograms', 'mass'],
  ['c', 'temp'],
  ['f', 'temp'],
  ['celsius', 'temp'],
  ['fahrenheit', 'temp'],
]);

const SCALAR_RANGE_TOKEN_RE = new RegExp(
  `^([-+\\u00b1\\u2213])?(?:((?:[a-z]{1,3})?\\p{Sc})|(${ISO_CURRENCY_CODE_SRC}))?((?:\\p{Nd}+(?:,\\p{Nd}{3})*(?:\\.\\p{Nd}+)?|\\.\\p{Nd}+)(?:(?:e|\\^)[+-]?\\p{Nd}+|x10\\^[+-]?\\p{Nd}+)?)(%|\\u00d7|[\\p{L}]+)?(\\+)?$`,
  'iu',
);

const applyRangeScale = (val: number | undefined, scaleTok: string): number | undefined => {
  if (val === undefined) return undefined;
  const f = RANGE_SCALE_MULTIPLIER.get(scaleTok.toLowerCase());
  if (f === undefined) return undefined;
  const scaled = val * f;
  return Number.isFinite(scaled) ? scaled : undefined;
};

const resolveRangeUnitFactor = (rawUnit: string, dim: string): number | undefined => {
  const lower = rawUnit.toLowerCase();
  if (dim === 'time') {
    return RANGE_TIME_UNIT_SECONDS.get(lower);
  }
  if (dim === 'data' || dim === 'rate') {
    const rateOps = /^([kmg])?(pps|rps|qps|tps|iops|fps|cps|eps)$/i.exec(rawUnit);
    if (rateOps) {
      const p = (rateOps[1] ?? '').toLowerCase();
      return p === 'k' ? 1e3 : p === 'm' ? 1e6 : p === 'g' ? 1e9 : 1;
    }
    const m = /^([kKmMgGtTpP][iI]?)?([bB]|bits?|bytes?)(?:ps|\/s(?:ec(?:ond)?)?)?$/i.exec(rawUnit);
    if (!m) return undefined;
    const prefix = (m[1] ?? '').toLowerCase();
    const prefixFactor =
      prefix === ''
        ? 1
        : prefix === 'k'
          ? 1e3
          : prefix === 'm'
            ? 1e6
            : prefix === 'g'
              ? 1e9
              : prefix === 't'
                ? 1e12
                : prefix === 'p'
                  ? 1e15
                  : prefix === 'ki'
                    ? 1024
                    : prefix === 'mi'
                      ? 1024 ** 2
                      : prefix === 'gi'
                        ? 1024 ** 3
                        : prefix === 'ti'
                          ? 1024 ** 4
                          : undefined;
    if (prefixFactor === undefined) return undefined;
    const unit = m[2]!;
    const unitFactor = /^bytes?$/i.test(unit) || unit === 'B' ? 8 : 1;
    return prefixFactor * unitFactor;
  }
  if (
    dim === 'power' ||
    dim === 'energy' ||
    dim === 'charge' ||
    dim === 'apparent-power' ||
    dim === 'voltage' ||
    dim === 'current' ||
    dim === 'resistance'
  ) {
    const mCase = /^([mM])(w|wh|ah|va|var|v|a|j|ohm|\u03a9)$/i.exec(rawUnit);
    if (mCase) {
      return mCase[1] === 'M' ? 1e6 : 1e-3;
    }
    if (/^(?:t|tera)/i.test(rawUnit) && /^(?:tw|twh)$/i.test(rawUnit)) return 1e12;
    if (/^(?:g(?:w|wh|ah|va|j)|giga)/i.test(rawUnit)) return 1e9;
    if (/^(?:mega)/i.test(rawUnit)) return 1e6;
    if (/^(?:k(?:w|wh|ah|va|var|j|v|a|ohm|\u03a9)|kilo)/i.test(rawUnit)) return 1e3;
    if (/^(?:milli)/i.test(rawUnit)) return 1e-3;
    if (/^(?:u|\u00b5|\u03bc)ah$/i.test(rawUnit)) return 1e-6;
    if (/^nah$/i.test(rawUnit)) return 1e-9;
    if (
      /^(?:w|watts?|wh|ah|va|var|j|joules?|v|volts?|a|amps?|amperes?|ohms?|\u03a9)$/i.test(rawUnit)
    ) {
      return 1;
    }
    return undefined;
  }
  if (dim === 'freq') {
    if (lower === 'hz') return 1;
    if (lower === 'khz') return 1e3;
    if (lower === 'mhz') return rawUnit === 'mHz' ? 1e-3 : 1e6;
    if (lower === 'ghz') return 1e9;
    return undefined;
  }
  if (dim === 'length') {
    if (lower === 'mm') return 1e-3;
    if (lower === 'cm') return 1e-2;
    if (lower === 'meter' || lower === 'meters') return 1;
    if (lower === 'km' || lower === 'kilometer' || lower === 'kilometers') return 1e3;
    if (lower === 'ft') return 0.3048;
    if (lower === 'yd') return 0.9144;
    if (lower === 'mi' || lower === 'mile' || lower === 'miles') return 1609.344;
    return undefined;
  }
  if (dim === 'mass') {
    if (lower === 'mg') return 1e-3;
    if (lower === 'g' || lower === 'gram' || lower === 'grams') return 1;
    if (lower === 'kg' || lower === 'kilogram' || lower === 'kilograms') return 1e3;
    if (lower === 'oz') return 28.3495;
    if (lower === 'lb' || lower === 'lbs') return 453.592;
    if (lower === 'ton' || lower === 'tons') return 1e6;
    return undefined;
  }
  return undefined;
};

const resolveRangeUnitKey = (rawUnit: string, dim: string): string | undefined => {
  const lower = rawUnit.toLowerCase();
  if (dim === 'temp') {
    if (lower === 'c' || lower === 'celsius') return 'c';
    if (lower === 'f' || lower === 'fahrenheit') return 'f';
  }
  return lower || undefined;
};

const parseScalarRangeToken = (
  val: string,
): {
  dim: string;
  hasScale: boolean;
  numVal?: number;
  unitFactor?: number;
  unitKey?: string;
} | null => {
  const m = SCALAR_RANGE_TOKEN_RE.exec(val);
  if (!m) return null;
  const sign = m[1] ?? '';
  const curSym = m[2]?.toLowerCase();
  const isoCur = m[3]?.toLowerCase();
  const rawNum = m[4] ?? '';
  const rawSuffix = m[5] ?? '';
  const suffix = rawSuffix.toLowerCase();
  const cleanNum = rawNum.replace(/,/g, '').replace(/x10\^/i, 'e');
  let parsedNum: number;
  if (cleanNum.includes('^')) {
    const [baseStr, expStr] = cleanNum.split('^');
    parsedNum = Math.pow(Number(baseStr), Number(expStr));
  } else {
    parsedNum = Number(cleanNum);
  }
  let numVal: number | undefined;
  if (sign !== '\u00b1' && sign !== '\u2213' && Number.isFinite(parsedNum)) {
    numVal = sign === '-' ? -parsedNum : parsedNum;
  }
  if (curSym) {
    if (suffix && !CURRENCY_RANGE_SCALE_TOKEN_RE.test(suffix)) return null;
    return {
      dim: canonicalCurrencyDim(curSym),
      hasScale: Boolean(suffix),
      numVal: suffix ? applyRangeScale(numVal, suffix) : numVal,
    };
  }
  if (isoCur) {
    if (suffix && !CURRENCY_RANGE_SCALE_TOKEN_RE.test(suffix)) return null;
    return {
      dim: canonicalCurrencyDim(isoCur),
      hasScale: Boolean(suffix),
      numVal: suffix ? applyRangeScale(numVal, suffix) : numVal,
    };
  }
  if (!suffix) return { dim: 'bare', hasScale: false, numVal };
  if (ISO_CURRENCY_EXACT_RE.test(suffix)) {
    return { dim: canonicalCurrencyDim(suffix), hasScale: false, numVal };
  }
  if (RANGE_SCALE_TOKEN_RE.test(suffix)) {
    return { dim: 'bare', hasScale: true, numVal: applyRangeScale(numVal, suffix) };
  }
  const mapped = RANGE_UNIT_DIM_MAP.get(suffix);
  if (mapped) {
    return {
      dim: mapped,
      hasScale: false,
      numVal,
      unitFactor: resolveRangeUnitFactor(rawSuffix, mapped),
      unitKey: resolveRangeUnitKey(rawSuffix, mapped),
    };
  }
  return null;
};

const KNOWN_ASN_OPERATOR_SRC =
  '(?:cloudflare|google|amazon|microsoft|meta|akamai|fastly|oracle|tata|cogent|verizon|comcast|level\\s*3|hurricane\\s+electric|deutsche\\s+telekom|telekom|telia|ntt|vodafone|telefonica|orange|singtel|telstra|rogers|bell|at&t|t-mobile|sprint|centurylink|lumen|zayo|gtt|equinix|ovhcloud|hetzner|digitalocean|rostelecom|china\\s+telecom|china\\s+unicom|china\\s+mobile|swisscom|telenor|softbank)';

const CORP_SUFFIX_SRC =
  '(?:llc\\.?|llp\\.?|inc\\.?|corp\\.?|corporation|ltd\\.?|limited|gmbh\\.?|plc\\.?|ag\\.?|sa\\.?|nv\\.?|bv\\.?)';

const WHOLE_SEGMENT_KNOWN_OP_RE = new RegExp(
  `^\\s*(?:${KNOWN_ASN_OPERATOR_SRC})(?:\\s+(?:cloud|platform|networks?|communications?|telecom|telekom|global|internet|fiber|systems?|services?)){0,2}(?:,?\\s+${CORP_SUFFIX_SRC})?(?:\\s*\\([^()]{1,16}\\))?\\s*[:/\\-\\u2013\\u2014]?\\s*$`,
  'i',
);

const WHOLE_SEGMENT_GENERIC_CORP_RE = new RegExp(
  `^\\s*(?!.*\\b(?:at|in|on|of|by|for|from|to|with|against|over|after|near)\\b)[a-z0-9][a-z0-9.&-]*(?:\\s+[a-z0-9][a-z0-9.&-]*)?,?\\s+(?:${CORP_SUFFIX_SRC}|telecom|telekom|communications?)(?:\\s*\\([^()]{1,16}\\))?\\s*[:/\\-\\u2013\\u2014]?\\s*$`,
  'i',
);

const WHOLE_SEGMENT_NETOPS_CORP_RE = new RegExp(
  `^\\s*(?!.*\\b(?:at|in|on|of|by|for|from|to|with|against|over|after|near)\\b)[a-z0-9][a-z0-9.&-]*(?:\\s+[a-z0-9][a-z0-9.&-]*){0,3},?\\s+(?:${CORP_SUFFIX_SRC}|telecom|telekom|communications?)(?:\\s*\\([^()]{1,16}\\))?\\s*[:/\\-\\u2013\\u2014]?\\s*$`,
  'i',
);

const KNOWN_OPERATOR_AFTER_RE = new RegExp(
  `^\\s+(?:${KNOWN_ASN_OPERATOR_SRC})(?:\\s+(?:cloud|platform|networks?|communications?|telecom|telekom|global|internet|fiber|systems?|services?)){0,2}(?:,?\\s+${CORP_SUFFIX_SRC})?(?:\\s*\\([^()]{1,24}\\))?(?:\\s*$|[,;:|)\\]]|\\s*[|;:\\u2013\\u2014]|\\s+-\\s|\\s+(?:bgp|rpki|ris|rdap|whois)\\b)`,
  'i',
);

const GENERIC_CORP_AFTER_RE = new RegExp(
  `^\\s+[a-z][a-z0-9.&-]*(?:\\s+[a-z][a-z0-9.&-]*){0,2},?\\s+${CORP_SUFFIX_SRC}(?:\\s*\\([^()]{1,24}\\))?(?:\\s*$|[,;:|)\\]]|\\s*[|;:\\u2013\\u2014]|\\s+-\\s|\\s+(?:bgp|rpki|ris|rdap|whois)\\b)`,
  'i',
);

const CAP_HOLDER_AFTER_RE =
  /^\s+([A-Z][A-Za-z0-9.&-]*(?:\s+[A-Z][A-Za-z0-9.&-]*){0,3})(?:\s*\(([A-Z]{2})\)|\s*\([^()]{1,24}\))?(?:\s*$|[,;:|)\]]|\s*[|;:\u2013\u2014]|\s+-\s|\s+(?:bgp|rpki|ris|rdap|whois)\b)/;

const TECHNICAL_ROUTING_ACTION_AFTER_RE =
  /^\s*(?:(?:starts?|begins?|stops?|ceases?|resumes?|continues?)\s+)?(?:(?:announc(?:e[sd]?|ing)|withdr(?:ew|awn|aw(?:s|ing)?)|originat(?:e[sd]?|ing)|advertis(?:e[sd]?|ing)|hijack(?:s|ed|ing)?|leak(?:s|ed|ing)?|filter(?:s|ed|ing)?|block(?:s|ed|ing)?|drop(?:s|ped|ping)?|rout(?:e[sd]?|ing))\s+(?:bgp\b|rpki\b|prefix(?:es)?\b|routes?\b|asns?\b|traffic\s+(?:via|through|over)\s+as\d+)|(?:bgp|rpki|whois|rdap)\b)/i;

const TECHNICAL_ROUTING_ACTION_NETOPS_AFTER_RE =
  /^\s*(?:(?:starts?|begins?|stops?|ceases?|resumes?|continues?)\s+)?(?:(?:announc(?:e[sd]?|ing)|withdr(?:ew|awn|aw(?:s|ing)?)|originat(?:e[sd]?|ing)|advertis(?:e[sd]?|ing)|hijack(?:s|ed|ing)?|leak(?:s|ed|ing)?|filter(?:s|ed|ing)?|block(?:s|ed|ing)?|drop(?:s|ped|ping)?|rout(?:e[sd]?|ing))\s+(?:[a-z0-9./-]+\s+){0,3}(?:bgp\b|rpki\b|prefix(?:es)?\b|routes?\b|asns?\b|traffic\s+(?:via|through|over)\s+as\d+)|(?:bgp|rpki|whois|rdap)\b)/i;

const CLAUSE_SEP_RE = /[\n.!?;|\u2013\u2014]/;

const CLAUSE_NETOPS_CUE_RE =
  /\b(?:ripestat|ioda|cloudflare\s+radar|rdap|crt\.sh|bgp|rpki|whois|asn|autonomous\s+system|peering|transit|routing|routes?|leaks?|hijacks?|outages?|prefixes?|networks?|isps?)\b/i;

const BULLET_LEAD_RE =
  /^[\t\p{Zs}]*-[\t\p{Zs}]+["'\u201c\u201d\u2018\u2019([{\u00ab\u2039\u300c\u300e\u3010]*$/u;

const NUMERIC_OR_CURRENCY_TOKEN_RE = new RegExp(
  `^(?:(?:[a-z]{1,3})?\\p{Sc}|${ISO_CURRENCY_CODE_SRC}(?![\\p{L}]))?\\.?(?:\\p{Nd})`,
  'iu',
);

const SI_EXACT_COLLISION_KEYS: ReadonlyMap<string, string> = new Map([
  ['Pa', 'pascal'],
  ['pa', 'pascal'],
  ['pA', 'pico-ampere'],
  ['PA', 'peta-ampere'],
  ['Nm', 'newton-meter'],
  ['nM', 'nano-molar'],
  ['nm', 'nano-meter'],
  ['NM', 'newton-mega'],
  ['Ns', 'newton-second'],
  ['ns', 'nano-second'],
  ['nS', 'nano-siemens'],
  ['NS', 'newton-siemens'],
]);

const SI_OPPOSITE_CASE_PREFIX_NAMES: ReadonlyMap<string, string> = new Map([
  ['m', 'milli'],
  ['M', 'mega'],
  ['p', 'pico'],
  ['P', 'peta'],
  ['y', 'yocto'],
  ['Y', 'yotta'],
  ['z', 'zepto'],
  ['Z', 'zetta'],
  ['r', 'ronto'],
  ['R', 'ronna'],
  ['q', 'quecto'],
  ['Q', 'quetta'],
]);

const SI_NON_AMBIGUOUS_PREFIX_RE = /^(?:da|k|G|T|d|c|n|u|\u00b5|\u03bc|f|a|E)$/;
const SI_CASE_SENSITIVE_SINGLE_BASE = new Set(['s', 'S', 'm', 'M', 'g', 'G', 't', 'T', 'h', 'H']);
const SI_KNOWN_BASE_LOWER_MAP: ReadonlyMap<string, string> = new Map([
  ['l', 'liter'],
  ['pa', 'pascal'],
  ['w', 'watt'],
  ['wh', 'watt-hour'],
  ['ah', 'ampere-hour'],
  ['va', 'volt-ampere'],
  ['var', 'volt-ampere-reactive'],
  ['hz', 'hertz'],
  ['v', 'volt'],
  ['a', 'ampere'],
  ['j', 'joule'],
  ['n', 'newton'],
  ['f', 'farad'],
  ['c', 'coulomb'],
  ['k', 'kelvin'],
  ['wb', 'weber'],
  ['gy', 'gray'],
  ['sv', 'sievert'],
  ['bq', 'becquerel'],
  ['lm', 'lumen'],
  ['lx', 'lux'],
  ['mol', 'mol'],
  ['rad', 'rad'],
  ['sr', 'sr'],
  ['bar', 'bar'],
  ['ev', 'ev'],
  ['ohm', 'ohm'],
  ['\u03a9', 'ohm'],
  ['\u03c9', 'ohm'],
  ['cd', 'candela'],
  ['kat', 'katal'],
]);

const canonicalSingleAtomUnitCaseKey = (
  unitPart: string,
  attachedToNum: boolean,
  prevTokIsNumeric: boolean,
  allowBareBitByte: boolean,
  isClockContext = false,
  inUnitLabelContext = false,
): string | null => {
  if (isClockContext && /^(?:am|pm)$/i.test(unitPart)) {
    return null;
  }
  const rateMatch =
    /^([kKmMgGtTpP][iI]?)?([bB])([pP][sS]|\/[sS](?:[eE][cC](?:[oO][nN][dD])?)?)$/.exec(unitPart);
  if (rateMatch) {
    return `${(rateMatch[1] ?? '').toLowerCase()}-${rateMatch[2] === 'B' ? 'byte' : 'bit'}-${rateMatch[3]!.toLowerCase()}`;
  }
  if (!attachedToNum && !prevTokIsNumeric) {
    if (!inUnitLabelContext || unitPart.length < 2 || /^(?:am|pm)$/i.test(unitPart)) {
      return null;
    }
  }
  const sizeMatch = /^([kKmMgGtTpP][iI]?)?([bB])$/.exec(unitPart);
  if (sizeMatch && (sizeMatch[1] !== undefined || allowBareBitByte)) {
    return `${(sizeMatch[1] ?? '').toLowerCase()}-${sizeMatch[2] === 'B' ? 'byte' : 'bit'}`;
  }
  const exactCollision = SI_EXACT_COLLISION_KEYS.get(unitPart);
  if (exactCollision) {
    return exactCollision;
  }
  if (unitPart.length === 1) {
    if (unitPart === 'm' || unitPart === 'M') {
      return allowBareBitByte ? (unitPart === 'm' ? 'bare-milli' : 'bare-mega') : null;
    }
    if (SI_CASE_SENSITIVE_SINGLE_BASE.has(unitPart)) {
      return `base-${unitPart}`;
    }
    return null;
  }
  const prefix = unitPart[0]!;
  const rest = unitPart.slice(1);
  const oppPrefixName = SI_OPPOSITE_CASE_PREFIX_NAMES.get(prefix);
  if (oppPrefixName) {
    if (SI_CASE_SENSITIVE_SINGLE_BASE.has(rest)) {
      return `${oppPrefixName}-${rest}`;
    }
    const baseKey = SI_KNOWN_BASE_LOWER_MAP.get(rest.toLowerCase());
    if (baseKey) {
      return `${oppPrefixName}-${baseKey}`;
    }
  }
  if (rest.length === 1 && SI_CASE_SENSITIVE_SINGLE_BASE.has(rest)) {
    const p2 = unitPart.slice(0, 2);
    if (p2 === 'da' && unitPart.length === 3) {
      return `da-${unitPart[2]!}`;
    }
    if (SI_NON_AMBIGUOUS_PREFIX_RE.test(prefix)) {
      return `${prefix.toLowerCase()}-${rest}`;
    }
  }
  return null;
};

const canonicalSingleUnitCaseKey = (
  rawSegment: string,
  prevTokIsNumeric: boolean,
  allowBareBitByte: boolean,
  isClockContext = false,
  inUnitLabelContext = false,
): string | null => {
  const attachedMatch =
    /^[-+\u00b1\u2213]?(?:\p{Nd}+(?:,\p{Nd}{3})*(?:\.\p{Nd}+)?|\.\p{Nd}+)(?:(?:e|\^)[+-]?\p{Nd}+|x10\^[+-]?\p{Nd}+)?([\p{L}\u03a9\u00b5\u03bc/]+(?:\^[+-]?\p{Nd}+)?)$/u.exec(
      rawSegment,
    );
  const attachedToNum = attachedMatch !== null;
  const fullUnit = attachedMatch ? attachedMatch[1]! : rawSegment;

  // Preserve full rate matches before splitting compound slash units.
  const rateMatch =
    /^([kKmMgGtTpP][iI]?)?([bB])([pP][sS]|\/[sS](?:[eE][cC](?:[oO][nN][dD])?)?)$/.exec(fullUnit);
  if (rateMatch) {
    return `${(rateMatch[1] ?? '').toLowerCase()}-${rateMatch[2] === 'B' ? 'byte' : 'bit'}-${rateMatch[3]!.toLowerCase()}`;
  }

  if (fullUnit.includes('/')) {
    const slashParts = fullUnit.split('/');
    const partKeys: string[] = [];
    let anyCaseKey = false;
    for (const part of slashParts) {
      const expSplit = /^([\p{L}\u03a9\u00b5\u03bc]+)(\^[+-]?\p{Nd}+)?$/u.exec(part);
      const atom = expSplit ? expSplit[1]! : part;
      const exp = expSplit?.[2] ?? '';
      const atomKey = canonicalSingleAtomUnitCaseKey(
        atom,
        attachedToNum,
        prevTokIsNumeric,
        allowBareBitByte,
        isClockContext,
        inUnitLabelContext || slashParts.length > 1,
      );
      if (atomKey !== null) anyCaseKey = true;
      partKeys.push(`${atomKey ?? atom.toLowerCase()}${exp}`);
    }
    return anyCaseKey ? partKeys.join('/') : null;
  }

  const expSplit = /^([\p{L}\u03a9\u00b5\u03bc]+)(\^[+-]?\p{Nd}+)?$/u.exec(fullUnit);
  const atom = expSplit ? expSplit[1]! : fullUnit;
  const exp = expSplit?.[2] ?? '';
  const atomKey = canonicalSingleAtomUnitCaseKey(
    atom,
    attachedToNum,
    prevTokIsNumeric,
    allowBareBitByte,
    isClockContext,
    inUnitLabelContext,
  );
  return atomKey !== null ? `${atomKey}${exp}` : null;
};

const canonicalUnitCaseKey = (
  rawToken: string,
  prevTokIsNumeric: boolean,
  allowBareBitByte = true,
  isClockContext = false,
  inUnitLabelContext = false,
): string | null => {
  if (/-(?=\p{Nd})/u.test(rawToken)) {
    const parts = rawToken.split(/-(?=\p{Nd})/u);
    const keyed: string[] = [];
    for (let i = 0; i < parts.length; i++) {
      const k = canonicalSingleUnitCaseKey(
        parts[i]!,
        i === 0 ? prevTokIsNumeric : false,
        allowBareBitByte,
        i === 0 ? isClockContext : false,
        inUnitLabelContext,
      );
      if (k !== null) {
        keyed.push(`${i}:${k}`);
      }
    }
    return keyed.length > 0 ? keyed.join('|') : null;
  }
  return canonicalSingleUnitCaseKey(
    rawToken,
    prevTokIsNumeric,
    allowBareBitByte,
    isClockContext,
    inUnitLabelContext,
  );
};

const DASH_RANGE_BETWEEN_RE = /^[\t\p{Zs}]*[-\u2010\u2011\u2012\u2013][\t\p{Zs}]*$/u;

const VERSION_PREFIX_RE =
  /^(?:v|ver|version|release|build|rev|revision|patch|kernel|php|node|python|ruby|java|go|rust|gcc|openssl|ubuntu|debian|centos|rhel|alpine|linux|macos|ios|android)$/i;

const APPROX_OPERAND_RE = new RegExp(
  `^[-+\\u00b1\\u2213]?(?:(?:[a-z]{1,3})?\\p{Sc}|${ISO_CURRENCY_CODE_SRC})?(?:\\p{Nd}+(?:,\\p{Nd}{3})*(?:\\.\\p{Nd}+)?|\\.\\p{Nd}+)(?:(?:e|\\^)[+-]?\\p{Nd}+|x10\\^[+-]?\\p{Nd}+)?(?:%|\\u00d7|[\\p{L}]+)?(?:\\+)?$`,
  'iu',
);

const SIGN_LEFT_BOUNDARY_SRC = `(?:^|[\\s([,:";=<>!/'{^*\`_~\\u2013\\u2014\\u201c\\u201d\\u2190-\\u2194\\u21d0-\\u21d4\\u27f5-\\u27fa\\uff08\\uff0c\\uff1a\\uff1b\\uff01\\uff0f\\uff3b\\u3001\\u300c\\u300e\\u3010]|${UNICODE_RELATIONAL_OP_TOKEN_SRC})`;

const GROUNDING_TOKEN_RE = new RegExp(
  `<->|-+>|=>|<-(?!(?:(?:[a-z]{1,3})?\\p{Sc}|${ISO_CURRENCY_CODE_SRC}(?![\\p{L}])${ISO_NUM_GUARD_SRC})?(?:\\p{Nd}|\\.\\p{Nd}))|(?:[\\u00b1\\u2213](?!(?:(?:[a-z]{1,3})?\\p{Sc}|${ISO_CURRENCY_CODE_SRC}(?![\\p{L}])${ISO_NUM_GUARD_SRC})?(?:\\p{Nd}|\\.\\p{Nd})))|[\\u2190-\\u2194\\u21d0-\\u21d4\\u27f5-\\u27fa]|(?:(?::=|=:(?!:))\\u0338?)|!=|<=|>=|<>|${UNICODE_RELATIONAL_OP_TOKEN_SRC}|<|>|=|~|\\d{4}-\\d{2}-\\d{2}(?:t\\d{2}:\\d{2}(?::\\d{2}(?:\\.\\d+)?)?(?:z|[+-]\\d{2}:?\\d{2})?)?|0x[0-9a-f]+|\\[(?:(?:[0-9a-f]{1,4}:){2,}(?:[0-9a-f:.]*[0-9a-f]|:)?|[0-9a-f]{1,4}::(?:[0-9a-f:.]*[0-9a-f])?|::(?:[0-9a-f:.]*[0-9a-f])?)\\](?::\\d{1,5}|\\/\\d{1,3})|(?:(?:[0-9a-f]{1,4}:){2,}(?:[0-9a-f:.]*[0-9a-f]|:)?|[0-9a-f]{1,4}::(?:[0-9a-f:.]*[0-9a-f])?|::(?:[0-9a-f:.]*[0-9a-f])?)(?:\\/\\d{1,3})?|(?:\\d{1,3}\\.){3}\\d{1,3}(?:\\/\\d{1,2})?|(?:v\\d+\\.\\d+(?:\\.\\d+)*|\\d+\\.\\d+\\.\\d+)(?:-(?=[0-9a-z.-]*[a-z])[0-9a-z-]+(?:\\.[0-9a-z-]+)*(?:\\+[0-9a-z-]+(?:\\.[0-9a-z-]+)*)?|(?:-[0-9a-z-]+(?:\\.[0-9a-z-]+)*)?\\+[0-9a-z-]+(?:\\.[0-9a-z-]+)*)|(?:[\\u00b1\\u2213]|(?<=${SIGN_LEFT_BOUNDARY_SRC})[-+])${ISO_CURRENCY_CODE_SRC}(?![\\p{L}])${ISO_NUM_GUARD_SRC}(?:\\p{Nd}+(?:,\\p{Nd}{3})*(?:\\.\\p{Nd}+)?|(?<!\\.)\\.\\p{Nd}+)(?:(?:e|\\^)[+-]?\\p{Nd}+|x10\\^[+-]?\\p{Nd}+)?(?:%|[\\p{L}]+)?(?:[/-](?:[\\p{L}\\p{N}\\p{M}]+(?:,\\p{Nd}{3})*(?:\\.\\p{Nd}+)?|\\.\\p{Nd}+))*|(?<![\\p{L}\\p{N}])${ISO_CURRENCY_CODE_SRC}(?![\\p{L}])${ISO_NUM_GUARD_SRC}\\p{Nd}+(?:,\\p{Nd}{3})+(?:\\.\\p{Nd}+)?(?:%|[\\p{L}]+)?(?:[/-](?:[\\p{L}\\p{N}\\p{M}]+(?:,\\p{Nd}{3})*(?:\\.\\p{Nd}+)?|\\.\\p{Nd}+))*|(?:[\\u00b1\\u2213]|(?<=${SIGN_LEFT_BOUNDARY_SRC})[-+])?[\\u221a-\\u221c]?(?:(?:[a-z]{1,3})?\\p{Sc})?(?:\\p{Nd}+(?:,\\p{Nd}{3})*(?:\\.\\p{Nd}+)?|(?<!\\.)\\.\\p{Nd}+)[\\u00bc-\\u00be\\u2150-\\u215e]?(?:(?:e|\\^)[+-]?\\p{Nd}+|x10\\^[+-]?\\p{Nd}+)?(?:%|\\u2030|\\u2031|\\u00b0|\\u2032|\\u2033|\\u00d7(?!\\p{Nd})|[\\p{L}]+(?:\\^[+-]?\\p{Nd}+)?)?(?:\\+(?!\\p{Nd}))?|[%\\p{Sc}\\u2030\\u2031\\u00b0\\u2032\\u2033\\u221a-\\u221c\\u00bc-\\u00be\\u2150-\\u215e]|(?<![\\p{L}\\p{Nd}_])(?:(?:objective-)?c\\+\\+(?:\\d{2})?|g\\+\\+(?:-\\d+)?|clang\\+\\+(?:-\\d+)?|vc\\+\\+|libstdc\\+\\+|libc\\+\\+|notepad\\+\\+|dev-c\\+\\+|(?:c|f|j|q|m)#(?:\\d+)?|(?:a|j|s|com)\\+)(?![\\p{L}\\p{Nd}_+#])|[\\p{L}][\\p{L}\\p{Nd}\\p{M}\\u2080-\\u2089]*(?:\\^[+-]?\\p{Nd}+)?(?:['./-][\\p{L}\\p{Nd}\\p{M}\\u2080-\\u2089]+(?:\\^[+-]?\\p{Nd}+)?)*`,
  'giu',
);

const CURRENCY_BEFORE_SIGN_RE = new RegExp(
  `(?<=${SIGN_LEFT_BOUNDARY_SRC})((?:[a-z]{1,3})?\\p{Sc})${SOFT_WS_SRC}*([-+\\u00b1\\u2213])${SOFT_WS_SRC}*(?=\\p{Nd}|\\.\\p{Nd})`,
  'giu',
);

const ISO_CURRENCY_BEFORE_SIGN_RE = new RegExp(
  `(?<=${SIGN_LEFT_BOUNDARY_SRC})(?<!\\p{Nd}(?:\\.\\p{Nd}+)?[\\t\\p{Zs}]+)(${ISO_CURRENCY_CODE_NO_ETH_SRC})(?![\\p{L}])${SOFT_WS_SRC}*([-+\\u00b1\\u2213])${SOFT_WS_SRC}*${ISO_NUM_GUARD_SRC}(?=\\p{Nd}|\\.\\p{Nd})`,
  'giu',
);

const ETH_CURRENCY_BEFORE_SIGN_RE = new RegExp(
  `(?<=${SIGN_LEFT_BOUNDARY_SRC})(?<!\\p{Nd}(?:\\.\\p{Nd}+)?[\\t\\p{Zs}]+)(ETH)(?![\\p{L}])${SOFT_WS_SRC}*([-+\\u00b1\\u2213])${SOFT_WS_SRC}*${ISO_NUM_GUARD_SRC}(?=\\p{Nd}|\\.\\p{Nd})`,
  'gu',
);

const makeSpacedMinusBeforeCurrencyRe = (excludeLineStart: boolean): RegExp =>
  new RegExp(
    `(?<=^|[\\s([,:";=<>!/'{^*\`_~\\u2014\\u201c\\u201d\\u2190-\\u2194\\u21d0-\\u21d4\\u27f5-\\u27fa\\uff08\\uff0c\\uff1a\\uff1b\\uff01\\uff0f\\uff3b\\u3001\\u300c\\u300e\\u3010]|${UNICODE_RELATIONAL_OP_TOKEN_SRC})${excludeLineStart ? '(?<!(?:^|\\r?\\n)[\\t\\p{Zs}]*)' : '(?<!\\r?\\n[\\t\\p{Zs}]*)'}-${SOFT_WS_SRC}+(?=(?:[a-z]{1,3})?\\p{Sc}${SOFT_WS_SRC}*(?:\\p{Nd}|\\.\\p{Nd}))`,
    'giu',
  );

const makeSpacedMinusBeforeIsoCurrencyRe = (excludeLineStart: boolean): RegExp =>
  new RegExp(
    `(?<=^|[\\s([,:";=<>!/'{^*\`_~\\u2014\\u201c\\u201d\\u2190-\\u2194\\u21d0-\\u21d4\\u27f5-\\u27fa\\uff08\\uff0c\\uff1a\\uff1b\\uff01\\uff0f\\uff3b\\u3001\\u300c\\u300e\\u3010]|${UNICODE_RELATIONAL_OP_TOKEN_SRC})${excludeLineStart ? '(?<!(?:^|\\r?\\n)[\\t\\p{Zs}]*)' : '(?<!\\r?\\n[\\t\\p{Zs}]*)'}-${SOFT_WS_SRC}+${PHP_VERSION_GUARD_SRC}(?=${ISO_CURRENCY_CODE_NO_ETH_SRC}(?![\\p{L}])${SOFT_WS_SRC}*${ISO_NUM_GUARD_SRC}(?:\\p{Nd}|\\.\\p{Nd}))`,
    'giu',
  );

const makeSpacedMinusBeforeEthCurrencyRe = (excludeLineStart: boolean): RegExp =>
  new RegExp(
    `(?<=^|[\\s([,:";=<>!/'{^*\`_~\\u2014\\u201c\\u201d\\u2190-\\u2194\\u21d0-\\u21d4\\u27f5-\\u27fa\\uff08\\uff0c\\uff1a\\uff1b\\uff01\\uff0f\\uff3b\\u3001\\u300c\\u300e\\u3010]|${UNICODE_RELATIONAL_OP_TOKEN_SRC})${excludeLineStart ? '(?<!(?:^|\\r?\\n)[\\t\\p{Zs}]*)' : '(?<!\\r?\\n[\\t\\p{Zs}]*)'}-${SOFT_WS_SRC}+(?=ETH(?![\\p{L}])${SOFT_WS_SRC}*${ISO_NUM_GUARD_SRC}(?:\\p{Nd}|\\.\\p{Nd}))`,
    'gu',
  );

const SPACED_MINUS_BEFORE_CURRENCY_SNIPPET_RE = makeSpacedMinusBeforeCurrencyRe(true);
const SPACED_MINUS_BEFORE_CURRENCY_EXCERPT_RE = makeSpacedMinusBeforeCurrencyRe(false);

const SPACED_MINUS_BEFORE_ISO_SNIPPET_RE = makeSpacedMinusBeforeIsoCurrencyRe(true);
const SPACED_MINUS_BEFORE_ISO_EXCERPT_RE = makeSpacedMinusBeforeIsoCurrencyRe(false);

const SPACED_MINUS_BEFORE_ETH_SNIPPET_RE = makeSpacedMinusBeforeEthCurrencyRe(true);
const SPACED_MINUS_BEFORE_ETH_EXCERPT_RE = makeSpacedMinusBeforeEthCurrencyRe(false);

const SPACED_MINUS_AFTER_OP_RE = new RegExp(
  `(?<=(?:[:=(,[<>^~\\u2190-\\u2194\\u21d0-\\u21d4\\u27f5-\\u27fa\\uff1a\\uff08\\uff0c\\uff3b]|${UNICODE_RELATIONAL_OP_TOKEN_SRC})[\\t\\p{Zs}]*(?:[*_\`~]+[\\t\\p{Zs}]*)?|\\b(?:was|were|is|are|be|been|equals?|at|by|of|to|from|minus)[\\t\\p{Zs}]+(?:[*_\`~]+[\\t\\p{Zs}]*)?)-${SOFT_WS_SRC}+(?!\\d{4}-\\d{2}-\\d{2})(?=(?:(?:[a-z]{1,3})?\\p{Sc})?${SOFT_WS_SRC}*(?:\\p{Nd}|\\.\\p{Nd}))`,
  'giu',
);

const SPACED_MINUS_AFTER_OP_ISO_RE = new RegExp(
  `(?<=(?:[:=(,[<>^~\\u2190-\\u2194\\u21d0-\\u21d4\\u27f5-\\u27fa\\uff1a\\uff08\\uff0c\\uff3b]|${UNICODE_RELATIONAL_OP_TOKEN_SRC})[\\t\\p{Zs}]*(?:[*_\`~]+[\\t\\p{Zs}]*)?|\\b(?:was|were|is|are|be|been|equals?|at|by|of|to|from|minus)[\\t\\p{Zs}]+(?:[*_\`~]+[\\t\\p{Zs}]*)?)-${SOFT_WS_SRC}+${PHP_VERSION_GUARD_SRC}(?=${ISO_CURRENCY_CODE_NO_ETH_SRC}(?![\\p{L}])${SOFT_WS_SRC}*${ISO_NUM_GUARD_SRC}(?:\\p{Nd}|\\.\\p{Nd}))`,
  'giu',
);

const SPACED_MINUS_AFTER_OP_ETH_RE = new RegExp(
  `(?<=(?:[:=(,[<>^~\\u2190-\\u2194\\u21d0-\\u21d4\\u27f5-\\u27fa\\uff1a\\uff08\\uff0c\\uff3b]|${UNICODE_RELATIONAL_OP_TOKEN_SRC})[\\t\\p{Zs}]*(?:[*_\`~]+[\\t\\p{Zs}]*)?|\\b(?:was|were|is|are|be|been|equals?|at|by|of|to|from|minus)[\\t\\p{Zs}]+(?:[*_\`~]+[\\t\\p{Zs}]*)?)-${SOFT_WS_SRC}+(?=ETH(?![\\p{L}])${SOFT_WS_SRC}*${ISO_NUM_GUARD_SRC}(?:\\p{Nd}|\\.\\p{Nd}))`,
  'gu',
);

const SPACED_PLUSMINUS_BEFORE_NUM_RE = new RegExp(
  `([\\u00b1\\u2213])${SOFT_WS_SRC}+(?=(?:(?:[a-z]{1,3})?\\p{Sc})${SOFT_WS_SRC}*(?:\\p{Nd}|\\.\\p{Nd})|(?:\\p{Nd}|\\.\\p{Nd}))`,
  'giu',
);

const SPACED_PLUSMINUS_BEFORE_ISO_RE = new RegExp(
  `([\\u00b1\\u2213])${SOFT_WS_SRC}+(?=${ISO_CURRENCY_CODE_NO_ETH_SRC}(?![\\p{L}])${SOFT_WS_SRC}*${ISO_NUM_GUARD_SRC}(?:\\p{Nd}|\\.\\p{Nd}))`,
  'giu',
);

const SPACED_PLUSMINUS_BEFORE_ETH_RE = new RegExp(
  `([\\u00b1\\u2213])${SOFT_WS_SRC}+(?=ETH(?![\\p{L}])${SOFT_WS_SRC}*${ISO_NUM_GUARD_SRC}(?:\\p{Nd}|\\.\\p{Nd}))`,
  'gu',
);

const UNICODE_MINUS_BEFORE_NUM_RE = new RegExp(
  `[\\u2212\\uff0d\\ufe63]${SOFT_WS_SRC}*(?=(?:(?:[a-z]{1,3})?\\p{Sc})${SOFT_WS_SRC}*(?:\\p{Nd}|\\.\\p{Nd})|(?:\\p{Nd}|\\.\\p{Nd}))`,
  'giu',
);

const UNICODE_MINUS_BEFORE_ISO_RE = new RegExp(
  `[\\u2212\\uff0d\\ufe63]${SOFT_WS_SRC}*(?=${ISO_CURRENCY_CODE_NO_ETH_SRC}(?![\\p{L}])${SOFT_WS_SRC}*${ISO_NUM_GUARD_SRC}(?:\\p{Nd}|\\.\\p{Nd}))`,
  'giu',
);

const UNICODE_MINUS_BEFORE_ETH_RE = new RegExp(
  `[\\u2212\\uff0d\\ufe63]${SOFT_WS_SRC}*(?=ETH(?![\\p{L}])${SOFT_WS_SRC}*${ISO_NUM_GUARD_SRC}(?:\\p{Nd}|\\.\\p{Nd}))`,
  'gu',
);

const DASH_BEFORE_NUM_RE = new RegExp(
  `[\\u2013\\u2011](?=(?:(?:[a-z]{1,3})?\\p{Sc})${SOFT_WS_SRC}*(?:\\p{Nd}|\\.\\p{Nd})|(?:\\p{Nd}|\\.\\p{Nd}))`,
  'giu',
);

const DASH_BEFORE_ISO_RE = new RegExp(
  `[\\u2013\\u2011](?=${ISO_CURRENCY_CODE_NO_ETH_SRC}(?![\\p{L}])${SOFT_WS_SRC}*${ISO_NUM_GUARD_SRC}(?:\\p{Nd}|\\.\\p{Nd}))`,
  'giu',
);

const DASH_BEFORE_ETH_RE = new RegExp(
  `[\\u2013\\u2011](?=ETH(?![\\p{L}])${SOFT_WS_SRC}*${ISO_NUM_GUARD_SRC}(?:\\p{Nd}|\\.\\p{Nd}))`,
  'gu',
);

const CURRENCY_SPACE_NUM_RE = new RegExp(
  `((?:[a-z]{1,3})?\\p{Sc})${SOFT_WS_SRC}+(?=\\p{Nd}|\\.\\p{Nd})`,
  'giu',
);

const ISO_CURRENCY_SPACE_NUM_RE = new RegExp(
  `(?<!\\p{Nd}(?:\\.\\p{Nd}+)?[\\t\\p{Zs}]+)(?<![\\p{L}\\p{N}])(${ISO_CURRENCY_CODE_NO_ETH_SRC})${SOFT_WS_SRC}+${ISO_NUM_GUARD_SRC}(?=\\p{Nd}|\\.\\p{Nd})`,
  'giu',
);

const ETH_CURRENCY_SPACE_NUM_RE = new RegExp(
  `(?<!\\p{Nd}(?:\\.\\p{Nd}+)?[\\t\\p{Zs}]+)(?<![\\p{L}\\p{N}])(ETH)${SOFT_WS_SRC}+${ISO_NUM_GUARD_SRC}(?=\\p{Nd}|\\.\\p{Nd})`,
  'gu',
);

const COMPARISON_OPERATOR_TOKENS = new Set([
  '=',
  '!=',
  '<',
  '>',
  '<=',
  '>=',
  '<>',
  '~',
  ':=',
  '=:',
  '\u00b1',
  '\u2213',
]);

const isComparisonOperatorToken = (tok: string): boolean =>
  COMPARISON_OPERATOR_TOKENS.has(tok) ||
  (tok.endsWith('\u0338') && COMPARISON_OPERATOR_TOKENS.has(tok.slice(0, -1))) ||
  UNICODE_RELATIONAL_OP_RE.test(tok);

const LEFT_ASSIGNMENT_ARROW_TOKENS = new Set(['<-', '\u2190', '\u21d0', '\u27f5', '\u27f8']);

const TRAILING_ARROW_TOKENS = new Set([
  '<-',
  '->',
  '=>',
  '<->',
  '\u2190',
  '\u2191',
  '\u2192',
  '\u2193',
  '\u2194',
  '\u21d0',
  '\u21d1',
  '\u21d2',
  '\u21d3',
  '\u21d4',
  '\u27f5',
  '\u27f6',
  '\u27f7',
  '\u27f8',
  '\u27f9',
  '\u27fa',
]);

const NON_SENTENCE_END_ABBREVIATIONS = new Set([
  'mr',
  'mrs',
  'ms',
  'dr',
  'prof',
  'sen',
  'rep',
  'gov',
  'gen',
  'col',
  'lt',
  'sgt',
  'st',
  'vs',
  'approx',
]);

const COMPANY_SUFFIX_ABBREVIATIONS = new Set(['inc', 'corp', 'ltd', 'co']);

const MONTH_ABBREVIATIONS = new Set([
  'jan',
  'feb',
  'mar',
  'apr',
  'aug',
  'sep',
  'sept',
  'oct',
  'nov',
  'dec',
]);

const RESERVED_PROVIDER_PHRASES = [...RESERVED_PROVIDER_NAMES].sort((a, b) => b.length - a.length);

const DATE_ABBR_RE =
  /^(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec|mon|tue|wed|thu|fri|sat|sun)$/i;

const BARE_DOMAIN_IN_ITEM_URL_RE =
  /(?<![\p{L}\p{N}\p{M}_.-])((?:[\p{L}\p{N}](?:[\p{L}\p{N}\p{M}-]*[\p{L}\p{N}\p{M}])?[.\u3002\uff0e\uff61])+(?:xn--[a-z0-9-]{2,}|[\p{L}][\p{L}\p{M}]{1,23}))(?=\.{2,}|(?:[.\u3002\uff0e\uff61](?![\p{L}\p{N}\p{M}_.-]))?(?![\p{L}\p{N}\p{M}_.-]))/giu;

const ONE_LETTER_DOMAIN_OVERRIDE_TLDS: ReadonlySet<string> = new Set([
  'com',
  'net',
  'org',
  'edu',
  'gov',
  'mil',
  'int',
  'co',
  'ca',
  'io',
  'ai',
  'app',
  'dev',
  'xyz',
  'info',
  'biz',
  'tech',
  'cloud',
  'online',
  'site',
  'uk',
  'de',
  'ru',
  'fr',
  'jp',
  'cn',
  'nl',
  'eu',
  'tv',
  'cc',
  'gg',
  'sh',
  'me',
  'ch',
  'es',
  'it',
  'pl',
  'ua',
  'ir',
  'il',
  'kr',
  'tw',
  'hk',
  'sg',
  'mx',
  'za',
  'nz',
  'br',
  'us',
]);

const SAFE_ELISION_FILLER_TOKENS = new Set([
  'a',
  'an',
  'the',
  'of',
  'in',
  'on',
  'at',
  'for',
  'with',
  'as',
  'that',
  'which',
  'who',
  'this',
  'these',
  'those',
  'its',
  'their',
  'our',
  'his',
  'her',
  'been',
  'being',
  'also',
  'currently',
  'reportedly',
  'approximately',
  'about',
  'around',
]);

const NON_SKIPPABLE_VALUE_RE = /[\p{Nd}=<>!%\p{Sc}]/u;

const MD_FOOTNOTE_MARKER_RE = /\[\s*\d{1,2}(?:\s*[,;\-–]\s*\d{1,2})?\s*\]/y;
const MD_ACCESS_DATE_PAREN_RE =
  /\(\s*(?:(?:accessed|retrieved|archived|viewed|checked|updated|seen|as\s+of)(?:\s+on)?\s+)?(?:today|yesterday|\d{4}-\d{2}-\d{2}(?:[T\s]\d{2}:\d{2}(?::\d{2})?(?:Z|[+-]\d{2}:?\d{2})?)?|(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\s+\d{1,2},?\s+\d{4}|\d{1,2}\s+(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\s+\d{4})\s*\)/iy;

const ENGLISH_UPPER_STOP_WORDS = new Set([
  'AS',
  'AT',
  'AN',
  'AM',
  'BE',
  'BY',
  'DO',
  'GO',
  'HE',
  'IF',
  'IN',
  'IS',
  'IT',
  'ME',
  'MY',
  'NO',
  'OF',
  'ON',
  'OR',
  'SO',
  'TO',
  'UP',
  'WE',
  'ID',
  'TV',
  'AD',
  'RE',
  'ALL',
  'AND',
  'ANY',
  'ARE',
  'BUT',
  'CAN',
  'FOR',
  'HAD',
  'HAS',
  'HER',
  'HIS',
  'HOW',
  'ITS',
  'MAY',
  'NEW',
  'NOT',
  'NOW',
  'OFF',
  'OLD',
  'ONE',
  'OUR',
  'OUT',
  'OWN',
  'PER',
  'RUN',
  'SAW',
  'SAY',
  'SEE',
  'SET',
  'SHE',
  'THE',
  'TWO',
  'USE',
  'VIA',
  'WAS',
  'WAY',
  'WHO',
  'WHY',
  'YET',
  'YOU',
  'BGP',
  'RIS',
  'ASN',
  'DNS',
  'API',
  'URL',
  'SSL',
  'TLS',
  'TCP',
  'UDP',
  'N/A',
  'PDF',
  'CSV',
  'XML',
]);

const LOWERCASE_ENGLISH_SHORT_WORDS = new Set([
  ...[...ENGLISH_UPPER_STOP_WORDS].map((w) => w.toLowerCase()),
  'us',
  'oh',
  'hi',
  'ok',
  'la',
  'ma',
  'pa',
  'al',
  'mr',
  'ms',
  'st',
  'vs',
  'ex',
  'et',
  'eg',
  'ie',
  'pm',
  'bc',
  'ai',
  'io',
  'cc',
  'cd',
  'cv',
  'dj',
  'dm',
  'fm',
  'hr',
  'im',
  'kg',
  'km',
  'sh',
  'va',
]);

const STRUCTURED_COUNTRY_URL_PARENTS = new Set([
  'launchpad',
  'country',
  'countries',
  'resource',
  'cc',
  'iso',
  'location',
  'locations',
  'entity',
]);

const GENERIC_URL_PATH_TOKENS = new Set([
  'app',
  'data',
  'api',
  'web',
  'news',
  'info',
  'net',
  'org',
  'com',
  'html',
  'json',
  'index',
  'launchpad',
  'wiki',
  'country',
  'routing',
  'stats',
  'outage',
  'outages',
]);

const NON_REPO_SLASH_PAIRS = new Set([
  'news/media',
  'and/or',
  'yes/no',
  'true/false',
  'on/off',
  'up/down',
  'in/out',
  'buy/sell',
  'win/loss',
  'pass/fail',
  'read/write',
  'http/https',
  'ipv4/ipv6',
  'tcp/udp',
  'dns/bgp',
  'bgp/dns',
]);

const GENERIC_PROVIDER_PREFIX_STOPWORDS = new Set([
  'the',
  'new',
  'open',
  'global',
  'local',
  'data',
  'web',
  'news',
  'report',
  'source',
  'internet',
  'network',
  'country',
  'routing',
  'outage',
  'outages',
  'api',
]);

const SCHEMELESS_URL_TOKEN_RE =
  /(?<![a-z0-9_.\-@])((?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+(?:xn--[a-z0-9-]{2,}|[a-z]{2,24})\.?(?::\d{1,5})?(?:[/?#][^\s<>()[\]"']+))/gi;

const PROTOCOL_RELATIVE_URL_RE =
  /(?<![a-z0-9:])\/\/((?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+(?:xn--[a-z0-9-]{2,}|[a-z]{2,24})\.?(?::\d{1,5})?(?:[/?#][^\s<>()[\]"']*)?)/gi;

const SCHEMELESS_DOMAIN_URL_RE =
  /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+(?:xn--[a-z0-9-]{2,}|[a-z]{2,24})\.?(?::\d{1,5})?(?:[/?#]\S*)?$/i;

const MALFORMED_HTTP_SCHEME_RE = /(?<![a-z0-9])https?:\/(?!\/)/i;
const NON_HTTP_SCHEME_RE = /(?<![a-z0-9])(?:ftp|ftps|file|javascript|data|mailto):/i;

const STOP_WORDS = new Set([
  'the',
  'a',
  'an',
  'is',
  'are',
  'was',
  'were',
  'be',
  'been',
  'being',
  'have',
  'has',
  'had',
  'do',
  'does',
  'did',
  'will',
  'would',
  'could',
  'should',
  'may',
  'might',
  'shall',
  'can',
  'that',
  'this',
  'these',
  'those',
  'it',
  'its',
  'of',
  'in',
  'on',
  'at',
  'to',
  'for',
  'with',
  'by',
  'from',
  'and',
  'or',
  'not',
  'no',
  'but',
  'if',
  'about',
  'than',
  'very',
  'just',
  'also',
  'more',
  'some',
  'they',
  'them',
  'their',
  'there',
  'here',
  'when',
  'where',
  'what',
  'which',
  'who',
  'how',
]);

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

@Injectable()
export class ClaimVerificationService {
  private readonly logger = new Logger(ClaimVerificationService.name);
  private readonly genAI: GoogleGenerativeAI | null = null;
  private readonly chatModel: string = geminiChatModel();
  private readonly evidenceAdapters: EvidenceAdapter[] = [];
  private readonly platformCredibility: PlatformCredibilityService | null = null;
  protected adapterTimeoutMs = EVIDENCE_ADAPTER_TIMEOUT_MS;
  protected adapterGraceMs = EVIDENCE_ADAPTER_GRACE_MS;

  constructor(
    private readonly configService: ConfigService,
    @Optional()
    @Inject(PlatformCredibilityService)
    platformCredibility?: PlatformCredibilityService,
    @Optional()
    @Inject('IDENTITY_RECORD_REPOSITORY')
    identityRepo?: IdentityRecordLookup,
    @Optional()
    @Inject(PLUGIN_EVIDENCE_ADAPTERS)
    pluginEvidenceAdapters?: EvidenceAdapter[],
  ) {
    const geminiKey =
      this.configService.get<string>('GEMINI_API_KEY') || process.env['GEMINI_API_KEY'];

    if (geminiKey) {
      this.genAI = new GoogleGenerativeAI(geminiKey);
      this.logger.log('ClaimVerificationService initialized with Gemini');
    } else {
      this.logger.warn('GEMINI_API_KEY not set -- claim verification will use heuristic fallback');
    }

    if (platformCredibility) {
      this.platformCredibility = platformCredibility;
    }

    // Instantiate evidence adapters
    this.evidenceAdapters = [
      new EtherscanEvidenceAdapter(),
      new DexScreenerEvidenceAdapter(),
      new GitHubEvidenceAdapter(),
      new SecEdgarEvidenceAdapter(),
      new WaybackEvidenceAdapter(),
    ];

    if (identityRepo) {
      this.evidenceAdapters.push(new SocialGraphEvidenceAdapter(identityRepo));
    }

    if (Array.isArray(pluginEvidenceAdapters)) {
      for (const adapter of pluginEvidenceAdapters) {
        if (
          adapter &&
          typeof adapter === 'object' &&
          typeof adapter.name === 'string' &&
          adapter.name.trim().length > 0 &&
          typeof adapter.canVerify === 'function' &&
          typeof adapter.fetchEvidence === 'function'
        ) {
          this.evidenceAdapters.push(adapter);
        } else {
          this.logger.warn('Ignoring invalid plugin evidence adapter registration');
        }
      }
    }

    this.logger.log(
      `Evidence adapters initialized: ${this.evidenceAdapters.map((a) => a.name).join(', ')}`,
    );
  }

  // ---------------------------------------------------------------------------
  // Public API
  // ---------------------------------------------------------------------------

  /**
   * Verify a batch of extracted claims. Filters to verifiable claims only,
   * searches for evidence from free sources, and uses LLM reasoning (or
   * heuristic fallback) to assess veracity.
   */
  async verifyBatch(claims: ExtractedClaim[]): Promise<ClaimVerificationBatchResult> {
    const verifiable = claims.filter((c) => c.verifiability === 'verifiable');

    // One budget scope per batch: every claim in a verification run shares a
    // context so a large batch can't fan out into unbounded LLM spend.
    const contextKey = `claim-batch:${createHash('sha256')
      .update(verifiable.map((c) => c.claim).join('\0'))
      .digest('hex')
      .slice(0, 16)}`;

    if (verifiable.length === 0) {
      return {
        analysisMode: 'skipped',
        results: [],
        summary: 'No verifiable claims found. All claims were either subjective or unfalsifiable.',
        verifiedCount: 0,
        disputedCount: 0,
        unverifiedCount: 0,
      };
    }

    // Process claims concurrently (bounded to avoid rate limits)
    const results: VerificationResult[] = [];
    const batchSize = 3;

    for (let i = 0; i < verifiable.length; i += batchSize) {
      // Delay between batches to avoid rate limiting Wikipedia/GDELT (skip first)
      if (i > 0) {
        await new Promise((resolve) => setTimeout(resolve, 300));
      }
      const batch = verifiable.slice(i, i + batchSize);
      const batchResults = await Promise.all(
        batch.map((claim) => this.verifySingleClaim(claim, contextKey)),
      );
      results.push(...batchResults);
    }

    const verifiedCount = results.filter((r) => r.status === 'verified').length;
    const disputedCount = results.filter(
      (r) => r.status === 'disputed' || r.status === 'false',
    ).length;
    const unverifiedCount = results.filter((r) => r.status === 'unverified').length;

    const summary = this.buildBatchSummary(
      results,
      verifiable.length,
      claims.length - verifiable.length,
    );

    // Aggregate all investigative leads from individual results
    const allLeads = results.flatMap((r) => r.investigativeLeads ?? []);

    // Batch is only LLM-grade if every individual verdict was LLM-reasoned.
    const analysisMode: AnalysisMode = results.every((r) => r.analysisMode === 'llm')
      ? 'llm'
      : 'heuristic';

    return {
      analysisMode,
      results,
      summary,
      verifiedCount,
      disputedCount,
      unverifiedCount,
      investigativeLeads: allLeads.length > 0 ? allLeads : undefined,
    };
  }

  // ---------------------------------------------------------------------------
  // Single claim verification
  // ---------------------------------------------------------------------------

  async verifySingleClaim(claim: ExtractedClaim, contextKey?: string): Promise<VerificationResult> {
    const sourcesChecked: string[] = [];

    // Search for evidence from multiple free sources
    const [wikiEvidence, gdeltEvidence] = await Promise.all([
      this.searchWikipedia(claim.claim),
      this.searchGdelt(claim.claim),
    ]);

    if (wikiEvidence.length > 0) sourcesChecked.push('Wikipedia');
    if (gdeltEvidence.length > 0) sourcesChecked.push('GDELT Global News');

    const allEvidence = [...wikiEvidence, ...gdeltEvidence];

    // Gather targeted evidence from adapters
    const entities = this.extractEntities(claim.claim);
    const entityValues = entities.map((e) => e.value);
    const matchingAdapters = this.evidenceAdapters.filter((adapter) => {
      try {
        return Boolean(adapter.canVerify(claim.claim, entityValues));
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        this.logger.warn(`Evidence adapter ${adapter.name} canVerify() threw: ${message}`);
        return false;
      }
    });

    const adapterEvidenceSources: EvidenceSource[] = [];

    if (matchingAdapters.length > 0) {
      const evidenceResults = await Promise.allSettled(
        matchingAdapters.map((adapter) => {
          const hardMs = Math.max(1, this.adapterTimeoutMs);
          const graceMs = Math.min(this.adapterGraceMs, Math.floor(hardMs / 2));
          const softMs = Math.max(0, hardMs - graceMs);
          const controller = new AbortController();
          const invoke = Promise.resolve().then(() =>
            adapter.fetchEvidence({
              claim: claim.claim,
              entities: entityValues,
              signal: controller.signal,
            }),
          );
          invoke.catch(() => undefined);
          let softTimer: ReturnType<typeof setTimeout> | undefined;
          let hardTimer: ReturnType<typeof setTimeout> | undefined;
          const timeoutPromise = new Promise<never>((_, reject) => {
            softTimer = setTimeout(() => {
              controller.abort(
                new DOMException(
                  `Evidence adapter soft deadline (${softMs}ms) elapsed`,
                  'AbortError',
                ),
              );
            }, softMs);
            softTimer.unref?.();
            hardTimer = setTimeout(() => {
              const err = new Error(`timed out after ${hardMs}ms`);
              if (!controller.signal.aborted) {
                controller.abort(err);
              }
              reject(err);
            }, hardMs);
            hardTimer.unref?.();
          });
          return Promise.race([invoke, timeoutPromise]).finally(() => {
            if (softTimer) clearTimeout(softTimer);
            if (hardTimer) clearTimeout(hardTimer);
          });
        }),
      );

      for (let i = 0; i < evidenceResults.length; i++) {
        const result = evidenceResults[i];
        const adapter = matchingAdapters[i];
        if (!result || !adapter) continue;

        if (
          result.status === 'fulfilled' &&
          Array.isArray(result.value) &&
          result.value.length > 0
        ) {
          sourcesChecked.push(adapter.name);
          adapterEvidenceSources.push(...result.value);
        } else if (result.status === 'rejected') {
          this.logger.warn(`Evidence adapter ${adapter.name} failed: ${result.reason}`);
        }
      }
    }

    // Convert directional adapter evidence sources to EvidenceItems.
    // Neutral records remain in evidenceSources as context without implying support.
    const adapterSupporting: EvidenceItem[] = [];
    const adapterContradicting: EvidenceItem[] = [];

    for (const es of adapterEvidenceSources) {
      const credibility = this.mapCredibilityScore(es.credibilityScore);
      const item: EvidenceItem = {
        source: es.source,
        url: es.url,
        excerpt: es.excerpt,
        credibility,
        timestamp: es.retrievedAt,
      };

      if (es.stance === 'supports') {
        adapterSupporting.push(item);
      } else if (es.stance === 'contradicts') {
        adapterContradicting.push(item);
      }
    }

    // Generate investigative leads
    const investigativeLeads = this.generateInvestigativeLeads(
      claim.claim,
      entities,
      adapterEvidenceSources,
    );

    // Use LLM reasoning if available, otherwise fall back to heuristic
    let result: VerificationResult;

    if (this.genAI) {
      result = await this.llmVerification(
        claim,
        allEvidence,
        sourcesChecked,
        adapterEvidenceSources,
        contextKey,
      );
    } else {
      result = this.heuristicVerification(claim, allEvidence, sourcesChecked);
    }

    // Merge adapter evidence into the result
    result.evidence.supporting.push(...adapterSupporting);
    result.evidence.contradicting.push(...adapterContradicting);
    result.evidenceSources = adapterEvidenceSources.length > 0 ? adapterEvidenceSources : undefined;
    result.investigativeLeads = investigativeLeads.length > 0 ? investigativeLeads : undefined;

    // Apply platform credibility weighting if available
    if (this.platformCredibility && claim.sources.length > 0) {
      result.confidence = this.applyPlatformCredibilityWeighting(
        result.confidence,
        adapterEvidenceSources,
      );
      // Weighting must not lift a grounding-downgraded verdict back up.
      if (result.caveats.includes(GROUNDING_DOWNGRADE_CAVEAT)) {
        result.confidence = Math.min(result.confidence, DOWNGRADED_CONFIDENCE_CAP);
      }
    }

    return result;
  }

  // ---------------------------------------------------------------------------
  // Evidence search: Wikipedia
  // ---------------------------------------------------------------------------

  async searchWikipedia(
    claimText: string,
  ): Promise<{ source: 'Wikipedia'; items: WikiSearchResult[] }[]> {
    try {
      const query = this.extractSearchTerms(claimText);
      const url = new URL(WIKIPEDIA_API);
      url.searchParams.set('action', 'query');
      url.searchParams.set('list', 'search');
      url.searchParams.set('srsearch', query);
      url.searchParams.set('srlimit', '5');
      url.searchParams.set('format', 'json');
      url.searchParams.set('origin', '*');

      const response = await fetch(url.toString(), {
        headers: { 'User-Agent': USER_AGENT },
        signal: AbortSignal.timeout(10_000),
      });

      if (!response.ok) {
        this.logger.warn(`Wikipedia API returned HTTP ${response.status}`);
        return [];
      }

      const data = (await response.json()) as WikiSearchResponse;
      const results = data.query?.search ?? [];

      if (results.length === 0) return [];

      return [{ source: 'Wikipedia' as const, items: results }];
    } catch (err) {
      this.logger.warn(`Wikipedia search failed: ${err}`);
      return [];
    }
  }

  // ---------------------------------------------------------------------------
  // Evidence search: GDELT
  // ---------------------------------------------------------------------------

  async searchGdelt(claimText: string): Promise<{ source: 'GDELT'; items: GdeltArticle[] }[]> {
    try {
      const query = this.extractSearchTerms(claimText);

      const url = new URL(GDELT_API);
      url.searchParams.set('query', query);
      url.searchParams.set('mode', 'artlist');
      url.searchParams.set('maxrecords', '10');
      url.searchParams.set('format', 'json');

      const response = await fetch(url.toString(), {
        headers: { 'User-Agent': USER_AGENT },
        signal: AbortSignal.timeout(15_000),
      });

      if (!response.ok) {
        this.logger.warn(`GDELT API returned HTTP ${response.status}`);
        return [];
      }

      const data = (await response.json()) as GdeltResponse;
      const articles = data.articles ?? [];

      if (articles.length === 0) return [];

      return [{ source: 'GDELT' as const, items: articles }];
    } catch (err) {
      this.logger.warn(`GDELT search failed: ${err}`);
      return [];
    }
  }

  // ---------------------------------------------------------------------------
  // LLM-based verification
  // ---------------------------------------------------------------------------

  private async llmVerification(
    claim: ExtractedClaim,
    evidence: Array<
      | { source: 'Wikipedia'; items: WikiSearchResult[] }
      | { source: 'GDELT'; items: GdeltArticle[] }
    >,
    sourcesChecked: string[],
    adapterEvidence: EvidenceSource[] = [],
    contextKey?: string,
  ): Promise<VerificationResult> {
    if (!this.genAI) {
      throw new Error('Gemini client is not initialized');
    }

    const model = this.genAI.getGenerativeModel({
      model: this.chatModel,
      generationConfig: DETERMINISTIC_JSON_CONFIG,
    });

    // Rank all retrieved snippets against the claim and keep only the most
    // relevant ones, so the prompt is focused instead of first-come-first-served.
    const snippets = this.collectSnippets(evidence, adapterEvidence);
    const { kept, dropped } = this.rankSnippets(claim.claim, snippets, MAX_PROMPT_SNIPPETS);
    if (dropped > 0) {
      this.logger.debug(
        `Evidence ranking kept ${kept.length}/${snippets.length} snippets (dropped ${dropped}) for claim: "${claim.claim.slice(0, 80)}"`,
      );
    }
    const boundedKept = this.boundSnippetsForPromptAndGrounding(kept);
    const evidenceText = this.formatRankedEvidenceForPrompt(boundedKept);

    const prompt = `You are an evidence-based fact-checking assistant. Given a claim and evidence found from public sources, assess the veracity of the claim.

CRITICAL PRINCIPLES:
- Evidence-first: base your assessment ONLY on the evidence provided below.
- If the provided evidence is insufficient, the status is unverified — do NOT use background knowledge to verify or refute.
- Every cited "excerpt" MUST be an EXACT verbatim quote copied character-for-character from the evidence below. Never paraphrase, summarize, or invent quotes — citations that do not appear in the evidence will be discarded.
- Use bounded language: "evidence suggests", "sources indicate", not "this is true/false".
- Absence of evidence is not evidence of absence.
- Consider source credibility: Wikipedia is generally reliable for well-sourced articles; news articles vary. On-chain data (Etherscan) and regulatory filings (SEC EDGAR) are highly reliable. Market data (DexScreener) reflects current state but not intent.
- If evidence is insufficient, say so clearly.

CLAIM: "${claim.claim}"
CLAIM TYPE: ${claim.type}
SOURCES WHO MADE THIS CLAIM: ${(claim.sources ?? []).join(', ') || 'Unknown'}

EVIDENCE FOUND (the ONLY material you may cite):
${evidenceText || 'No relevant evidence found from searched sources.'}

Respond ONLY with a single JSON object (no markdown fences, no other text):

{
  "status": "verified|disputed|unverified|mixed|false",
  "confidence": 0.0 to 1.0,
  "supporting": [
    {
      "source": "Source name",
      "url": "URL if available",
      "excerpt": "Exact verbatim quote from the evidence that supports the claim",
      "credibility": "high|medium|low",
      "timestamp": "ISO timestamp if available"
    }
  ],
  "contradicting": [
    {
      "source": "Source name",
      "url": "URL if available",
      "excerpt": "Exact verbatim quote from the evidence that contradicts the claim",
      "credibility": "high|medium|low",
      "timestamp": "ISO timestamp if available"
    }
  ],
  "reasoning": "Step-by-step reasoning chain explaining the assessment",
  "caveats": ["Explicit limitations and uncertainties"]
}

Rules:
- "status": verified = strong supporting evidence, disputed = conflicting evidence, unverified = insufficient evidence, mixed = some support + some contradiction, false = strong contradicting evidence
- "verified" requires at least one exact-quote supporting excerpt; "false" requires at least one exact-quote contradicting excerpt
- The status decision must rest ONLY on the evidence above — never on background knowledge
- confidence 0-1: how confident you are in the status assessment
- Every "excerpt" must be an exact verbatim quote from the EVIDENCE FOUND section
- Only include evidence items that are actually relevant to the claim
- Always include at least one caveat
- Use bounded language throughout
- Weight on-chain and governmental evidence higher than social media claims`;

    try {
      const responseText = await LlmGateway.instance.run({
        model: this.chatModel,
        promptVersion: CLAIM_VERIFICATION_PROMPT_VERSION,
        prompt,
        contextKey,
        generate: () => model.generateContent(prompt).then((r) => r.response.text()),
      });
      return this.parseLlmResponse(claim.claim, responseText, sourcesChecked, boundedKept);
    } catch (err) {
      if (err instanceof LlmBudgetExceededError) {
        this.logger.warn(`Claim verification degraded to heuristic — ${err.message}`);
      } else {
        this.logger.error(`LLM verification failed: ${err}`);
      }
      // Fall back to heuristic
      return this.heuristicVerification(claim, evidence, sourcesChecked);
    }
  }

  private parseLlmResponse(
    claimText: string,
    responseText: string,
    sourcesChecked: string[],
    sentSnippets: RetrievedSnippet[],
  ): VerificationResult {
    // Extract the first balanced JSON object. A greedy /\{[\s\S]*\}/ breaks on
    // "thinking" models (e.g. gemini-3.x) that append reasoning or a second
    // block after the JSON — JSON.parse then fails on trailing content.
    const jsonStr = extractFirstJsonObject(responseText);
    if (!jsonStr) {
      this.logger.warn('Could not extract JSON from LLM verification response');
      return this.unverifiedResult(claimText, sourcesChecked);
    }

    try {
      const raw = JSON.parse(jsonStr) as Record<string, unknown>;
      return this.validateLlmResult(claimText, raw, sourcesChecked, sentSnippets);
    } catch (err) {
      this.logger.warn(`Failed to parse LLM verification JSON: ${err}`);
      return this.unverifiedResult(claimText, sourcesChecked);
    }
  }

  private validateLlmResult(
    claimText: string,
    raw: Record<string, unknown>,
    sourcesChecked: string[],
    sentSnippets: RetrievedSnippet[],
  ): VerificationResult {
    const validStatuses = new Set(['verified', 'disputed', 'unverified', 'mixed', 'false']);

    const status = validStatuses.has(raw['status'] as string)
      ? (raw['status'] as VerificationResult['status'])
      : 'unverified';

    const confidence = this.clamp(Number(raw['confidence']) || 0, 0, 1);

    const supporting = this.validateEvidenceItems(raw['supporting']);
    const contradicting = this.validateEvidenceItems(raw['contradicting']);

    const reasoning =
      typeof raw['reasoning'] === 'string'
        ? raw['reasoning']
        : 'Assessment could not be completed.';

    const caveats = Array.isArray(raw['caveats'])
      ? raw['caveats'].filter((c): c is string => typeof c === 'string')
      : [
          'This is an automated assessment and may contain errors.',
          'Evidence was gathered from a limited set of public sources.',
        ];

    const result: VerificationResult = {
      claim: claimText,
      status,
      confidence,
      analysisMode: 'llm',
      evidence: { supporting, contradicting },
      reasoning,
      caveats,
      sourcesChecked,
      promptVersion: CLAIM_VERIFICATION_PROMPT_VERSION,
      model: this.chatModel,
    };

    return this.applyGroundingCheck(result, sentSnippets);
  }

  // ---------------------------------------------------------------------------
  // Citation grounding: verify LLM-cited excerpts against retrieved evidence
  // ---------------------------------------------------------------------------

  /**
   * Drop cited excerpts that cannot be found in the evidence actually sent to
   * the LLM, then enforce verdict consistency: a verdict that no longer has a
   * grounded citation backing it is downgraded to 'unverified'.
   */
  private applyGroundingCheck(
    result: VerificationResult,
    sentSnippets: RetrievedSnippet[],
  ): VerificationResult {
    const citedCount = result.evidence.supporting.length + result.evidence.contradicting.length;
    const prepared = this.prepareGroundingContext(sentSnippets);
    prepared.pass2GlobalBudget.remaining = GROUNDING_PASS2_GLOBAL_OPS;
    const buildGroundedItem = (item: EvidenceItem, matched: RetrievedSnippet): EvidenceItem => ({
      source: matched.source,
      excerpt: item.excerpt,
      credibility: matched.credibility,
      ...(matched.url ? { url: matched.url } : {}),
      ...(matched.timestamp ? { timestamp: matched.timestamp } : {}),
    });

    const groundedSupporting: EvidenceItem[] = [];
    for (const item of result.evidence.supporting.slice(0, MAX_GROUNDING_CITATIONS_PER_SIDE)) {
      const matched = this.checkAndLogGrounding(item, 'supporting', sentSnippets, prepared);
      if (!matched) continue;
      groundedSupporting.push(buildGroundedItem(item, matched));
    }
    const groundedContradicting: EvidenceItem[] = [];
    for (const item of result.evidence.contradicting.slice(0, MAX_GROUNDING_CITATIONS_PER_SIDE)) {
      const matched = this.checkAndLogGrounding(item, 'contradicting', sentSnippets, prepared);
      if (!matched) continue;
      groundedContradicting.push(buildGroundedItem(item, matched));
    }

    const groundedCount = groundedSupporting.length + groundedContradicting.length;
    const dropped = citedCount - groundedCount;

    result.evidence.supporting = groundedSupporting;
    result.evidence.contradicting = groundedContradicting;
    result.groundingScore = citedCount > 0 ? groundedCount / citedCount : null;
    result.droppedUngroundedCitations = dropped;

    const needsDowngrade =
      (result.status === 'verified' && groundedSupporting.length === 0) ||
      (result.status === 'false' && groundedContradicting.length === 0) ||
      ((result.status === 'disputed' || result.status === 'mixed') && groundedCount === 0);

    if (needsDowngrade) {
      this.logger.debug(
        `Downgrading '${result.status}' verdict to 'unverified': no grounded citations back it (claim: "${result.claim.slice(0, 80)}")`,
      );
      result.status = 'unverified';
      result.confidence = Math.min(result.confidence, DOWNGRADED_CONFIDENCE_CAP);
      result.caveats.push(GROUNDING_DOWNGRADE_CAVEAT);
    }

    return result;
  }

  private isOppositeStance(
    side: 'supporting' | 'contradicting',
    stance?: RetrievedSnippet['stance'],
  ): boolean {
    return side === 'supporting' ? stance === 'contradicts' : stance === 'supports';
  }

  private hasMatchingOuterBracket(s: string, open: string, close: string): boolean {
    if (s.length < 2 || s[0] !== open || s[s.length - 1] !== close) return false;
    let depth = 0;
    for (let i = 0; i < s.length; i++) {
      const ch = s[i]!;
      if (ch === open) depth++;
      else if (ch === close) depth--;
      if (depth === 0 && i < s.length - 1) return false;
      if (depth < 0) return false;
    }
    return depth === 0;
  }

  private hasMatchingOuterSpan(s: string, delim: string): boolean {
    return (
      s.length > delim.length * 2 &&
      s.startsWith(delim) &&
      s.endsWith(delim) &&
      s.indexOf(delim, delim.length) === s.length - delim.length
    );
  }

  private unwrapOuterFormatting(raw: string): string {
    let s = raw.trim();
    for (let i = 0; i < 6; i++) {
      const prev = s;
      if (this.hasMatchingOuterSpan(s, '**')) {
        const inner = s.slice(2, -2).trim();
        if (inner) s = inner;
      } else if (this.hasMatchingOuterSpan(s, '~~')) {
        const inner = s.slice(2, -2).trim();
        if (inner) s = inner;
      } else if (s.length >= 2) {
        const isMatchedPair =
          this.hasMatchingOuterSpan(s, '"') ||
          this.hasMatchingOuterSpan(s, "'") ||
          this.hasMatchingOuterSpan(s, '`') ||
          this.hasMatchingOuterSpan(s, '*') ||
          this.hasMatchingOuterSpan(s, '_') ||
          this.hasMatchingOuterBracket(s, '\u201c', '\u201d') ||
          this.hasMatchingOuterBracket(s, '\u2018', '\u2019');
        if (isMatchedPair) {
          const inner = s.slice(1, -1).trim();
          if (inner) s = inner;
        }
      }
      if (s === prev) break;
    }
    return s;
  }

  private unwrapIdentifierBrackets(raw: string): string {
    let s = this.unwrapOuterFormatting(raw);
    if (this.hasMatchingOuterBracket(s, '[', ']')) {
      const inner = s.slice(1, -1).trim();
      if (inner) s = this.unwrapOuterFormatting(inner);
    }
    let end = s.length;
    while (end > 0) {
      const ch = s[end - 1]!;
      if ('.,;'.includes(ch)) {
        end--;
        continue;
      }
      if (ch === ':' && !(end >= 2 && s[end - 2] === ':')) {
        end--;
        continue;
      }
      break;
    }
    return end === s.length ? s : s.slice(0, end).trim();
  }

  private isCountryAwareProvider(provider: string): boolean {
    return /\b(?:country|ioda|radar)\b/i.test(provider);
  }

  private canonicalizeIpv6Literal(raw: string): string | null {
    let s = raw.trim().toLowerCase();
    if (this.hasMatchingOuterBracket(s, '[', ']')) {
      s = s.slice(1, -1).trim();
    }
    if (!s || !s.includes(':') || s.includes('%') || /\s/.test(s)) return null;

    let working = s;
    const lastColon = working.lastIndexOf(':');
    if (lastColon !== -1 && working.slice(lastColon + 1).includes('.')) {
      const v4 = working.slice(lastColon + 1);
      const octets = v4.split('.');
      if (octets.length !== 4) return null;
      const nums = octets.map((o) => (/^\d{1,3}$/.test(o) ? Number(o) : -1));
      if (nums.some((n) => n < 0 || n > 255)) return null;
      const hi = ((nums[0]! << 8) | nums[1]!).toString(16);
      const lo = ((nums[2]! << 8) | nums[3]!).toString(16);
      working = `${working.slice(0, lastColon + 1)}${hi}:${lo}`;
    }

    const parts = working.split('::');
    if (parts.length > 2) return null;
    const left = parts[0] ? parts[0].split(':') : [];
    const right = parts.length === 2 && parts[1] ? parts[1].split(':') : [];
    if (parts.length === 1 && left.length !== 8) return null;
    if (parts.length === 2 && left.length + right.length >= 8) return null;

    const groups: number[] = [];
    for (const seg of left) {
      if (!/^[0-9a-f]{1,4}$/.test(seg)) return null;
      groups.push(parseInt(seg, 16));
    }
    const missing = 8 - left.length - right.length;
    for (let i = 0; i < missing; i++) groups.push(0);
    for (const seg of right) {
      if (!/^[0-9a-f]{1,4}$/.test(seg)) return null;
      groups.push(parseInt(seg, 16));
    }
    if (groups.length !== 8) return null;

    let bestStart = -1;
    let bestLen = 0;
    let curStart = -1;
    let curLen = 0;
    for (let i = 0; i < groups.length; i++) {
      if (groups[i] === 0) {
        if (curStart === -1) {
          curStart = i;
          curLen = 1;
        } else {
          curLen++;
        }
        if (curLen > bestLen) {
          bestStart = curStart;
          bestLen = curLen;
        }
      } else {
        curStart = -1;
        curLen = 0;
      }
    }
    if (bestLen < 2) {
      return groups.map((v) => v.toString(16)).join(':');
    }
    const leftStr = groups
      .slice(0, bestStart)
      .map((v) => v.toString(16))
      .join(':');
    const rightStr = groups
      .slice(bestStart + bestLen)
      .map((v) => v.toString(16))
      .join(':');
    return `${leftStr}::${rightStr}`;
  }

  private isRepoProvider(provider: string): boolean {
    return /\b(?:github|gitlab|bitbucket|codeberg|repo)\b/i.test(provider);
  }

  private isPlausibleRepoSlug(left: string, right: string): boolean {
    const l = left.toLowerCase();
    const r = right.toLowerCase();
    if (!l || !r) return false;
    if (/^\d+$/.test(l) && /^\d+$/.test(r)) return false;
    if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(l) && /^\d{1,3}$/.test(r)) return false;
    if (/^(?:[a-z0-9-]+\.)+(?:xn--[a-z0-9-]{2,}|[a-z]{2,24})$/.test(l)) return false;
    if (l.length === 1 && r.length === 1) return false;
    if (NON_REPO_SLASH_PAIRS.has(`${l}/${r}`)) return false;
    return true;
  }

  private normalizeUrlPathSegment(seg: string): string {
    return seg
      .split(/(%2[fF])/g)
      .map((part) => {
        if (part === '%2F' || part === '%2f') return '%2F';
        return part.replace(/(?:%[0-9a-fA-F]{2})+|[^%]+|%/g, (tok) => {
          if (/^%[0-9a-fA-F]{2}/.test(tok)) {
            try {
              return encodeURIComponent(decodeURIComponent(tok));
            } catch {
              return tok.toUpperCase();
            }
          }
          return encodeURIComponent(tok);
        });
      })
      .join('');
  }

  private normalizeCitationUrl(raw: string): string | null {
    try {
      const parsed = new URL(raw.trim());
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
      parsed.protocol = 'https:';
      let hostname = parsed.hostname.toLowerCase();
      if (hostname.startsWith('www.') && hostname.split('.').length >= 3) {
        hostname = hostname.slice(4);
      }
      parsed.hostname = hostname;
      let pathname = parsed.pathname;
      if (pathname.length > 1 && pathname.endsWith('/')) {
        pathname = pathname.slice(0, -1);
      }
      pathname = pathname
        .split('/')
        .map((seg) => this.normalizeUrlPathSegment(seg))
        .join('/');
      let search = parsed.search;
      if (search.length > 1) {
        const rebuilt = new URLSearchParams(search.slice(1)).toString();
        search = rebuilt ? `?${rebuilt}` : '';
      } else if (search === '?') {
        search = '';
      }
      const hash = parsed.hash && parsed.hash !== '#' ? parsed.hash : '';
      const auth =
        parsed.username || parsed.password
          ? `${parsed.username}${parsed.password ? `:${parsed.password}` : ''}@`
          : '';
      return `https://${auth}${parsed.host}${pathname}${search}${hash}`;
    } catch {
      return null;
    }
  }

  private normalizeUrlPreferringRetrieved(
    raw: string,
    retrievedUrls: ReadonlySet<string>,
  ): string | null {
    const rawNorm = this.normalizeCitationUrl(raw);
    if (rawNorm && retrievedUrls.has(rawNorm)) return rawNorm;
    const trimmed = trimTrailingChars(raw, '.,;');
    const trimmedNorm = trimmed !== raw ? this.normalizeCitationUrl(trimmed) : null;
    if (trimmedNorm && retrievedUrls.has(trimmedNorm)) return trimmedNorm;
    return rawNorm ?? trimmedNorm ?? null;
  }

  private stripUrlCitationWrappers(raw: string): string {
    let s = raw.trim().replace(/\s+/g, ' ');
    for (let i = 0; i < 8; i++) {
      const prev = s;
      s = s
        .replace(
          /^(?:(?:\[\s*\d+(?:\s*[,;\-–]\s*\d+)*\s*\]:?|\(\s*\d+(?:\s*[,;\-–]\s*\d+)*\s*\):?|\d+[.)](?=\s)|[-–—•*](?=\s))\s*)+/,
          '',
        )
        .trim();
      s = s.replace(/^source\s*:\s*(?=\S)/i, '').trim();
      s = s.replace(/([^\s:,\-–—/#])\s*\[\s*\d{1,2}(?:\s*[,;\-–]\s*\d{1,2})*\s*\]$/, '$1').trim();
      s = this.unwrapOuterFormatting(s);
      if (
        this.hasMatchingOuterBracket(s, '<', '>') ||
        this.hasMatchingOuterBracket(s, '(', ')') ||
        this.hasMatchingOuterBracket(s, '[', ']')
      ) {
        const inner = s.slice(1, -1).trim();
        if (inner) s = inner;
      }
      if (s === prev) break;
    }
    return s;
  }

  private parseMarkdownCitationLink(
    raw: string,
  ): { label: string; dest: string; trailing: string } | null {
    let s = raw.trim().replace(/\s+/g, ' ');
    for (let i = 0; i < 8; i++) {
      const prev = s;
      s = s
        .replace(
          /^(?:(?:\[\s*\d+(?:\s*[,;\-–]\s*\d+)*\s*\]:?|\(\s*\d+(?:\s*[,;\-–]\s*\d+)*\s*\):?|\d+[.)](?=\s)|[-–—•*](?=\s))\s*)+/,
          '',
        )
        .trim();
      s = s.replace(/^source\s*:\s*(?=\S)/i, '').trim();
      s = s.replace(/([^\s:,\-–—/#])\s*\[\s*\d{1,2}(?:\s*[,;\-–]\s*\d{1,2})*\s*\]$/, '$1').trim();
      s = trimTrailingChars(s, '.,;').trim();
      s = this.unwrapOuterFormatting(s);
      if (this.hasMatchingOuterBracket(s, '(', ')') || this.hasMatchingOuterBracket(s, '<', '>')) {
        const inner = s.slice(1, -1).trim();
        if (inner) s = inner;
      }
      if (s === prev) break;
    }
    if (!s.startsWith('[')) return null;
    let bracketDepth = 0;
    let labelEnd = -1;
    for (let i = 0; i < s.length; i++) {
      const ch = s[i]!;
      if (ch === '[') bracketDepth++;
      else if (ch === ']') {
        bracketDepth--;
        if (bracketDepth === 0) {
          labelEnd = i;
          break;
        }
      }
    }
    if (labelEnd <= 1 || s[labelEnd + 1] !== '(') return null;
    const destStart = labelEnd + 2;
    let parenDepth = 1;
    let destEnd = -1;
    let closeParenIdx = -1;
    for (let i = destStart; i < s.length; i++) {
      const ch = s[i]!;
      if (/\s/.test(ch) && parenDepth === 1) {
        destEnd = i;
        let t = i;
        while (t < s.length && /\s/.test(s[t]!)) t++;
        const titleOpen = s[t];
        if (titleOpen === '"' || titleOpen === "'" || titleOpen === '(') {
          const titleClose = titleOpen === '(' ? ')' : titleOpen;
          t++;
          while (t < s.length) {
            if (s[t] === '\\' && t + 1 < s.length) {
              t += 2;
              continue;
            }
            if (s[t] === titleClose) {
              t++;
              break;
            }
            t++;
          }
          while (t < s.length && /\s/.test(s[t]!)) t++;
        }
        if (s[t] !== ')') return null;
        closeParenIdx = t;
        break;
      }
      if (/\s/.test(ch)) return null;
      if (ch === '(') parenDepth++;
      else if (ch === ')') {
        parenDepth--;
        if (parenDepth === 0) {
          destEnd = i;
          closeParenIdx = i;
          break;
        }
      }
    }
    if (destEnd <= destStart || closeParenIdx === -1) return null;
    const rawTrailing = s.slice(closeParenIdx + 1).trim();
    const trailing = rawTrailing && this.isBenignMdTrailingNote(rawTrailing) ? '' : rawTrailing;
    const label = s.slice(1, labelEnd).trim();
    const dest = s.slice(destStart, destEnd).trim();
    if (!label || !dest) return null;
    if (!/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(dest)) return null;
    return { label, dest, trailing };
  }

  /** Linear O(n) trailing-note validator allowing only bounded footnote markers or date/access parentheticals. */
  private isBenignMdTrailingNote(raw: string): boolean {
    const skipSep = (pos: number): number => {
      let idx = pos;
      while (idx < raw.length && /[\s.,;]/.test(raw[idx]!)) idx++;
      return idx;
    };
    let cursor = skipSep(0);
    if (cursor >= raw.length) return true;
    for (let item = 0; item < 4 && cursor < raw.length; item++) {
      MD_FOOTNOTE_MARKER_RE.lastIndex = cursor;
      const fnMatch = MD_FOOTNOTE_MARKER_RE.exec(raw);
      if (fnMatch) {
        cursor = skipSep(MD_FOOTNOTE_MARKER_RE.lastIndex);
        continue;
      }
      MD_ACCESS_DATE_PAREN_RE.lastIndex = cursor;
      const dtMatch = MD_ACCESS_DATE_PAREN_RE.exec(raw);
      if (dtMatch) {
        cursor = skipSep(MD_ACCESS_DATE_PAREN_RE.lastIndex);
        continue;
      }
      return false;
    }
    return cursor === raw.length;
  }

  private stripIpv6CidrSpans(text: string): string {
    return text.replace(/[^\s,;|(){}"'`*~\u201c\u201d\u2018\u2019<>#?&=]+/g, (rawTok) => {
      if (!rawTok.includes(':')) return rawTok;
      const segments = rawTok.split(/[-\u2013\u2014]+|\.{2,}/);
      const stripCidr = (seg: string): string => {
        const slashIdx = seg.indexOf('/');
        return slashIdx > 0 && /^\d{1,3}$/.test(seg.slice(slashIdx + 1))
          ? seg.slice(0, slashIdx)
          : seg;
      };
      if (this.extractCanonicalIpv6FromToken(stripCidr(rawTok)) !== null) {
        return ' ';
      }
      if (segments.length > 1) {
        let anyIpv6 = false;
        for (const seg of segments) {
          if (seg.includes(':') && this.extractCanonicalIpv6FromToken(stripCidr(seg)) !== null) {
            anyIpv6 = true;
            break;
          }
        }
        if (anyIpv6) return ' ';
      }
      return rawTok;
    });
  }

  /** Strictly O(n) Markdown emphasis/code-span stripper handling nested/mixed runs while keeping unpaired `~`. */
  private stripMarkdownEmphasis(text: string): string {
    const parts = text.split(/(\r?\n[ \t]*\r?\n)/);
    const isWs = (ch: string): boolean => !ch || /\s/u.test(ch);
    const isPunct = (ch: string): boolean => Boolean(ch) && /[\p{P}\p{S}]/u.test(ch);
    const isDigit = (ch: string): boolean => Boolean(ch) && /\p{Nd}/u.test(ch);
    const urlRe = /https?:\/\/[^\s<>()[\]"'`]+/iy;

    const stripParagraph = (para: string): string => {
      if (!/[*_~`]/.test(para)) return para;
      const n = para.length;
      const remove = new Uint8Array(n);
      const btPositions = new Map<number, number[]>();
      for (let i = 0; i < n; ) {
        if (para[i] === '`') {
          let j = i;
          while (j < n && para[j] === '`') j++;
          const len = j - i;
          let arr = btPositions.get(len);
          if (!arr) {
            arr = [];
            btPositions.set(len, arr);
          }
          arr.push(i);
          i = j;
        } else {
          i++;
        }
      }
      const btCursor = new Map<number, number>();
      const stack: Array<{ ch: '*' | '_' | '~'; start: number; remaining: number }> = [];
      const openerCount: Record<'*' | '_' | '~', number> = { '*': 0, _: 0, '~': 0 };

      for (let i = 0; i < n; ) {
        const ch = para[i]!;
        if (ch === '`') {
          let j = i;
          while (j < n && para[j] === '`') j++;
          const len = j - i;
          const arr = btPositions.get(len);
          let cur = btCursor.get(len) ?? 0;
          while (arr && cur < arr.length && arr[cur]! <= i) cur++;
          btCursor.set(len, cur);
          if (arr && cur < arr.length) {
            const closePos = arr[cur]!;
            btCursor.set(len, cur + 1);
            for (let k = i; k < j; k++) remove[k] = 1;
            for (let k = closePos; k < closePos + len; k++) remove[k] = 1;
            i = closePos + len;
            continue;
          }
          i = j;
          continue;
        }
        if ((ch === 'h' || ch === 'H') && (i === 0 || !/[a-z0-9]/i.test(para[i - 1]!))) {
          urlRe.lastIndex = i;
          const urlMatch = urlRe.exec(para);
          if (urlMatch) {
            let urlEnd = i + urlMatch[0].length;
            while (urlEnd > i) {
              const tailCh = para[urlEnd - 1]!;
              if ((tailCh === '*' || tailCh === '_') && openerCount[tailCh] > 0) {
                urlEnd--;
              } else if (
                tailCh === '~' &&
                urlEnd - 2 >= i &&
                para[urlEnd - 2] === '~' &&
                openerCount['~'] > 0
              ) {
                urlEnd -= 2;
              } else {
                break;
              }
            }
            i = urlEnd;
            continue;
          }
        }
        if (ch === '*' || ch === '_' || ch === '~') {
          let j = i;
          while (j < n && para[j] === ch) j++;
          const len = j - i;
          if (ch === '~' && len !== 2) {
            i = j;
            continue;
          }
          const before = i > 0 ? para[i - 1]! : '';
          const after = j < n ? para[j]! : '';
          if (ch === '*' && len === 1 && isDigit(before) && isDigit(after)) {
            i = j;
            continue;
          }
          const leftFlanking = !isWs(after) && (!isPunct(after) || isWs(before) || isPunct(before));
          const rightFlanking =
            !isWs(before) && (!isPunct(before) || isWs(after) || isPunct(after));
          const canOpen =
            ch === '_' ? leftFlanking && (!rightFlanking || isPunct(before)) : leftFlanking;
          const canClose =
            ch === '_' ? rightFlanking && (!leftFlanking || isPunct(after)) : rightFlanking;
          let rem = len;
          let closeStart = i;
          if (canClose && openerCount[ch] > 0) {
            while (rem > 0 && openerCount[ch] > 0) {
              let matchIdx = -1;
              for (let s = stack.length - 1; s >= 0; s--) {
                if (stack[s]!.ch === ch && stack[s]!.remaining > 0) {
                  matchIdx = s;
                  break;
                }
              }
              if (matchIdx === -1) break;
              const opener = stack[matchIdx]!;
              const use = ch === '~' ? 2 : opener.remaining >= 2 && rem >= 2 ? 2 : 1;
              const openEnd = opener.start + opener.remaining;
              for (let k = openEnd - use; k < openEnd; k++) remove[k] = 1;
              for (let k = closeStart; k < closeStart + use; k++) remove[k] = 1;
              opener.remaining -= use;
              rem -= use;
              closeStart += use;
              for (let d = stack.length - 1; d > matchIdx; d--) {
                openerCount[stack[d]!.ch]--;
                stack.pop();
              }
              if (opener.remaining === 0) {
                openerCount[ch]--;
                stack.pop();
              }
            }
          }
          if (rem > 0 && canOpen && (ch !== '~' || rem === 2)) {
            stack.push({ ch, start: closeStart, remaining: rem });
            openerCount[ch]++;
          }
          i = j;
          continue;
        }
        i++;
      }
      let out = '';
      for (let i = 0; i < n; i++) {
        if (!remove[i]) out += para[i]!;
      }
      return out;
    };

    return parts.map((p, idx) => (idx % 2 === 1 ? p : stripParagraph(p))).join('');
  }

  private tokenizeForGrounding(
    text: string,
    isSnippet = false,
  ): {
    normalized: string;
    rawText: string;
    tokens: Array<{
      value: string;
      start: number;
      end: number;
      sentenceIdx: number;
      skippableCountryCodeParen: boolean;
      hasLeadingLineBullet: boolean;
      unitCaseKey: string | null;
      rawValue: string;
      bareBNeutralized: boolean;
      inNumericUnitChain?: boolean;
      prevNumSep: string;
    }>;
  } {
    const mapSuperscriptExp = (raw: string): string =>
      raw
        .replace(/[\t\p{Zs}]+/gu, '')
        .replace(/\u207a/g, '+')
        .replace(/\u207b/g, '-')
        .replace(/\u2070/g, '0')
        .replace(/\u00b9/g, '1')
        .replace(/\u00b2/g, '2')
        .replace(/\u00b3/g, '3')
        .replace(/[\u2074-\u2079]/g, (ch) => String(ch.charCodeAt(0) - 0x2070));
    const normalizeProseSegment = (segment: string): string => {
      const preNormalized = segment
        .replace(/[~\uff5e](?=\u0338)/g, '\u223c')
        .replace(/:=\u0338/g, '\u2254\u0338')
        .replace(/=:(?!:)\u0338/g, '\u2255\u0338')
        .replace(/[\uff1c\ufe64]/g, '<')
        .replace(/[\uff1e\ufe65]/g, '>')
        .replace(/[\uff1d\ufe66]/g, '=')
        .replace(/[\u2266\u2a7d]/g, '\u2264')
        .replace(/[\u2267\u2a7e]/g, '\u2265')
        .normalize('NFC');
      return splitAttachedSiUnits(
        this.stripMarkdownEmphasis(preNormalized).replace(/\u00b5/g, '\u03bc'),
      )
        .replace(/<(https?:\/\/[^\s<>]+)>/gi, ' $1 ')
        .replace(/[\u223c\uff5e]/g, '~')
        .replace(/\uff01=/g, '!=')
        .replace(/[\u2260\u2262]/g, '!=')
        .replace(/\u2264/g, '<=')
        .replace(/\u2265/g, '>=')
        .replace(/\u2261/g, '=')
        .replace(/\u2254(?!\u0338)/g, ':=')
        .replace(/\u2255(?!\u0338)/g, '=:')
        .replace(SPACED_PLUSMINUS_BEFORE_NUM_RE, '$1')
        .replace(SPACED_PLUSMINUS_BEFORE_ISO_RE, '$1')
        .replace(SPACED_PLUSMINUS_BEFORE_ETH_RE, '$1')
        .replace(UNICODE_MINUS_BEFORE_NUM_RE, '-')
        .replace(UNICODE_MINUS_BEFORE_ISO_RE, '-')
        .replace(UNICODE_MINUS_BEFORE_ETH_RE, '-')
        .replace(/[\u2212\uff0d\ufe63]/g, '-')
        .replace(DASH_BEFORE_NUM_RE, '-')
        .replace(DASH_BEFORE_ISO_RE, '-')
        .replace(DASH_BEFORE_ETH_RE, '-')
        .replace(
          /(?<=\p{Nd})(?:[\t\p{Zs}]*\^[\t\p{Zs}]*([+-]?[\u207a\u207b]?[\t\p{Zs}]*[\u2070\u00b9\u00b2\u00b3\u2074-\u2079]+)|[\t\p{Zs}]+([\u207a\u207b][\t\p{Zs}]*[\u2070\u00b9\u00b2\u00b3\u2074-\u2079]+)|((?:[\u207a\u207b][\t\p{Zs}]*)?[\u2070\u00b9\u00b2\u00b3\u2074-\u2079]+))/gu,
          (_m, withCaret?: string, spacedSigned?: string, immediate?: string) =>
            `^${mapSuperscriptExp(withCaret ?? spacedSigned ?? immediate ?? '')}`,
        )
        .replace(
          /(?<=\p{Nd})[\t\p{Zs}]*\^[\t\p{Zs}]*(?:\([\t\p{Zs}]*([+-]?[\t\p{Zs}]*\p{Nd}+)[\t\p{Zs}]*\)|\{[\t\p{Zs}]*([+-]?[\t\p{Zs}]*\p{Nd}+)[\t\p{Zs}]*\}|([+-]?[\t\p{Zs}]*\p{Nd}+))/gu,
          (_m, paren?: string, brace?: string, plain?: string) =>
            `^${(paren ?? brace ?? plain ?? '').replace(/[\t\p{Zs}]+/gu, '')}`,
        )
        .replace(
          /(?<=\p{L})[\t\p{Zs}]*\^[\t\p{Zs}]*(?:\([\t\p{Zs}]*([+-]?[\u207a\u207b]?[\t\p{Zs}]*(?:\p{Nd}|[\u2070\u00b9\u00b2\u00b3\u2074-\u2079])+)[\t\p{Zs}]*\)|\{[\t\p{Zs}]*([+-]?[\u207a\u207b]?[\t\p{Zs}]*(?:\p{Nd}|[\u2070\u00b9\u00b2\u00b3\u2074-\u2079])+)[\t\p{Zs}]*\}|([+-]?[\u207a\u207b]?[\t\p{Zs}]*(?:\p{Nd}|[\u2070\u00b9\u00b2\u00b3\u2074-\u2079])+))/gu,
          (_m, paren?: string, brace?: string, plain?: string) =>
            `^${mapSuperscriptExp(paren ?? brace ?? plain ?? '')}`,
        )
        .replace(
          /(?<=\p{L})[\t\p{Zs}]*([\u207a\u207b][\t\p{Zs}]*[\u2070\u00b9\u00b2\u00b3\u2074-\u2079]+)/gu,
          (_m, signed: string) => `^${mapSuperscriptExp(signed)}`,
        )
        .replace(
          UNIT_EXP_NORMALIZE_RE,
          (fullMatch, unit: string, sup: string, offset: number, str: string) => {
            const prevSlice = str.slice(Math.max(0, offset - 12), offset);
            const precededByNum = /\p{Nd}[\t\p{Zs}\u00b7\u22c5*]*$/u.test(prevSlice);
            const hasSlash = unit.includes('/');
            if (sup === '\u00b9' && !precededByNum && !hasSlash) {
              return fullMatch;
            }
            return `${unit}^${mapSuperscriptExp(sup)}`;
          },
        )
        .replace(
          /(?<=\p{Nd})[\t\p{Zs}]*[\u00d7\u00b7\u22c5x][\t\p{Zs}]*(?=10\^[+-]?\p{Nd}+)/giu,
          'x',
        )
        .replace(CURRENCY_BEFORE_SIGN_RE, '$2$1')
        .replace(ISO_CURRENCY_BEFORE_SIGN_RE, '$2$1')
        .replace(ETH_CURRENCY_BEFORE_SIGN_RE, '$2$1')
        .replace(
          isSnippet
            ? SPACED_MINUS_BEFORE_CURRENCY_SNIPPET_RE
            : SPACED_MINUS_BEFORE_CURRENCY_EXCERPT_RE,
          '-',
        )
        .replace(
          isSnippet ? SPACED_MINUS_BEFORE_ISO_SNIPPET_RE : SPACED_MINUS_BEFORE_ISO_EXCERPT_RE,
          '-',
        )
        .replace(
          isSnippet ? SPACED_MINUS_BEFORE_ETH_SNIPPET_RE : SPACED_MINUS_BEFORE_ETH_EXCERPT_RE,
          '-',
        )
        .replace(SPACED_MINUS_AFTER_OP_RE, '-')
        .replace(SPACED_MINUS_AFTER_OP_ISO_RE, '-')
        .replace(SPACED_MINUS_AFTER_OP_ETH_RE, '-')
        .replace(CURRENCY_SPACE_NUM_RE, '$1')
        .replace(ISO_CURRENCY_SPACE_NUM_RE, '$1')
        .replace(ETH_CURRENCY_SPACE_NUM_RE, '$1')
        .replace(/[\u2018\u2019]/g, "'")
        .replace(/[\uff05\ufe6a\u066a]/g, '%')
        .replace(/(?<!\p{Nd})(\p{Nd}{1,3}(?:[\u00a0\u202f\u2009]\p{Nd}{3})+)(?!\p{Nd})/gu, (m) =>
          m.replace(/[\u00a0\u202f\u2009]/g, ','),
        )
        .replace(
          /(?<![\p{L}\p{Nd}.])(\p{Nd}{1,3}(?:\.\p{Nd}{3})+)(?:,(\p{Nd}+))?(?!\.\p{Nd})(?!\p{Nd})/gu,
          (m, intPart: string, fracPart?: string) => {
            const parts = intPart.split('.');
            if (!fracPart && parts.length < 3) {
              return m;
            }
            if (!fracPart && parts.length === 4 && parts.every((p) => Number(p) <= 255)) {
              return m;
            }
            return fracPart ? `${parts.join(',')}.${fracPart}` : parts.join(',');
          },
        );
    };
    const rawJsonSpans = extractJsonSpans(text);
    let normalized: string;
    if (rawJsonSpans.length === 0) {
      normalized = normalizeProseSegment(text);
    } else {
      let cursor = 0;
      const parts: string[] = [];
      for (const sp of rawJsonSpans) {
        if (sp.start > cursor) {
          parts.push(normalizeProseSegment(text.slice(cursor, sp.start)));
        }
        parts.push(text.slice(sp.start, sp.end));
        cursor = sp.end;
      }
      if (cursor < text.length) {
        parts.push(normalizeProseSegment(text.slice(cursor)));
      }
      normalized = parts.join('');
    }
    const tokens: Array<{
      value: string;
      rawValue: string;
      start: number;
      end: number;
      sentenceIdx: number;
      skippableCountryCodeParen: boolean;
      hasLeadingLineBullet: boolean;
      unitCaseKey: string | null;
      bareBNeutralized: boolean;
      inNumericUnitChain: boolean;
      prevNumSep: string;
    }> = [];
    GROUNDING_TOKEN_RE.lastIndex = 0;
    let sentenceIdx = 0;
    let prevEnd = 0;
    let lazyJsonSpans: JsonSpan[] | undefined;
    const hasJsonContainerChar = /[{[]/.test(normalized);
    let match: RegExpExecArray | null;
    while ((match = GROUNDING_TOKEN_RE.exec(normalized)) !== null) {
      const rawValue = match[0]!;
      const value = rawValue.toLowerCase();
      const start = match.index;
      const end = start + rawValue.length;
      const rawBetween = normalized.slice(prevEnd, start);
      const nlIdx = rawBetween.lastIndexOf('\n');
      const isBulletLead =
        tokens.length === 0
          ? BULLET_LEAD_RE.test(nlIdx === -1 ? rawBetween : rawBetween.slice(nlIdx + 1))
          : nlIdx !== -1 && BULLET_LEAD_RE.test(rawBetween.slice(nlIdx + 1));
      const hasLeadingLineBullet = isBulletLead && NUMERIC_OR_CURRENCY_TOKEN_RE.test(value);
      if (tokens.length > 0) {
        const between = rawBetween.replace(/\.{3,}|\u2026/g, ' ');
        const prevVal = tokens[tokens.length - 1]!.value;
        const nextStartsLower = /^\p{Ll}/u.test(normalized.slice(start, start + 2));
        const isHardBoundary = /[!?;|\u3002\uff01\uff1f\uff1b\u0964\u061f]|\r?\n\s*\r?\n/.test(
          between,
        );
        let isNonBreakingPeriod = false;
        let isPeriodBoundary = false;
        if (between.includes('.')) {
          const prevTokObj = tokens[tokens.length - 1]!;
          const prevPrevTokObj = tokens.length > 1 ? tokens[tokens.length - 2] : undefined;
          const prevIsScalarOrNumUnit =
            parseScalarRangeToken(prevTokObj.rawValue) !== null ||
            (prevPrevTokObj !== undefined &&
              prevPrevTokObj.sentenceIdx === prevTokObj.sentenceIdx &&
              parseScalarRangeToken(prevPrevTokObj.rawValue) !== null &&
              RANGE_UNIT_DIM_MAP.has(prevTokObj.value));
          const isDotRangeBetweenNums =
            /^[\t\p{Zs}]*\.\.[\t\p{Zs}]*$/u.test(rawBetween) &&
            (/\p{Nd}$/u.test(prevVal) || prevIsScalarOrNumUnit) &&
            (/^\p{Nd}/u.test(value) || parseScalarRangeToken(rawValue) !== null);
          const isInitialism = /^(?:[a-z]\.)+[a-z]$/.test(prevVal);
          const isTitleAbbr = NON_SENTENCE_END_ABBREVIATIONS.has(prevVal);
          const isCompanyAbbr = COMPANY_SUFFIX_ABBREVIATIONS.has(prevVal) && nextStartsLower;
          const isMonthAbbr =
            MONTH_ABBREVIATIONS.has(prevVal) && (nextStartsLower || /^\d/.test(value));
          isNonBreakingPeriod =
            isDotRangeBetweenNums ||
            (/^\.\s+$/.test(between) &&
              (isTitleAbbr || isCompanyAbbr || isMonthAbbr || isInitialism));
          if (!isNonBreakingPeriod) {
            isPeriodBoundary = true;
          }
        }
        let inSameJsonContainer = false;
        if (/\r?\n/.test(between) && /^[\s{}[\]":,]+$/.test(rawBetween)) {
          const prevTokObj = tokens[tokens.length - 1]!;
          if (hasJsonContainerChar) {
            if (!lazyJsonSpans) {
              lazyJsonSpans = extractJsonSpans(normalized, { allowTruncated: isSnippet });
            }
            inSameJsonContainer = lazyJsonSpans.some(
              (sp) => sp.start <= prevTokObj.start && end <= sp.end,
            );
          }
        }
        const isJsonStructuralNewline = inSameJsonContainer;
        let isStructuredLabelLine = false;
        if (/\r?\n/.test(between) && !isJsonStructuralNewline) {
          const stripCidrSuffix = (tok: string): string => {
            const slashIdx = tok.indexOf('/');
            if (slashIdx <= 0) return tok;
            const prefix = tok.slice(slashIdx + 1);
            if (!/^\d{1,3}$/.test(prefix)) return tok;
            const prefixNum = Number(prefix);
            return prefixNum >= 0 && prefixNum <= 128 ? tok.slice(0, slashIdx) : tok;
          };
          const noMatch = {
            matched: false,
            isMultiWordLower: false,
            isPortCandidate: false,
            endsUnfinished: false,
          };
          const checkEndsUnfinished = (val: string): boolean => {
            const trimmedVal = val.trim();
            return (
              !trimmedVal ||
              /\b(?:in|on|at|of|to|for|from|by|with|into|onto|over|under|through|between|among|across|against|about|near|the|a|an|and|or|but|that|which|who|where|when|while|is|are|was|were|be|been|have|has|had|this|these|those|our|its|their)\s*$/.test(
                trimmedVal,
              )
            );
          };
          const parseLabelLine = (
            rawLine: string,
          ): {
            matched: boolean;
            isMultiWordLower: boolean;
            isPortCandidate: boolean;
            endsUnfinished: boolean;
          } => {
            const line = rawLine.trimStart().replace(/^(?:\*\*|__|~~|`)+/, '');
            if (!line || /^https?:\/\//i.test(line)) {
              return noMatch;
            }
            const bracketIpv6 = /^\[([0-9a-f:.]+)\](?::(\d{1,5}))?(?=\s|$|[/?#.,;)])/i.exec(line);
            if (
              bracketIpv6 &&
              bracketIpv6[1] &&
              this.canonicalizeIpv6Literal(bracketIpv6[1]) !== null
            ) {
              if (!bracketIpv6[2]) {
                return noMatch;
              }
              const portNum = Number(bracketIpv6[2]);
              const isValidPort =
                /^[1-9]\d{0,4}$/.test(bracketIpv6[2]) && portNum >= 1 && portNum <= 65535;
              return {
                matched: true,
                isMultiWordLower: false,
                isPortCandidate: isValidPort,
                endsUnfinished: checkEndsUnfinished(line.slice(bracketIpv6[0].length)),
              };
            }
            const firstTokMatch = /^\S+/.exec(line);
            if (firstTokMatch) {
              const cleanFirst = firstTokMatch[0]
                .replace(/(?:\*\*|__|~~|`)+$/g, '')
                .replace(/[.,;!?)]+$/g, '');
              if (
                cleanFirst.includes(':') &&
                !cleanFirst.endsWith(':::') &&
                this.canonicalizeIpv6Literal(stripCidrSuffix(cleanFirst)) !== null
              ) {
                return noMatch;
              }
            }
            const ipv6Label =
              /^([0-9a-f:.]+(?:\/\d{1,3})?)(?:\*\*|__|~~|`)*:(?:\*\*|__|~~|`)*(?=\s|$|[\p{L}\p{N}"'([{+-])/iu.exec(
                line,
              );
            if (
              ipv6Label &&
              ipv6Label[1] &&
              ipv6Label[1].includes(':') &&
              this.canonicalizeIpv6Literal(stripCidrSuffix(ipv6Label[1])) !== null
            ) {
              return {
                matched: true,
                isMultiWordLower: false,
                isPortCandidate: false,
                endsUnfinished: checkEndsUnfinished(line.slice(ipv6Label[0].length)),
              };
            }
            const labelMatch =
              /^([^\n!?;:]{1,60}?)(?:\*\*|__|~~|`)*:(?:\*\*|__|~~|`)*(?=\s|$|[\p{L}\p{N}"'([{+-])/u.exec(
                line,
              );
            if (!labelMatch || !labelMatch[1]) {
              return noMatch;
            }
            const key = labelMatch[1].trim();
            const afterColon = line.slice(labelMatch[0].length);
            if (!key || /^\d{1,2}$/.test(key)) {
              return noMatch;
            }
            const isTimestampAfter = /^[0-5]\d(?::[0-5]\d)?(?:\.\d+)?(?:z|am|pm)?\b/i.test(
              afterColon,
            );
            const isTimestampKey =
              /^(?:[01]?\d|2[0-3])$/.test(key) ||
              /\b(?:\d{4}[-/]\d{1,2}[-/]\d{1,2}|\d{1,2}[-/]\d{1,2}[-/]\d{2,4})(?:[ T]|,\s+)(?:[01]?\d|2[0-3])$/i.test(
                key,
              ) ||
              /\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s+\d{1,2}(?:,?\s+\d{4})?,?\s+(?:[01]?\d|2[0-3])$/i.test(
                key,
              ) ||
              /\b\d{1,2}\s+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?(?:,?\s+\d{4})?,?\s+(?:[01]?\d|2[0-3])$/i.test(
                key,
              ) ||
              /\b(?:mon(?:day)?|tue(?:s(?:day)?)?|wed(?:nesday)?|thu(?:r(?:s(?:day)?)?)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?),?\s+(?:[01]?\d|2[0-3])$/i.test(
                key,
              ) ||
              /\b(?:at|by|since|from|to|and|between|through|thru|or|until|till|around|after|before|near|utc|gmt|zulu|est|edt|cst|cdt|mst|mdt|pst|pdt|cet|cest|ist|jst)\s+(?:[01]?\d|2[0-3])$/i.test(
                key,
              );
            if (isTimestampAfter && isTimestampKey) {
              return noMatch;
            }
            const portMatch = /^([1-9]\d{0,4})(?=\s|$|[/?#.,;)\]])/.exec(afterColon);
            const isValidPort =
              portMatch !== null && Number(portMatch[1]) >= 1 && Number(portMatch[1]) <= 65535;
            const isHostKey =
              /^(?:\d{1,3}\.){3}\d{1,3}$/.test(key) ||
              /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/i.test(
                key,
              ) ||
              /^localhost$/i.test(key);
            const isPortCandidate = isValidPort && isHostKey;
            const isMultiWordLower = /^\p{Ll}/u.test(key) && /\s/.test(key);
            return {
              matched: true,
              isMultiWordLower,
              isPortCandidate,
              endsUnfinished: checkEndsUnfinished(afterColon),
            };
          };
          const curLineStart = normalized.lastIndexOf('\n', Math.max(0, start - 1)) + 1;
          const curLine = normalized.slice(curLineStart).split(/\r?\n/, 1)[0] ?? '';
          const curLabel = parseLabelLine(curLine);
          if (curLabel.matched) {
            if (!curLabel.isMultiWordLower && !curLabel.isPortCandidate) {
              isStructuredLabelLine = true;
            } else {
              const prevTok = tokens[tokens.length - 1]!;
              const prevLineStart =
                normalized.lastIndexOf('\n', Math.max(0, prevTok.start - 1)) + 1;
              const prevLine = normalized.slice(prevLineStart).split(/\r?\n/, 1)[0] ?? '';
              const prevLabel = parseLabelLine(prevLine);
              isStructuredLabelLine =
                prevLabel.matched &&
                !prevLabel.endsUnfinished &&
                (!prevLabel.isPortCandidate || curLabel.isPortCandidate);
            }
          }
        }
        const isLineBreakBoundary =
          /\r?\n/.test(between) &&
          (/\r?\n[ \t]*[-*\u2022]\s+/.test(between) || isPeriodBoundary || isStructuredLabelLine);
        const effectiveHardBoundary = isHardBoundary && !inSameJsonContainer;
        const effectiveLineBreakBoundary = isLineBreakBoundary && !isJsonStructuralNewline;
        if (effectiveHardBoundary || effectiveLineBreakBoundary || isPeriodBoundary) {
          sentenceIdx += 1;
        }
      }
      const prevTok = tokens.length > 0 ? tokens[tokens.length - 1]! : null;
      const prevTokSameSentence = prevTok !== null && prevTok.sentenceIdx === sentenceIdx;
      const prevTokIsNumeric = prevTokSameSentence && /\p{Nd}$/u.test(prevTok.value);
      const prevTokIsUnitSep =
        prevTokSameSentence &&
        (UNIT_PRODUCT_SEP_RE.test(rawBetween) || SPACED_SLASH_BETWEEN_RE.test(rawBetween));
      const prevInNumericUnitChain =
        prevTokIsNumeric || (prevTokIsUnitSep && Boolean(prevTok?.inNumericUnitChain));
      const prevTokParsed = prevTokSameSentence ? parseScalarRangeToken(prevTok.value) : null;
      const prevTokIsCurrency = Boolean(prevTokParsed?.dim.startsWith('currency:'));
      const isClockContext = Boolean(
        prevTokSameSentence &&
          (/^(?:0?[1-9]|1[0-2])$/.test(prevTok.rawValue) ||
            (prevTok.prevNumSep === 'colon' && /^[0-5]\d$/.test(prevTok.rawValue))),
      );
      const afterRawTail = normalized.slice(end);
      const inUnitParensOrBrackets =
        (/\([\t\p{Zs}]*$/u.test(rawBetween) && /^[\t\p{Zs}]*\)/u.test(afterRawTail)) ||
        (/\[[\t\p{Zs}]*$/u.test(rawBetween) && /^[\t\p{Zs}]*\]/u.test(afterRawTail));
      const followedBySlashUnit = /^[\t\p{Zs}]*\//u.test(afterRawTail);
      const unambigOppCaseSi =
        rawValue.length >= 3 &&
        SI_OPPOSITE_CASE_PREFIX_NAMES.has(rawValue[0]!) &&
        SI_KNOWN_BASE_LOWER_MAP.has(rawValue.slice(1).toLowerCase());
      const inUnitLabelContext = inUnitParensOrBrackets || followedBySlashUnit || unambigOppCaseSi;
      const unitCaseKey = canonicalUnitCaseKey(
        rawValue,
        prevInNumericUnitChain,
        !prevTokIsCurrency,
        isClockContext,
        inUnitLabelContext,
      );
      const isUnitFactor =
        unitCaseKey !== null ||
        UNIT_EXP_BASE_RE.test(rawValue) ||
        RANGE_UNIT_DIM_MAP.has(value) ||
        UNIT_WITH_EXP_TOKEN_RE.test(rawValue);
      const inNumericUnitChain =
        !prevTokIsCurrency &&
        isUnitFactor &&
        (prevTokIsNumeric || (prevTokIsUnitSep && Boolean(prevTok?.inNumericUnitChain)));
      let prevNumSep = '';
      const isIpv4Dash =
        prevTokSameSentence &&
        IPV4_EXACT_RE.test(prevTok.value) &&
        IPV4_EXACT_RE.test(value) &&
        /^[\t\p{Zs}]*[-\u2010\u2011\u2012\u2013\u2014][\t\p{Zs}]*$/u.test(rawBetween);
      if (isIpv4Dash) {
        prevNumSep = 'range';
      } else if (prevTokSameSentence && parseScalarRangeToken(value) !== null) {
        const prevIsDirectNum = prevTokParsed !== null;
        const prevPrevTok = tokens.length > 1 ? tokens[tokens.length - 2]! : null;
        const prevIsNumUnit =
          !prevIsDirectNum &&
          prevPrevTok !== null &&
          prevPrevTok.sentenceIdx === sentenceIdx &&
          parseScalarRangeToken(prevPrevTok.value) !== null &&
          (RANGE_UNIT_DIM_MAP.has(prevTok.value) ||
            ISO_CURRENCY_EXACT_RE.test(prevTok.value) ||
            CURRENCY_RANGE_SCALE_TOKEN_RE.test(prevTok.value));
        if (prevIsDirectNum || prevIsNumUnit) {
          const opMatch =
            /^[\t\p{Zs}]*([-\u2010\u2011\u2012\u2013\u2014+*\u00d7\u00b7\u22c5/\u00f7\u2044])[\t\p{Zs}]*$/u.exec(
              rawBetween,
            );
          if (opMatch) {
            const op = opMatch[1]!;
            if (/[-\u2010\u2011\u2012\u2013\u2014]/.test(op)) prevNumSep = 'range';
            else if (op === '+') prevNumSep = 'plus';
            else if (/[*\u00d7\u00b7\u22c5]/.test(op)) prevNumSep = 'mul';
            else prevNumSep = 'div';
          } else if (
            prevIsDirectNum &&
            (rawBetween === ':' || /^[\t\p{Zs}]+:[\t\p{Zs}]+$/u.test(rawBetween))
          ) {
            prevNumSep = 'colon';
          } else if (
            (prevIsDirectNum || prevIsNumUnit) &&
            /^[\t\p{Zs}]*\.\.[\t\p{Zs}]*$/u.test(rawBetween)
          ) {
            prevNumSep = 'dotrange';
          }
        }
      }
      tokens.push({
        value,
        rawValue,
        start,
        end,
        sentenceIdx,
        skippableCountryCodeParen: false,
        hasLeadingLineBullet,
        unitCaseKey,
        bareBNeutralized: false,
        inNumericUnitChain,
        prevNumSep,
      });
      prevEnd = end;
    }

    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i]!;
      if (
        tok.unitCaseKey === '-byte' ||
        tok.unitCaseKey === '-bit' ||
        tok.unitCaseKey === 'bare-mega' ||
        tok.unitCaseKey === 'bare-milli'
      ) {
        const nextTok = i + 1 < tokens.length ? tokens[i + 1]! : null;
        if (
          nextTok &&
          nextTok.sentenceIdx === tok.sentenceIdx &&
          (ISO_CURRENCY_EXACT_RE.test(nextTok.value) ||
            BILLION_SCALE_COUNT_NOUN_RE.test(nextTok.value))
        ) {
          tok.unitCaseKey = null;
          tok.bareBNeutralized = true;
        }
      }
      const beforeEnd = i > 0 ? tokens[i - 1]!.end : 0;
      const afterStart = i + 1 < tokens.length ? tokens[i + 1]!.start : normalized.length;
      const before = normalized.slice(beforeEnd, tok.start);
      const after = normalized.slice(tok.end, afterStart);
      if (!/\(\s*$/.test(before) || !/^\s*\)/.test(after)) continue;
      const parenIso = resolveCountryIso2(tok.value, {
        allowTwoLetterCode: true,
        allowThreeLetterCode: true,
      });
      if (!parenIso) continue;
      for (let w = 1; w <= 4 && i - w >= 0; w++) {
        if (tokens[i - w]!.sentenceIdx !== tok.sentenceIdx) break;
        const phrase = tokens
          .slice(i - w, i)
          .map((t) => t.value)
          .join(' ');
        const cand = resolveCountryIso2Candidates(phrase, { includeDemonyms: false });
        if (cand && cand.has(parenIso)) {
          tok.skippableCountryCodeParen = true;
          tok.unitCaseKey = null;
          break;
        }
      }
    }

    return { normalized, rawText: text, tokens };
  }

  private parseRangeUnitOrCurrency(
    rawVal: string,
  ): { dim: string; unitFactor?: number; unitKey?: string } | null {
    const v = rawVal.toLowerCase();
    if (ISO_CURRENCY_EXACT_RE.test(v)) return { dim: canonicalCurrencyDim(v) };
    const mapped = RANGE_UNIT_DIM_MAP.get(v);
    if (!mapped) return null;
    return {
      dim: mapped,
      unitFactor: resolveRangeUnitFactor(rawVal, mapped),
      unitKey: resolveRangeUnitKey(rawVal, mapped),
    };
  }

  private parseRangeSides(
    snippetTokens: ReadonlyArray<{
      value: string;
      rawValue: string;
      start: number;
      end: number;
      sentenceIdx: number;
      prevNumSep: string;
    }>,
    snippetNormalized: string,
    lhsEndIdx: number,
    rhsStartIdx: number,
  ): {
    lhs: {
      dim: string;
      hasScale: boolean;
      numVal?: number;
      unitFactor?: number;
      unitKey?: string;
    } | null;
    rhs: {
      dim: string;
      hasScale: boolean;
      numVal?: number;
      unitFactor?: number;
      unitKey?: string;
    } | null;
    lhsStartIdx: number;
    rhsEndIdx: number;
    postRhs:
      | { value: string; rawValue: string; start: number; end: number; sentenceIdx: number }
      | undefined;
    rhsFollowedByRatePrep: boolean;
    rhsFollowedByCountNoun: boolean;
    rhsFollowedByOtherUnit: boolean;
    rhsTokValue: string;
  } {
    const last = snippetTokens[lhsEndIdx]!;
    const prev = snippetTokens[lhsEndIdx - 1];
    const prev2 = snippetTokens[lhsEndIdx - 2];
    const prev3 = snippetTokens[lhsEndIdx - 3];
    const rhsTok = snippetTokens[rhsStartIdx]!;
    const sameSentence = (idx: number) => {
      const tok = snippetTokens[idx];
      return tok && tok.sentenceIdx === last.sentenceIdx ? tok : undefined;
    };
    let lhs: {
      dim: string;
      hasScale: boolean;
      numVal?: number;
      unitFactor?: number;
      unitKey?: string;
    } | null = null;
    let lhsStartIdx = lhsEndIdx;
    const lastNum = /^\d{4}$/.test(last.value) ? Number(last.value) : null;
    const lastSlashIdx = last.value.indexOf('/');
    const lastIsCompoundSlashRate =
      lastSlashIdx > 0 && SLASH_RATE_DENOM_RE.test(last.value.slice(lastSlashIdx + 1));
    if (
      lastNum !== null &&
      lastNum >= 1900 &&
      lastNum <= 2100 &&
      prev &&
      prev.sentenceIdx === last.sentenceIdx &&
      /^(?:in|since|during|before|after|until|circa|year)$/i.test(prev.value)
    ) {
      lhs = { dim: 'year', hasScale: false, numVal: lastNum };
    } else {
      const single = parseScalarRangeToken(last.rawValue);
      if (single) {
        lhs = single;
      } else if (prev && prev.sentenceIdx === last.sentenceIdx) {
        const prevParsed = parseScalarRangeToken(prev.rawValue);
        const isSlashSec =
          SLASH_RATE_DENOM_RE.test(last.value) &&
          SPACED_SLASH_BETWEEN_RE.test(snippetNormalized.slice(prev.end, last.start));
        const isPerTimeUnit = PER_RATE_TIME_UNIT_RE.test(last.value) && prev.value === 'per';
        if (lastIsCompoundSlashRate && prevParsed) {
          lhs = {
            dim: 'rate',
            hasScale: prevParsed.hasScale,
            numVal: prevParsed.numVal,
            unitFactor: prevParsed.unitFactor,
            unitKey: prevParsed.unitKey,
          };
          lhsStartIdx = lhsEndIdx - 1;
        } else if (isSlashSec && prevParsed?.dim === 'data') {
          lhs = {
            dim: 'rate',
            hasScale: prevParsed.hasScale,
            numVal: prevParsed.numVal,
            unitFactor: prevParsed.unitFactor,
            unitKey: prevParsed.unitKey,
          };
          lhsStartIdx = lhsEndIdx - 1;
        } else if (
          isSlashSec &&
          prev2 &&
          prev2.sentenceIdx === last.sentenceIdx &&
          parseScalarRangeToken(prev2.rawValue)?.dim === 'bare' &&
          (this.parseRangeUnitOrCurrency(prev.rawValue)?.dim === 'data' ||
            /^\p{L}[\p{L}\p{N}_-]*$/u.test(prev.rawValue))
        ) {
          const prev2Parsed = parseScalarRangeToken(prev2.rawValue)!;
          const prevUnitInfo = this.parseRangeUnitOrCurrency(prev.rawValue);
          lhs = {
            dim: 'rate',
            hasScale: prev2Parsed.hasScale,
            numVal: prev2Parsed.numVal,
            unitFactor: prevUnitInfo?.unitFactor,
            unitKey: prevUnitInfo?.unitKey,
          };
          lhsStartIdx = lhsEndIdx - 2;
        } else if (isPerTimeUnit && prev2 && prev2.sentenceIdx === last.sentenceIdx) {
          const prev2Parsed = parseScalarRangeToken(prev2.rawValue);
          if (prev2Parsed) {
            lhs = {
              dim: 'rate',
              hasScale: prev2Parsed.hasScale,
              numVal: prev2Parsed.numVal,
              unitFactor: prev2Parsed.unitFactor,
              unitKey: prev2Parsed.unitKey,
            };
            lhsStartIdx = lhsEndIdx - 2;
          } else if (
            prev3 &&
            prev3.sentenceIdx === last.sentenceIdx &&
            /^\p{L}[\p{L}\p{N}_-]*$/u.test(prev2.rawValue)
          ) {
            const prev3Parsed = parseScalarRangeToken(prev3.rawValue);
            if (prev3Parsed) {
              lhs = {
                dim: 'rate',
                hasScale: prev3Parsed.hasScale,
                numVal: prev3Parsed.numVal,
                unitFactor: prev3Parsed.unitFactor,
                unitKey: prev3Parsed.unitKey,
              };
              lhsStartIdx = lhsEndIdx - 3;
            }
          }
        } else if (
          prevParsed &&
          !prevParsed.hasScale &&
          isRangeScaleTokenForDim(last.value, prevParsed.dim)
        ) {
          lhs = {
            dim: prevParsed.dim,
            hasScale: true,
            numVal: applyRangeScale(prevParsed.numVal, last.value),
            unitFactor: prevParsed.unitFactor,
            unitKey: prevParsed.unitKey,
          };
          lhsStartIdx = lhsEndIdx - 1;
        } else if (prevParsed?.dim === 'bare') {
          const unitInfo = this.parseRangeUnitOrCurrency(last.rawValue);
          if (unitInfo) {
            lhs = {
              dim: unitInfo.dim,
              hasScale: prevParsed.hasScale,
              numVal: prevParsed.numVal,
              unitFactor: unitInfo.unitFactor,
              unitKey: unitInfo.unitKey,
            };
            lhsStartIdx = lhsEndIdx - 1;
          }
        } else if (prev2 && prev2.sentenceIdx === last.sentenceIdx) {
          const prev2Parsed = parseScalarRangeToken(prev2.rawValue);
          const unitInfo = this.parseRangeUnitOrCurrency(last.rawValue);
          if (
            prev2Parsed?.dim === 'bare' &&
            !prev2Parsed.hasScale &&
            unitInfo &&
            isRangeScaleTokenForDim(prev.value, unitInfo.dim)
          ) {
            lhs = {
              dim: unitInfo.dim,
              hasScale: true,
              numVal: applyRangeScale(prev2Parsed.numVal, prev.value),
              unitFactor: unitInfo.unitFactor,
              unitKey: unitInfo.unitKey,
            };
            lhsStartIdx = lhsEndIdx - 2;
          }
        }
      }
    }
    const rhsBase = parseScalarRangeToken(rhsTok.rawValue);
    const rhs: {
      dim: string;
      hasScale: boolean;
      numVal?: number;
      unitFactor?: number;
      unitKey?: string;
    } | null = rhsBase ? { ...rhsBase } : null;
    let rhsEndIdx = rhsStartIdx;
    if (rhs) {
      const nextAfterRhs = sameSentence(rhsEndIdx + 1);
      const nextAfterScale = sameSentence(rhsEndIdx + 2);
      const scaleMatchesCurrencyAfter = Boolean(
        rhs.dim === 'bare' &&
          nextAfterRhs &&
          CURRENCY_RANGE_SCALE_TOKEN_RE.test(nextAfterRhs.value) &&
          nextAfterScale &&
          ISO_CURRENCY_EXACT_RE.test(nextAfterScale.value),
      );
      if (
        !rhs.hasScale &&
        nextAfterRhs &&
        (isRangeScaleTokenForDim(nextAfterRhs.value, rhs.dim) || scaleMatchesCurrencyAfter)
      ) {
        rhs.hasScale = true;
        rhs.numVal = applyRangeScale(rhs.numVal, nextAfterRhs.value);
        rhsEndIdx += 1;
      }
      if (rhs.dim === 'bare') {
        const unitTok = sameSentence(rhsEndIdx + 1);
        const unitInfo = unitTok ? this.parseRangeUnitOrCurrency(unitTok.rawValue) : null;
        if (unitInfo) {
          rhs.dim = unitInfo.dim;
          rhs.unitFactor = unitInfo.unitFactor;
          rhs.unitKey = unitInfo.unitKey;
          rhsEndIdx += 1;
        } else if (unitTok) {
          const uSlash = unitTok.value.indexOf('/');
          const uNext = sameSentence(rhsEndIdx + 2);
          const uNext2 = sameSentence(rhsEndIdx + 3);
          if (uSlash > 0 && SLASH_RATE_DENOM_RE.test(unitTok.value.slice(uSlash + 1))) {
            rhs.dim = 'rate';
            rhsEndIdx += 1;
          } else if (
            /^\p{L}[\p{L}\p{N}_-]*$/u.test(unitTok.rawValue) &&
            uNext &&
            SLASH_RATE_DENOM_RE.test(uNext.value) &&
            SPACED_SLASH_BETWEEN_RE.test(snippetNormalized.slice(unitTok.end, uNext.start))
          ) {
            rhs.dim = 'rate';
            rhsEndIdx += 2;
          } else if (
            /^\p{L}[\p{L}\p{N}_-]*$/u.test(unitTok.rawValue) &&
            uNext?.value === 'per' &&
            uNext2 &&
            PER_RATE_TIME_UNIT_RE.test(uNext2.value)
          ) {
            rhs.dim = 'rate';
            rhsEndIdx += 2;
          } else if (unitTok.value === 'per' && uNext && PER_RATE_TIME_UNIT_RE.test(uNext.value)) {
            rhs.dim = 'rate';
            rhsEndIdx += 2;
          }
        }
      }
      if (rhs.dim === 'data') {
        const slashTok = sameSentence(rhsEndIdx + 1);
        if (
          slashTok &&
          SLASH_RATE_DENOM_RE.test(slashTok.value) &&
          SPACED_SLASH_BETWEEN_RE.test(
            snippetNormalized.slice(snippetTokens[rhsEndIdx]!.end, slashTok.start),
          )
        ) {
          rhs.dim = 'rate';
          rhsEndIdx += 1;
        }
      }
    }
    const postRhs = sameSentence(rhsEndIdx + 1);
    return {
      lhs,
      rhs,
      lhsStartIdx,
      rhsEndIdx,
      postRhs,
      rhsFollowedByRatePrep: Boolean(postRhs && RANGE_RATE_PREPOSITION_RE.test(postRhs.value)),
      rhsFollowedByCountNoun: Boolean(postRhs && RANGE_NON_UNIT_COUNT_NOUN_RE.test(postRhs.value)),
      rhsFollowedByOtherUnit: Boolean(
        postRhs && this.parseRangeUnitOrCurrency(postRhs.rawValue) !== null,
      ),
      rhsTokValue: rhsTok.value,
    };
  }

  private isDashNumericRangeAt(
    snippetTokens: ReadonlyArray<{
      value: string;
      rawValue: string;
      start: number;
      end: number;
      sentenceIdx: number;
      prevNumSep: string;
    }>,
    idx: number,
    snippetNormalized: string,
  ): boolean {
    const last = snippetTokens[idx];
    const prev = snippetTokens[idx - 1];
    const after = snippetTokens[idx + 1];
    if (!last || !after || after.sentenceIdx !== last.sentenceIdx) return false;
    const between = snippetNormalized.slice(last.end, after.start);
    if (!DASH_RANGE_BETWEEN_RE.test(between)) return false;
    if (IPV4_EXACT_RE.test(last.value) && IPV4_EXACT_RE.test(after.value)) {
      return true;
    }
    if (!APPROX_OPERAND_RE.test(after.value)) return false;
    const {
      lhs,
      rhs,
      postRhs,
      rhsFollowedByRatePrep,
      rhsFollowedByCountNoun,
      rhsFollowedByOtherUnit,
      rhsTokValue,
    } = this.parseRangeSides(snippetTokens, snippetNormalized, idx, idx + 1);
    if (!lhs || !rhs) return false;
    const isTightAsciiHyphen = between === '-';
    const isSpacedDash = /\s/.test(between);
    const isVersionOrYearMonth =
      isTightAsciiHyphen &&
      lhs.dim === 'bare' &&
      rhs.dim === 'bare' &&
      !rhsFollowedByOtherUnit &&
      Boolean(
        (prev && prev.sentenceIdx === last.sentenceIdx && VERSION_PREFIX_RE.test(prev.value)) ||
          (/\.\d/.test(last.value) &&
            /^\d+$/.test(rhsTokValue) &&
            lhs.numVal !== undefined &&
            rhs.numVal !== undefined &&
            rhs.numVal < lhs.numVal) ||
          (/^\d{4}$/.test(last.value) && /^(?:0[1-9]|1[0-2])$/.test(rhsTokValue)),
      );
    if (isVersionOrYearMonth) return false;
    if (!isSpacedDash) {
      return (
        lhs.dim === rhs.dim ||
        (lhs.dim === 'bare' && (rhs.dim !== 'bare' || !rhsFollowedByOtherUnit)) ||
        (rhs.dim === 'bare' && !rhsFollowedByCountNoun && !rhsFollowedByOtherUnit)
      );
    }
    let isDescending = false;
    if (lhs.numVal !== undefined && rhs.numVal !== undefined) {
      if (lhs.dim === rhs.dim) {
        if (lhs.dim === 'bare' || lhs.dim === 'percent' || lhs.dim.startsWith('currency:')) {
          isDescending = lhs.numVal > rhs.numVal;
        } else if (lhs.unitFactor !== undefined && rhs.unitFactor !== undefined) {
          isDescending = lhs.numVal * lhs.unitFactor > rhs.numVal * rhs.unitFactor;
        } else if (lhs.unitKey !== undefined && lhs.unitKey === rhs.unitKey) {
          isDescending = lhs.numVal > rhs.numVal;
        } else {
          isDescending = false;
        }
      } else if (lhs.dim === 'bare' && rhs.dim !== 'bare') {
        isDescending = lhs.numVal > rhs.numVal;
      } else if (lhs.dim !== 'bare' && rhs.dim === 'bare') {
        isDescending = lhs.numVal > rhs.numVal;
      }
    }
    if (isDescending) return false;
    if (lhs.dim === rhs.dim && lhs.dim !== 'bare') {
      return true;
    }
    if (lhs.dim === 'bare' && rhs.dim === 'bare') {
      const lhsIsMonthDay = Boolean(
        prev &&
          prev.sentenceIdx === last.sentenceIdx &&
          MONTH_NAME_RE.test(prev.value) &&
          lhs.numVal !== undefined &&
          Number.isInteger(lhs.numVal) &&
          lhs.numVal >= 1 &&
          lhs.numVal <= 31 &&
          !lhs.hasScale,
      );
      return (
        !lhsIsMonthDay &&
        !rhsFollowedByRatePrep &&
        !rhsFollowedByOtherUnit &&
        (lhs.hasScale || rhs.hasScale || !postRhs || rhsFollowedByCountNoun)
      );
    }
    if (lhs.dim === 'bare' && rhs.dim !== 'bare') {
      return (
        !(rhs.dim.startsWith('currency:') && rhsFollowedByRatePrep) &&
        !(lhs.hasScale && !rhs.hasScale)
      );
    }
    if (lhs.dim !== 'bare' && rhs.dim === 'bare') {
      return !postRhs;
    }
    return false;
  }

  private classifyTildeAt(
    snippetTokens: ReadonlyArray<{
      value: string;
      rawValue: string;
      start: number;
      end: number;
      sentenceIdx: number;
      prevNumSep: string;
    }>,
    idx: number,
    snippetNormalized: string,
  ): { hasCandidate: boolean; isRange: boolean } {
    const last = snippetTokens[idx]!;
    const after = snippetTokens[idx + 1];
    const afterAfter = snippetTokens[idx + 2];
    const hasCandidate = Boolean(
      after?.value === '~' &&
        after.sentenceIdx === last.sentenceIdx &&
        afterAfter &&
        afterAfter.sentenceIdx === last.sentenceIdx &&
        APPROX_OPERAND_RE.test(afterAfter.value),
    );
    if (!hasCandidate || !after || !afterAfter) {
      return { hasCandidate: false, isRange: false };
    }
    const isPrefixApproxSpacing = after.start > last.end && afterAfter.start === after.end;
    const {
      lhs,
      rhs,
      postRhs,
      rhsFollowedByRatePrep,
      rhsFollowedByCountNoun,
      rhsFollowedByOtherUnit,
      rhsTokValue,
    } = this.parseRangeSides(snippetTokens, snippetNormalized, idx, idx + 2);
    const rhsIsRelativeTimeAdverbial = Boolean(
      rhs?.dim === 'time' && postRhs && RANGE_RELATIVE_TIME_ADVERB_RE.test(postRhs.value),
    );
    let isRange = false;
    if (lhs && rhs) {
      if (
        rhsIsRelativeTimeAdverbial &&
        (isPrefixApproxSpacing || (lhs.dim !== 'bare' && lhs.dim !== 'time'))
      ) {
        isRange = false;
      } else if (lhs.dim === 'year') {
        const rhsYearNum = /^\d{4}$/.test(rhsTokValue) ? Number(rhsTokValue) : null;
        const isFourDigitYear = rhsYearNum !== null && rhsYearNum >= 1900 && rhsYearNum <= 2100;
        isRange =
          rhs.dim === 'bare' &&
          !rhs.hasScale &&
          !rhsFollowedByOtherUnit &&
          ((isFourDigitYear && (!rhsFollowedByCountNoun || !isPrefixApproxSpacing)) ||
            (/^\d{2}$/.test(rhsTokValue) && !rhsFollowedByCountNoun));
      } else if (lhs.dim === 'eth') {
        isRange = rhs.dim === 'eth';
      } else if (lhs.dim === 'time') {
        if (rhs.dim === 'time') {
          const lhsSec =
            lhs.numVal !== undefined && lhs.unitFactor !== undefined
              ? lhs.numVal * lhs.unitFactor
              : undefined;
          const rhsSec =
            rhs.numVal !== undefined && rhs.unitFactor !== undefined
              ? rhs.numVal * rhs.unitFactor
              : undefined;
          isRange = !(
            isPrefixApproxSpacing &&
            (rhsFollowedByRatePrep ||
              (lhsSec !== undefined &&
                rhsSec !== undefined &&
                lhsSec > 0 &&
                rhsSec > 0 &&
                lhsSec > rhsSec))
          );
        } else {
          isRange = rhs.dim === 'bare' && !rhsFollowedByCountNoun && !rhsFollowedByOtherUnit;
        }
      } else if (lhs.dim.startsWith('currency:') || lhs.dim !== 'bare') {
        isRange =
          rhs.dim === lhs.dim ||
          (rhs.dim === 'bare' && !rhsFollowedByCountNoun && !rhsFollowedByOtherUnit);
      } else {
        // lhs.dim === 'bare'
        if (
          isPrefixApproxSpacing &&
          (rhsFollowedByRatePrep || (lhs.hasScale && rhs.dim !== 'bare' && !rhs.hasScale))
        ) {
          isRange = false;
        } else {
          isRange = lhs.hasScale ? !rhsFollowedByOtherUnit : true;
        }
      }
    }
    return { hasCandidate, isRange };
  }

  private isWordToNumericRangeAt(
    snippetTokens: ReadonlyArray<{
      value: string;
      rawValue: string;
      start: number;
      end: number;
      sentenceIdx: number;
      prevNumSep: string;
    }>,
    idx: number,
    snippetNormalized: string,
  ): boolean {
    const last = snippetTokens[idx];
    const toTok = snippetTokens[idx + 1];
    const rhsTok = snippetTokens[idx + 2];
    if (
      !last ||
      !toTok ||
      !rhsTok ||
      toTok.sentenceIdx !== last.sentenceIdx ||
      rhsTok.sentenceIdx !== last.sentenceIdx
    ) {
      return false;
    }
    if (toTok.value !== 'to') return false;
    if (!APPROX_OPERAND_RE.test(rhsTok.value)) return false;
    const {
      lhs,
      rhs,
      lhsStartIdx,
      postRhs,
      rhsFollowedByRatePrep,
      rhsFollowedByCountNoun,
      rhsFollowedByOtherUnit,
      rhsTokValue,
    } = this.parseRangeSides(snippetTokens, snippetNormalized, idx, idx + 2);
    if (!lhs || !rhs) return false;
    // Exclude "change amount to target level" phrasing (e.g. `rose by 5 Gbps to 20 Gbps`, `fell 12% to 4,500`),
    // while keeping bare-to-multiplier ranges (e.g. `Latency rose 3 to 5x.`).
    const isBareToMultiplierRange = lhs.dim === 'bare' && rhs.dim === 'multiplier';
    const beforeLhs = lhsStartIdx > 0 ? snippetTokens[lhsStartIdx - 1] : undefined;
    if (
      !isBareToMultiplierRange &&
      beforeLhs &&
      beforeLhs.sentenceIdx === last.sentenceIdx &&
      (beforeLhs.value === 'by' || CHANGE_AMOUNT_VERB_RE.test(beforeLhs.value))
    ) {
      return false;
    }
    if (lhs.dim === 'year') {
      const rhsYearNum = /^\d{4}$/.test(rhsTokValue) ? Number(rhsTokValue) : null;
      const isFourDigitYear = rhsYearNum !== null && rhsYearNum >= 1900 && rhsYearNum <= 2100;
      return (
        rhs.dim === 'bare' &&
        !rhs.hasScale &&
        !rhsFollowedByOtherUnit &&
        ((isFourDigitYear && !rhsFollowedByCountNoun) ||
          (/^\d{2}$/.test(rhsTokValue) && !rhsFollowedByCountNoun))
      );
    }
    if (lhs.dim !== rhs.dim && lhs.dim !== 'bare' && rhs.dim !== 'bare') {
      return false;
    }
    let hasPrecedingFrom = false;
    for (let k = 1; k <= 3 && lhsStartIdx - k >= 0; k++) {
      const tok = snippetTokens[lhsStartIdx - k]!;
      if (tok.sentenceIdx !== last.sentenceIdx) break;
      if (tok.value === 'from') {
        hasPrecedingFrom = true;
        break;
      }
    }
    if (!hasPrecedingFrom && lhs.numVal !== undefined && rhs.numVal !== undefined) {
      let isDescending = false;
      if (lhs.dim === rhs.dim) {
        if (lhs.dim === 'bare' || lhs.dim === 'percent' || lhs.dim.startsWith('currency:')) {
          isDescending = lhs.numVal > rhs.numVal;
        } else if (lhs.unitFactor !== undefined && rhs.unitFactor !== undefined) {
          isDescending = lhs.numVal * lhs.unitFactor > rhs.numVal * rhs.unitFactor;
        } else if (lhs.unitKey !== undefined && lhs.unitKey === rhs.unitKey) {
          isDescending = lhs.numVal > rhs.numVal;
        }
      } else {
        isDescending = lhs.numVal > rhs.numVal;
      }
      if (isDescending) return false;
    }
    if (lhs.dim === rhs.dim && lhs.dim !== 'bare') {
      return true;
    }
    if (lhs.dim === 'bare' && rhs.dim === 'bare') {
      const prev = idx > 0 ? snippetTokens[idx - 1] : undefined;
      const lhsIsMonthDay = Boolean(
        prev &&
          prev.sentenceIdx === last.sentenceIdx &&
          MONTH_NAME_RE.test(prev.value) &&
          lhs.numVal !== undefined &&
          Number.isInteger(lhs.numVal) &&
          lhs.numVal >= 1 &&
          lhs.numVal <= 31 &&
          !lhs.hasScale,
      );
      return (
        !lhsIsMonthDay &&
        !rhsFollowedByRatePrep &&
        !rhsFollowedByOtherUnit &&
        (hasPrecedingFrom || lhs.hasScale || rhs.hasScale || !postRhs || rhsFollowedByCountNoun)
      );
    }
    if (lhs.dim === 'bare' && rhs.dim !== 'bare') {
      return (
        !(rhs.dim.startsWith('currency:') && rhsFollowedByRatePrep) &&
        !(lhs.hasScale && !rhs.hasScale)
      );
    }
    if (lhs.dim !== 'bare' && rhs.dim === 'bare') {
      return !postRhs;
    }
    return false;
  }

  private isBetweenAndNumericRangeAt(
    snippetTokens: ReadonlyArray<{
      value: string;
      rawValue: string;
      start: number;
      end: number;
      sentenceIdx: number;
      prevNumSep: string;
    }>,
    idx: number,
    snippetNormalized: string,
  ): boolean {
    const last = snippetTokens[idx];
    const andTok = snippetTokens[idx + 1];
    const rhsTok = snippetTokens[idx + 2];
    if (
      !last ||
      !andTok ||
      !rhsTok ||
      andTok.sentenceIdx !== last.sentenceIdx ||
      rhsTok.sentenceIdx !== last.sentenceIdx ||
      andTok.value !== 'and' ||
      !APPROX_OPERAND_RE.test(rhsTok.value)
    ) {
      return false;
    }
    const { lhs, rhs, lhsStartIdx } = this.parseRangeSides(
      snippetTokens,
      snippetNormalized,
      idx,
      idx + 2,
    );
    if (!lhs || !rhs) return false;
    const beforeLhs = lhsStartIdx > 0 ? snippetTokens[lhsStartIdx - 1] : undefined;
    return Boolean(
      beforeLhs && beforeLhs.sentenceIdx === last.sentenceIdx && beforeLhs.value === 'between',
    );
  }

  private hasLeadingNumericTruncation(
    snippetTokens: ReadonlyArray<{
      value: string;
      rawValue: string;
      start: number;
      end: number;
      sentenceIdx: number;
      prevNumSep: string;
    }>,
    startIdx: number,
    snippetNormalized: string,
  ): boolean {
    if (startIdx <= 0) return false;
    const first = snippetTokens[startIdx]!;
    const prev = snippetTokens[startIdx - 1]!;
    if (prev.sentenceIdx === first.sentenceIdx) {
      // Reject dropping the lower bound of a tilde range (e.g. `5~10 ms` -> `10 ms`,
      // `5 Gb/s ~ 20 Gb/s` -> `20 Gb/s`, `5% ~ 10% sustained` -> `10% sustained`).
      if (
        prev.value === '~' &&
        startIdx >= 2 &&
        snippetTokens[startIdx - 2]!.sentenceIdx === first.sentenceIdx &&
        this.classifyTildeAt(snippetTokens, startIdx - 2, snippetNormalized).isRange
      ) {
        return true;
      }
      // Reject dropping the lower/left bound of a word "to" numeric range (e.g. `10% to 20%` -> `20%`,
      // `5 to 10 ms` -> `10 ms`, `dropped from 20% to 10%` -> `10%`).
      if (
        prev.value === 'to' &&
        startIdx >= 2 &&
        snippetTokens[startIdx - 2]!.sentenceIdx === first.sentenceIdx &&
        this.isWordToNumericRangeAt(snippetTokens, startIdx - 2, snippetNormalized)
      ) {
        return true;
      }
      if (
        prev.value === 'and' &&
        startIdx >= 2 &&
        snippetTokens[startIdx - 2]!.sentenceIdx === first.sentenceIdx &&
        this.isBetweenAndNumericRangeAt(snippetTokens, startIdx - 2, snippetNormalized)
      ) {
        return true;
      }
      if (
        prev.value === 'in' &&
        startIdx >= 2 &&
        snippetTokens[startIdx - 2]!.sentenceIdx === first.sentenceIdx &&
        this.isNumericRatioAt(snippetTokens, startIdx - 2)
      ) {
        return true;
      }
      if (
        prev.value === 'of' &&
        startIdx >= 3 &&
        snippetTokens[startIdx - 2]!.value === 'out' &&
        snippetTokens[startIdx - 3]!.sentenceIdx === first.sentenceIdx &&
        this.isNumericRatioAt(snippetTokens, startIdx - 3)
      ) {
        return true;
      }
      if (/^[\u221a-\u221c]$/.test(prev.value) && /\p{Nd}/u.test(first.value)) {
        return true;
      }
      // Reject starting right at a fractional/patch dot split off a preceding numeric token (`3.0.7` -> `.7`).
      if (
        first.rawValue.startsWith('.') &&
        snippetNormalized.slice(prev.end, first.start) === '' &&
        /\p{Nd}$/u.test(prev.rawValue)
      ) {
        return true;
      }
      // Reject dropping a leading comparison/inequality/negation operator on the left of a
      // numeric operand (or negated equality/inequality before any value): e.g.
      // `Loss < 10%` -> `10%`, `Latency ≤ 10 ms` -> `10 ms`, `Peak <5 ms` -> `5 ms`.
      if (isComparisonOperatorToken(prev.value)) {
        const isNegatedOp =
          prev.value === '!=' ||
          prev.value === '<>' ||
          prev.value === '\u2260' ||
          prev.value === '\u2262' ||
          prev.value.endsWith('\u0338');
        if (isNegatedOp) {
          return true;
        }
        if (
          prev.value !== '~' &&
          prev.value !== '=' &&
          prev.value !== ':=' &&
          prev.value !== '=:'
        ) {
          const firstStartsNumeric =
            parseScalarRangeToken(first.rawValue) !== null ||
            APPROX_OPERAND_RE.test(first.value) ||
            ((ISO_CURRENCY_EXACT_RE.test(first.value) || /^\p{Sc}$/u.test(first.value)) &&
              startIdx + 1 < snippetTokens.length &&
              snippetTokens[startIdx + 1]!.sentenceIdx === first.sentenceIdx &&
              APPROX_OPERAND_RE.test(snippetTokens[startIdx + 1]!.value));
          if (firstStartsNumeric) {
            return true;
          }
        }
      }
    }
    if (first.prevNumSep === '') return false;
    if (
      first.prevNumSep === 'plus' ||
      first.prevNumSep === 'mul' ||
      first.prevNumSep === 'div' ||
      first.prevNumSep === 'colon' ||
      first.prevNumSep === 'dotrange'
    ) {
      return true;
    }
    if (first.prevNumSep === 'range') {
      return this.isDashNumericRangeAt(snippetTokens, startIdx - 1, snippetNormalized);
    }
    return false;
  }

  /**
   * Reject citations truncated right before a comparison/assignment operator (e.g. quoting
   * `AS13335 — announced` from `AS13335 — announced=false`). General English-prose negation
   * and refutation analysis is intentionally out of scope for VF-07 and deferred to a
   * dedicated analysis follow-up.
   */
  private isNumericRatioAt(
    snippetTokens: ReadonlyArray<{
      value: string;
      rawValue: string;
      sentenceIdx: number;
    }>,
    idx: number,
  ): boolean {
    const first = snippetTokens[idx];
    const t1 = snippetTokens[idx + 1];
    const t2 = snippetTokens[idx + 2];
    if (
      !first ||
      !t1 ||
      !t2 ||
      t1.sentenceIdx !== first.sentenceIdx ||
      t2.sentenceIdx !== first.sentenceIdx
    ) {
      return false;
    }
    const firstParsed = parseScalarRangeToken(first.rawValue);
    if (firstParsed === null) return false;
    if (t1.value === 'out' && t2.value === 'of') {
      const t3 = snippetTokens[idx + 3];
      return Boolean(
        t3 && t3.sentenceIdx === first.sentenceIdx && parseScalarRangeToken(t3.rawValue) !== null,
      );
    }
    if (t1.value === 'in') {
      const secondParsed = parseScalarRangeToken(t2.rawValue);
      if (firstParsed.dim !== 'bare' || secondParsed?.dim !== 'bare') {
        return false;
      }
      const rawDen = t2.rawValue.replace(/,/g, '');
      const isBareYear =
        !t2.rawValue.includes(',') &&
        /^\d{4}$/.test(rawDen) &&
        Number(rawDen) >= 1900 &&
        Number(rawDen) <= 2100;
      const t3 = snippetTokens[idx + 3];
      const hasDenomUnit = Boolean(
        t3 &&
          t3.sentenceIdx === first.sentenceIdx &&
          (RANGE_UNIT_DIM_MAP.has(t3.value) || RATIO_DENOM_COUNT_NOUN_RE.test(t3.value)),
      );
      if (isBareYear && !hasDenomUnit) return false;
      return true;
    }
    return false;
  }

  private isUnambiguousTrailingUnit(
    rawVal: string,
    dim: string,
    prevIsFourDigitYear: boolean,
  ): boolean {
    if (dim === 'percent' || dim === 'rate') return true;
    if (dim === 'multiplier') return rawVal === '\u00d7';
    if (dim === 'data') {
      return rawVal.length >= 2 || rawVal === 'B';
    }
    if (dim === 'time') {
      if (rawVal === 'US' || rawVal === 'MO' || rawVal === 'MS') return false;
      if (rawVal.length === 1) {
        return !prevIsFourDigitYear && (rawVal === 's' || rawVal === 'h' || rawVal === 'd');
      }
      if (rawVal.length === 2) {
        const lower = rawVal.toLowerCase();
        if (lower === 'ms' || lower === 'us' || lower === 'mo') {
          return rawVal === lower;
        }
      }
      return true;
    }
    if (dim.startsWith('currency:')) {
      return rawVal === rawVal.toUpperCase();
    }
    if (dim === 'charge') {
      return rawVal.length === 2 ? rawVal === 'Ah' : true;
    }
    if (dim === 'apparent-power') {
      return rawVal.length === 2 ? rawVal === 'VA' : true;
    }
    if (dim === 'log-ratio') {
      return rawVal.startsWith('dB');
    }
    if (dim === 'temp') {
      const lower = rawVal.toLowerCase();
      return lower === 'celsius' || lower === 'fahrenheit';
    }
    if (rawVal === 'MA' || rawVal === 'MI') return false;
    if (rawVal.length === 1) {
      return rawVal === 'W' || rawVal === 'V' || rawVal === 'J' || rawVal === '\u03a9';
    }
    return true;
  }

  private isTruncatedQuotedJsonPropertyKey(
    snippetNormalized: string,
    endTok: { start: number; end: number },
    citedNormalized?: string,
    citedEndOffset?: number,
    quotedLineSpans?: ReadonlyArray<QuotedLineSpan>,
  ): boolean {
    const len = snippetNormalized.length;
    const checkSpan = (openIdx: number, closeIdx: number, spanLineStart: number): boolean => {
      if (endTok.start < openIdx || endTok.end > closeIdx + 1) {
        return false;
      }
      let p = openIdx - 1;
      while (p >= spanLineStart && /[\t\p{Zs}]/u.test(snippetNormalized[p] ?? '')) {
        p -= 1;
      }
      const prevCh = p >= 0 ? snippetNormalized[p] : '';
      const validKeyLead =
        p < 0 ||
        prevCh === '{' ||
        prevCh === ',' ||
        prevCh === '[' ||
        prevCh === '(' ||
        prevCh === ';' ||
        prevCh === '\n' ||
        prevCh === '\r';
      if (!validKeyLead) {
        return false;
      }
      let cIdx = closeIdx + 1;
      while (cIdx < len && /[\t\r\n\p{Zs}]/u.test(snippetNormalized[cIdx] ?? '')) {
        cIdx += 1;
      }
      if (snippetNormalized[cIdx] !== ':') {
        return false;
      }
      let valStart = cIdx + 1;
      while (valStart < len && /[\t\r\n\p{Zs}]/u.test(snippetNormalized[valStart] ?? '')) {
        valStart += 1;
      }
      if (valStart >= len) {
        return false;
      }
      const valCh = snippetNormalized[valStart];
      let valEnd = -1;
      if (valCh === '"' || valCh === "'") {
        let v = valStart + 1;
        while (v < len) {
          const vc = snippetNormalized[v];
          if (vc === '\n' || vc === '\r') break;
          if (vc === '\\') {
            v += 2;
            continue;
          }
          if (vc === valCh) {
            valEnd = v + 1;
            break;
          }
          v += 1;
        }
      } else if (valCh === '{' || valCh === '[') {
        if (prevCh !== '{' && prevCh !== ',') {
          return false;
        }
        const stack: string[] = [valCh === '{' ? '}' : ']'];
        let v = valStart + 1;
        let strQuote: '"' | "'" | null = null;
        while (v < len && stack.length > 0) {
          const vc = snippetNormalized[v]!;
          if (strQuote !== null) {
            if (vc === '\\') {
              v += 2;
              continue;
            }
            if (vc === strQuote) {
              strQuote = null;
            }
          } else if (vc === '"' || vc === "'") {
            strQuote = vc;
          } else if (vc === '{') {
            stack.push('}');
          } else if (vc === '[') {
            stack.push(']');
          } else if ((vc === '}' || vc === ']') && stack[stack.length - 1] === vc) {
            stack.pop();
          }
          v += 1;
        }
        if (stack.length !== 0) {
          return true;
        }
        valEnd = v;
      } else {
        const rest = snippetNormalized.slice(valStart, valStart + 64);
        const kw = /^(?:true|false|null|none|unknown|invalid|valid|yes|no)(?![\p{L}\p{N}_])/iu.exec(
          rest,
        );
        const num = kw ? null : /^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?(?![\p{L}\p{N}_.])/u.exec(rest);
        const m = kw ?? num;
        if (m) {
          valEnd = valStart + m[0].length;
        }
      }
      if (valEnd === -1) {
        return false;
      }
      let afterVal = valEnd;
      while (afterVal < len && /[\t\p{Zs}]/u.test(snippetNormalized[afterVal] ?? '')) {
        afterVal += 1;
      }
      const tailCh = afterVal < len ? snippetNormalized[afterVal] : '';
      if (
        afterVal >= len ||
        tailCh === ',' ||
        tailCh === '}' ||
        tailCh === ']' ||
        tailCh === ';' ||
        tailCh === '\r' ||
        tailCh === '\n'
      ) {
        if (
          (valCh === '"' || valCh === "'" || valCh === '{' || valCh === '[') &&
          citedNormalized !== undefined &&
          citedEndOffset !== undefined
        ) {
          const valSlice = snippetNormalized.slice(valStart, valEnd);
          if (!/[\p{L}\p{N}]/u.test(valSlice)) {
            const keyTail = snippetNormalized.slice(endTok.end, closeIdx + 1);
            const citedRest = citedNormalized.slice(citedEndOffset);
            if (citedRest.startsWith(keyTail)) {
              const afterKey = citedRest.slice(keyTail.length).replace(/^[\t\r\n\p{Zs}]+/u, '');
              if (afterKey.startsWith(':')) {
                const afterColon = afterKey.slice(1).replace(/^[\t\r\n\p{Zs}]+/u, '');
                if (valCh === "'") {
                  if (afterColon.startsWith(valSlice)) {
                    return false;
                  }
                } else {
                  const valLex = lexJsonSlice(valSlice);
                  let citedValEnd = -1;
                  if (afterColon.startsWith('"')) {
                    let k = 1;
                    while (k < afterColon.length) {
                      const kc = afterColon[k]!;
                      if (kc === '\\') {
                        k += 2;
                        continue;
                      }
                      if (kc === '"') {
                        citedValEnd = k + 1;
                        break;
                      }
                      k += 1;
                    }
                  } else if (afterColon.startsWith('{') || afterColon.startsWith('[')) {
                    const stack: string[] = [afterColon[0] === '{' ? '}' : ']'];
                    let k = 1;
                    let inStr = false;
                    let esc = false;
                    while (k < afterColon.length && stack.length > 0) {
                      const kc = afterColon[k]!;
                      if (inStr) {
                        if (esc) esc = false;
                        else if (kc === '\\') esc = true;
                        else if (kc === '"') inStr = false;
                      } else if (kc === '"') {
                        inStr = true;
                      } else if (kc === '{') {
                        stack.push('}');
                      } else if (kc === '[') {
                        stack.push(']');
                      } else if ((kc === '}' || kc === ']') && stack[stack.length - 1] === kc) {
                        stack.pop();
                      }
                      k += 1;
                    }
                    if (stack.length === 0) {
                      citedValEnd = k;
                    }
                  }
                  if (valLex && citedValEnd > 0) {
                    const citedValLex = lexJsonSlice(afterColon.slice(0, citedValEnd));
                    if (citedValLex && jsonLexMatches(valLex, citedValLex)) {
                      return false;
                    }
                  }
                }
              }
            }
          }
        }
        return true;
      }
      if (valCh === '{' || valCh === '[') {
        return true;
      }
      return false;
    };

    if (
      quotedLineSpans !== undefined &&
      !/[\r\n]/.test(snippetNormalized.slice(endTok.start, endTok.end))
    ) {
      const sp = findContainingQuotedLineSpan(quotedLineSpans, endTok.start, endTok.end);
      if (!sp) return false;
      return checkSpan(sp.openIdx, sp.closeIdx, sp.lineStart);
    }

    let lineStart = endTok.start;
    while (lineStart > 0) {
      const ch = snippetNormalized[lineStart - 1];
      if (ch === '\n' || ch === '\r') break;
      lineStart -= 1;
    }
    let lineEnd = endTok.end;
    while (lineEnd < len) {
      const ch = snippetNormalized[lineEnd];
      if (ch === '\n' || ch === '\r') break;
      lineEnd += 1;
    }
    let i = lineStart;
    while (i < lineEnd) {
      const quote = snippetNormalized[i];
      if (quote !== '"' && quote !== "'") {
        i += 1;
        continue;
      }
      const openIdx = i;
      let j = openIdx + 1;
      let closeIdx = -1;
      while (j < lineEnd) {
        const c = snippetNormalized[j];
        if (c === '\\') {
          j += 2;
          continue;
        }
        if (c === quote) {
          closeIdx = j;
          break;
        }
        j += 1;
      }
      if (closeIdx === -1) {
        break;
      }
      i = closeIdx + 1;
      if (checkSpan(openIdx, closeIdx, lineStart)) {
        return true;
      }
    }
    return false;
  }

  private hasTrailingOperatorTruncation(
    snippetTokens: ReadonlyArray<{
      value: string;
      rawValue: string;
      start: number;
      end: number;
      sentenceIdx: number;
      prevNumSep: string;
    }>,
    endIdx: number,
    snippetNormalized: string,
    citedNormalized?: string,
    citedEndOffset?: number,
    quotedLineSpans?: ReadonlyArray<QuotedLineSpan>,
  ): boolean {
    const checkTruncationAt = (idx: number): boolean => {
      const last = snippetTokens[idx]!;
      const after = snippetTokens[idx + 1];
      const { hasCandidate: hasTildeApproxCandidate, isRange: isTildeRange } = this.classifyTildeAt(
        snippetTokens,
        idx,
        snippetNormalized,
      );
      if (this.isDashNumericRangeAt(snippetTokens, idx, snippetNormalized)) {
        return true;
      }
      if (this.isWordToNumericRangeAt(snippetTokens, idx, snippetNormalized)) {
        return true;
      }
      if (this.isBetweenAndNumericRangeAt(snippetTokens, idx, snippetNormalized)) {
        return true;
      }
      if (this.isNumericRatioAt(snippetTokens, idx)) {
        return true;
      }
      if (
        after &&
        after.sentenceIdx === last.sentenceIdx &&
        (after.prevNumSep === 'plus' ||
          after.prevNumSep === 'mul' ||
          after.prevNumSep === 'div' ||
          after.prevNumSep === 'colon' ||
          after.prevNumSep === 'dotrange')
      ) {
        return true;
      }
      const isApproxNumericPrefix = hasTildeApproxCandidate && !isTildeRange;
      return Boolean(
        after &&
          after.sentenceIdx === last.sentenceIdx &&
          ((isComparisonOperatorToken(after.value) && !isApproxNumericPrefix) ||
            after.value.startsWith('\u00b1') ||
            after.value.startsWith('\u2213') ||
            isComparisonOperatorToken(last.value) ||
            LEFT_ASSIGNMENT_ARROW_TOKENS.has(after.value) ||
            TRAILING_ARROW_TOKENS.has(last.value) ||
            /^-+>$/.test(last.value)),
      );
    };

    if (checkTruncationAt(endIdx)) return true;

    const endTok = snippetTokens[endIdx]!;
    const endSent = endTok.sentenceIdx;
    const afterEnd = snippetTokens[endIdx + 1];
    const afterEnd2 = snippetTokens[endIdx + 2];
    const wsBetween = (aEnd: number, bStart: number): boolean =>
      /^[\t\p{Zs}]+$/u.test(snippetNormalized.slice(aEnd, bStart));

    // Reject dangling `to`, `per`, or `and` terminating a numeric range or rate (`5% to`, `100 packets per`, `between 5 and`).
    if (
      endTok.value === 'to' &&
      endIdx > 0 &&
      snippetTokens[endIdx - 1]!.sentenceIdx === endSent &&
      this.isWordToNumericRangeAt(snippetTokens, endIdx - 1, snippetNormalized)
    ) {
      return true;
    }
    if (
      endTok.value === 'and' &&
      endIdx > 0 &&
      snippetTokens[endIdx - 1]!.sentenceIdx === endSent &&
      this.isBetweenAndNumericRangeAt(snippetTokens, endIdx - 1, snippetNormalized)
    ) {
      return true;
    }
    if (
      endTok.value === 'per' &&
      afterEnd &&
      afterEnd.sentenceIdx === endSent &&
      (PER_RATE_TIME_UNIT_RE.test(afterEnd.value) ||
        parseScalarRangeToken(afterEnd.rawValue) !== null)
    ) {
      const prevTok = endIdx > 0 ? snippetTokens[endIdx - 1] : undefined;
      const prev2Tok = endIdx > 1 ? snippetTokens[endIdx - 2] : undefined;
      if (
        (prevTok &&
          prevTok.sentenceIdx === endSent &&
          parseScalarRangeToken(prevTok.rawValue) !== null) ||
        (prev2Tok &&
          prev2Tok.sentenceIdx === endSent &&
          prevTok &&
          prevTok.sentenceIdx === endSent &&
          /^\p{L}[\p{L}\p{N}_-]*$/u.test(prevTok.rawValue) &&
          parseScalarRangeToken(prev2Tok.rawValue) !== null)
      ) {
        return true;
      }
    }

    // Reject dropping `basis`/`percentage` trailing `point(s)` (`45 basis points` -> `45 basis`).
    if (
      (endTok.value === 'basis' || endTok.value === 'percentage') &&
      afterEnd &&
      afterEnd.sentenceIdx === endSent &&
      /^points?$/.test(afterEnd.value) &&
      endIdx > 0 &&
      snippetTokens[endIdx - 1]!.sentenceIdx === endSent &&
      parseScalarRangeToken(snippetTokens[endIdx - 1]!.rawValue) !== null
    ) {
      return true;
    }

    // Reject dropping `per <time-unit>` or `per <num> <unit/noun>` rate denominators
    // (e.g. `100 packets per second` -> `100 packets`, `10 drops per 5 minutes` -> `10 drops`).
    if (
      afterEnd &&
      afterEnd.sentenceIdx === endSent &&
      afterEnd.value === 'per' &&
      afterEnd2 &&
      afterEnd2.sentenceIdx === endSent &&
      (PER_RATE_TIME_UNIT_RE.test(afterEnd2.value) ||
        parseScalarRangeToken(afterEnd2.rawValue) !== null)
    ) {
      const prevTok = endIdx > 0 ? snippetTokens[endIdx - 1] : undefined;
      const prev2Tok = endIdx > 1 ? snippetTokens[endIdx - 2] : undefined;
      if (
        parseScalarRangeToken(endTok.rawValue) !== null ||
        (prevTok &&
          prevTok.sentenceIdx === endSent &&
          parseScalarRangeToken(prevTok.rawValue) !== null) ||
        (prevTok &&
          prevTok.sentenceIdx === endSent &&
          RANGE_SCALE_TOKEN_RE.test(prevTok.value) &&
          prev2Tok &&
          prev2Tok.sentenceIdx === endSent &&
          parseScalarRangeToken(prev2Tok.rawValue) !== null)
      ) {
        return true;
      }
    }

    const isKnownUnitToken = (tok: { rawValue: string; value: string }): boolean => {
      const expMatch = UNIT_WITH_EXP_TOKEN_RE.exec(tok.rawValue);
      if (expMatch) {
        return UNIT_EXP_BASE_RE.test(expMatch[1]!) || expMatch[2]!.startsWith('-');
      }
      if (UNIT_EXP_BASE_RE.test(tok.rawValue) || RANGE_UNIT_DIM_MAP.has(tok.value)) {
        return true;
      }
      const slashIdx = tok.value.indexOf('/');
      if (slashIdx > 0) {
        const lhs = tok.value.slice(0, slashIdx);
        const rhs = tok.value.slice(slashIdx + 1);
        return (
          (UNIT_EXP_BASE_RE.test(lhs) || RANGE_UNIT_DIM_MAP.has(lhs)) &&
          (UNIT_EXP_BASE_RE.test(rhs) || SLASH_RATE_DENOM_RE.test(rhs))
        );
      }
      return false;
    };

    const hasPrecedingScalarThroughUnitChain = (idx: number): boolean => {
      if (parseScalarRangeToken(snippetTokens[idx]!.rawValue) !== null) return true;
      let curIdx = idx;
      for (let steps = 0; steps < 6 && curIdx > 0; steps += 1) {
        const cur = snippetTokens[curIdx]!;
        const prev = snippetTokens[curIdx - 1]!;
        if (prev.sentenceIdx !== endSent) return false;
        const sep = snippetNormalized.slice(prev.end, cur.start);
        if (!UNIT_PRODUCT_SEP_RE.test(sep) && !SPACED_SLASH_BETWEEN_RE.test(sep)) {
          return false;
        }
        if (parseScalarRangeToken(prev.rawValue) !== null) {
          return true;
        }
        if (
          !isKnownUnitToken(prev) &&
          !RATIO_DENOM_COUNT_NOUN_RE.test(prev.value) &&
          !CURRENCY_RANGE_SCALE_TOKEN_RE.test(prev.value)
        ) {
          return false;
        }
        curIdx -= 1;
      }
      return false;
    };

    const afterEndExpMatch = afterEnd ? UNIT_WITH_EXP_TOKEN_RE.exec(afterEnd.rawValue) : null;
    const afterEndIsExpUnit = Boolean(
      afterEndExpMatch &&
        (UNIT_EXP_BASE_RE.test(afterEndExpMatch[1]!) || afterEndExpMatch[2]!.startsWith('-')),
    );
    const betweenEndAndAfter =
      afterEnd && afterEnd.sentenceIdx === endSent
        ? snippetNormalized.slice(endTok.end, afterEnd.start)
        : '';

    // Reject dropping slash-rate denominators, explicit product unit factors, reciprocal/exponent
    // unit factors across multi-factor chains, and spaced negative integer exponents.
    if (
      afterEnd &&
      afterEnd.sentenceIdx === endSent &&
      hasPrecedingScalarThroughUnitChain(endIdx)
    ) {
      if (
        SPACED_SLASH_BETWEEN_RE.test(betweenEndAndAfter) &&
        (SLASH_RATE_DENOM_RE.test(afterEnd.value) || afterEndIsExpUnit)
      ) {
        return true;
      }
      if (EXPLICIT_UNIT_PRODUCT_SEP_RE.test(betweenEndAndAfter) && isKnownUnitToken(afterEnd)) {
        return true;
      }
      if (
        UNIT_PRODUCT_SEP_RE.test(betweenEndAndAfter) &&
        (RECIPROCAL_UNIT_TOKEN_RE.test(afterEnd.value) || afterEndIsExpUnit)
      ) {
        return true;
      }
      if (
        wsBetween(endTok.end, afterEnd.start) &&
        isKnownUnitToken(endTok) &&
        parseScalarRangeToken(endTok.rawValue) === null &&
        SPACE_PRODUCT_UNIT_FACTOR_RE.test(afterEnd.rawValue)
      ) {
        return true;
      }
      if (
        wsBetween(endTok.end, afterEnd.start) &&
        UNIT_EXP_BASE_RE.test(endTok.rawValue) &&
        /^-[1-9]\d{0,1}$/.test(afterEnd.rawValue)
      ) {
        const afterEnd2IsUnit = Boolean(
          afterEnd2 &&
            afterEnd2.sentenceIdx === endSent &&
            (isKnownUnitToken(afterEnd2) ||
              ISO_CURRENCY_EXACT_RE.test(afterEnd2.value) ||
              /^(?:%|percent|pct|\p{Sc})$/u.test(afterEnd2.value)),
        );
        if (!afterEnd2IsUnit) {
          return true;
        }
      }
    }

    // Reject dropping detached currency/unit after a bare number + scale (e.g. `2 million USD` -> `2 million`).
    if (
      endIdx > 0 &&
      snippetTokens[endIdx - 1]!.sentenceIdx === endSent &&
      parseScalarRangeToken(snippetTokens[endIdx - 1]!.rawValue)?.dim === 'bare' &&
      CURRENCY_RANGE_SCALE_TOKEN_RE.test(endTok.value) &&
      afterEnd &&
      afterEnd.sentenceIdx === endSent &&
      wsBetween(endTok.end, afterEnd.start)
    ) {
      const afterInfo = this.parseRangeUnitOrCurrency(afterEnd.rawValue);
      if (afterInfo && this.isUnambiguousTrailingUnit(afterEnd.rawValue, afterInfo.dim, false)) {
        return true;
      }
    }

    // Reject dangling ratio connectors (`1 in 1000` -> `1 in`, `2 out of 1000` -> `2 out` / `2 out of`).
    if (
      endTok.value === 'in' &&
      endIdx > 0 &&
      snippetTokens[endIdx - 1]!.sentenceIdx === endSent &&
      this.isNumericRatioAt(snippetTokens, endIdx - 1)
    ) {
      return true;
    }
    if (
      endTok.value === 'out' &&
      endIdx > 0 &&
      snippetTokens[endIdx - 1]!.sentenceIdx === endSent &&
      this.isNumericRatioAt(snippetTokens, endIdx - 1)
    ) {
      return true;
    }
    if (
      endTok.value === 'of' &&
      endIdx > 1 &&
      snippetTokens[endIdx - 1]!.value === 'out' &&
      snippetTokens[endIdx - 2]!.sentenceIdx === endSent &&
      this.isNumericRatioAt(snippetTokens, endIdx - 2)
    ) {
      return true;
    }
    // Reject quoted JSON/structured property keys that omit their value
    // (including keys with spaces, colons, brackets, escapes, newlines, and string values).
    if (
      this.isTruncatedQuotedJsonPropertyKey(
        snippetNormalized,
        endTok,
        citedNormalized,
        citedEndOffset,
        quotedLineSpans,
      )
    ) {
      return true;
    }
    // Reject colon key-value truncation (`rpki_valid: false` -> `rpki_valid`, `{"rpki_valid_2": false}` -> `rpki_valid_2`).
    if (
      afterEnd &&
      (/^(?:true|false|null|none|unknown|invalid|valid|yes|no)$/i.test(afterEnd.value) ||
        parseScalarRangeToken(afterEnd.rawValue) !== null)
    ) {
      const rawBetweenColon = snippetNormalized.slice(endTok.end, afterEnd.start);
      const colonBetween = /^(['"`])?[\t\r\n\p{Zs}]*:[\t\r\n\p{Zs}]*(['"`])?$/u.exec(
        rawBetweenColon,
      );
      if (colonBetween) {
        const keyQuote = colonBetween[1];
        const valQuote = colonBetween[2];
        const hasNewline = /[\r\n]/.test(rawBetweenColon);
        const sameSentence = afterEnd.sentenceIdx === endSent;
        if (sameSentence || Boolean(keyQuote)) {
          let keyStart = endTok.start;
          while (keyStart > 0 && /[\p{L}\p{N}_.-]/u.test(snippetNormalized[keyStart - 1] ?? '')) {
            keyStart -= 1;
          }
          const keyBalanced = !keyQuote || snippetNormalized[keyStart - 1] === keyQuote;
          const valBalanced = !valQuote || snippetNormalized[afterEnd.end] === valQuote;
          const allowNumericSuffixKey =
            parseScalarRangeToken(endTok.rawValue) === null ||
            Boolean(keyQuote && keyBalanced) ||
            snippetNormalized[endTok.start - 1] === '_';
          if (
            allowNumericSuffixKey &&
            keyBalanced &&
            valBalanced &&
            (!hasNewline || Boolean(keyQuote))
          ) {
            return true;
          }
        }
      }
    }
    // Reject shortened version numbers (`OpenSSL 3.0.7` -> `OpenSSL 3.0`, `version 1.2.3-rc1` -> `version 1.2.3`).
    let cachedAfterEndRawTail: string | undefined;
    const getAfterEndRawTail = (): string => {
      if (cachedAfterEndRawTail === undefined) {
        cachedAfterEndRawTail = snippetNormalized.slice(endTok.end, endTok.end + 256);
      }
      return cachedAfterEndRawTail;
    };
    if (/\p{Nd}$/u.test(endTok.rawValue)) {
      const afterEndRawTail = getAfterEndRawTail();
      if (/^\.\p{Nd}/u.test(afterEndRawTail)) {
        return true;
      }
      if (
        /^(?:-(?:alpha|beta|rc|pre|dev|post|patch|p|build|final|snapshot|lts|esr|u|b)\d*(?:[.-][a-z0-9]+)*|\+[0-9a-z][0-9a-z.-]*)/i.test(
          afterEndRawTail,
        ) &&
        (endTok.rawValue.includes('.') ||
          (endIdx > 0 &&
            snippetTokens[endIdx - 1]!.sentenceIdx === endSent &&
            VERSION_PREFIX_RE.test(snippetTokens[endIdx - 1]!.value)))
      ) {
        return true;
      }
    }
    const endBase = parseScalarRangeToken(endTok.rawValue);
    if (endBase) {
      // Reject truncating a numeric denominator right after `per` (`10 drops per 5 minutes` -> `10 drops per 5`).
      if (
        endIdx > 0 &&
        snippetTokens[endIdx - 1]!.sentenceIdx === endSent &&
        snippetTokens[endIdx - 1]!.value === 'per' &&
        afterEnd &&
        afterEnd.sentenceIdx === endSent &&
        (PER_RATE_TIME_UNIT_RE.test(afterEnd.value) ||
          /^\p{L}[\p{L}\p{N}_-]*$/u.test(afterEnd.rawValue))
      ) {
        return true;
      }
      // Reject dropping a detached multiplier glyph or trailing plus (`5 ×` -> `5`, `40% +` -> `40%`).
      if (/^[\t\p{Zs}]*[\u00d7+](?![\t\p{Zs}]*\p{Nd})/u.test(getAfterEndRawTail())) {
        return true;
      }
      let operandEndIdx = endIdx;
      let curDim = endBase.dim;
      const next1 = snippetTokens[operandEndIdx + 1];
      const next2 = snippetTokens[operandEndIdx + 2];
      const hasWsToNext1 = Boolean(
        next1 && next1.sentenceIdx === endSent && wsBetween(endTok.end, next1.start),
      );
      if (hasWsToNext1 && next1) {
        // Reject dropping count-noun slash/per rate qualifiers (`100 requests/s` -> `100`, `100 packets per second` -> `100`, `10 drops per 5 minutes` -> `10`).
        const slashIdxInNext1 = next1.value.indexOf('/');
        if (
          slashIdxInNext1 > 0 &&
          SLASH_RATE_DENOM_RE.test(next1.value.slice(slashIdxInNext1 + 1))
        ) {
          return true;
        }
        if (
          /^\p{L}[\p{L}\p{N}_-]*$/u.test(next1.rawValue) &&
          next2 &&
          next2.sentenceIdx === endSent
        ) {
          if (
            SPACED_SLASH_BETWEEN_RE.test(snippetNormalized.slice(next1.end, next2.start)) &&
            SLASH_RATE_DENOM_RE.test(next2.value)
          ) {
            return true;
          }
          const next3 = snippetTokens[operandEndIdx + 3];
          if (
            next2.value === 'per' &&
            next3 &&
            next3.sentenceIdx === endSent &&
            (PER_RATE_TIME_UNIT_RE.test(next3.value) ||
              parseScalarRangeToken(next3.rawValue) !== null)
          ) {
            return true;
          }
        }
        // Reject dropping detached percent/per-mille/degree/prime/currency symbols (`10 %` -> `10`, `5 ₿` -> `5`).
        if (/^(?:%|percent|pct|\u2030|\u2031|\u00b0|\u2032|\u2033|\p{Sc})$/u.test(next1.value)) {
          return true;
        }
        // Reject dropping multi-word units (`45 basis points` -> `45`, `2 percentage points` -> `2`).
        if (
          (next1.value === 'basis' || next1.value === 'percentage') &&
          next2 &&
          next2.sentenceIdx === endSent &&
          /^points?$/.test(next2.value)
        ) {
          return true;
        }
        // Reject dropping scale suffixes (`$2 billion` -> `$2`, `1 million requests` -> `1`, `10 mm USD` -> `10`, `5 B users` -> `5`).
        if (!endBase.hasScale) {
          const next1IsCurrencyScale =
            curDim === 'bare' &&
            CURRENCY_RANGE_SCALE_TOKEN_RE.test(next1.value) &&
            Boolean(
              next2 && next2.sentenceIdx === endSent && ISO_CURRENCY_EXACT_RE.test(next2.value),
            );
          if (
            (curDim.startsWith('currency:') || curDim === 'eth') &&
            isRangeScaleTokenForDim(next1.value, curDim)
          ) {
            return true;
          }
          if (curDim === 'bare') {
            if (next1.value.length >= 2 && isRangeScaleTokenForDim(next1.value, 'bare')) {
              return true;
            }
            if (next1IsCurrencyScale) {
              return true;
            }
            if (
              next1.value.length === 1 &&
              RANGE_SCALE_TOKEN_RE.test(next1.value) &&
              next2 &&
              next2.sentenceIdx === endSent &&
              (BILLION_SCALE_COUNT_NOUN_RE.test(next2.value) ||
                RANGE_NON_UNIT_COUNT_NOUN_RE.test(next2.value) ||
                ISO_CURRENCY_EXACT_RE.test(next2.value))
            ) {
              return true;
            }
          }
        }
        // Reject dropping unambiguous detached units/currencies (`100 Mbps` -> `100`, `2 GB` -> `2`, `10 ms` -> `10`, `100 USD` -> `100`).
        if (curDim === 'bare') {
          const prevTok = endIdx > 0 ? snippetTokens[endIdx - 1] : undefined;
          const isYearNum =
            /^\d{4}$/.test(endTok.value) &&
            Number(endTok.value) >= 1900 &&
            Number(endTok.value) <= 2100;
          const prevIsFourDigitYear =
            isYearNum &&
            Boolean(
              prevTok &&
                prevTok.sentenceIdx === endSent &&
                /^(?:in|since|during|before|after|until|circa|year)$/i.test(prevTok.value),
            );
          const unitInfo = this.parseRangeUnitOrCurrency(next1.rawValue);
          if (
            (unitInfo &&
              this.isUnambiguousTrailingUnit(next1.rawValue, unitInfo.dim, prevIsFourDigitYear)) ||
            ATTACHED_SI_UNIT_NO_MERIDIEM_RE.test(next1.rawValue)
          ) {
            return true;
          }
          const expUnitMatch = UNIT_WITH_EXP_TOKEN_RE.exec(next1.rawValue);
          if (
            expUnitMatch &&
            (UNIT_EXP_BASE_RE.test(expUnitMatch[1]!) || expUnitMatch[2]!.startsWith('-'))
          ) {
            return true;
          }
          if (isKnownUnitToken(next1) && next2 && next2.sentenceIdx === endSent) {
            const sep12 = snippetNormalized.slice(next1.end, next2.start);
            const next2ExpMatch = UNIT_WITH_EXP_TOKEN_RE.exec(next2.rawValue);
            const next2IsExpUnit = Boolean(
              next2ExpMatch &&
                (UNIT_EXP_BASE_RE.test(next2ExpMatch[1]!) || next2ExpMatch[2]!.startsWith('-')),
            );
            if (
              (EXPLICIT_UNIT_PRODUCT_SEP_RE.test(sep12) && isKnownUnitToken(next2)) ||
              (UNIT_PRODUCT_SEP_RE.test(sep12) &&
                (RECIPROCAL_UNIT_TOKEN_RE.test(next2.value) || next2IsExpUnit)) ||
              (wsBetween(next1.end, next2.start) &&
                SPACE_PRODUCT_UNIT_FACTOR_RE.test(next2.rawValue)) ||
              (wsBetween(next1.end, next2.start) &&
                UNIT_EXP_BASE_RE.test(next1.rawValue) &&
                /^-[1-9]\d{0,1}$/.test(next2.rawValue))
            ) {
              return true;
            }
          }
        }
      }
      if (!endBase.hasScale && next1 && next1.sentenceIdx === endSent) {
        const next1IsCurrencyScale =
          curDim === 'bare' &&
          CURRENCY_RANGE_SCALE_TOKEN_RE.test(next1.value) &&
          next2 &&
          next2.sentenceIdx === endSent &&
          ISO_CURRENCY_EXACT_RE.test(next2.value);
        if (isRangeScaleTokenForDim(next1.value, curDim) || next1IsCurrencyScale) {
          operandEndIdx += 1;
        }
      }
      if (curDim === 'bare') {
        const unitTok = snippetTokens[operandEndIdx + 1];
        const unitInfo =
          unitTok && unitTok.sentenceIdx === endSent
            ? this.parseRangeUnitOrCurrency(unitTok.rawValue)
            : null;
        if (unitInfo) {
          curDim = unitInfo.dim;
          operandEndIdx += 1;
        } else if (unitTok && unitTok.sentenceIdx === endSent) {
          const uSlash = unitTok.value.indexOf('/');
          const uNext = snippetTokens[operandEndIdx + 2];
          const uNext2 = snippetTokens[operandEndIdx + 3];
          if (uSlash > 0 && SLASH_RATE_DENOM_RE.test(unitTok.value.slice(uSlash + 1))) {
            curDim = 'rate';
            operandEndIdx += 1;
          } else if (
            /^\p{L}[\p{L}\p{N}_-]*$/u.test(unitTok.rawValue) &&
            uNext &&
            uNext.sentenceIdx === endSent &&
            SPACED_SLASH_BETWEEN_RE.test(snippetNormalized.slice(unitTok.end, uNext.start)) &&
            SLASH_RATE_DENOM_RE.test(uNext.value)
          ) {
            curDim = 'rate';
            operandEndIdx += 2;
          } else if (
            /^\p{L}[\p{L}\p{N}_-]*$/u.test(unitTok.rawValue) &&
            uNext &&
            uNext.sentenceIdx === endSent &&
            uNext.value === 'per' &&
            uNext2 &&
            uNext2.sentenceIdx === endSent &&
            PER_RATE_TIME_UNIT_RE.test(uNext2.value)
          ) {
            curDim = 'rate';
            operandEndIdx += 2;
          } else if (
            unitTok.value === 'per' &&
            uNext &&
            uNext.sentenceIdx === endSent &&
            PER_RATE_TIME_UNIT_RE.test(uNext.value)
          ) {
            curDim = 'rate';
            operandEndIdx += 2;
          } else {
            const fusedMatch =
              /^([\p{L}\u00b5\u03bc%]+(?:\/[\p{L}]+)?)-(\p{Nd}+(?:,\p{Nd}{3})*(?:\.\p{Nd}+)?[\p{L}%]*)$/iu.exec(
                unitTok.rawValue,
              );
            if (fusedMatch) {
              const prefixInfo = this.parseRangeUnitOrCurrency(fusedMatch[1]!);
              const rhsParsed = parseScalarRangeToken(fusedMatch[2]!);
              const nextAfterFused = snippetTokens[operandEndIdx + 2];
              const nextAfterFusedInfo =
                nextAfterFused && nextAfterFused.sentenceIdx === endSent
                  ? this.parseRangeUnitOrCurrency(nextAfterFused.rawValue)
                  : null;
              if (
                prefixInfo &&
                rhsParsed &&
                (rhsParsed.dim === prefixInfo.dim || nextAfterFusedInfo?.dim === prefixInfo.dim)
              ) {
                return true;
              }
            }
          }
        }
      }
      if (curDim === 'data') {
        const slashTok = snippetTokens[operandEndIdx + 1];
        if (
          slashTok &&
          slashTok.sentenceIdx === endSent &&
          snippetNormalized.slice(snippetTokens[operandEndIdx]!.end, slashTok.start) === '/'
        ) {
          if (/^(?:s|sec|second)-(\p{Nd}+.*)$/iu.test(slashTok.value)) {
            return true;
          }
          if (/^(?:s|sec|second)$/i.test(slashTok.value)) {
            curDim = 'rate';
            operandEndIdx += 1;
          }
        }
      }
      if (operandEndIdx > endIdx && checkTruncationAt(operandEndIdx)) {
        return true;
      }
    }
    return false;
  }

  private isSafeSkippableToken(tok: {
    value: string;
    skippableCountryCodeParen: boolean;
  }): boolean {
    if (NON_SKIPPABLE_VALUE_RE.test(tok.value)) return false;
    return SAFE_ELISION_FILLER_TOKENS.has(tok.value) || tok.skippableCountryCodeParen;
  }

  /**
   * Deterministic structural/lexical citation grounding: checks ordered tokens, operators,
   * signs, currencies, numbers, safe-filler elision, stateless punctuation sentence boundaries,
   * and trailing comparison/assignment operator truncation (e.g. `announced=false`).
   * General English-prose negation, refutation, and coreference NLP is intentionally out of
   * scope for VF-07 and deferred to a dedicated analysis follow-up.
   */
  private truncateSnippetSafely(text: string, maxChars: number): string {
    if (maxChars <= 0) return '';
    if (text.length <= maxChars) return text;
    let cut = maxChars;
    if (!/\s/.test(text[cut]!)) {
      while (cut > 0 && !/\s/.test(text[cut - 1]!)) cut--;
    }
    while (cut > 0 && /\s/.test(text[cut - 1]!)) cut--;

    // Whitespace-less non-ASCII text (e.g., CJK): avoid emptying the entire snippet.
    let usedNoWhitespaceFallback = false;
    if (cut === 0 && maxChars > 0) {
      let cjkCut = 0;
      const minCjkCut = Math.max(1, maxChars - 500);
      for (let p = maxChars; p >= minCjkCut; p--) {
        if (/[。！？；，、：]/.test(text[p - 1]!)) {
          cjkCut = p;
          break;
        }
      }
      if (cjkCut > 0) {
        cut = cjkCut;
      } else {
        const isAsciiIdent = (ch: string) => /[A-Za-z0-9_.:/+-]/.test(ch);
        let fallback = maxChars;
        if (isAsciiIdent(text[fallback] ?? '')) {
          while (fallback > 0 && isAsciiIdent(text[fallback - 1]!)) fallback--;
        }
        if (fallback > 0) {
          const prevCode = text.charCodeAt(fallback - 1);
          const nextCode = text.charCodeAt(fallback);
          if (
            prevCode >= 0xd800 &&
            prevCode <= 0xdbff &&
            nextCode >= 0xdc00 &&
            nextCode <= 0xdfff
          ) {
            fallback -= 1;
          }
        }
        cut = fallback;
      }
      usedNoWhitespaceFallback = true;
    }

    const tailStartsValueContinuation = (tailRaw: string): boolean => {
      // Narrow/NBSP/thin-space thousands-group continuation (check before trimStart strips it).
      if (/^[\u00a0\u202f\u2009]\d{3}(?!\d)/.test(tailRaw)) return true;
      const tail = tailRaw.trimStart();
      if (!tail) return false;
      if (
        /^(?:!=|<=|>=|<>|<->|-+>|=>|<-|[<>=~\u00b1\u2213\u2260\u2262\u2264\u2265\u2261\u2254\u2255\u223c\uff5e\-\u2010-\u2014/+*\u00d7\u00b7\u22c5\u00f7\u2044:]|\.\.)/.test(
          tail,
        )
      ) {
        return true;
      }
      if (/^(?:to|per|or)\b/i.test(tail)) return true;
      if (/^(?:in|out\s+of)\s+\d/i.test(tail)) return true;
      if (/^(?:basis|percentage)\s+points?\b/i.test(tail)) return true;
      if (/^[\u2030\u2031\u00b0\u2032\u2033\p{Sc}]/u.test(tail)) return true;
      if (/^and\s+(?:\p{Sc}\s*)?\d/iu.test(tail)) return true;
      if (
        /^[a-zA-Z_-]+[\t\p{Zs}]*\/[\t\p{Zs}]*(?:s|sec|secs|second|seconds|min|mins|minute|minutes|hr|hrs|hour|hours|day|days)\b/iu.test(
          tail,
        )
      ) {
        return true;
      }
      if (
        /^[a-zA-Z_-]+\s+per\s+(?:ns|us|\u00b5s|\u03bcs|ms|s|sec|secs|second|seconds|min|mins|minute|minutes|hr|hrs|hour|hours|h|d|day|days|wk|wks|week|weeks|mo|mos|month|months|yr|yrs|year|years)\b/i.test(
          tail,
        )
      ) {
        return true;
      }
      const firstTok = /^([^\s,.;:!?()[\]"'/-]+)/.exec(tail)?.[1];
      if (!firstTok) return false;
      const lower = firstTok.toLowerCase();
      if (lower === '%' || lower === 'percent' || lower === 'pct') return true;
      return (
        RANGE_SCALE_TOKEN_RE.test(firstTok) ||
        CURRENCY_RANGE_SCALE_TOKEN_RE.test(firstTok) ||
        ISO_CURRENCY_EXACT_RE.test(firstTok) ||
        SLASH_RATE_DENOM_RE.test(firstTok) ||
        RANGE_UNIT_DIM_MAP.has(lower)
      );
    };

    if (!usedNoWhitespaceFallback) {
      for (let step = 0; step < 8 && cut > 0; step++) {
        const prefix = text.slice(0, cut);
        const lastTokMatch = /(\S+)$/.exec(prefix);
        const lastTok = lastTokMatch?.[1]?.toLowerCase() ?? '';
        const trailingAndAfterBetween =
          lastTok === 'and' && /(?:^|\s)between\s+\S+(?:\s+\S+)?\s+and$/i.test(prefix);
        const trailingUnfinishedOp =
          lastTok !== '' &&
          (lastTok === 'to' ||
            lastTok === 'per' ||
            lastTok === 'between' ||
            lastTok === '..' ||
            ((lastTok === 'basis' || lastTok === 'percentage') &&
              /^points?\b/i.test(text.slice(cut).trimStart())) ||
            trailingAndAfterBetween ||
            lastTok === '-' ||
            lastTok === '\u2010' ||
            lastTok === '\u2011' ||
            lastTok === '\u2012' ||
            lastTok === '\u2013' ||
            lastTok === '\u2014' ||
            lastTok === '/' ||
            lastTok === '+' ||
            lastTok === '*' ||
            lastTok === '\u00d7' ||
            lastTok === '\u00b7' ||
            lastTok === '\u22c5' ||
            lastTok === '\u00f7' ||
            lastTok === '\u2044' ||
            lastTok === ':' ||
            isComparisonOperatorToken(lastTok));
        if (!trailingUnfinishedOp && !tailStartsValueContinuation(text.slice(cut))) break;
        while (cut > 0 && !/\s/.test(text[cut - 1]!)) cut--;
        while (cut > 0 && /\s/.test(text[cut - 1]!)) cut--;
      }
    }

    return text.slice(0, cut);
  }

  private boundSnippetsForPromptAndGrounding(snippets: RetrievedSnippet[]): RetrievedSnippet[] {
    let remainingBudget = MAX_GROUNDING_TOTAL_SNIPPET_CHARS;
    const perSnippetCap = Math.min(
      MAX_GROUNDING_SNIPPET_CHARS,
      Math.max(1, Math.floor(MAX_GROUNDING_TOTAL_SNIPPET_CHARS / Math.max(1, snippets.length))),
    );
    return snippets.map((snippet) => {
      const cap = Math.min(perSnippetCap, Math.max(0, remainingBudget));
      const bounded = this.truncateSnippetSafely(snippet.text, cap);
      remainingBudget -= bounded.length;
      return bounded === snippet.text ? snippet : { ...snippet, text: bounded };
    });
  }

  private createCachedGroundingSnippet(text: string): CachedGroundingSnippet {
    const tokenized = this.tokenizeForGrounding(text, true);
    const tokenSet = new Set<string>();
    let hasSkippableTokens = false;
    for (const tok of tokenized.tokens) {
      tokenSet.add(tok.value);
      if (!hasSkippableTokens && this.isSafeSkippableToken(tok)) {
        hasSkippableTokens = true;
      }
    }
    return {
      ...tokenized,
      tokenSet,
      hasSkippableTokens,
    };
  }

  private extractNormalizedUrlSpans(text: string): NormalizedUrlSpan[] {
    const rawSpans = scanUrlSpans(text);
    if (rawSpans.length === 0) return [];
    const out: NormalizedUrlSpan[] = [];
    for (const span of rawSpans) {
      const raw = text.slice(span.start, span.end);
      const trimmed = trimTrailingChars(raw, '.,;:!?)]}');
      const normalized = this.normalizeCitationUrl(trimmed) ?? this.normalizeCitationUrl(raw);
      if (normalized) {
        const hostEndMatch = /^https?:\/\/[^/?#\s]+/i.exec(raw);
        const hostEnd = hostEndMatch ? span.start + hostEndMatch[0].length : span.end;
        out.push({ start: span.start, end: span.end, hostEnd, normalized });
      }
    }
    return out;
  }

  private isStandaloneTechnicalPathToken(normalizedText: string, tok: GroundingToken): boolean {
    if (tok.start <= 0 || normalizedText[tok.start - 1] !== '/') return false;
    const beforeSlash = tok.start === 1 ? '' : normalizedText[tok.start - 2]!;
    if (beforeSlash && !/[\s([{"':,=]/.test(beforeSlash)) return false;
    return /[a-zA-Z]/.test(tok.rawValue);
  }

  private extractSchemelessUrlSpans(
    text: string,
    explicitSpans: ReadonlyArray<NormalizedUrlSpan>,
  ): NormalizedUrlSpan[] {
    const out: NormalizedUrlSpan[] = [];
    SCHEMELESS_MATCH_URL_RE.lastIndex = 0;
    let expIdx = 0;
    let m: RegExpExecArray | null;
    while ((m = SCHEMELESS_MATCH_URL_RE.exec(text)) !== null) {
      const raw = m[1]!;
      const start = m.index;
      const end = start + raw.length;
      while (expIdx < explicitSpans.length && explicitSpans[expIdx]!.end <= start) {
        expIdx += 1;
      }
      if (expIdx < explicitSpans.length && explicitSpans[expIdx]!.start < end) {
        continue;
      }
      if (/^\d{1,3}(?:\.\d{1,3}){3}(?:[:/?#]|$)/.test(raw)) {
        continue;
      }
      const trimmed = trimTrailingChars(raw, '.,;:!?)]}');
      const hostMatch = /^([^/?#:\s]+)(?::\d{1,5})?/.exec(trimmed);
      const host = hostMatch?.[1];
      if (!host || !parseDomain(host).isIcann) {
        continue;
      }
      const normalized =
        this.normalizeCitationUrl(`https://${trimmed}`) ??
        this.normalizeCitationUrl(`https://${raw}`);
      if (normalized) {
        const hostEndMatch = /^[^/?#\s]+/.exec(trimmed);
        const hostEnd = hostEndMatch ? start + hostEndMatch[0].length : end;
        out.push({ start, end, hostEnd, normalized });
      }
    }
    return out;
  }

  private urlSpansMatchInRange(
    citedUrlSpans: ReadonlyArray<NormalizedUrlSpan>,
    snippetUrlSpans: ReadonlyArray<NormalizedUrlSpan>,
    matchStart: number,
    matchEnd: number,
  ): boolean {
    if (citedUrlSpans.length === 0) return true;
    const inRange = snippetUrlSpans.filter((su) => su.end > matchStart && su.start < matchEnd);
    let si = 0;
    for (const cu of citedUrlSpans) {
      while (si < inRange.length && inRange[si]!.normalized !== cu.normalized) {
        si += 1;
      }
      if (si >= inRange.length) return false;
      si += 1;
    }
    return true;
  }

  private pathCaseMatchesInRange(
    snippetTokens: ReadonlyArray<GroundingToken>,
    citedTokens: ReadonlyArray<GroundingToken>,
    matchedSnipIndices: ReadonlyArray<number> | number,
    citedExplicitUrlSpans: ReadonlyArray<NormalizedUrlSpan>,
    inRangeSnippetUrlSpans: ReadonlyArray<NormalizedUrlSpan>,
  ): boolean {
    if (inRangeSnippetUrlSpans.length === 0) return true;
    for (let j = 0; j < citedTokens.length; j++) {
      const snipIdx =
        typeof matchedSnipIndices === 'number' ? matchedSnipIndices + j : matchedSnipIndices[j]!;
      const snipTok = snippetTokens[snipIdx]!;
      const citedTok = citedTokens[j]!;
      const insideExplicitCitedUrl = citedExplicitUrlSpans.some(
        (cu) => citedTok.start >= cu.start && citedTok.end <= cu.end,
      );
      if (insideExplicitCitedUrl) continue;
      for (const su of inRangeSnippetUrlSpans) {
        if (snipTok.end <= su.hostEnd || snipTok.start >= su.end) continue;
        const pathOffset = Math.max(0, su.hostEnd - snipTok.start);
        if (snipTok.rawValue.slice(pathOffset) !== citedTok.rawValue.slice(pathOffset)) {
          return false;
        }
      }
    }
    return true;
  }

  private prepareGroundingContext(sentSnippets: RetrievedSnippet[]): PreparedGroundingContext {
    let remainingBudget = MAX_GROUNDING_TOTAL_SNIPPET_CHARS;
    const perSnippetCap = Math.min(
      MAX_GROUNDING_SNIPPET_CHARS,
      Math.max(1, Math.floor(MAX_GROUNDING_TOTAL_SNIPPET_CHARS / Math.max(1, sentSnippets.length))),
    );
    const boundedSnippetTexts = sentSnippets.map((snippet) => {
      const cap = Math.min(perSnippetCap, Math.max(0, remainingBudget));
      const bounded = this.truncateSnippetSafely(snippet.text, cap);
      remainingBudget -= bounded.length;
      return bounded;
    });
    const tokenizedSnippets: Array<CachedGroundingSnippet | undefined> = new Array(
      sentSnippets.length,
    );
    const citationResultCache = new Map<string, RetrievedSnippet | null>();
    const matchCache = new Map<string, { verbatim: boolean; overlap: number } | null>();
    const pass2GlobalBudget = { remaining: GROUNDING_PASS2_GLOBAL_OPS };
    let sourceMeta: PreparedGroundingSourceMeta | undefined;
    const getSourceMeta = (): PreparedGroundingSourceMeta => {
      if (sourceMeta) return sourceMeta;
      const parsedSnippets = sentSnippets.map((s) => this.parseSentSource(s.source));
      const knownProviders = [
        ...new Set(
          parsedSnippets
            .filter((ps) => ps.identifier !== null && ps.provider.length >= 3)
            .map((ps) => ps.provider),
        ),
      ].sort((a, b) => b.length - a.length);
      const sentFullSet = new Set(parsedSnippets.map((ps) => ps.full));
      const repoProviders = new Set<string>();
      for (const ps of parsedSnippets) {
        if (this.isRepoProvider(ps.provider)) {
          repoProviders.add(ps.provider);
          continue;
        }
        if (ps.identifier !== null) {
          const slash = ps.identifier.indexOf('/');
          if (
            slash > 0 &&
            slash === ps.identifier.lastIndexOf('/') &&
            this.isPlausibleRepoSlug(ps.identifier.slice(0, slash), ps.identifier.slice(slash + 1))
          ) {
            repoProviders.add(ps.provider);
          }
        }
      }
      const hasAnyRepoProvider = repoProviders.size > 0;
      const isSnippetRepoProvider = (provider: string): boolean =>
        this.isRepoProvider(provider) ||
        [...repoProviders].some((rp) => this.providerMatches(provider, rp));
      const normalizedSnippetUrls = sentSnippets.map((s) =>
        s.url ? this.normalizeCitationUrl(s.url) : null,
      );
      const normalizedSnippetUrlSet = new Set(
        normalizedSnippetUrls.filter((u): u is string => u !== null),
      );
      const anySnippetHasUrl = normalizedSnippetUrlSet.size > 0;
      const snippetOwnedIds: Set<string>[] = sentSnippets.map((snippet, i) => {
        const owned = new Set<string>();
        const ps = parsedSnippets[i]!;
        if (ps.identifier !== null) owned.add(ps.identifier);
        if (ps.full) owned.add(ps.full);
        const includeRepos = isSnippetRepoProvider(ps.provider);
        for (const id of this.extractTechnicalIdentifiers(
          ps.fullPreserveCase,
          knownProviders,
          includeRepos,
        )) {
          owned.add(id);
        }
        if (snippet.url) {
          try {
            const parsedUrl = new URL(snippet.url);
            owned.add(parsedUrl.hostname.toLowerCase());
            const decodedPath = safeDecodePercent(
              `${parsedUrl.pathname} ${parsedUrl.search} ${parsedUrl.hash}`,
            ).replace(/[/?&#=]/g, ' ');
            const urlIncludeRepos =
              hasAnyRepoProvider &&
              /(?:github|gitlab|bitbucket|codeberg)/i.test(parsedUrl.hostname);
            for (const id of this.extractTechnicalIdentifiers(
              decodedPath,
              knownProviders,
              urlIncludeRepos,
            )) {
              owned.add(id);
            }
          } catch {
            // ignore invalid URL
          }
        }
        return owned;
      });
      sourceMeta = {
        parsedSnippets,
        knownProviders,
        sentFullSet,
        repoProviders,
        hasAnyRepoProvider,
        isSnippetRepoProvider,
        normalizedSnippetUrls,
        normalizedSnippetUrlSet,
        anySnippetHasUrl,
        snippetOwnedIds,
      };
      return sourceMeta;
    };
    return {
      boundedSnippetTexts,
      tokenizedSnippets,
      citationResultCache,
      matchCache,
      pass2GlobalBudget,
      getSourceMeta,
    };
  }

  private matchExcerptToSnippet(
    citedExcerpt: string,
    snippetText: string,
    preTokenizedCited?: TokenizedGroundingText,
    preTokenizedSnippet?: CachedGroundingSnippet,
    pass2GlobalBudget: { remaining: number } = { remaining: GROUNDING_PASS2_GLOBAL_OPS },
    pass2CitBudget: { remaining: number } = { remaining: GROUNDING_PASS2_PER_CITATION_OPS },
    allowJsonStringFallback = true,
    enforceDelimAlignment = false,
  ): { verbatim: boolean; overlap: number } | null {
    if (citedExcerpt.length > MAX_CITATION_EXCERPT_CHARS) {
      return null;
    }
    const citedTokResult = preTokenizedCited ?? this.tokenizeForGrounding(citedExcerpt);
    const {
      normalized: citedNormalized,
      rawText: citedRawText,
      tokens: citedTokens,
    } = citedTokResult;
    const boundedSnippet =
      preTokenizedSnippet || snippetText.length <= MAX_GROUNDING_SNIPPET_CHARS
        ? snippetText
        : this.truncateSnippetSafely(snippetText, MAX_GROUNDING_SNIPPET_CHARS);
    const snipTokResult: CachedGroundingSnippet =
      preTokenizedSnippet ?? this.createCachedGroundingSnippet(boundedSnippet);
    const { normalized: snippetNormalized, tokens: snippetTokens } = snipTokResult;
    if (citedTokens.length === 0 || citedTokens.length > snippetTokens.length) {
      return null;
    }
    const citedUrlSpans = this.extractNormalizedUrlSpans(citedNormalized);
    const getSnippetUrlSpans = (): NormalizedUrlSpan[] => {
      if (!snipTokResult.urlSpans) {
        snipTokResult.urlSpans = this.extractNormalizedUrlSpans(snippetNormalized);
      }
      return snipTokResult.urlSpans;
    };
    const getSnippetCombinedUrlSpans = (): NormalizedUrlSpan[] => {
      if (!snipTokResult.combinedUrlSpans) {
        const explicit = getSnippetUrlSpans();
        const schemeless = this.extractSchemelessUrlSpans(snippetNormalized, explicit);
        snipTokResult.combinedUrlSpans =
          schemeless.length === 0
            ? explicit
            : [...explicit, ...schemeless].sort((a, b) => a.start - b.start);
      }
      return snipTokResult.combinedUrlSpans;
    };

    const unitCaseKeysMatch = (
      snipTok: (typeof snippetTokens)[number],
      citedTok: (typeof citedTokens)[number],
      isFirstCitedToken: boolean,
    ): boolean => {
      if (snipTok.unitCaseKey === citedTok.unitCaseKey) return true;
      if (
        snipTok.bareBNeutralized &&
        (citedTok.unitCaseKey === '-byte' ||
          citedTok.unitCaseKey === '-bit' ||
          citedTok.unitCaseKey === 'bare-mega' ||
          citedTok.unitCaseKey === 'bare-milli')
      ) {
        return true;
      }
      if (isFirstCitedToken && citedTok.unitCaseKey === null && snipTok.unitCaseKey !== null) {
        return canonicalUnitCaseKey(citedTok.rawValue, true, true) === snipTok.unitCaseKey;
      }
      return false;
    };

    const getSnippetQuotedLineSpans = (): ReadonlyArray<QuotedLineSpan> => {
      if (!snipTokResult.quotedLineSpans) {
        snipTokResult.quotedLineSpans = extractQuotedLineSpans(snippetNormalized);
      }
      return snipTokResult.quotedLineSpans;
    };
    const getSnippetJsonSpans = (): JsonSpan[] => {
      if (!snipTokResult.jsonSpans) {
        snipTokResult.jsonSpans = extractJsonSpans(snippetNormalized, { allowTruncated: true });
      }
      return snipTokResult.jsonSpans;
    };
    const getSpanLex = (sp: JsonSpan): JsonLexToken[] | null => {
      if (!snipTokResult.jsonSpanLexCache) {
        snipTokResult.jsonSpanLexCache = new WeakMap<JsonSpan, JsonLexToken[] | null>();
      }
      const cache = snipTokResult.jsonSpanLexCache;
      if (cache.has(sp)) {
        return cache.get(sp) ?? null;
      }
      const lex = lexJsonWithOffsets(
        snippetNormalized,
        sp.start,
        sp.lexEnd ?? sp.end,
        Boolean(sp.isTruncated),
      );
      cache.set(sp, lex);
      return lex;
    };
    const getSnippetTechnicalPathSpans = (): Array<{ start: number; end: number }> => {
      if (!snipTokResult.technicalPathSpans) {
        snipTokResult.technicalPathSpans = extractStandaloneTechnicalPathSpans(snippetNormalized);
      }
      return snipTokResult.technicalPathSpans;
    };
    const computeExpandedJsonBounds = (
      text: string,
      start: number,
      end: number,
      lo = 0,
      hi = text.length,
      includeContainers = true,
      candStartsWithContainer = false,
      candEndsWithContainer = false,
      expectedLeadingContainers?: string,
    ): { s: number; e: number } => {
      let s = start;
      let e = end;
      if (s > lo && text[s - 1] === '"') s -= 1;
      if (e < hi && text[e] === '"') e += 1;
      if (includeContainers) {
        if (candStartsWithContainer) {
          if (expectedLeadingContainers && expectedLeadingContainers.length > 0) {
            const curLead = /^[{[]+/.exec(text.slice(s, e))?.[0] ?? '';
            let need =
              expectedLeadingContainers.length > curLead.length &&
              expectedLeadingContainers.endsWith(curLead)
                ? expectedLeadingContainers.slice(
                    0,
                    expectedLeadingContainers.length - curLead.length,
                  )
                : '';
            while (s > lo && need.length > 0 && text[s - 1] === need[need.length - 1]) {
              s -= 1;
              need = need.slice(0, -1);
            }
            if (s > lo && text[s - 1] === '"') {
              s -= 1;
            }
          } else {
            while (s > lo && /[{["]/.test(text[s - 1]!)) s -= 1;
          }
        }
        if (candEndsWithContainer) {
          // Track unbalanced open containers inside text[s..e] so we consume ONLY the
          // exact closing delimiters needed instead of swallowing an outer object's `}`.
          const slice = text.slice(s, e);
          const openStack: string[] = [];
          let inStr = false;
          let esc = false;
          for (let i = 0; i < slice.length; i++) {
            const c = slice[i]!;
            if (inStr) {
              if (esc) esc = false;
              else if (c === '\\') esc = true;
              else if (c === '"') inStr = false;
              continue;
            }
            if (c === '"') inStr = true;
            else if (c === '{') openStack.push('}');
            else if (c === '[') openStack.push(']');
            else if ((c === '}' || c === ']') && openStack[openStack.length - 1] === c) {
              openStack.pop();
            }
          }
          while (e < hi && openStack.length > 0 && text[e] === openStack[openStack.length - 1]) {
            openStack.pop();
            e += 1;
          }
        }
      }
      return { s, e };
    };
    const expandJsonBoundaries = (
      text: string,
      start: number,
      end: number,
      lo = 0,
      hi = text.length,
      includeContainers = true,
      candStartsWithContainer = false,
      candEndsWithContainer = false,
      expectedLeadingContainers?: string,
    ): string => {
      const bounds = computeExpandedJsonBounds(
        text,
        start,
        end,
        lo,
        hi,
        includeContainers,
        candStartsWithContainer,
        candEndsWithContainer,
        expectedLeadingContainers,
      );
      return text.slice(bounds.s, bounds.e).trim();
    };
    const verifyJsonGrounding = (
      cNormalized: string,
      cRawText: string,
      cTokensRef: ReadonlyArray<GroundingToken>,
      cJsonSpans: ReadonlyArray<JsonSpan>,
      snipStart: number,
      snipEnd: number,
      citedStart: number,
      citedEnd: number,
      matchedSnipIndices: ReadonlyArray<number> | number,
      consumeBudget?: (cost: number) => boolean,
    ): boolean => {
      const sJsonSpans = getSnippetJsonSpans();
      if (cJsonSpans.length === 0 && sJsonSpans.length === 0) return true;
      const getSnipIdx = (k: number): number =>
        typeof matchedSnipIndices === 'number' ? matchedSnipIndices + k : matchedSnipIndices[k]!;
      const cHasAnyJsonSyntax = /[{}[\]":,]/.test(cRawText);
      const isExactTokenAlignedVerbatim = (): boolean => {
        if (cTokensRef.length === 0) return false;
        const firstIdx = getSnipIdx(0);
        const lastIdx = getSnipIdx(cTokensRef.length - 1);
        if (lastIdx - firstIdx + 1 !== cTokensRef.length) return false;
        const cTrimmed = cNormalized.trim();
        if (cTrimmed.length === 0) return false;
        const cTrimStart = cNormalized.indexOf(cTrimmed);
        if (cTrimStart < 0) return false;
        const prefixLen = cTokensRef[0]!.start - cTrimStart;
        const suffixLen = cTrimStart + cTrimmed.length - cTokensRef[cTokensRef.length - 1]!.end;
        if (prefixLen < 0 || suffixLen < 0) return false;
        const alignedStart = snippetTokens[firstIdx]!.start - prefixLen;
        const alignedEnd = snippetTokens[lastIdx]!.end + suffixLen;
        if (alignedStart < 0 || alignedEnd > snippetNormalized.length) return false;
        if (snippetNormalized.slice(alignedStart, alignedEnd) !== cTrimmed) return false;
        if (cRawText !== cNormalized) {
          if (
            boundedSnippet !== snippetNormalized ||
            boundedSnippet.slice(alignedStart, alignedEnd) !== cRawText.trim()
          ) {
            return false;
          }
        }
        // Do not bypass structural checks when a cross-property slice strips an unclipped quote boundary or clips a JSON object key.
        const startTok = snippetTokens[firstIdx]!;
        const startSpans = findOverlappingSpans(sJsonSpans, startTok.start, startTok.end);
        for (const sp of startSpans) {
          if (
            sp.exceededDepthLimit &&
            sp.lexEnd !== undefined &&
            startTok.end > sp.lexEnd &&
            cHasAnyJsonSyntax
          ) {
            return false;
          }
          const lex = getSpanLex(sp);
          if (!lex) return false;
          const range = findOverlappingLexRange(lex, startTok.start, startTok.end);
          for (let li = range.lo; li < range.hi; li += 1) {
            const t = lex[li]!;
            if (
              t.tok.startsWith('STR:') &&
              startTok.start > t.start &&
              startTok.end < t.end &&
              alignedStart > t.start &&
              alignedEnd >= t.end
            ) {
              const isJsonKey = li + 1 < lex.length && lex[li + 1]!.tok === ':';
              const unclippedLeft = !/[\p{L}\p{Nd}]/u.test(
                decodeJsonStringFragment(snippetNormalized.slice(t.start + 1, startTok.start)),
              );
              if (isJsonKey || unclippedLeft) {
                return false;
              }
            }
          }
        }
        const endTok = snippetTokens[lastIdx]!;
        const endSpans = findOverlappingSpans(sJsonSpans, endTok.start, endTok.end);
        for (const sp of endSpans) {
          if (
            sp.exceededDepthLimit &&
            sp.lexEnd !== undefined &&
            endTok.end > sp.lexEnd &&
            cHasAnyJsonSyntax
          ) {
            return false;
          }
          const lex = getSpanLex(sp);
          if (!lex) return false;
          const range = findOverlappingLexRange(lex, endTok.start, endTok.end);
          for (let li = range.lo; li < range.hi; li += 1) {
            const t = lex[li]!;
            if (t.tok.startsWith('TRUNC_NUM:') && alignedEnd < t.end) {
              return false;
            }
            if (
              t.tok.startsWith('STR:') &&
              endTok.start > t.start &&
              endTok.end < t.end &&
              alignedEnd < t.end &&
              alignedStart <= t.start
            ) {
              const isJsonKey = li + 1 < lex.length && lex[li + 1]!.tok === ':';
              const unclippedRight = !/[\p{L}\p{Nd}]/u.test(
                decodeJsonStringFragment(snippetNormalized.slice(endTok.end, t.end - 1)),
              );
              if (isJsonKey || unclippedRight) {
                return false;
              }
            }
          }
        }
        return true;
      };
      if (isExactTokenAlignedVerbatim()) return true;
      if (consumeBudget && !consumeBudget(4)) {
        return false;
      }
      let extSnipStart = snipStart;
      let extSnipEnd = snipEnd;
      const tokenlessGapHasSentenceBreak = (
        cGap: string,
        sGap: string,
        snipSpanStart: number,
        snipSpanEnd: number,
      ): { citedBreak: boolean; snipBreak: boolean } => {
        const insideSameJson = findEnclosingSpan(sJsonSpans, snipSpanStart, snipSpanEnd) !== null;
        if (insideSameJson && /^[\s{}[\]":,]+$/.test(sGap) && /^[\s{}[\]":,]+$/.test(cGap)) {
          return {
            citedBreak: /[.!?]/.test(cGap),
            snipBreak: /[.!?]/.test(sGap),
          };
        }
        return {
          citedBreak: /[.!?\n]/.test(cGap),
          snipBreak: /[.!?\n]/.test(sGap),
        };
      };
      let leadingTokenlessCited: JsonSpan[] = [];
      let chosenLead: Array<{ start: number; end: number }> = [];
      let trailingTokenlessCited: JsonSpan[] = [];
      let chosenTrail: Array<{ start: number; end: number }> = [];
      if (cJsonSpans.length > 0 && cTokensRef.length > 0) {
        leadingTokenlessCited = cJsonSpans.filter((cj) => cj.end <= cTokensRef[0]!.start);
        if (leadingTokenlessCited.length > 0) {
          const firstMatchIdx = getSnipIdx(0);
          const prevTokEnd = firstMatchIdx > 0 ? snippetTokens[firstMatchIdx - 1]!.end : 0;
          let leadCandidates: Array<{ start: number; end: number }> = findOverlappingSpans(
            sJsonSpans,
            prevTokEnd,
            snipStart,
          ).filter((sp) => sp.start >= prevTokEnd && sp.end <= snipStart);
          if (leadCandidates.length < leadingTokenlessCited.length) {
            const nestedLead: NestedJsonSpan[] = [];
            const leadOuter = findOverlappingSpans(sJsonSpans, prevTokEnd, snipStart);
            for (const sp of leadOuter) {
              for (
                let idx = findFirstNestedAtOrAfter(sp.nestedSpans, prevTokEnd);
                idx < sp.nestedSpans.length;
                idx += 1
              ) {
                const ns = sp.nestedSpans[idx]!;
                if (ns.start >= snipStart) break;
                if (consumeBudget && !consumeBudget(1)) return false;
                if (ns.end <= snipStart) {
                  nestedLead.push(ns);
                }
              }
            }
            nestedLead.sort((a, b) => a.start - b.start || b.end - a.end);
            const outerNestedLead: Array<{ start: number; end: number }> = [];
            for (const sp of nestedLead) {
              const prev = outerNestedLead[outerNestedLead.length - 1];
              if (!prev || sp.start >= prev.end) outerNestedLead.push(sp);
            }
            if (outerNestedLead.length >= leadingTokenlessCited.length) {
              leadCandidates = outerNestedLead;
            }
          }
          const candLead = leadCandidates.slice(-leadingTokenlessCited.length);
          if (candLead.length === leadingTokenlessCited.length) {
            let leadGapsMatch = true;
            for (let i = 0; i < candLead.length; i += 1) {
              const citedNext =
                i + 1 < leadingTokenlessCited.length
                  ? leadingTokenlessCited[i + 1]!.start
                  : cTokensRef[0]!.start;
              const snipNext = i + 1 < candLead.length ? candLead[i + 1]!.start : snipStart;
              const { citedBreak: citedHasBreak, snipBreak: snipHasBreak } =
                tokenlessGapHasSentenceBreak(
                  cNormalized.slice(leadingTokenlessCited[i]!.end, citedNext),
                  snippetNormalized.slice(candLead[i]!.end, snipNext),
                  candLead[i]!.start,
                  snipNext,
                );
              if (citedHasBreak !== snipHasBreak) {
                leadGapsMatch = false;
                break;
              }
            }
            if (leadGapsMatch) {
              chosenLead = candLead;
              extSnipStart = Math.min(extSnipStart, chosenLead[0]!.start);
            }
          }
        }
        const lastToken = cTokensRef[cTokensRef.length - 1]!;
        trailingTokenlessCited = cJsonSpans.filter((cj) => cj.start >= lastToken.end);
        if (trailingTokenlessCited.length > 0) {
          const lastMatchIdx = getSnipIdx(cTokensRef.length - 1);
          const nextTokStart =
            lastMatchIdx + 1 < snippetTokens.length
              ? snippetTokens[lastMatchIdx + 1]!.start
              : snippetNormalized.length;
          let trailCandidates: Array<{ start: number; end: number }> = findOverlappingSpans(
            sJsonSpans,
            snipEnd,
            nextTokStart,
          ).filter((sp) => sp.start >= snipEnd && sp.end <= nextTokStart);
          if (trailCandidates.length < trailingTokenlessCited.length) {
            const nestedTrail: NestedJsonSpan[] = [];
            const trailOuter = findOverlappingSpans(sJsonSpans, snipEnd, nextTokStart);
            for (const sp of trailOuter) {
              for (
                let idx = findFirstNestedAtOrAfter(sp.nestedSpans, snipEnd);
                idx < sp.nestedSpans.length;
                idx += 1
              ) {
                const ns = sp.nestedSpans[idx]!;
                if (ns.start >= nextTokStart) break;
                if (consumeBudget && !consumeBudget(1)) return false;
                if (ns.end <= nextTokStart) {
                  nestedTrail.push(ns);
                }
              }
            }
            nestedTrail.sort((a, b) => a.start - b.start || b.end - a.end);
            const outerNestedTrail: Array<{ start: number; end: number }> = [];
            for (const sp of nestedTrail) {
              const prev = outerNestedTrail[outerNestedTrail.length - 1];
              if (!prev || sp.start >= prev.end) outerNestedTrail.push(sp);
            }
            if (outerNestedTrail.length >= trailingTokenlessCited.length) {
              trailCandidates = outerNestedTrail;
            }
          }
          const candTrail = trailCandidates.slice(0, trailingTokenlessCited.length);
          if (candTrail.length === trailingTokenlessCited.length) {
            let trailGapsMatch = true;
            for (let i = 0; i < candTrail.length; i += 1) {
              const citedPrev = i === 0 ? lastToken.end : trailingTokenlessCited[i - 1]!.end;
              const snipPrev = i === 0 ? snipEnd : candTrail[i - 1]!.end;
              const { citedBreak: citedHasBreak, snipBreak: snipHasBreak } =
                tokenlessGapHasSentenceBreak(
                  cNormalized.slice(citedPrev, trailingTokenlessCited[i]!.start),
                  snippetNormalized.slice(snipPrev, candTrail[i]!.start),
                  snipPrev,
                  candTrail[i]!.end,
                );
              if (citedHasBreak !== snipHasBreak) {
                trailGapsMatch = false;
                break;
              }
            }
            if (trailGapsMatch) {
              chosenTrail = candTrail;
              extSnipEnd = Math.max(extSnipEnd, chosenTrail[chosenTrail.length - 1]!.end);
            }
          }
        }
      }
      const overlapping = findOverlappingSpans(sJsonSpans, extSnipStart, extSnipEnd);
      if (consumeBudget && overlapping.length > 0 && !consumeBudget(overlapping.length * 2)) {
        return false;
      }
      const hasStructChar = (s: string): boolean => /[{}[\]":,]/.test(s);
      const collapseWs = (s: string): string => s.replace(/\s+/g, '');
      const stripPrefixIgnoreWs = (text: string, prefix: string): string | null => {
        const p = collapseWs(prefix);
        if (p.length === 0) return text.trim();
        let pi = 0;
        let ti = 0;
        while (ti < text.length && pi < p.length) {
          if (/\s/.test(text[ti]!)) {
            ti += 1;
            continue;
          }
          if (text[ti] !== p[pi]) return null;
          ti += 1;
          pi += 1;
        }
        return pi === p.length ? text.slice(ti).trim() : null;
      };
      const stripSuffixIgnoreWs = (text: string, suffix: string): string | null => {
        const sfx = collapseWs(suffix);
        if (sfx.length === 0) return text.trim();
        let si = sfx.length - 1;
        let ti = text.length - 1;
        while (ti >= 0 && si >= 0) {
          if (/\s/.test(text[ti]!)) {
            ti -= 1;
            continue;
          }
          if (text[ti] !== sfx[si]) return null;
          ti -= 1;
          si -= 1;
        }
        return si < 0 ? text.slice(0, ti + 1).trim() : null;
      };
      if (cTokensRef.length > 0) {
        const firstMatchIdx = getSnipIdx(0);
        const prevTokEnd = firstMatchIdx > 0 ? snippetTokens[firstMatchIdx - 1]!.end : 0;
        const citedLeadBound =
          leadingTokenlessCited.length > 0 ? leadingTokenlessCited[0]!.start : cTokensRef[0]!.start;
        const snipLeadBound = chosenLead.length > 0 ? chosenLead[0]!.start : snipStart;
        const citedLead = cNormalized.slice(0, citedLeadBound).trim();
        if (/[{}[\]"]/.test(citedLead)) {
          const adjLeadSpans = findOverlappingSpans(sJsonSpans, prevTokEnd, snipLeadBound).filter(
            (sp) => sp.start >= prevTokEnd && sp.end <= snipLeadBound,
          );
          if (adjLeadSpans.length > 0) {
            const lastAdj = adjLeadSpans[adjLeadSpans.length - 1]!;
            const extAfter = snippetNormalized.slice(lastAdj.end, snipLeadBound).trim();
            const rem = stripSuffixIgnoreWs(citedLead, extAfter) ?? citedLead;
            if (hasStructChar(rem)) {
              const remLex = lexJsonSlice(rem);
              const adjLex =
                lexJsonSlice(snippetNormalized.slice(adjLeadSpans[0]!.start, lastAdj.end)) ??
                lexJsonSlice(snippetNormalized.slice(lastAdj.start, lastAdj.end));
              if (
                !remLex ||
                !adjLex ||
                remLex.length > adjLex.length ||
                !jsonLexMatches(adjLex.slice(adjLex.length - remLex.length), remLex)
              ) {
                return false;
              }
            }
          } else if (/[{}[\]]/.test(citedLead)) {
            const extSrc = snippetNormalized.slice(prevTokEnd, snipLeadBound).trim();
            if (!collapseWs(extSrc).endsWith(collapseWs(citedLead))) {
              return false;
            }
          }
        }
        if (
          leadingTokenlessCited.length > 0 &&
          chosenLead.length === leadingTokenlessCited.length
        ) {
          for (let i = 0; i < leadingTokenlessCited.length; i += 1) {
            const citedNext =
              i + 1 < leadingTokenlessCited.length
                ? leadingTokenlessCited[i + 1]!.start
                : cTokensRef[0]!.start;
            const snipNext = i + 1 < chosenLead.length ? chosenLead[i + 1]!.start : snipStart;
            const cGap = cNormalized.slice(leadingTokenlessCited[i]!.end, citedNext).trim();
            const sGap = snippetNormalized.slice(chosenLead[i]!.end, snipNext).trim();
            if (/[{}[\]"]/.test(cGap) || /[{}[\]"]/.test(sGap)) {
              const cGapLex = cGap.length === 0 ? [] : lexJsonSlice(cGap);
              const sGapLex = sGap.length === 0 ? [] : lexJsonSlice(sGap);
              if (
                !(cGapLex && sGapLex && jsonLexMatches(sGapLex, cGapLex)) &&
                collapseWs(sGap) !== collapseWs(cGap)
              ) {
                return false;
              }
            }
          }
        }
        const lastTokEnd = cTokensRef[cTokensRef.length - 1]!.end;
        const lastMatchIdx = getSnipIdx(cTokensRef.length - 1);
        const nextTokStart =
          lastMatchIdx + 1 < snippetTokens.length
            ? snippetTokens[lastMatchIdx + 1]!.start
            : snippetNormalized.length;
        const citedTrailBound =
          trailingTokenlessCited.length > 0
            ? trailingTokenlessCited[trailingTokenlessCited.length - 1]!.end
            : lastTokEnd;
        const snipTrailBound =
          chosenTrail.length > 0 ? chosenTrail[chosenTrail.length - 1]!.end : snipEnd;
        const citedTrail = cNormalized.slice(citedTrailBound).trim();
        if (/[{}[\]"]/.test(citedTrail)) {
          const adjTrailSpans = findOverlappingSpans(
            sJsonSpans,
            snipTrailBound,
            nextTokStart,
          ).filter((sp) => sp.start >= snipTrailBound && sp.end <= nextTokStart);
          if (adjTrailSpans.length > 0) {
            const firstAdj = adjTrailSpans[0]!;
            const extBefore = snippetNormalized.slice(snipTrailBound, firstAdj.start).trim();
            const rem = stripPrefixIgnoreWs(citedTrail, extBefore) ?? citedTrail;
            if (hasStructChar(rem)) {
              const remLex = lexJsonSlice(rem);
              const adjLex =
                lexJsonSlice(
                  snippetNormalized.slice(
                    firstAdj.start,
                    adjTrailSpans[adjTrailSpans.length - 1]!.end,
                  ),
                ) ?? lexJsonSlice(snippetNormalized.slice(firstAdj.start, firstAdj.end));
              if (
                !remLex ||
                !adjLex ||
                remLex.length > adjLex.length ||
                !jsonLexMatches(adjLex.slice(0, remLex.length), remLex)
              ) {
                return false;
              }
            }
          } else if (/[{}[\]]/.test(citedTrail)) {
            const extSrc = snippetNormalized.slice(snipTrailBound, nextTokStart).trim();
            if (!collapseWs(extSrc).startsWith(collapseWs(citedTrail))) {
              return false;
            }
          }
        }
        if (
          trailingTokenlessCited.length > 0 &&
          chosenTrail.length === trailingTokenlessCited.length
        ) {
          for (let i = 0; i < trailingTokenlessCited.length; i += 1) {
            const citedPrev = i === 0 ? lastTokEnd : trailingTokenlessCited[i - 1]!.end;
            const snipPrev = i === 0 ? snipEnd : chosenTrail[i - 1]!.end;
            const cGap = cNormalized.slice(citedPrev, trailingTokenlessCited[i]!.start).trim();
            const sGap = snippetNormalized.slice(snipPrev, chosenTrail[i]!.start).trim();
            if (/[{}[\]"]/.test(cGap) || /[{}[\]"]/.test(sGap)) {
              const cGapLex = cGap.length === 0 ? [] : lexJsonSlice(cGap);
              const sGapLex = sGap.length === 0 ? [] : lexJsonSlice(sGap);
              if (
                !(cGapLex && sGapLex && jsonLexMatches(sGapLex, cGapLex)) &&
                collapseWs(sGap) !== collapseWs(cGap)
              ) {
                return false;
              }
            }
          }
        }
      }
      const extractDelimSeq = (gap: string): string => gap.replace(/[^,:]/g, '');
      const verifyAlignedTokenDelimGaps = (
        cNorm: string,
        cToks: ReadonlyArray<GroundingToken>,
        firstK: number,
        lastK: number,
        getSnipIdxFn: (k: number) => number,
        outerLexRef?: ReadonlyArray<{ start: number; end: number; tok: string }>,
      ): boolean => {
        for (let k = firstK; k < lastK; k += 1) {
          const citedDelims = extractDelimSeq(cNorm.slice(cToks[k]!.end, cToks[k + 1]!.start));
          const sTokK = snippetTokens[getSnipIdxFn(k)]!;
          const sTokNext = snippetTokens[getSnipIdxFn(k + 1)]!;
          const srcDelims = extractDelimSeq(snippetNormalized.slice(sTokK.end, sTokNext.start));
          if (citedDelims !== srcDelims) {
            return false;
          }
          if (outerLexRef) {
            const range = findOverlappingLexRange(outerLexRef, sTokK.end, sTokNext.start);
            for (let li = range.lo; li < range.hi; li += 1) {
              const t = outerLexRef[li]!;
              if (t.tok !== ',' && t.tok !== ':') {
                return false;
              }
            }
          }
        }
        return true;
      };
      const extSrcBefore = (outer: JsonSpan): string => {
        const lo = Math.max(
          findPrevBoundaryEnd(snippetTokens, outer.start),
          findPrevBoundaryEnd(sJsonSpans, outer.start),
        );
        return snippetNormalized.slice(lo, outer.start).trim();
      };
      const extSrcAfter = (outer: JsonSpan): string => {
        const hi = Math.min(
          findNextBoundaryStart(snippetTokens, outer.end, snippetNormalized.length),
          findNextBoundaryStart(sJsonSpans, outer.end, snippetNormalized.length),
        );
        return snippetNormalized.slice(outer.end, hi).trim();
      };
      const srcGapBeforeOuter = (
        outer: JsonSpan,
        prevK: number,
        clampedByCompleteNeighbor: boolean,
      ): string => {
        if (clampedByCompleteNeighbor || prevK < 0) {
          return extSrcBefore(outer);
        }
        const prevEnd = snippetTokens[getSnipIdx(prevK)]!.end;
        return prevEnd <= outer.start
          ? snippetNormalized.slice(prevEnd, outer.start).trim()
          : extSrcBefore(outer);
      };
      const srcGapAfterOuter = (
        outer: JsonSpan,
        nextK: number,
        clampedByCompleteNeighbor: boolean,
      ): string => {
        if (clampedByCompleteNeighbor || nextK >= cTokensRef.length) {
          return extSrcAfter(outer);
        }
        const nextStart = snippetTokens[getSnipIdx(nextK)]!.start;
        return outer.end <= nextStart
          ? snippetNormalized.slice(outer.end, nextStart).trim()
          : extSrcAfter(outer);
      };
      const verifyGapsAroundMatchedSpans = (
        spans: ReadonlyArray<{ cj: JsonSpan; ms: NestedJsonSpan }>,
        rangeStart: number,
        rangeEnd: number,
        options?: {
          outerBound?: JsonSpan;
          outerBoundLex?: ReadonlyArray<{ start: number; end: number; tok: string }>;
          hasPrecedingToken?: boolean;
          hasFollowingToken?: boolean;
          srcBeforeOuter?: string;
          srcAfterOuter?: string;
        },
      ): boolean => {
        if (spans.length === 0) return true;
        const findContainingOuter = (
          ms: NestedJsonSpan,
        ): {
          outer: JsonSpan;
          outerLex: ReadonlyArray<{ start: number; end: number; tok: string }>;
        } | null => {
          if (
            options?.outerBound &&
            options?.outerBoundLex &&
            ms.start >= options.outerBound.start &&
            ms.end <= options.outerBound.end
          ) {
            return { outer: options.outerBound, outerLex: options.outerBoundLex };
          }
          for (const ov of overlapping) {
            if (ms.start >= ov.start && ms.end <= ov.end) {
              const lex = getSpanLex(ov);
              if (lex) return { outer: ov, outerLex: lex };
            }
          }
          return null;
        };
        let lead = cNormalized.slice(rangeStart, spans[0]!.cj.start).trim();
        const firstContaining = findContainingOuter(spans[0]!.ms);
        const firstIdx = firstContaining
          ? (() => {
              const idx = findFirstLexAtOrAfter(firstContaining.outerLex, spans[0]!.ms.start);
              return idx < firstContaining.outerLex.length ? idx : -1;
            })()
          : -1;
        if (options?.hasPrecedingToken) {
          if (firstContaining) {
            const extBefore = options.srcBeforeOuter ?? extSrcBefore(firstContaining.outer);
            if (extBefore.length > 0) {
              const stripped = stripPrefixIgnoreWs(lead, extBefore);
              if (stripped !== null) {
                lead = stripped;
              }
            }
          }
          let consumedLen = 0;
          if (hasStructChar(lead)) {
            if (!firstContaining) return false;
            const leadLex = lexJsonSlice(lead);
            if (
              !leadLex ||
              leadLex.length === 0 ||
              firstIdx < leadLex.length ||
              !jsonLexMatches(
                firstContaining.outerLex
                  .slice(firstIdx - leadLex.length, firstIdx)
                  .map((t) => t.tok),
                leadLex,
              )
            ) {
              return false;
            }
            consumedLen = leadLex.length;
          }
          if (
            firstContaining &&
            firstIdx >= 0 &&
            !firstContaining.outerLex
              .slice(0, firstIdx - consumedLen)
              .every((t) => t.tok === '{' || t.tok === '[')
          ) {
            return false;
          }
        } else if (hasStructChar(lead)) {
          if (!firstContaining) return false;
          const leadLex = lexJsonSlice(lead);
          const internalOk = Boolean(
            leadLex &&
              leadLex.length > 0 &&
              firstIdx >= leadLex.length &&
              jsonLexMatches(
                firstContaining.outerLex
                  .slice(firstIdx - leadLex.length, firstIdx)
                  .map((t) => t.tok),
                leadLex,
              ),
          );
          if (!internalOk) {
            const internalPrefix = snippetNormalized
              .slice(firstContaining.outer.start, spans[0]!.ms.start)
              .trim();
            const afterInternal =
              internalPrefix.length > 0 ? stripSuffixIgnoreWs(lead, internalPrefix) : lead;
            const extBefore = options?.srcBeforeOuter ?? extSrcBefore(firstContaining.outer);
            if (
              afterInternal === null ||
              collapseWs(afterInternal).length === 0 ||
              !collapseWs(extBefore).endsWith(collapseWs(afterInternal))
            ) {
              return false;
            }
          }
        }
        const lastPair = spans[spans.length - 1]!;
        let trail = cNormalized.slice(lastPair.cj.end, rangeEnd).trim();
        const lastContaining = findContainingOuter(lastPair.ms);
        const rawAfterIdx = lastContaining
          ? (() => {
              const idx = findFirstLexAtOrAfter(lastContaining.outerLex, lastPair.ms.end);
              return idx < lastContaining.outerLex.length ? idx : -1;
            })()
          : -1;
        const afterIdx = lastContaining
          ? rawAfterIdx === -1
            ? lastContaining.outerLex.length
            : rawAfterIdx
          : -1;
        if (options?.hasFollowingToken) {
          if (lastContaining) {
            const extAfter = options.srcAfterOuter ?? extSrcAfter(lastContaining.outer);
            if (extAfter.length > 0) {
              const stripped = stripSuffixIgnoreWs(trail, extAfter);
              if (stripped !== null) {
                trail = stripped;
              }
            }
          }
          let consumedLen = 0;
          if (hasStructChar(trail)) {
            if (!lastContaining) return false;
            const trailLex = lexJsonSlice(trail);
            if (
              !trailLex ||
              trailLex.length === 0 ||
              afterIdx + trailLex.length > lastContaining.outerLex.length ||
              !jsonLexMatches(
                lastContaining.outerLex
                  .slice(afterIdx, afterIdx + trailLex.length)
                  .map((t) => t.tok),
                trailLex,
              )
            ) {
              return false;
            }
            consumedLen = trailLex.length;
          }
          if (
            lastContaining &&
            afterIdx >= 0 &&
            !lastContaining.outerLex
              .slice(afterIdx + consumedLen)
              .every((t) => t.tok === '}' || t.tok === ']')
          ) {
            return false;
          }
        } else if (hasStructChar(trail)) {
          if (!lastContaining) return false;
          const trailLex = lexJsonSlice(trail);
          const internalOk = Boolean(
            trailLex &&
              trailLex.length > 0 &&
              afterIdx + trailLex.length <= lastContaining.outerLex.length &&
              jsonLexMatches(
                lastContaining.outerLex
                  .slice(afterIdx, afterIdx + trailLex.length)
                  .map((t) => t.tok),
                trailLex,
              ),
          );
          if (!internalOk) {
            const internalSuffix = snippetNormalized
              .slice(lastPair.ms.end, lastContaining.outer.end)
              .trim();
            const afterInternal =
              internalSuffix.length > 0 ? stripPrefixIgnoreWs(trail, internalSuffix) : trail;
            const extAfter = options?.srcAfterOuter ?? extSrcAfter(lastContaining.outer);
            if (
              afterInternal === null ||
              collapseWs(afterInternal).length === 0 ||
              !collapseWs(extAfter).startsWith(collapseWs(afterInternal))
            ) {
              return false;
            }
          }
        }
        for (let i = 0; i + 1 < spans.length; i += 1) {
          const betweenCited = cNormalized.slice(spans[i]!.cj.end, spans[i + 1]!.cj.start).trim();
          const betweenSource = snippetNormalized
            .slice(spans[i]!.ms.end, spans[i + 1]!.ms.start)
            .trim();
          const c1 = findContainingOuter(spans[i]!.ms);
          const c2 = findContainingOuter(spans[i + 1]!.ms);
          const sameOuter = Boolean(c1 && c2 && c1.outer === c2.outer);
          if (sameOuter) {
            const betweenCLex = betweenCited.length === 0 ? [] : lexJsonSlice(betweenCited);
            const betweenSLex = betweenSource.length === 0 ? [] : lexJsonSlice(betweenSource);
            if (!betweenCLex || !betweenSLex || !jsonLexMatches(betweenSLex, betweenCLex)) {
              return false;
            }
          } else if (hasStructChar(betweenCited)) {
            const betweenCLex = lexJsonSlice(betweenCited);
            const betweenSLex = betweenSource.length === 0 ? [] : lexJsonSlice(betweenSource);
            const lexOk = Boolean(
              betweenCLex && betweenSLex && jsonLexMatches(betweenSLex, betweenCLex),
            );
            if (!lexOk && collapseWs(betweenSource) !== collapseWs(betweenCited)) {
              return false;
            }
          } else if (/[{}[\]"]/.test(betweenSource)) {
            return false;
          }
        }
        return true;
      };
      const matchedSourceSpans: NestedJsonSpan[] = [];
      if (cJsonSpans.length > 0) {
        let prevMatchedSpanEnd = -1;
        for (const cj of cJsonSpans) {
          let firstK = -1;
          let lastK = -1;
          for (let k = 0; k < cTokensRef.length; k++) {
            const tok = cTokensRef[k]!;
            if (tok.start >= cj.start && tok.end <= cj.end) {
              if (firstK === -1) firstK = k;
              lastK = k;
            }
          }
          let chosen: NestedJsonSpan | undefined;
          if (firstK !== -1) {
            const firstSnipIdx = getSnipIdx(firstK);
            const lastSnipIdx = getSnipIdx(lastK);
            const snipTokStart = snippetTokens[firstSnipIdx]!.start;
            const snipTokEnd = snippetTokens[lastSnipIdx]!.end;
            const prevSnipTokEnd = firstSnipIdx > 0 ? snippetTokens[firstSnipIdx - 1]!.end : -1;
            const nextSnipTokStart =
              lastSnipIdx + 1 < snippetTokens.length
                ? snippetTokens[lastSnipIdx + 1]!.start
                : Number.POSITIVE_INFINITY;
            const minStart = Math.max(prevMatchedSpanEnd, prevSnipTokEnd);
            for (const sj of overlapping) {
              for (
                let idx = findFirstNestedAtOrAfter(sj.nestedSpans, minStart);
                idx < sj.nestedSpans.length;
                idx += 1
              ) {
                const ns = sj.nestedSpans[idx]!;
                if (ns.start > snipTokStart) break;
                if (consumeBudget && !consumeBudget(1)) return false;
                if (
                  ns.end >= snipTokEnd &&
                  ns.end <= nextSnipTokStart &&
                  ns.canonical === cj.canonical
                ) {
                  if (!chosen || ns.end < chosen.end) {
                    chosen = ns;
                  }
                }
              }
            }
          } else {
            let prevK = -1;
            let nextK = cTokensRef.length;
            for (let k = 0; k < cTokensRef.length; k++) {
              const tok = cTokensRef[k]!;
              if (tok.end <= cj.start) prevK = k;
              else if (tok.start >= cj.end && nextK === cTokensRef.length) nextK = k;
            }
            const boundStart = Math.max(
              prevMatchedSpanEnd,
              prevK >= 0 ? snippetTokens[getSnipIdx(prevK)]!.end : extSnipStart,
            );
            const boundEnd =
              nextK < cTokensRef.length ? snippetTokens[getSnipIdx(nextK)]!.start : extSnipEnd;
            for (const sj of overlapping) {
              for (
                let idx = findFirstNestedAtOrAfter(sj.nestedSpans, boundStart);
                idx < sj.nestedSpans.length;
                idx += 1
              ) {
                const ns = sj.nestedSpans[idx]!;
                if (ns.start >= boundEnd) break;
                if (consumeBudget && !consumeBudget(1)) return false;
                if (ns.end <= boundEnd && ns.canonical === cj.canonical) {
                  if (!chosen || ns.end < chosen.end) {
                    chosen = ns;
                  }
                }
              }
            }
          }
          if (!chosen) return false;
          matchedSourceSpans.push(chosen);
          prevMatchedSpanEnd = chosen.end;
        }
        // Only short-circuit when every cited token lies inside verified JSON containers;
        // mixed container + partial property slices (e.g. `"active":"true","id":[1]`) must
        // continue into full lexical type/case verification over the remaining JSON fragments.
        const allTokensCovered = cTokensRef.every((tok) =>
          cJsonSpans.some((cj) => tok.start >= cj.start && tok.end <= cj.end),
        );
        if (allTokensCovered) {
          const paired = cJsonSpans.map((cj, i) => ({ cj, ms: matchedSourceSpans[i]! }));
          return verifyGapsAroundMatchedSpans(paired, 0, cNormalized.length, {
            hasPrecedingToken: false,
            hasFollowingToken: false,
          });
        }
      }
      if (overlapping.length === 0) return true;
      const rawTrimmed = cRawText.trim();
      let cachedRawDirectLex: string[] | null | undefined;
      const getRawDirectLex = (): string[] | null => {
        if (cachedRawDirectLex === undefined) {
          cachedRawDirectLex = lexJsonSlice(rawTrimmed) ?? lexRelaxedJsonSlice(rawTrimmed);
        }
        return cachedRawDirectLex;
      };
      const rawQuotedSet =
        cRawText !== cNormalized ? new Set(extractRawQuotedStrings(cRawText)) : null;
      const isStructuredLexTok = (tok: string): boolean =>
        tok === ':' ||
        tok === '{' ||
        tok === '}' ||
        tok === '[' ||
        tok === ']' ||
        tok.startsWith('PRIM:') ||
        tok.startsWith('NUM:') ||
        tok.startsWith('TRUNC_NUM:');
      for (const outer of overlapping) {
        const outerLex = getSpanLex(outer);
        if (
          outer.exceededDepthLimit &&
          outer.lexEnd !== undefined &&
          Math.min(outer.end, extSnipEnd) > outer.lexEnd &&
          cHasAnyJsonSyntax
        ) {
          return false;
        }
        let firstOuterK = -1;
        let lastOuterK = -1;
        let allOuterTokensVerified = true;
        for (let k = 0; k < cTokensRef.length; k++) {
          const st = snippetTokens[getSnipIdx(k)]!;
          if (st.end <= outer.start || st.start >= outer.end) continue;
          if (firstOuterK === -1) firstOuterK = k;
          lastOuterK = k;
          const ct = cTokensRef[k]!;
          const coveredInSource = matchedSourceSpans.some(
            (ms) => st.start >= ms.start && st.end <= ms.end,
          );
          const coveredInCited = cJsonSpans.some((cj) => ct.start >= cj.start && ct.end <= cj.end);
          if (!coveredInSource || !coveredInCited) {
            allOuterTokensVerified = false;
          }
        }
        if (firstOuterK === -1) {
          if (matchedSourceSpans.some((ms) => ms.start <= outer.start && ms.end >= outer.end)) {
            continue;
          }
          if (outer.start >= extSnipStart && outer.end <= extSnipEnd) {
            return false;
          }
          const sRangeStart = Math.max(outer.start, extSnipStart);
          const sRangeEnd = Math.min(outer.end, extSnipEnd);
          const sExpanded = expandJsonBoundaries(
            snippetNormalized,
            sRangeStart,
            sRangeEnd,
            outer.start,
            outer.end,
            /[{}[\]]/.test(cRawText),
            /^[{[]/.test(rawTrimmed),
            /[}\]]$/.test(rawTrimmed),
          );
          const sLex = lexJsonSlice(sExpanded);
          if (!sLex) {
            if (outerLex) {
              const sRange = findOverlappingLexRange(outerLex, sRangeStart, sRangeEnd);
              for (let li = sRange.lo; li < sRange.hi; li += 1) {
                const tok = outerLex[li]!.tok;
                if (
                  isStructuredLexTok(tok) ||
                  (tok.startsWith('TRUNC_STR:') && /[{}[\]":,]/.test(cRawText))
                ) {
                  return false;
                }
              }
            }
            continue;
          }
          if (!(sLex.includes(':') || /[{}[\]"]/.test(cRawText))) continue;
          let cLex: string[] | null = null;
          let usedRawDirect = false;
          if (cNormalized === citedNormalized) {
            cLex = getRawDirectLex();
            if (cLex) usedRawDirect = true;
          }
          if (!cLex) {
            const cExpanded = expandJsonBoundaries(
              cNormalized,
              citedStart,
              citedEnd,
              0,
              cNormalized.length,
              /[{}[\]]/.test(cRawText),
              /^[{[]/.test(cNormalized.slice(citedStart, citedEnd).trim()),
              /[}\]]$/.test(cNormalized.slice(citedStart, citedEnd).trim()),
            );
            cLex = lexJsonSlice(cExpanded) ?? lexRelaxedJsonSlice(cExpanded);
            if (cLex && !usedRawDirect && rawQuotedSet) {
              for (let i = 0; i < sLex.length; i++) {
                const st = sLex[i]!;
                if (
                  st.startsWith('STR:') &&
                  sLex[i + 1] !== ':' &&
                  !rawQuotedSet.has(st.slice(4))
                ) {
                  return false;
                }
              }
            }
          }
          if (!cLex || !jsonLexMatches(sLex, cLex)) return false;
          continue;
        }
        if (allOuterTokensVerified) {
          const outerPairs: Array<{ cj: JsonSpan; ms: NestedJsonSpan }> = [];
          for (let i = 0; i < cJsonSpans.length && i < matchedSourceSpans.length; i += 1) {
            const ms = matchedSourceSpans[i]!;
            if (ms.start >= outer.start && ms.end <= outer.end) {
              outerPairs.push({ cj: cJsonSpans[i]!, ms });
            }
          }
          let outerCLo = firstOuterK > 0 ? cTokensRef[firstOuterK - 1]!.end : 0;
          let outerCHi =
            lastOuterK + 1 < cTokensRef.length
              ? cTokensRef[lastOuterK + 1]!.start
              : cNormalized.length;
          let outerLoClamped = false;
          let outerHiClamped = false;
          if (outerPairs.length > 0) {
            const firstPairStart = outerPairs[0]!.cj.start;
            const lastPairEnd = outerPairs[outerPairs.length - 1]!.cj.end;
            for (const cj of cJsonSpans) {
              if (cj.end <= firstPairStart && cj.end >= outerCLo) {
                outerCLo = cj.end;
                outerLoClamped = true;
              }
              if (cj.start >= lastPairEnd && cj.start <= outerCHi) {
                outerCHi = cj.start;
                outerHiClamped = true;
              }
            }
          }
          const srcBeforeOuter = srcGapBeforeOuter(outer, firstOuterK - 1, outerLoClamped);
          const srcAfterOuter = srcGapAfterOuter(outer, lastOuterK + 1, outerHiClamped);
          if (
            !verifyGapsAroundMatchedSpans(outerPairs, outerCLo, outerCHi, {
              outerBound: outer,
              outerBoundLex: outerLex ?? undefined,
              hasPrecedingToken: firstOuterK > 0,
              hasFollowingToken: lastOuterK + 1 < cTokensRef.length,
              srcBeforeOuter,
              srcAfterOuter,
            })
          ) {
            return false;
          }
          continue;
        }
        const wholeCitationInOuter = firstOuterK === 0 && lastOuterK === cTokensRef.length - 1;
        let sSubStart = Math.max(outer.start, snippetTokens[getSnipIdx(firstOuterK)]!.start);
        let sSubEnd = Math.min(outer.end, snippetTokens[getSnipIdx(lastOuterK)]!.end);
        for (let i = 0; i < cJsonSpans.length && i < matchedSourceSpans.length; i += 1) {
          const ms = matchedSourceSpans[i]!;
          if (ms.start >= outer.start && ms.end <= outer.end) {
            if (ms.start < sSubStart) sSubStart = ms.start;
            if (ms.end > sSubEnd) sSubEnd = ms.end;
          }
        }
        let subStart = wholeCitationInOuter ? citedStart : cTokensRef[firstOuterK]!.start;
        let subEnd = wholeCitationInOuter ? citedEnd : cTokensRef[lastOuterK]!.end;
        for (let i = 0; i < cJsonSpans.length && i < matchedSourceSpans.length; i += 1) {
          const cj = cJsonSpans[i]!;
          const ms = matchedSourceSpans[i]!;
          if (ms.start >= outer.start && ms.end <= outer.end) {
            if (cj.start < subStart) subStart = cj.start;
            if (cj.end > subEnd) subEnd = cj.end;
          }
        }
        let cLo = 0;
        let cHi = cNormalized.length;
        let cLoClamped = false;
        let cHiClamped = false;
        if (!wholeCitationInOuter) {
          cLo = firstOuterK > 0 ? cTokensRef[firstOuterK - 1]!.end : 0;
          cHi =
            lastOuterK + 1 < cTokensRef.length
              ? cTokensRef[lastOuterK + 1]!.start
              : cNormalized.length;
          for (let i = 0; i < cJsonSpans.length && i < matchedSourceSpans.length; i += 1) {
            const cj = cJsonSpans[i]!;
            const ms = matchedSourceSpans[i]!;
            if (ms.end <= outer.start && cj.end <= subStart && cj.end >= cLo) {
              cLo = cj.end;
              cLoClamped = true;
            }
            if (ms.start >= outer.end && cj.start >= subEnd && cj.start <= cHi) {
              cHi = cj.start;
              cHiClamped = true;
            }
          }
        }
        const sSpanStart = wholeCitationInOuter
          ? Math.min(Math.max(outer.start, extSnipStart), sSubStart)
          : sSubStart;
        const sSpanEnd = wholeCitationInOuter
          ? Math.max(Math.min(outer.end, extSnipEnd), sSubEnd)
          : sSubEnd;
        const overlapRange = outerLex
          ? findOverlappingLexRange(outerLex, sSpanStart, sSpanEnd)
          : { lo: 0, hi: 0 };
        const firstLex =
          outerLex && overlapRange.hi > overlapRange.lo ? outerLex[overlapRange.lo] : undefined;
        const lastLex =
          outerLex && overlapRange.hi > overlapRange.lo ? outerLex[overlapRange.hi - 1] : undefined;
        const leadingClipped = Boolean(
          firstLex &&
            firstLex.tok.startsWith('STR:') &&
            sSpanStart > firstLex.start + 1 &&
            /[\p{L}\p{Nd}]/u.test(
              decodeJsonStringFragment(snippetNormalized.slice(firstLex.start + 1, sSpanStart)),
            ),
        );
        const trailingClipped = Boolean(
          lastLex &&
            lastLex.tok.startsWith('STR:') &&
            sSpanEnd < lastLex.end - 1 &&
            /[\p{L}\p{Nd}]/u.test(
              decodeJsonStringFragment(snippetNormalized.slice(sSpanEnd, lastLex.end - 1)),
            ),
        );
        if (outerLex && (leadingClipped || trailingClipped)) {
          const JSON_STRUCT_DELIM_RE = /[{}[\]:,]/;
          const hasJsonSyntax = /["{}[\]:,]/.test(cRawText);
          const hasUnescapedQuote = (s: string): boolean => {
            let esc = false;
            for (let idx = 0; idx < s.length; idx += 1) {
              const ch = s[idx]!;
              if (esc) {
                esc = false;
              } else if (ch === '\\') {
                esc = true;
              } else if (ch === '"') {
                return true;
              }
            }
            return false;
          };
          const firstLexIdx = firstLex && overlapRange.hi > overlapRange.lo ? overlapRange.lo : -1;
          const lastLexIdx =
            lastLex && overlapRange.hi > overlapRange.lo ? overlapRange.hi - 1 : -1;
          const firstIsKey = Boolean(
            firstLex &&
              firstLex.tok.startsWith('STR:') &&
              firstLexIdx >= 0 &&
              firstLexIdx + 1 < outerLex.length &&
              outerLex[firstLexIdx + 1]!.tok === ':',
          );
          const lastIsKey = Boolean(
            lastLex &&
              lastLex.tok.startsWith('STR:') &&
              lastLexIdx >= 0 &&
              lastLexIdx + 1 < outerLex.length &&
              outerLex[lastLexIdx + 1]!.tok === ':',
          );
          if (firstLex && firstLex === lastLex && firstLex.tok.startsWith('STR:')) {
            const leadGap = cNormalized.slice(cLo, cTokensRef[firstOuterK]!.start);
            const trailGap = cNormalized.slice(cTokensRef[lastOuterK]!.end, cHi);
            if (leadingClipped && firstIsKey && /["{}[\]:,]/.test(trailGap)) return false;
            if (trailingClipped && lastIsKey && /["{}[\]:,]/.test(leadGap)) return false;
            if (leadingClipped) {
              const firstSnipIdx = getSnipIdx(firstOuterK);
              const srcBeforeLimit = Math.max(
                firstLex.start + 1,
                firstSnipIdx > 0 ? snippetTokens[firstSnipIdx - 1]!.end : firstLex.start + 1,
              );
              const srcHeadInside = snippetNormalized.slice(
                srcBeforeLimit,
                snippetTokens[firstSnipIdx]!.start,
              );
              if (hasUnescapedQuote(leadGap)) return false;
              if (JSON_STRUCT_DELIM_RE.test(leadGap)) {
                if (
                  leadGap.trim().length === 0 ||
                  !srcHeadInside.trimEnd().endsWith(leadGap.trim())
                ) {
                  return false;
                }
              } else if (
                hasJsonSyntax &&
                leadGap.trim().length > 0 &&
                !srcHeadInside.trimEnd().endsWith(leadGap.trim())
              ) {
                return false;
              }
            } else if (JSON_STRUCT_DELIM_RE.test(leadGap)) {
              if (lastLexIdx <= 0) return false;
              const srcLead = snippetNormalized.slice(
                firstLex.start,
                snippetTokens[getSnipIdx(firstOuterK)]!.start,
              );
              if (!leadGap.endsWith(srcLead)) return false;
              const beforeOpen = leadGap.slice(0, leadGap.length - srcLead.length).trim();
              const beforeLex = lexJsonSlice(beforeOpen);
              if (
                !beforeLex ||
                beforeLex.length === 0 ||
                beforeLex.length > lastLexIdx ||
                !jsonLexMatches(
                  outerLex.slice(lastLexIdx - beforeLex.length, lastLexIdx).map((t) => t.tok),
                  beforeLex,
                )
              ) {
                return false;
              }
            } else {
              const srcLead = snippetNormalized.slice(
                firstLex.start,
                snippetTokens[getSnipIdx(firstOuterK)]!.start,
              );
              const srcLeadInside = srcLead.slice(1);
              const trimmedLead = leadGap.trim();
              if (hasUnescapedQuote(trimmedLead)) {
                if (leadGap.trimStart() !== srcLead) return false;
              } else if (hasJsonSyntax && trimmedLead.length > 0) {
                if (!srcLeadInside.trimEnd().endsWith(trimmedLead)) return false;
              }
            }
            if (trailingClipped) {
              const lastSnipIdx = getSnipIdx(lastOuterK);
              const srcAfterLimit = Math.min(
                lastLex!.end - 1,
                lastSnipIdx + 1 < snippetTokens.length
                  ? snippetTokens[lastSnipIdx + 1]!.start
                  : lastLex!.end - 1,
              );
              const srcTailInside = snippetNormalized.slice(
                snippetTokens[lastSnipIdx]!.end,
                srcAfterLimit,
              );
              if (hasUnescapedQuote(trailGap)) return false;
              if (JSON_STRUCT_DELIM_RE.test(trailGap)) {
                if (
                  trailGap.trim().length === 0 ||
                  !srcTailInside.trimStart().startsWith(trailGap.trim())
                ) {
                  return false;
                }
              } else if (
                hasJsonSyntax &&
                trailGap.trim().length > 0 &&
                !srcTailInside.trimStart().startsWith(trailGap.trim())
              ) {
                return false;
              }
            } else if (JSON_STRUCT_DELIM_RE.test(trailGap)) {
              if (firstLexIdx < 0 || firstLexIdx + 1 >= outerLex.length) return false;
              const srcTrail = snippetNormalized.slice(
                snippetTokens[getSnipIdx(lastOuterK)]!.end,
                firstLex.end,
              );
              if (!trailGap.startsWith(srcTrail)) return false;
              const afterClose = trailGap.slice(srcTrail.length).trim();
              const afterLex = lexJsonSlice(afterClose);
              if (
                !afterLex ||
                afterLex.length === 0 ||
                firstLexIdx + 1 + afterLex.length > outerLex.length ||
                !jsonLexMatches(
                  outerLex
                    .slice(firstLexIdx + 1, firstLexIdx + 1 + afterLex.length)
                    .map((t) => t.tok),
                  afterLex,
                )
              ) {
                return false;
              }
            } else {
              const srcTrail = snippetNormalized.slice(
                snippetTokens[getSnipIdx(lastOuterK)]!.end,
                firstLex.end,
              );
              const srcTrailInside = srcTrail.slice(0, -1);
              const trimmedTrail = trailGap.trim();
              if (hasUnescapedQuote(trimmedTrail)) {
                if (trailGap.trimEnd() !== srcTrail) return false;
              } else if (hasJsonSyntax && trimmedTrail.length > 0) {
                if (!srcTrailInside.trimStart().startsWith(trimmedTrail)) return false;
              }
            }
            if (
              !verifyAlignedTokenDelimGaps(
                cNormalized,
                cTokensRef,
                firstOuterK,
                lastOuterK,
                getSnipIdx,
              )
            ) {
              return false;
            }
            continue;
          }
          if ((leadingClipped && firstIsKey) || (trailingClipped && lastIsKey)) return false;
          let lastHeadClippedK = -1;
          let headSrcTrail = '';
          if (leadingClipped && firstLex && firstLexIdx >= 0 && firstLexIdx + 1 < outerLex.length) {
            const firstSnipIdx = getSnipIdx(firstOuterK);
            const srcBeforeLimit = Math.max(
              firstLex.start + 1,
              firstSnipIdx > 0 ? snippetTokens[firstSnipIdx - 1]!.end : firstLex.start + 1,
            );
            const srcHeadInside = snippetNormalized.slice(
              srcBeforeLimit,
              snippetTokens[firstSnipIdx]!.start,
            );
            const headBeforeClip = cNormalized.slice(cLo, cTokensRef[firstOuterK]!.start);
            if (
              hasUnescapedQuote(headBeforeClip) ||
              (headBeforeClip.trim().length > 0 &&
                !srcHeadInside.trimEnd().endsWith(headBeforeClip.trim()))
            ) {
              return false;
            }
            for (let k = firstOuterK; k <= lastOuterK; k += 1) {
              if (snippetTokens[getSnipIdx(k)]!.end <= firstLex.end) {
                lastHeadClippedK = k;
              }
            }
            if (lastHeadClippedK !== -1) {
              if (
                !verifyAlignedTokenDelimGaps(
                  cNormalized,
                  cTokensRef,
                  firstOuterK,
                  lastHeadClippedK,
                  getSnipIdx,
                )
              ) {
                return false;
              }
              const nextSrc = outerLex[firstLexIdx + 1]!;
              headSrcTrail = snippetNormalized.slice(
                snippetTokens[getSnipIdx(lastHeadClippedK)]!.end,
                firstLex.end,
              );
              const nextTokStart =
                lastHeadClippedK + 1 < cTokensRef.length
                  ? cTokensRef[lastHeadClippedK + 1]!.start
                  : cHi;
              const gap = cNormalized.slice(cTokensRef[lastHeadClippedK]!.end, nextTokStart);
              if (
                !gap.startsWith(headSrcTrail) ||
                !gap.slice(headSrcTrail.length).trimStart().startsWith(nextSrc.tok)
              ) {
                return false;
              }
            }
          }
          let firstTailClippedK = -1;
          let tailSrcLead = '';
          if (trailingClipped && lastLex && lastLexIdx > 0) {
            const lastSnipIdx = getSnipIdx(lastOuterK);
            const srcAfterLimit = Math.min(
              lastLex.end - 1,
              lastSnipIdx + 1 < snippetTokens.length
                ? snippetTokens[lastSnipIdx + 1]!.start
                : lastLex.end - 1,
            );
            const srcTailInside = snippetNormalized.slice(
              snippetTokens[lastSnipIdx]!.end,
              srcAfterLimit,
            );
            const tailAfterClip = cNormalized.slice(cTokensRef[lastOuterK]!.end, cHi);
            if (
              hasUnescapedQuote(tailAfterClip) ||
              (tailAfterClip.trim().length > 0 &&
                !srcTailInside.trimStart().startsWith(tailAfterClip.trim()))
            ) {
              return false;
            }
            for (let k = firstOuterK; k <= lastOuterK; k += 1) {
              if (snippetTokens[getSnipIdx(k)]!.start >= lastLex.start) {
                firstTailClippedK = k;
                break;
              }
            }
            if (firstTailClippedK !== -1) {
              if (
                !verifyAlignedTokenDelimGaps(
                  cNormalized,
                  cTokensRef,
                  firstTailClippedK,
                  lastOuterK,
                  getSnipIdx,
                )
              ) {
                return false;
              }
              const prevSrc = outerLex[lastLexIdx - 1]!;
              tailSrcLead = snippetNormalized.slice(
                lastLex.start,
                snippetTokens[getSnipIdx(firstTailClippedK)]!.start,
              );
              const prevTokEnd =
                firstTailClippedK > 0 ? cTokensRef[firstTailClippedK - 1]!.end : cLo;
              const gap = cNormalized.slice(prevTokEnd, cTokensRef[firstTailClippedK]!.start);
              if (
                !gap.endsWith(tailSrcLead) ||
                !gap
                  .slice(0, gap.length - tailSrcLead.length)
                  .trimEnd()
                  .endsWith(prevSrc.tok)
              ) {
                return false;
              }
            }
          }
          const checkRawQuotedStrings = (lexTokens: ReadonlyArray<string>): boolean => {
            if (!rawQuotedSet) return true;
            for (let i = 0; i < lexTokens.length; i += 1) {
              const st = lexTokens[i]!;
              if (
                st.startsWith('STR:') &&
                lexTokens[i + 1] !== ':' &&
                !rawQuotedSet.has(st.slice(4))
              ) {
                return false;
              }
            }
            return true;
          };
          if (leadingClipped && trailingClipped) {
            if (lastHeadClippedK === -1 || firstTailClippedK === -1) return false;
            const midSourceStart = firstLex!.end;
            const midSourceEnd = lastLex!.start;
            const midCitedStart = cTokensRef[lastHeadClippedK]!.end + headSrcTrail.length;
            const midCitedEnd = cTokensRef[firstTailClippedK]!.start - tailSrcLead.length;
            if (midSourceEnd < midSourceStart || midCitedEnd < midCitedStart) return false;
            const midSource = snippetNormalized.slice(midSourceStart, midSourceEnd).trim();
            const midCited = cNormalized.slice(midCitedStart, midCitedEnd).trim();
            const midSLex = midSource.length === 0 ? [] : lexJsonSlice(midSource);
            const midCLex =
              midCited.length === 0
                ? []
                : (lexJsonSlice(midCited) ?? lexRelaxedJsonSlice(midCited));
            if (!midSLex || !midCLex || !jsonLexMatches(midSLex, midCLex)) {
              return false;
            }
            if (!checkRawQuotedStrings(midSLex)) return false;
            continue;
          }
          if (leadingClipped) {
            if (lastHeadClippedK === -1) return false;
            const midSource = snippetNormalized.slice(firstLex!.end, outer.end).trim();
            const midSLex = midSource.length === 0 ? [] : lexJsonSlice(midSource);
            const midCitedStart = cTokensRef[lastHeadClippedK]!.end + headSrcTrail.length;
            if (midCitedStart > cHi || !midSLex) return false;
            if (lastOuterK === cTokensRef.length - 1) {
              const midCited = cNormalized.slice(midCitedStart, cHi).trim();
              const midCLex =
                midCited.length === 0
                  ? []
                  : (lexJsonSlice(midCited) ?? lexRelaxedJsonSlice(midCited));
              if (!midCLex) {
                let bsCount = 0;
                for (let b = midCited.length - 2; b >= 0 && midCited[b] === '\\'; b -= 1) {
                  bsCount += 1;
                }
                if (midCited.endsWith('"') && bsCount % 2 === 0) {
                  const stripped = midCited.slice(0, -1).trim();
                  const strippedLex =
                    stripped.length === 0
                      ? []
                      : (lexJsonSlice(stripped) ?? lexRelaxedJsonSlice(stripped));
                  if (
                    strippedLex &&
                    strippedLex.length < midSLex.length &&
                    jsonLexMatches(midSLex.slice(0, strippedLex.length), strippedLex) &&
                    midSLex[strippedLex.length]!.startsWith('STR:') &&
                    checkRawQuotedStrings(midSLex.slice(0, strippedLex.length))
                  ) {
                    continue;
                  }
                }
                return false;
              }
              if (
                midCLex.length === 0 ||
                midCLex.length > midSLex.length ||
                !jsonLexMatches(midSLex.slice(0, midCLex.length), midCLex)
              ) {
                return false;
              }
              if (!checkRawQuotedStrings(midSLex.slice(0, midCLex.length))) return false;
            } else {
              const srcAfterOuter = srcGapAfterOuter(outer, lastOuterK + 1, cHiClamped);
              let midCited = cNormalized.slice(midCitedStart, cHi).trim();
              if (srcAfterOuter.length > 0) {
                const stripped = stripSuffixIgnoreWs(midCited, srcAfterOuter);
                if (stripped !== null) {
                  midCited = stripped;
                }
              }
              const midCLex =
                midCited.length === 0
                  ? []
                  : (lexJsonSlice(midCited) ?? lexRelaxedJsonSlice(midCited));
              if (
                !midCLex ||
                midCLex.length === 0 ||
                midCLex.length > midSLex.length ||
                !jsonLexMatches(midSLex.slice(0, midCLex.length), midCLex) ||
                !midSLex.slice(midCLex.length).every((t) => t === '}' || t === ']')
              ) {
                return false;
              }
              if (!checkRawQuotedStrings(midSLex.slice(0, midCLex.length))) return false;
            }
            continue;
          }
          if (firstTailClippedK === -1) return false;
          const midSource = snippetNormalized.slice(outer.start, lastLex!.start).trim();
          const midSLex = midSource.length === 0 ? [] : lexJsonSlice(midSource);
          const midCitedEnd = cTokensRef[firstTailClippedK]!.start - tailSrcLead.length;
          if (midCitedEnd < cLo || !midSLex) return false;
          if (firstOuterK === 0) {
            const midCited = cNormalized.slice(cLo, midCitedEnd).trim();
            const midCLex =
              midCited.length === 0
                ? []
                : (lexJsonSlice(midCited) ?? lexRelaxedJsonSlice(midCited));
            if (!midCLex) {
              if (midCited.startsWith('"')) {
                const stripped = midCited.slice(1).trim();
                const strippedLex =
                  stripped.length === 0
                    ? []
                    : (lexJsonSlice(stripped) ?? lexRelaxedJsonSlice(stripped));
                if (
                  strippedLex &&
                  strippedLex.length < midSLex.length &&
                  jsonLexMatches(midSLex.slice(midSLex.length - strippedLex.length), strippedLex) &&
                  midSLex[midSLex.length - strippedLex.length - 1]!.startsWith('STR:') &&
                  checkRawQuotedStrings(midSLex.slice(midSLex.length - strippedLex.length))
                ) {
                  continue;
                }
              }
              return false;
            }
            if (
              midCLex.length === 0 ||
              midCLex.length > midSLex.length ||
              !jsonLexMatches(midSLex.slice(midSLex.length - midCLex.length), midCLex)
            ) {
              return false;
            }
            if (!checkRawQuotedStrings(midSLex.slice(midSLex.length - midCLex.length)))
              return false;
          } else {
            const srcBeforeOuter = srcGapBeforeOuter(outer, firstOuterK - 1, cLoClamped);
            let midCited = cNormalized.slice(cLo, midCitedEnd).trim();
            if (srcBeforeOuter.length > 0) {
              const stripped = stripPrefixIgnoreWs(midCited, srcBeforeOuter);
              if (stripped !== null) {
                midCited = stripped;
              }
            }
            const midCLex =
              midCited.length === 0
                ? []
                : (lexJsonSlice(midCited) ?? lexRelaxedJsonSlice(midCited));
            if (
              !midCLex ||
              midCLex.length === 0 ||
              midCLex.length > midSLex.length ||
              !jsonLexMatches(midSLex.slice(midSLex.length - midCLex.length), midCLex) ||
              !midSLex
                .slice(0, midSLex.length - midCLex.length)
                .every((t) => t === '{' || t === '[')
            ) {
              return false;
            }
            if (!checkRawQuotedStrings(midSLex.slice(midSLex.length - midCLex.length)))
              return false;
          }
          continue;
        }
        if (
          firstLex &&
          firstLex === lastLex &&
          firstLex.tok.startsWith('STR:') &&
          (leadingClipped || trailingClipped)
        ) {
          continue;
        }
        let effSStart = sSpanStart;
        let effSEnd = sSpanEnd;
        const effSLo = outer.start;
        const effSHi = outer.end;
        let effCStart = subStart;
        let effCEnd = subEnd;
        const effCLo = cLo;
        const effCHi = cHi;
        const effFirstK = firstOuterK;
        const useWholeRaw = wholeCitationInOuter;
        const effOverlapRange = outerLex
          ? findOverlappingLexRange(
              outerLex,
              Math.max(effSLo, effSStart),
              Math.min(effSHi, effSEnd),
            )
          : { lo: 0, hi: 0 };
        const effFirstLex =
          outerLex && effOverlapRange.hi > effOverlapRange.lo
            ? outerLex[effOverlapRange.lo]
            : undefined;
        const effLastLex =
          outerLex && effOverlapRange.hi > effOverlapRange.lo
            ? outerLex[effOverlapRange.hi - 1]
            : undefined;
        if (!leadingClipped && effFirstLex && effFirstLex.tok.startsWith('STR:')) {
          effSStart = Math.min(effSStart, effFirstLex.start);
          const srcLeadPrefix = snippetNormalized.slice(
            effFirstLex.start,
            snippetTokens[getSnipIdx(effFirstK)]!.start,
          );
          if (srcLeadPrefix.length > 1) {
            const candCStart = cTokensRef[effFirstK]!.start - srcLeadPrefix.length;
            if (
              candCStart >= effCLo &&
              cNormalized.slice(candCStart, cTokensRef[effFirstK]!.start) === srcLeadPrefix
            ) {
              effCStart = Math.min(effCStart, candCStart);
            }
          }
        }
        if (!trailingClipped && effLastLex && effLastLex.tok.startsWith('STR:')) {
          effSEnd = Math.max(effSEnd, effLastLex.end);
          let scanStart = effCStart;
          if (scanStart > effCLo && cNormalized[scanStart - 1] === '"') {
            scanStart -= 1;
          }
          let inStr = false;
          let esc = false;
          for (let idx = scanStart; idx < effCEnd; idx += 1) {
            const ch = cNormalized[idx]!;
            if (inStr) {
              if (esc) esc = false;
              else if (ch === '\\') esc = true;
              else if (ch === '"') inStr = false;
            } else if (ch === '"') {
              inStr = true;
            }
          }
          if (inStr) {
            for (let idx = effCEnd; idx < effCHi; idx += 1) {
              const ch = cNormalized[idx]!;
              if (esc) esc = false;
              else if (ch === '\\') esc = true;
              else if (ch === '"') {
                effCEnd = idx + 1;
                break;
              }
            }
          }
        }
        if (effLastLex && effLastLex.tok.startsWith('TRUNC_NUM:')) {
          effSEnd = Math.max(effSEnd, effLastLex.end);
        }
        const cSliceText = useWholeRaw ? cRawText : cNormalized.slice(effCLo, effCHi);
        const cHasContainer = /[{}[\]]/.test(cSliceText);
        const candLeadSlice = useWholeRaw
          ? rawTrimmed
          : cNormalized.slice(effCStart, effCEnd).trim();
        const candLeadContainers = /^[{[]+/.exec(candLeadSlice)?.[0] ?? '';
        const sExpanded = expandJsonBoundaries(
          snippetNormalized,
          effSStart,
          effSEnd,
          effSLo,
          effSHi,
          cHasContainer,
          useWholeRaw ? /^[{[]/.test(rawTrimmed) : /^[{[]/.test(candLeadSlice),
          useWholeRaw ? /[}\]]$/.test(rawTrimmed) : /[}\]]$/.test(candLeadSlice),
          candLeadContainers,
        );
        const sLex = lexJsonSlice(sExpanded);
        if (!sLex) {
          if (outerLex) {
            for (let li = effOverlapRange.lo; li < effOverlapRange.hi; li += 1) {
              const tok = outerLex[li]!.tok;
              if (
                isStructuredLexTok(tok) ||
                (tok.startsWith('TRUNC_STR:') && /[{}[\]":,]/.test(cSliceText))
              ) {
                return false;
              }
            }
          }
          continue;
        }
        const isStructuredSlice =
          sLex.includes(':') ||
          /[{}[\]"]/.test(cSliceText) ||
          ((leadingClipped || trailingClipped) &&
            sLex.some((t) => t.startsWith('PRIM:') || t.startsWith('NUM:')));
        if (!isStructuredSlice) {
          if (effFirstLex && effLastLex) {
            if (
              !verifyAlignedTokenDelimGaps(
                cNormalized,
                cTokensRef,
                firstOuterK,
                lastOuterK,
                getSnipIdx,
                effFirstLex !== effLastLex ? (outerLex ?? undefined) : undefined,
              )
            ) {
              return false;
            }
            const firstLexIdx =
              effFirstLex && effOverlapRange.hi > effOverlapRange.lo ? effOverlapRange.lo : -1;
            const lastLexIdx =
              effLastLex && effOverlapRange.hi > effOverlapRange.lo ? effOverlapRange.hi - 1 : -1;
            let leadGap = cNormalized.slice(effCLo, cTokensRef[firstOuterK]!.start);
            if (firstOuterK > 0) {
              const srcBeforeOuter = srcGapBeforeOuter(outer, firstOuterK - 1, cLoClamped);
              if (srcBeforeOuter.length > 0) {
                const stripped = stripPrefixIgnoreWs(leadGap, srcBeforeOuter);
                if (stripped !== null) {
                  leadGap = stripped;
                }
              }
            }
            let leadConsumedLen = 0;
            if (/[,:]/.test(leadGap)) {
              let matchedLead = false;
              if (effFirstLex.tok.startsWith('STR:')) {
                const srcLeadInside = snippetNormalized.slice(
                  effFirstLex.start + 1,
                  snippetTokens[getSnipIdx(firstOuterK)]!.start,
                );
                if (srcLeadInside.trimEnd().endsWith(leadGap.trim())) {
                  matchedLead = true;
                }
              }
              if (!matchedLead) {
                const leadLex = lexJsonSlice(leadGap.trim());
                if (
                  !outerLex ||
                  !leadLex ||
                  leadLex.length === 0 ||
                  firstLexIdx < leadLex.length ||
                  !jsonLexMatches(
                    outerLex.slice(firstLexIdx - leadLex.length, firstLexIdx).map((t) => t.tok),
                    leadLex,
                  )
                ) {
                  return false;
                }
                leadConsumedLen = leadLex.length;
              }
            }
            if (
              firstOuterK > 0 &&
              outerLex &&
              firstLexIdx >= 0 &&
              !outerLex
                .slice(0, firstLexIdx - leadConsumedLen)
                .every((t) => t.tok === '{' || t.tok === '[')
            ) {
              return false;
            }
            let trailGap = cNormalized.slice(cTokensRef[lastOuterK]!.end, effCHi);
            if (lastOuterK + 1 < cTokensRef.length) {
              const srcAfterOuter = srcGapAfterOuter(outer, lastOuterK + 1, cHiClamped);
              if (srcAfterOuter.length > 0) {
                const stripped = stripSuffixIgnoreWs(trailGap, srcAfterOuter);
                if (stripped !== null) {
                  trailGap = stripped;
                }
              }
            }
            let trailConsumedLen = 0;
            if (/[,:]/.test(trailGap)) {
              let matchedTrail = false;
              if (effLastLex.tok.startsWith('STR:')) {
                const srcTrailInside = snippetNormalized.slice(
                  snippetTokens[getSnipIdx(lastOuterK)]!.end,
                  effLastLex.end - 1,
                );
                if (srcTrailInside.trimStart().startsWith(trailGap.trim())) {
                  matchedTrail = true;
                }
              }
              if (!matchedTrail) {
                const trailLex = lexJsonSlice(trailGap.trim());
                if (
                  !outerLex ||
                  !trailLex ||
                  trailLex.length === 0 ||
                  lastLexIdx < 0 ||
                  lastLexIdx + 1 + trailLex.length > outerLex.length ||
                  !jsonLexMatches(
                    outerLex
                      .slice(lastLexIdx + 1, lastLexIdx + 1 + trailLex.length)
                      .map((t) => t.tok),
                    trailLex,
                  )
                ) {
                  return false;
                }
                trailConsumedLen = trailLex.length;
              }
            }
            if (
              lastOuterK + 1 < cTokensRef.length &&
              outerLex &&
              lastLexIdx >= 0 &&
              !outerLex
                .slice(lastLexIdx + 1 + trailConsumedLen)
                .every((t) => t.tok === '}' || t.tok === ']')
            ) {
              return false;
            }
          }
          continue;
        }
        let cLex: string[] | null = null;
        let usedRawDirect = false;
        let cExpBounds: { s: number; e: number } | null = null;
        if (useWholeRaw && cNormalized === citedNormalized) {
          cLex = getRawDirectLex();
          if (cLex) usedRawDirect = true;
        }
        if (!cLex) {
          cExpBounds = computeExpandedJsonBounds(
            cNormalized,
            effCStart,
            effCEnd,
            effCLo,
            effCHi,
            cHasContainer,
            /^[{[]/.test(cNormalized.slice(effCStart, effCEnd).trim()),
            /[}\]]$/.test(cNormalized.slice(effCStart, effCEnd).trim()),
          );
          const cExpanded = cNormalized.slice(cExpBounds.s, cExpBounds.e).trim();
          cLex = lexJsonSlice(cExpanded) ?? lexRelaxedJsonSlice(cExpanded);
          if (cLex && !usedRawDirect && rawQuotedSet) {
            for (let i = 0; i < sLex.length; i++) {
              const st = sLex[i]!;
              if (st.startsWith('STR:') && sLex[i + 1] !== ':') {
                if (!rawQuotedSet.has(st.slice(4))) {
                  return false;
                }
              }
            }
          }
        }
        if (!cLex || !jsonLexMatches(sLex, cLex)) return false;
        if (!usedRawDirect && cExpBounds && outerLex && effFirstLex && effLastLex) {
          const srcBeforeOuter =
            firstOuterK > 0 ? srcGapBeforeOuter(outer, firstOuterK - 1, cLoClamped) : '';
          const srcAfterOuter =
            lastOuterK + 1 < cTokensRef.length
              ? srcGapAfterOuter(outer, lastOuterK + 1, cHiClamped)
              : '';
          const firstLexIdx = effOverlapRange.hi > effOverlapRange.lo ? effOverlapRange.lo : -1;
          const lastLexIdx = effOverlapRange.hi > effOverlapRange.lo ? effOverlapRange.hi - 1 : -1;
          let leadUnconsumed = cNormalized.slice(effCLo, cExpBounds.s).trim();
          if (srcBeforeOuter.length > 0) {
            const stripped = stripPrefixIgnoreWs(leadUnconsumed, srcBeforeOuter);
            if (stripped !== null) {
              leadUnconsumed = stripped;
            }
          }
          let leadConsumedLen = 0;
          if (hasStructChar(leadUnconsumed)) {
            const leadLex = lexJsonSlice(leadUnconsumed);
            if (
              !leadLex ||
              leadLex.length === 0 ||
              firstLexIdx < leadLex.length ||
              !jsonLexMatches(
                outerLex.slice(firstLexIdx - leadLex.length, firstLexIdx).map((t) => t.tok),
                leadLex,
              )
            ) {
              return false;
            }
            leadConsumedLen = leadLex.length;
          }
          if (
            firstOuterK > 0 &&
            firstLexIdx >= 0 &&
            !outerLex
              .slice(0, firstLexIdx - leadConsumedLen)
              .every((t) => t.tok === '{' || t.tok === '[')
          ) {
            return false;
          }
          let trailUnconsumed = cNormalized.slice(cExpBounds.e, effCHi).trim();
          if (srcAfterOuter.length > 0) {
            const stripped = stripSuffixIgnoreWs(trailUnconsumed, srcAfterOuter);
            if (stripped !== null) {
              trailUnconsumed = stripped;
            }
          }
          let trailConsumedLen = 0;
          if (hasStructChar(trailUnconsumed)) {
            const trailLex = lexJsonSlice(trailUnconsumed);
            if (
              !trailLex ||
              trailLex.length === 0 ||
              lastLexIdx < 0 ||
              lastLexIdx + 1 + trailLex.length > outerLex.length ||
              !jsonLexMatches(
                outerLex.slice(lastLexIdx + 1, lastLexIdx + 1 + trailLex.length).map((t) => t.tok),
                trailLex,
              )
            ) {
              return false;
            }
            trailConsumedLen = trailLex.length;
          }
          if (
            lastOuterK + 1 < cTokensRef.length &&
            lastLexIdx >= 0 &&
            !outerLex
              .slice(lastLexIdx + 1 + trailConsumedLen)
              .every((t) => t.tok === '}' || t.tok === ']')
          ) {
            return false;
          }
        }
      }
      return true;
    };

    const runMatch = (
      cNormalized: string,
      cTokens: typeof citedTokens,
      cUrlSpans: ReadonlyArray<NormalizedUrlSpan>,
    ): { verbatim: boolean; overlap: number } | null => {
      // O(M) token-set prefilter rejects immediately when any cited token is absent from snippet.
      const m = cTokens.length;
      const n = snippetTokens.length;
      for (let j = 0; j < m; j++) {
        if (!snipTokResult.tokenSet.has(cTokens[j]!.value)) {
          return null;
        }
      }
      const cJsonSpans = extractJsonSpans(cNormalized);
      const snippetPathSpans = getSnippetTechnicalPathSpans();
      const citedPathSpans = extractStandaloneTechnicalPathSpans(cNormalized);

      const snippetCombinedUrlSpans = getSnippetCombinedUrlSpans();
      let cachedSchemelessSpans: NormalizedUrlSpan[] | undefined;
      const getCombinedCitedUrlSpans = (): ReadonlyArray<NormalizedUrlSpan> => {
        if (!cachedSchemelessSpans) {
          cachedSchemelessSpans = this.extractSchemelessUrlSpans(cNormalized, cUrlSpans);
        }
        return cachedSchemelessSpans.length === 0
          ? cUrlSpans
          : [...cUrlSpans, ...cachedSchemelessSpans].sort((a, b) => a.start - b.start);
      };

      const verifyUrlAndPathCase = (
        matchStart: number,
        matchEnd: number,
        matchedSnipIndices: ReadonlyArray<number> | number,
      ): boolean => {
        const citedCombined = getCombinedCitedUrlSpans();
        if (snippetCombinedUrlSpans.length === 0) {
          return citedCombined.length === 0;
        }
        const inRange = snippetCombinedUrlSpans.filter(
          (su) => su.end > matchStart && su.start < matchEnd,
        );
        if (inRange.length === 0) {
          return citedCombined.length === 0;
        }
        if (!this.urlSpansMatchInRange(citedCombined, inRange, matchStart, matchEnd)) {
          return false;
        }
        return this.pathCaseMatchesInRange(
          snippetTokens,
          cTokens,
          matchedSnipIndices,
          cUrlSpans,
          inRange,
        );
      };

      const isJsonFormattingNewlineMismatch = (
        prevSnipTok: GroundingToken,
        snipTok: GroundingToken,
        prevCitedTok: GroundingToken,
        citedTok: GroundingToken,
      ): boolean => {
        const sJsonSpans = getSnippetJsonSpans();
        if (sJsonSpans.length === 0) return false;
        const enclosing = findEnclosingSpan(sJsonSpans, prevSnipTok.start, snipTok.end);
        if (!enclosing) return false;
        const sGap = snippetNormalized.slice(prevSnipTok.end, snipTok.start);
        const cGap = cNormalized.slice(prevCitedTok.end, citedTok.start);
        if (!/\r?\n/.test(sGap) && !/\r?\n/.test(cGap)) return false;
        if (!/^[\s{}[\]":,]+$/.test(sGap) || !/^[\s{}[\]":,]+$/.test(cGap)) return false;
        if (!/\r?\n/.test(sGap)) {
          const lex = getSpanLex(enclosing);
          if (lex) {
            const range = findOverlappingLexRange(lex, prevSnipTok.start, snipTok.end);
            for (let li = range.lo; li < range.hi; li += 1) {
              const t = lex[li]!;
              if (t.tok.startsWith('STR:') && t.start < prevSnipTok.start && t.end > snipTok.end) {
                return false;
              }
            }
          }
        }
        return true;
      };

      const verifyFallbackDelimAlignment = (
        cNorm: string,
        cToks: ReadonlyArray<GroundingToken>,
        matchedSnipIndices: ReadonlyArray<number> | number,
      ): boolean => {
        if (!enforceDelimAlignment) return true;
        const getSnipIdxFn = (k: number): number =>
          typeof matchedSnipIndices === 'number' ? matchedSnipIndices + k : matchedSnipIndices[k]!;
        for (let k = 0; k < m - 1; k += 1) {
          const citedDelims = cNorm.slice(cToks[k]!.end, cToks[k + 1]!.start).replace(/[^,:]/g, '');
          const sTokK = snippetTokens[getSnipIdxFn(k)]!;
          const sTokNext = snippetTokens[getSnipIdxFn(k + 1)]!;
          const srcDelims = snippetNormalized
            .slice(sTokK.end, sTokNext.start)
            .replace(/[^,:]/g, '');
          if (citedDelims !== srcDelims) {
            return false;
          }
        }
        const leadGap = cNorm.slice(0, cToks[0]!.start);
        if (/[,:]/.test(leadGap)) {
          const srcLead = snippetNormalized.slice(0, snippetTokens[getSnipIdxFn(0)]!.start);
          if (!srcLead.trimEnd().endsWith(leadGap.trim())) {
            return false;
          }
        }
        const trailGap = cNorm.slice(cToks[m - 1]!.end);
        if (/[,:]/.test(trailGap)) {
          const srcTrail = snippetNormalized.slice(snippetTokens[getSnipIdxFn(m - 1)]!.end);
          if (!srcTrail.trimStart().startsWith(trailGap.trim())) {
            return false;
          }
        }
        return true;
      };

      // Pass 1: linear-time KMP exact contiguous token-sequence match preserving boundaries, units, bullets, operators, signs, currencies, and digits.
      const pass1Budget = { remaining: GROUNDING_PASS1_PER_CITATION_OPS };
      const consumePass1Budget = (cost: number): boolean => {
        pass1Budget.remaining -= cost;
        return pass1Budget.remaining >= 0;
      };
      const lps = new Int32Array(m);
      for (let i = 1, len = 0; i < m; ) {
        if (cTokens[i]!.value === cTokens[len]!.value) {
          lps[i++] = ++len;
        } else if (len > 0) {
          len = lps[len - 1]!;
        } else {
          lps[i++] = 0;
        }
      }
      for (let i = 0, j = 0; i < n; ) {
        if (snippetTokens[i]!.value === cTokens[j]!.value) {
          i += 1;
          j += 1;
          if (j === m) {
            const s = i - m;
            if (!consumePass1Budget(m)) {
              this.logger.debug(
                `Grounding Pass 1 op budget (${GROUNDING_PASS1_PER_CITATION_OPS}) exhausted for citation excerpt ("${citedExcerpt.slice(0, 60)}")`,
              );
              return null;
            }
            let allMatch = true;
            for (let k = 0; k < m; k++) {
              const snipTok = snippetTokens[s + k]!;
              const citedTok = cTokens[k]!;
              if (
                (tokenOverlapsSpan(snipTok, snippetPathSpans) ||
                  tokenOverlapsSpan(citedTok, citedPathSpans) ||
                  this.isStandaloneTechnicalPathToken(snippetNormalized, snipTok) ||
                  this.isStandaloneTechnicalPathToken(cNormalized, citedTok)) &&
                snipTok.rawValue !== citedTok.rawValue
              ) {
                allMatch = false;
                break;
              }
              const snipSemVer = semVerCaseKey(snipTok.rawValue);
              const citedSemVer = semVerCaseKey(citedTok.rawValue);
              if ((snipSemVer !== null || citedSemVer !== null) && snipSemVer !== citedSemVer) {
                allMatch = false;
                break;
              }
              if (
                readAttachedTokenPrefix(snippetNormalized, snipTok.start) !==
                readAttachedTokenPrefix(cNormalized, citedTok.start)
              ) {
                allMatch = false;
                break;
              }
              if (
                !unitCaseKeysMatch(snipTok, citedTok, k === 0) &&
                !(
                  k > 0 &&
                  isJsonFormattingNewlineMismatch(
                    snippetTokens[s + k - 1]!,
                    snipTok,
                    cTokens[k - 1]!,
                    citedTok,
                  ) &&
                  unitCaseKeysMatch(snipTok, citedTok, true)
                )
              ) {
                allMatch = false;
                break;
              }
              if (k > 0 && snipTok.prevNumSep !== citedTok.prevNumSep) {
                allMatch = false;
                break;
              }
              if (citedTok.hasLeadingLineBullet && !snipTok.hasLeadingLineBullet) {
                allMatch = false;
                break;
              }
              if (
                k > 0 &&
                (snipTok.sentenceIdx === snippetTokens[s + k - 1]!.sentenceIdx) !==
                  (citedTok.sentenceIdx === cTokens[k - 1]!.sentenceIdx) &&
                !isJsonFormattingNewlineMismatch(
                  snippetTokens[s + k - 1]!,
                  snipTok,
                  cTokens[k - 1]!,
                  citedTok,
                )
              ) {
                allMatch = false;
                break;
              }
            }
            if (
              allMatch &&
              readAttachedTokenSuffix(snippetNormalized, snippetTokens[s + m - 1]!.end) ===
                readAttachedTokenSuffix(cNormalized, cTokens[m - 1]!.end) &&
              !this.hasLeadingNumericTruncation(snippetTokens, s, snippetNormalized) &&
              !this.hasTrailingOperatorTruncation(
                snippetTokens,
                s + m - 1,
                snippetNormalized,
                cNormalized,
                cTokens[m - 1]!.end,
                getSnippetQuotedLineSpans(),
              ) &&
              verifyUrlAndPathCase(snippetTokens[s]!.start, snippetTokens[s + m - 1]!.end, s) &&
              verifyFallbackDelimAlignment(cNormalized, cTokens, s) &&
              verifyJsonGrounding(
                cNormalized,
                citedRawText,
                cTokens,
                cJsonSpans,
                snippetTokens[s]!.start,
                snippetTokens[s + m - 1]!.end,
                cTokens[0]!.start,
                cTokens[m - 1]!.end,
                s,
                consumePass1Budget,
              )
            ) {
              return { verbatim: true, overlap: 1 };
            }
            if (pass1Budget.remaining < 0) {
              this.logger.debug(
                `Grounding Pass 1 op budget (${GROUNDING_PASS1_PER_CITATION_OPS}) exhausted for citation excerpt ("${citedExcerpt.slice(0, 60)}")`,
              );
              return null;
            }
            j = lps[j - 1]!;
          }
        } else if (j > 0) {
          j = lps[j - 1]!;
        } else {
          i += 1;
        }
      }

      // Pass 2: ordered intra-sentence subsequence match permitting only safe filler or balanced matching country-code parentheticals.
      if (m < 2 || !snipTokResult.hasSkippableTokens) return null;
      if (pass2CitBudget.remaining <= 0 || pass2GlobalBudget.remaining <= 0) return null;
      const maxStart = n - m;
      let bestCompactness = 0;
      const matchedIndices = new Array<number>(m);
      for (let s = 0; s <= maxStart; s++) {
        pass2CitBudget.remaining -= 1;
        pass2GlobalBudget.remaining -= 1;
        if (pass2CitBudget.remaining < 0 || pass2GlobalBudget.remaining < 0) {
          this.logger.debug(
            `Grounding Pass 2 op budget exhausted (${pass2CitBudget.remaining < 0 ? 'per-citation' : 'global'}) for citation excerpt ("${citedExcerpt.slice(0, 60)}")`,
          );
          return null;
        }
        const firstSemVer = semVerCaseKey(snippetTokens[s]!.rawValue);
        const firstCitedSemVer = semVerCaseKey(cTokens[0]!.rawValue);
        if (
          snippetTokens[s]!.value !== cTokens[0]!.value ||
          !unitCaseKeysMatch(snippetTokens[s]!, cTokens[0]!, true) ||
          ((firstSemVer !== null || firstCitedSemVer !== null) &&
            firstSemVer !== firstCitedSemVer) ||
          readAttachedTokenPrefix(snippetNormalized, snippetTokens[s]!.start) !==
            readAttachedTokenPrefix(cNormalized, cTokens[0]!.start) ||
          ((tokenOverlapsSpan(snippetTokens[s]!, snippetPathSpans) ||
            tokenOverlapsSpan(cTokens[0]!, citedPathSpans) ||
            this.isStandaloneTechnicalPathToken(snippetNormalized, snippetTokens[s]!) ||
            this.isStandaloneTechnicalPathToken(cNormalized, cTokens[0]!)) &&
            snippetTokens[s]!.rawValue !== cTokens[0]!.rawValue)
        ) {
          continue;
        }
        if (cTokens[0]!.hasLeadingLineBullet && !snippetTokens[s]!.hasLeadingLineBullet) continue;
        if (this.hasLeadingNumericTruncation(snippetTokens, s, snippetNormalized)) continue;
        matchedIndices[0] = s;
        let cur = s;
        let matched = true;
        for (let j = 1; j < m; j++) {
          const wantTok = cTokens[j]!;
          const want = wantTok.value;
          const citedSameSentence = wantTok.sentenceIdx === cTokens[j - 1]!.sentenceIdx;
          const curSent = snippetTokens[cur]!.sentenceIdx;
          let found = -1;
          for (let p = cur + 1; p < n; p++) {
            pass2CitBudget.remaining -= 1;
            pass2GlobalBudget.remaining -= 1;
            if (pass2CitBudget.remaining < 0 || pass2GlobalBudget.remaining < 0) {
              this.logger.debug(
                `Grounding Pass 2 op budget exhausted (${pass2CitBudget.remaining < 0 ? 'per-citation' : 'global'}) for citation excerpt ("${citedExcerpt.slice(0, 60)}")`,
              );
              return null;
            }
            const tok = snippetTokens[p]!;
            const snipSameSentence = tok.sentenceIdx === curSent;
            if (p === cur + 1) {
              if (
                snipSameSentence !== citedSameSentence &&
                !isJsonFormattingNewlineMismatch(snippetTokens[cur]!, tok, cTokens[j - 1]!, wantTok)
              ) {
                break;
              }
            } else if (!snipSameSentence || !citedSameSentence) {
              break;
            }
            if (tok.value === want) {
              if (
                (tokenOverlapsSpan(tok, snippetPathSpans) ||
                  tokenOverlapsSpan(wantTok, citedPathSpans) ||
                  this.isStandaloneTechnicalPathToken(snippetNormalized, tok) ||
                  this.isStandaloneTechnicalPathToken(cNormalized, wantTok)) &&
                tok.rawValue !== wantTok.rawValue
              ) {
                break;
              }
              const tokSemVer = semVerCaseKey(tok.rawValue);
              const wantSemVer = semVerCaseKey(wantTok.rawValue);
              if ((tokSemVer !== null || wantSemVer !== null) && tokSemVer !== wantSemVer) {
                break;
              }
              if (
                readAttachedTokenPrefix(snippetNormalized, tok.start) !==
                readAttachedTokenPrefix(cNormalized, wantTok.start)
              ) {
                break;
              }
              if (
                !unitCaseKeysMatch(tok, wantTok, false) &&
                !(
                  p === cur + 1 &&
                  isJsonFormattingNewlineMismatch(
                    snippetTokens[cur]!,
                    tok,
                    cTokens[j - 1]!,
                    wantTok,
                  ) &&
                  unitCaseKeysMatch(tok, wantTok, true)
                )
              ) {
                break;
              }
              if (p === cur + 1) {
                if (tok.prevNumSep !== wantTok.prevNumSep) break;
              } else if (wantTok.prevNumSep !== '') {
                break;
              }
              if (wantTok.hasLeadingLineBullet && !tok.hasLeadingLineBullet) {
                break;
              }
              found = p;
              break;
            }
            if (!this.isSafeSkippableToken(tok)) break;
          }
          if (found === -1) {
            matched = false;
            break;
          }
          cur = found;
          matchedIndices[j] = cur;
        }
        if (
          matched &&
          readAttachedTokenSuffix(snippetNormalized, snippetTokens[cur]!.end) ===
            readAttachedTokenSuffix(cNormalized, cTokens[m - 1]!.end) &&
          !this.hasTrailingOperatorTruncation(
            snippetTokens,
            cur,
            snippetNormalized,
            cNormalized,
            cTokens[m - 1]!.end,
            getSnippetQuotedLineSpans(),
          ) &&
          verifyUrlAndPathCase(snippetTokens[s]!.start, snippetTokens[cur]!.end, matchedIndices) &&
          verifyFallbackDelimAlignment(cNormalized, cTokens, matchedIndices) &&
          verifyJsonGrounding(
            cNormalized,
            citedRawText,
            cTokens,
            cJsonSpans,
            snippetTokens[s]!.start,
            snippetTokens[cur]!.end,
            cTokens[0]!.start,
            cTokens[m - 1]!.end,
            matchedIndices,
            (cost) => {
              pass2CitBudget.remaining -= cost;
              pass2GlobalBudget.remaining -= cost;
              return pass2CitBudget.remaining >= 0 && pass2GlobalBudget.remaining >= 0;
            },
          )
        ) {
          const spanLen = cur - s + 1;
          const compactness = m / spanLen;
          if (compactness > bestCompactness) bestCompactness = compactness;
        }
        if (pass2CitBudget.remaining < 0 || pass2GlobalBudget.remaining < 0) {
          return null;
        }
      }

      if (bestCompactness >= GROUNDING_OVERLAP_THRESHOLD) {
        return { verbatim: false, overlap: bestCompactness };
      }
      return null;
    };

    const directMatch = runMatch(citedNormalized, citedTokens, citedUrlSpans);
    if (directMatch) return directMatch;

    if (/^[\t\p{Zs}]*-[\t\p{Zs}]+/u.test(citedExcerpt)) {
      const { normalized: bulletCitedNorm, tokens: bulletCitedTokens } = this.tokenizeForGrounding(
        citedExcerpt,
        true,
      );
      if (bulletCitedTokens.length > 0 && bulletCitedTokens.length <= snippetTokens.length) {
        const bulletMatch = runMatch(
          bulletCitedNorm,
          bulletCitedTokens,
          this.extractNormalizedUrlSpans(bulletCitedNorm),
        );
        if (bulletMatch) return bulletMatch;
      }
    }

    // For plain verbatim quotes drawn strictly from inside a single JSON string value
    // (no surrounding JSON delimiters), also match against a prose-normalized copy of
    // each extracted JSON string value so formatting normalizations stay symmetric.
    if (
      allowJsonStringFallback &&
      extractJsonSpans(citedExcerpt).length === 0 &&
      !/[{}[\]"]/.test(citedExcerpt)
    ) {
      if (!snipTokResult.jsonStringValues) {
        snipTokResult.jsonStringValues = extractJsonStringValues(snippetText);
      }
      const citedHasColon = citedExcerpt.includes(':');
      const citedHasComma = citedExcerpt.includes(',');
      const hasEdgeJsonDelim = /^\s*[,:]|[,:]\s*$/.test(citedExcerpt);
      const normalizedCitedEdge = hasEdgeJsonDelim
        ? citedExcerpt.trim().toLowerCase().replace(/\s+/g, ' ')
        : '';
      for (const strVal of snipTokResult.jsonStringValues) {
        if (citedHasColon && !strVal.includes(':')) continue;
        if (citedHasComma && !strVal.includes(',')) continue;
        if (
          hasEdgeJsonDelim &&
          !strVal.toLowerCase().replace(/\s+/g, ' ').includes(normalizedCitedEdge)
        ) {
          continue;
        }
        const innerMatch = this.matchExcerptToSnippet(
          citedExcerpt,
          strVal,
          citedTokResult,
          undefined,
          pass2GlobalBudget,
          pass2CitBudget,
          false,
          true,
        );
        if (innerMatch) return innerMatch;
      }
    }
    return null;
  }

  private hasConflictingCountryInText(text: string, expectedIso: string): boolean {
    const scan = scanMentionedCountries(text);
    if (scan.codes.some((iso) => iso !== expectedIso)) return true;

    const unmatched = scan.unmatchedTokens;
    const used = new Array<boolean>(unmatched.length).fill(false);
    for (let win = 3; win >= 2; win--) {
      for (let i = 0; i <= unmatched.length - win; i++) {
        let alreadyUsed = false;
        for (let k = 0; k < win; k++) {
          if (used[i + k]) {
            alreadyUsed = true;
            break;
          }
        }
        if (alreadyUsed) continue;
        const phrase = unmatched.slice(i, i + win).join(' ');
        const cand = resolveCountryIso2Candidates(phrase, { includeDemonyms: true });
        if (cand) {
          if (!cand.has(expectedIso)) return true;
          for (let k = 0; k < win; k++) used[i + k] = true;
        }
      }
    }
    for (let i = 0; i < unmatched.length; i++) {
      if (used[i]) continue;
      const tok = unmatched[i]!;
      const cand = resolveCountryIso2Candidates(tok, { includeDemonyms: true });
      if (cand && !cand.has(expectedIso)) return true;
      if (/^[a-z]{2}$/.test(tok) && !LOWERCASE_ENGLISH_SHORT_WORDS.has(tok)) {
        const isoCand = resolveCountryIso2Candidates(tok, { allowTwoLetterCode: true });
        if (isoCand && !isoCand.has(expectedIso)) return true;
      }
    }

    const isDateAbbreviationContext = (
      matchIndex: number,
      rawCode: string,
      afterIndex: number,
    ): boolean => {
      if (!DATE_ABBR_RE.test(rawCode)) return false;
      const before = text.slice(0, matchIndex);
      const after = text.slice(afterIndex);
      if (/^\s+\d{1,4}\b/.test(after)) return true;
      if (/\b\d{1,2}\s+$/.test(before)) return true;
      if (rawCode !== rawCode.toUpperCase() && /\b(?:in|on)\s+$/i.test(before)) return true;
      return false;
    };

    for (const codeMatch of text.matchAll(/\b([A-Z]{2,3})\b/g)) {
      const code = codeMatch[1]!;
      const matchStart = codeMatch.index ?? 0;
      if (isDateAbbreviationContext(matchStart, code, matchStart + code.length)) continue;
      const before = text.slice(0, matchStart);
      const isExplicitContext =
        text.trim() === code ||
        /(?:for|in|from|of|about|on|country|cc|iso|:|-|,|\(|\/|\|)\s*$/i.test(before);
      if (ENGLISH_UPPER_STOP_WORDS.has(code) && !isExplicitContext) continue;
      const codeCandidates = resolveCountryIso2Candidates(code, {
        allowTwoLetterCode: true,
        allowThreeLetterCode: true,
      });
      if (codeCandidates && !codeCandidates.has(expectedIso)) return true;
    }

    // 1. Strict keyed fields (country=Iq, country="IN" report, country=IR cc=no, country:ZZ, cc=de, country: El Salvador).
    for (const keyedMatch of text.matchAll(
      /\b(?:country|cc|iso|region)\s*[:=]\s*([^,;)\]|/\n]+?)(?=\s+\b(?:country|cc|iso|region)\s*[:=]|[,;)\]|/\n]|$)/gi,
    )) {
      let rawVal = trimTrailingChars(keyedMatch[1]!.trim(), '.');
      if (!rawVal) continue;
      const quoteMatch = /^(["'`\u201c\u2018])([^"'`\u201d\u2019]+)["'`\u201d\u2019]/.exec(rawVal);
      if (quoteMatch && quoteMatch[2]) {
        rawVal = trimTrailingChars(quoteMatch[2].trim(), '.');
      } else {
        rawVal = trimTrailingChars(rawVal.replace(/^["'`\u201c\u2018]+/, ''), '."\'`\u201d\u2019');
      }
      if (!rawVal) continue;
      const words = rawVal.split(/\s+/).filter(Boolean);
      if (words.length === 0) continue;
      let matchedPrefix = false;
      for (let w = Math.min(words.length, 4); w >= 2; w--) {
        const prefixPhrase = trimTrailingChars(
          words
            .slice(0, w)
            .join(' ')
            .replace(/^["'`\u201c\u2018]+/, ''),
          '.:=;"\'`\u201d\u2019',
        );
        const prefixCand = resolveCountryIso2Candidates(prefixPhrase, { includeDemonyms: true });
        if (prefixCand) {
          if (!prefixCand.has(expectedIso)) return true;
          matchedPrefix = true;
          break;
        }
      }
      if (matchedPrefix) continue;
      const first = trimTrailingChars(
        words[0]!.replace(/^["'`\u201c\u2018]+/, ''),
        '.:=;"\'`\u201d\u2019',
      );
      if (!first) continue;
      const firstCand = resolveCountryIso2Candidates(first, {
        allowTwoLetterCode: true,
        allowThreeLetterCode: true,
        includeDemonyms: true,
      });
      if (firstCand) {
        if (!firstCand.has(expectedIso)) return true;
        continue;
      }
      if (
        /^[a-z]{2,3}$/i.test(first) &&
        (first.length === 2 || !LOWERCASE_ENGLISH_SHORT_WORDS.has(first.toLowerCase()))
      ) {
        return true;
      }
    }

    // 2. Preposition / delimiter context (Report on iq, Report for Iq, IR / IQ), excluding date abbreviations.
    for (const ctxMatch of text.matchAll(
      /(?:\b(?:for|in|on|from|about)\s+|[:/|]\s*)([a-z]{2,3})\b/gi,
    )) {
      const rawCode = ctxMatch[1]!;
      const matchStart = (ctxMatch.index ?? 0) + ctxMatch[0].length - rawCode.length;
      if (isDateAbbreviationContext(matchStart, rawCode, matchStart + rawCode.length)) continue;
      const rawLower = rawCode.toLowerCase();
      if (rawCode !== rawCode.toUpperCase() && LOWERCASE_ENGLISH_SHORT_WORDS.has(rawLower))
        continue;
      const ctxCand = resolveCountryIso2Candidates(rawCode, {
        allowTwoLetterCode: true,
        allowThreeLetterCode: true,
      });
      if (ctxCand && !ctxCand.has(expectedIso)) return true;
    }

    return false;
  }

  private extractCanonicalIpv6FromToken(tok: string): string | null {
    const stripZone = (val: string): string => {
      const pct = val.indexOf('%');
      return pct === -1 ? val : val.slice(0, pct);
    };
    const tryCandidate = (cand: string): string | null => {
      const cleaned = stripZone(cand);
      const direct = this.canonicalizeIpv6Literal(cleaned);
      if (direct) return direct;
      let working = cleaned;
      for (let peel = 0; peel < 4; peel++) {
        const lastColon = working.lastIndexOf(':');
        if (lastColon <= 0) break;
        const suffix = working.slice(lastColon + 1);
        const base = working.slice(0, lastColon);
        if (!/^[a-z0-9_-]+$/i.test(suffix) || !base.includes('.')) break;
        const peeled = this.canonicalizeIpv6Literal(base);
        if (peeled) return peeled;
        working = base;
      }
      return null;
    };

    const directTok =
      tok.startsWith('[') && tok.indexOf(']') !== -1 ? tok.slice(1, tok.indexOf(']')) : tok;
    const directResult = tryCandidate(directTok);
    if (directResult) return directResult;

    const openBracketIdx = tok.indexOf('[');
    if (
      openBracketIdx > 0 &&
      (tok[openBracketIdx - 1] === ':' || tok[openBracketIdx - 1] === '=')
    ) {
      const rest = tok.slice(openBracketIdx);
      const closeIdx = rest.indexOf(']');
      const inner = closeIdx !== -1 ? rest.slice(1, closeIdx) : rest.slice(1);
      const bracketResult = tryCandidate(inner);
      if (bracketResult) return bracketResult;
    } else if (openBracketIdx === -1) {
      const eqIdx = tok.lastIndexOf('=');
      if (eqIdx > 0) {
        const eqResult = tryCandidate(tok.slice(eqIdx + 1));
        if (eqResult) return eqResult;
      }
      const firstColon = tok.indexOf(':');
      if (firstColon > 0) {
        const firstSeg = tok.slice(0, firstColon);
        if (/^[a-z][a-z0-9_-]*$/i.test(firstSeg)) {
          const prefixResult = tryCandidate(tok.slice(firstColon + 1));
          if (prefixResult) return prefixResult;
        }
      }
    }
    return null;
  }

  private normalizeAsnLike(val: string): string {
    const match = /^(?:asn[\s:#=-]+|as[\s:#=-]+)(\d{1,10})$/i.exec(val.trim());
    return match && match[1] ? `as${match[1]}` : val;
  }

  private extractTechnicalIdentifiers(
    text: string,
    knownProviders: ReadonlyArray<string> = [],
    includeRepos = false,
    assumeStructuredIdentifier = false,
  ): string[] {
    const ids = new Set<string>();
    const lower = text.toLowerCase();

    // Extract & mask canonical IPv6 literals first (including inside backticks, brackets, URL paths/queries, and CIDRs)
    // so IPv4-mapped IPv6 addresses never leak embedded IPv4 while prefixed IPv4 (e.g. IP:8.8.8.8) still extracts.
    const withoutIpv6 = lower.replace(
      /[^\s,;|(){}"'`*~\u201c\u201d\u2018\u2019<>#/?&=]+/g,
      (rawTok) => {
        if (!rawTok.includes(':')) return rawTok;
        let tok = rawTok.replace(/^[.,;!?*_~]+/, '');
        while (tok.length > 0) {
          const ch = tok[tok.length - 1]!;
          if ('.,;!?*_~'.includes(ch)) {
            tok = tok.slice(0, -1);
            continue;
          }
          if (ch === ':' && !(tok.length >= 2 && tok[tok.length - 2] === ':')) {
            tok = tok.slice(0, -1);
            continue;
          }
          break;
        }
        const canonical = this.extractCanonicalIpv6FromToken(tok);
        if (canonical) {
          ids.add(canonical);
          return ' ';
        }
        // Handle hyphen/en-dash/em-dash/double-dot IPv6 ranges (e.g. 2606:4700::1-2606:4700::2).
        const rangeParts = tok.split(/[-\u2013\u2014]+|\.{2,}/);
        if (rangeParts.length > 1) {
          let anyMatched = false;
          const out: string[] = [];
          for (const part of rangeParts) {
            if (!part) continue;
            const partCanonical = part.includes(':')
              ? this.extractCanonicalIpv6FromToken(part)
              : null;
            if (partCanonical) {
              anyMatched = true;
              ids.add(partCanonical);
              out.push(' ');
            } else {
              out.push(part);
            }
          }
          if (anyMatched) return out.join(' ');
        }
        return rawTok;
      },
    );

    const hasNetOpsProviderHeader =
      /^\s*(?:ripestat(?:\s+country\s+routing)?|ioda|cloudflare\s+radar|rdap|crt\.sh|infra\s+pivot(?:\s*\([^()]{1,32}\))?|rpki|whois|asn|autonomous\s+system)\s*[:/]/i.test(
        text,
      );
    const isAllCapsText = /[A-Z]/.test(text) && !/[a-z]/.test(text);
    const firstNonWsIdx = text.search(/\S/);
    const providerTermsLower = [
      ...knownProviders.map((kp) => kp.toLowerCase()).filter(Boolean),
      ...RESERVED_PROVIDER_PHRASES,
    ];
    let maxProviderTermLen = 0;
    for (const term of providerTermsLower) {
      if (term.length > maxProviderTermLen) maxProviderTermLen = term.length;
    }
    const providerCueRe =
      providerTermsLower.length > 0
        ? new RegExp(
            `(?<![a-z0-9])(?:${providerTermsLower
              .map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
              .join('|')})(?![a-z0-9])`,
          )
        : null;
    const windowLen = Math.max(200, maxProviderTermLen + 32);
    const countOrInfraLastWordRe =
      /\b(?:operators?|networks?|cables?|providers?|isps?|carriers?|routers?|servers?|nodes?|towers?|links?|fibers?|lines?|countries|nations?|cities|provinces?|regions?|districts?|states|people|users|customers|subscribers|citizens|residents|victims|workers|troops|soldiers|officials|protesters|hospitals?|schools?|planes?|ships?|vessels?)\s*$/i;
    const leadingNetOpsHeaderStripRe =
      /^\s*(?:ripestat(?:\s+country\s+routing)?|ioda|cloudflare\s+radar|rdap|crt\.sh|infra\s+pivot(?:\s*\([^()]{1,32}\))?|rpki|whois|asn|autonomous\s+system)\s*[:/]\s*/i;
    const leadingAsnPrefixStripRe =
      /^\s*asn?\s*\d{1,10}(?:\s*\([^()]{1,40}\))?\s*[,&+\-\u2013\u2014]\s*/i;

    let clauseScanPos = 0;
    let currentClauseStart = 0;
    let cueScanPos = 0;
    let clauseHasProvider = false;
    let clauseHasNetOpsCue = false;

    for (const match of text.matchAll(
      /(?<![a-z0-9])(?:asn[\s:#=-]*|as(?:[\s:#=-]+)?)(?=\d)(\d{1,10})(?![a-z0-9])/gi,
    )) {
      const digits = match[1];
      if (!digits) continue;
      const fullTok = match[0];
      if (/^as\s+\d/i.test(fullTok)) {
        const matchStart = match.index ?? 0;
        while (clauseScanPos < matchStart) {
          const ch = text[clauseScanPos]!;
          let isClauseSep = CLAUSE_SEP_RE.test(ch);
          if (isClauseSep && ch === '.') {
            const nextCh = text[clauseScanPos + 1] ?? '';
            if (
              /[a-z0-9]/i.test(nextCh) ||
              /(?:^|[^a-z])(?:inc|corp|ltd|co|llc|llp|plc|vs|mr|mrs|ms|dr|st|u\.s|u\.k)$/i.test(
                lower.slice(Math.max(0, clauseScanPos - 6), clauseScanPos),
              )
            ) {
              isClauseSep = false;
            }
          }
          if (isClauseSep) {
            currentClauseStart = clauseScanPos + 1;
            cueScanPos = currentClauseStart;
            clauseHasProvider = false;
            clauseHasNetOpsCue = false;
          }
          clauseScanPos++;
        }
        if (!clauseHasProvider && providerCueRe) {
          const provSliceStart = Math.max(currentClauseStart, cueScanPos - maxProviderTermLen);
          if (providerCueRe.test(lower.slice(provSliceStart, matchStart))) {
            clauseHasProvider = true;
          }
        }
        if (!clauseHasNetOpsCue) {
          if (clauseHasProvider) {
            clauseHasNetOpsCue = true;
          } else {
            const cueSliceStart = Math.max(currentClauseStart, cueScanPos - 32);
            if (CLAUSE_NETOPS_CUE_RE.test(lower.slice(cueSliceStart, matchStart))) {
              clauseHasNetOpsCue = true;
            }
          }
        }
        cueScanPos = matchStart;

        const after = text.slice(matchStart + fullTok.length, matchStart + fullTok.length + 64);
        if (/^\.\d/.test(after)) continue;
        if (digits.length <= 3 && /^(?:,\d{3})+(?!,?\d)/.test(after)) continue;
        const num = Number(digits);
        const beforeWindowStart = Math.max(0, matchStart - windowLen);
        const beforeWindow = text.slice(beforeWindowStart, matchStart);
        const beforeWindowLower = lower.slice(beforeWindowStart, matchStart);
        const beforeTrimmed = beforeWindowLower.trimEnd();
        const clauseWindowStart = Math.max(currentClauseStart, matchStart - windowLen);
        const isFullClauseInWindow = clauseWindowStart === currentClauseStart;
        const localClauseBefore = lower.slice(clauseWindowStart, matchStart);
        const lastNlIdx = beforeWindow.lastIndexOf('\n');
        const beforeDelimSlice =
          lastNlIdx === -1 ? beforeWindow : beforeWindow.slice(lastNlIdx + 1);
        const beforeDelimMatch =
          /^([^\n]*?)\s*(?:([,;|&+\-\u2013\u2014]|<->|-+>|=>|<-|[\u2190-\u2194\u21d0-\u21d4\u27f5-\u27fa])|\b(?:and|or|vs\.?|versus))\s*$/i.exec(
            beforeDelimSlice,
          );
        const beforeDelimHeadRaw = beforeDelimMatch ? beforeDelimMatch[1]!.trim() : '';
        const beforeDelimHead = beforeDelimHeadRaw.toLowerCase();
        const isUpperAs = /^AS\s/.test(fullTok);
        const hasExplicitAsnPrefixBefore =
          /\b(?:asn|autonomous\s+system|whois|rpki)\s*[:(#=-]?\s*$/i.test(beforeWindow);
        const beforeDelimAsnMatchRaw =
          /\basn?\s*\d{1,10}(?:\s*\([^()]{1,40}\)|((?:\s+[a-z0-9][a-z0-9.&-]{0,24}){1,4})(?:,?\s+(?:inc\.?|llc\.?|llp\.?|ltd\.?|corp\.?|gmbh\.?|plc\.?|ag\.?|co\.?))?(?:\s*\([^()]{1,40}\))?)?\s*$/i.exec(
            beforeDelimHeadRaw,
          );
        const beforeDelimAsnMatch = beforeDelimAsnMatchRaw;
        const rawHolderWords = (beforeDelimAsnMatchRaw?.[1] ?? '')
          .trim()
          .split(/\s+/)
          .filter(Boolean);
        const beforeDelimAsnWords = rawHolderWords.map((w) => w.toLowerCase());
        const hasUnmistakableEventWord = beforeDelimAsnWords.some((w) =>
          /^(?:outages?|drops?|dropped|falls?|fell|collaps(?:es?|ed|ing)|plung(?:es?|ed|ing)|plummets?|plummeted|declin(?:es?|ed|ing)|halved|fails?|failed|offline|blackout|disrupt(?:ed|ion)?|degraded|unreachable|hijack(?:s|ed|ing)?|leak(?:s|ed|ing)?)$/i.test(
            w,
          ),
        );
        const isTitleCaseHolder =
          !isAllCapsText &&
          rawHolderWords.length >= 1 &&
          rawHolderWords.every((w) => /^[A-Z]/.test(w)) &&
          !hasUnmistakableEventWord;
        const hasClauseEventOrVerbWord = beforeDelimAsnWords.some(
          (w, idx) =>
            /^(?:outages?|offline|online|down|up|fails?|failed|falling|fell|falls?|declin(?:es?|ed|ing)|slows?|slowed|recover(?:s|ed|ing)?|drops?|dropped|dips?|dipped|stalls?|stalled|halts?|halted|fades?|faded|tanks?|tanked|sinks?|sank|erodes?|eroded|shrinks?|grows?|vanish(?:es|ed)?|disrupt(?:ed|ion)?|degraded|unreachable|blackout|goes|went|cut|dark|loses?|lost|hits?|faces?|reacts?|leak(?:s|ed|ing)?|hijack(?:s|ed|ing)?|collaps(?:es?|ed|ing)|plung(?:es?|ed|ing)|surg(?:es?|ed|ing)|spik(?:es?|ed|ing)|crash(?:es|ed|ing)?|slump(?:s|ed|ing)?|tumbl(?:es?|ed|ing)|sever(?:s|ed|ing)?|affect(?:s|ed|ing)?|impact(?:s|ed|ing)?|see|sees|saw|experienc(?:es?|ed|ing)|suffer(?:s|ed|ing)?|warn(?:s|ed|ing)?|confirm(?:s|ed|ing)?|show(?:s|ed|n|ing)?|remain(?:s|ed|ing)?|stay(?:s|ed|ing)?|is|are|was|were|has|have|had|becomes?|became|gets?|got|leaves?|left|starts?|started|stops?|stopped|ends?|ended|begins?|began|rises?|rose|climbs?|climbed|jumps?|jumped|rebounds?|rebounded|restor(?:es?|ed|ing)|plummets?|plummeted|halved|returns?|returned)$/i.test(
              w,
            ) ||
            (idx < beforeDelimAsnWords.length - 1 && /^report(?:s|ed|ing)?$/i.test(w)),
        );
        const hasStructuredIdBeforeDelim =
          Boolean(beforeDelimHead) &&
          ((Boolean(beforeDelimAsnMatch) && (isTitleCaseHolder || !hasClauseEventOrVerbWord)) ||
            /\b(?:\d{1,3}\.){3}\d{1,3}\s*$/i.test(beforeDelimHead) ||
            providerTermsLower.some((pt) => beforeDelimHead.endsWith(pt)));
        const hasImmediateNetOpsRecordDelimBefore =
          hasNetOpsProviderHeader &&
          currentClauseStart > 0 &&
          (text[currentClauseStart - 1] === ';' || text[currentClauseStart - 1] === '|') &&
          isFullClauseInWindow &&
          localClauseBefore.trim() === '';
        let hasWholeSegmentOperatorBefore = false;
        if (isFullClauseInWindow) {
          const segmentBefore = localClauseBefore
            .replace(leadingNetOpsHeaderStripRe, '')
            .replace(leadingAsnPrefixStripRe, '');
          hasWholeSegmentOperatorBefore =
            WHOLE_SEGMENT_KNOWN_OP_RE.test(segmentBefore) ||
            (hasNetOpsProviderHeader
              ? WHOLE_SEGMENT_NETOPS_CORP_RE.test(segmentBefore)
              : WHOLE_SEGMENT_GENERIC_CORP_RE.test(segmentBefore));
        }
        const capHolderMatch =
          !isAllCapsText && Boolean(beforeDelimAsnMatch) ? CAP_HOLDER_AFTER_RE.exec(after) : null;
        const hasKnownOrCorpHolderAfterRaw =
          KNOWN_OPERATOR_AFTER_RE.test(after) || GENERIC_CORP_AFTER_RE.test(after);
        const hasCapitalizedHolderAfter = Boolean(
          capHolderMatch &&
            (!countOrInfraLastWordRe.test(capHolderMatch[1]!) ||
              Boolean(capHolderMatch[2]) ||
              hasKnownOrCorpHolderAfterRaw),
        );
        const hasKnownOrCorpHolderAfter =
          !isAllCapsText &&
          (hasNetOpsProviderHeader || Boolean(beforeDelimAsnMatch)) &&
          hasKnownOrCorpHolderAfterRaw;
        const afterClause = after.split(/[,;:.!?\n]/, 1)[0] ?? '';
        const hasTechnicalRoutingActionInAfter =
          TECHNICAL_ROUTING_ACTION_AFTER_RE.test(afterClause) ||
          (hasNetOpsProviderHeader && TECHNICAL_ROUTING_ACTION_NETOPS_AFTER_RE.test(afterClause));
        const hasNetOpsHeaderBefore =
          (isFullClauseInWindow &&
            /^\s*(?:(?:ripestat|ioda|cloudflare\s+radar|rdap|crt\.sh|bgp|rpki|asn?|internet|global|ris)\s*[:/\-\u2013\u2014]?\s*)*(?:bgp|routing|prefixes?|routes?|peering)\s*$/i.test(
              localClauseBefore,
            )) ||
          /(?:^|[,;|&+\-\u2013\u2014:([/]\s*)bgp(?:\s+(?:routing|prefixes?|routes?|peering))?\s*$/i.test(
            beforeWindow,
          );
        const hasDirectPrepositionBefore = /\b(?:from|of|by|at|to|via)\s*$/i.test(beforeWindow);
        const hasExplicitTechnicalPrefixBefore =
          hasExplicitAsnPrefixBefore ||
          hasNetOpsHeaderBefore ||
          /(?:^|[\s,;|&+\-\u2013\u2014([/])(?:ripestat(?:\s+country\s+routing)?|ioda|cloudflare\s+radar|rdap|crt\.sh|infra\s+pivot(?:\s*\([^()]{1,32}\))?|bgp|rpki|whois|asn|autonomous\s+system)\s*[:/\-\u2013\u2014]?\s*$/i.test(
            beforeWindow,
          );
        const hasNetOpsPrepositionBefore =
          clauseHasNetOpsCue &&
          /\b(?:for|on|of|from|by|via|at|to|in|with|about|regarding)\s*$/i.test(beforeWindow);
        const hasProviderOutageBefore =
          clauseHasProvider &&
          /\boutages?\s*$/i.test(beforeWindow) &&
          !/^\s*(?:cables?|operators?|links?|fibers?|lines?|towers?|servers?|nodes?|routers?|networks?|carriers?|providers?|isps?)\s+[a-z]{2,}\b/i.test(
            after,
          );
        const hasExplicitRoleBefore =
          (hasNetOpsProviderHeader ||
            clauseHasNetOpsCue ||
            (isFullClauseInWindow &&
              /^\s*(?:peer(?:s|ing)?|origin|upstream|downstream|lookup)\s*$/i.test(
                localClauseBefore,
              ))) &&
          /\b(?:peer(?:s|ing)?|origin|lookup|upstream|downstream)\s*$/i.test(beforeWindow);
        const hasNetOpsRoleKeywordBefore =
          /\b(?:rpki|whois|asn|autonomous\s+system)\s*$/i.test(beforeWindow) ||
          hasExplicitRoleBefore ||
          ((hasNetOpsProviderHeader || clauseHasNetOpsCue) &&
            /\b(?:overview|provider|owner|holder|announced|unannounced)\s*$/i.test(beforeWindow));
        const hasStrictAsnContextBefore =
          (assumeStructuredIdentifier && (firstNonWsIdx === -1 || matchStart <= firstNonWsIdx)) ||
          hasStructuredIdBeforeDelim ||
          hasImmediateNetOpsRecordDelimBefore ||
          hasWholeSegmentOperatorBefore ||
          hasNetOpsHeaderBefore ||
          /[:([/]\s*$/.test(beforeWindow) ||
          hasNetOpsRoleKeywordBefore ||
          hasProviderOutageBefore ||
          providerTermsLower.some((pt) => beforeTrimmed.endsWith(pt)) ||
          hasCapitalizedHolderAfter ||
          hasKnownOrCorpHolderAfter ||
          hasNetOpsPrepositionBefore;
        if (
          /^\s*(?:%|percent\b|million\b|billion\b|thousand\b|hundred\b|k\b|m\b|hours\b|days\b|weeks\b|months\b|years\b|minutes\b|seconds\b|tons\b|miles\b|km\b|gb\b|tb\b|mb\b)/i.test(
            after,
          )
        ) {
          continue;
        }
        if (
          isUpperAs &&
          isAllCapsText &&
          !hasExplicitTechnicalPrefixBefore &&
          !hasStructuredIdBeforeDelim &&
          !hasImmediateNetOpsRecordDelimBefore &&
          !hasWholeSegmentOperatorBefore &&
          !hasDirectPrepositionBefore
        ) {
          const isAllCapsGeneralCountClause =
            /^\s*(?:(?:(?!(?:google|cloudflare|amazon|microsoft|meta|akamai|fastly|oracle|tata|cogent|verizon|comcast|telia|ntt|vodafone|telefonica|orange|singtel|telstra|rogers|bell|lumen|zayo|gtt|telekom)\b)[a-z-]+)\s+){0,2}(?:people|citizens|residents|victims|provinces?|regions?|districts?|countries|nations?|states|cities|homes|companies|firms|banks|workers|troops|soldiers|ships|planes|vessels|protesters|officials|stations?|plants?|airports?|hospitals?|schools?|bridges?|roads?|buildings?|bases?|drones?|missiles?|rockets?|tanks?|boats?|satellites?|points|shares)\s+(?!$|[,;:|)\]]|(?:overview|summary|data|stats|statistics|info|status|health|lookup|list|lists|table|map|graph|chart|telemetry|analysis|details|metrics|count|counts|history|log|logs|feed|records|alert|alerts|monitor|monitoring|ris|bgp|rpki|whois|rdap|in\s+ripe|by\s+country|by\s+region)\b|(?:reports?)(?=$|\s*[,;:|)\]]))[a-z]{2,}\b/i.test(
              after,
            );
          const isAllCapsNetOpsNounClause =
            /^\s*(?:(?:(?!(?:google|cloudflare|amazon|microsoft|meta|akamai|fastly|oracle|tata|cogent|verizon|comcast|telia|ntt|vodafone|telefonica|orange|singtel|telstra|rogers|bell|lumen|zayo|gtt|telekom)\b)[a-z-]+)\s+){0,2}(?:users|customers|subscribers|sites|ports|cables|operators|links|fibers|lines|towers|servers|nodes|routers|networks|carriers|providers|isps)\s+(?!$|[,;:|)\]]|(?:overview|summary|data|stats|statistics|info|status|health|lookup|list|lists|table|map|graph|chart|telemetry|analysis|details|metrics|count|counts|history|log|logs|feed|records|alert|alerts|monitor|monitoring|ris|bgp|rpki|whois|rdap|announced|withdrawn|unannounced|advertised|originated|originating|hijacked|leaked|routed|rerouted|filtered|blocked|in\s+ripe|by\s+country|by\s+region)\b|(?:reports?)(?=$|\s*[,;:|)\]]))[a-z]{2,}\b/i.test(
              after,
            );
          const isAllCapsHeadlineBareVerb =
            /^\s*(?:flee|fled|evacuate|evacuated|protest|protested|march|marched|rally|rallied|gather|gathered|strike|struck|vote|voted|die|died|dead|killed|injured|wounded|arrested|detained|missing(?!\s+(?:(?:from|in)\s+(?:bgp|ris|rpki|routing|ripestat|ripe|ioda|rdap)\b|(?:bgp|ris|rpki|routing|routes?|prefixes?|peering|asns?)\b))|trapped|stranded|displaced|hospitalized|perish|perished|surrender|surrendered|riot|clash|clashed|wait|queue)\b/i.test(
              after,
            );
          if (
            isAllCapsGeneralCountClause ||
            isAllCapsNetOpsNounClause ||
            isAllCapsHeadlineBareVerb
          ) {
            continue;
          }
        }
        const lowercaseCountNounRe =
          /^\s*(?:people\b|users\b|customers\b|citizens\b|subscribers\b|residents\b|victims\b|provinces?\b|regions?\b|districts?\b|countries\b|nations?\b|states\b|cities\b|homes\b|sites\b|companies\b|firms\b|banks\b|workers\b|troops\b|soldiers\b|ships\b|planes\b|vessels\b|protesters\b|officials\b|dead\b|died\b|killed\b|injured\b|arrested\b|stations?\b|plants?\b|ports?\b|airports?\b|hospitals?\b|schools?\b|bridges?\b|roads?\b|buildings?\b|bases?\b|drones?\b|missiles?\b|rockets?\b|tanks?\b|boats?\b|satellites?\b|points\b|shares\b)/i;
        const lowercaseCountClauseRe =
          /^\s*(?:people|users|customers|citizens|subscribers|residents|victims|provinces?|regions?|districts?|countries|nations?|states|cities|homes|sites|companies|firms|banks|workers|troops|soldiers|ships|planes|vessels|protesters|officials|stations?|plants?|ports?|airports?|hospitals?|schools?|bridges?|roads?|buildings?|bases?|drones?|missiles?|rockets?|tanks?|boats?|satellites?|points|shares)\s+(?:go|went|lose|lost|fail|failed|flee|fled|react|reacts|reacted|face|faces|faced|suffer|suffers|suffered|experience|experiences|experienced|report|reports|reported|shut|cut|drop|dropped|collapse|collapsed|protest|protested|evacuate|evacuated|wait|remain|remains|remained|stay|stays|stayed|are|were|have|had|get|got|become|became|fall|falls|fell|disconnect|black\s+out|in\s+the\s+[a-z]+\s+(?:go|lose|fail|face))\b/i;
        if (
          !isUpperAs &&
          !hasExplicitTechnicalPrefixBefore &&
          !hasDirectPrepositionBefore &&
          !hasExplicitRoleBefore &&
          !hasImmediateNetOpsRecordDelimBefore &&
          !(hasWholeSegmentOperatorBefore && hasNetOpsProviderHeader) &&
          (hasStructuredIdBeforeDelim || hasWholeSegmentOperatorBefore
            ? lowercaseCountClauseRe.test(after)
            : lowercaseCountNounRe.test(after))
        ) {
          continue;
        }
        if (
          !isUpperAs &&
          !hasStrictAsnContextBefore &&
          /^\s*(?:cables?\b|operators?\b|links?\b|fibers?\b|lines?\b|towers?\b|servers?\b|nodes?\b|routers?\b|networks?\b|carriers?\b|providers?\b|isps?\b)/i.test(
            after,
          )
        ) {
          continue;
        }
        if (
          !hasExplicitTechnicalPrefixBefore &&
          !hasDirectPrepositionBefore &&
          !hasNetOpsPrepositionBefore &&
          !hasExplicitRoleBefore &&
          !hasImmediateNetOpsRecordDelimBefore &&
          !(
            hasWholeSegmentOperatorBefore &&
            (isUpperAs || hasNetOpsProviderHeader || /^\s*(?:data\b|report\b)/i.test(after))
          ) &&
          !hasTechnicalRoutingActionInAfter &&
          !(
            hasStructuredIdBeforeDelim &&
            (isUpperAs ||
              /^\s*(?:data\b|report\b)/i.test(after) ||
              /\b(?:bgp|rpki|whois|rdap|prefix(?:es)?|routes?|routing|peering|peers?|transit|announc(?:e[sd]?|ing)|withdr(?:ew|awn|aw(?:s|ing)?)|originat(?:e[sd]?|ing)|hijack(?:s|ed|ing)?|leak(?:s|ed|ing)?|outages?)\b/i.test(
                after,
              ))
          ) &&
          num >= 1900 &&
          num <= 2100 &&
          /^\s*(?:ends?|begins?|starts?|approaches?|nears?|closes?|draws?|comes?|wraps?|opens?|looms?|rolls?|hits?|marks?|saw|sees?|brought|brings?|data\b|elections?\b|budget\b|season\b|report\b)/i.test(
            after,
          )
        ) {
          continue;
        }
        const isProseFollowing =
          /^\s+[a-z]{2,}\b/i.test(after) &&
          !hasTechnicalRoutingActionInAfter &&
          !/^\s+(?:outages?|routing|routes?|bgp|rpki|prefix(?:es)?|peering|peers?|transit|network|isp|hijack(?:ed|ing|s)?|leak(?:ed|ing|s)?|down|offline|online|degraded|disrupted|unreachable|telemetry|report|data|overview|status|info|lookup|health|alerts?|originat(?:es?|ed|ing)|announc(?:es?|ed|ing)|unannounced|advertis(?:es?|ed|ing)|withdr(?:ew|awn|aw(?:s|ing)?)|drop(?:s|ped|ping)?|lost|blocked|filtered|went|goes|became|remains?|is|was)\b/i.test(
            after,
          );
        if (
          !isUpperAs &&
          /^\s*(?:prefixes?|routes?)\b/i.test(after) &&
          !hasStrictAsnContextBefore
        ) {
          continue;
        }
        if (!isUpperAs && isProseFollowing && !hasStrictAsnContextBefore) {
          continue;
        }
      }
      ids.add(`as${digits}`);
    }

    for (const match of withoutIpv6.matchAll(
      /(?<![\da-z.])(\d{1,3}(?:\.\d{1,3}){3})(?![\da-z]|\.\d)/gi,
    )) {
      const ip = match[1]!;
      const octets = ip.split('.').map(Number);
      if (octets.length === 4 && octets.every((o) => Number.isInteger(o) && o >= 0 && o <= 255)) {
        ids.add(ip);
      }
    }

    for (const match of lower.matchAll(/(?<![a-z0-9])(0x[0-9a-f]{3,})(?![a-z0-9])/gi)) {
      if (match[1]) ids.add(match[1]);
    }

    for (const match of text.matchAll(BARE_DOMAIN_IN_ITEM_URL_RE)) {
      const idx = match.index ?? 0;
      const allowHost =
        (assumeStructuredIdentifier && (firstNonWsIdx === -1 || idx <= firstNonWsIdx)) ||
        this.isExplicitHostContext(text, idx);
      const canonical = this.canonicalizeDomainCandidate(match[1]!, allowHost);
      if (canonical) {
        ids.add(canonical);
      }
    }

    if (includeRepos || /\bgithub\b/i.test(lower)) {
      const withoutUrlsAndIpv6 = this.stripIpv6CidrSpans(stripUrlSpans(lower));
      const knownProviderSet = new Set(knownProviders.map((kp) => kp.toLowerCase()));
      for (const match of withoutUrlsAndIpv6.matchAll(
        /(?<![a-z0-9_.-])([a-z0-9_.-]+\/[a-z0-9_.-]+)(?![a-z0-9_.-])/gi,
      )) {
        const repo = match[1]!;
        const slashIdx = repo.indexOf('/');
        const left = repo.slice(0, slashIdx);
        const right = repo.slice(slashIdx + 1);
        if (!this.isPlausibleRepoSlug(left, right)) continue;
        if (knownProviderSet.has(left) || knownProviderSet.has(right)) continue;
        ids.add(repo);
      }
    }

    return [...ids];
  }

  /** Convergently strip citation indexes, prompt headers, trailing punctuation, and outer wrappers while preserving case. */
  private cleanSourceLabelPreserveCase(raw: string): string {
    let s = raw.trim().replace(/\s+/g, ' ');
    if (!s) return '';
    for (let i = 0; i < 8; i++) {
      const prev = s;
      // 1. Strip consecutive leading citation markers and list bullets (requiring whitespace after n./n) and bullets).
      s = s
        .replace(
          /^(?:(?:\[\s*\d+(?:\s*[,;\-–]\s*\d+)*\s*\]:?|\(\s*\d+(?:\s*[,;\-–]\s*\d+)*\s*\):?|\d+[.)](?=\s)|[-–—•*](?=\s))\s*)+/,
          '',
        )
        .trim();
      // 2. Strip leading "Source:" prefix (without touching labels like "Source A").
      s = s.replace(/^source\s*:\s*(?=\S)/i, '').trim();
      // 3. Strip trailing 1-2 digit citation markers following an existing identifier (preserving e.g. "Wikipedia: [1984]").
      s = s.replace(/([^\s:,\-–—/#])\s*\[\s*\d{1,2}(?:\s*[,;\-–]\s*\d{1,2})*\s*\]$/, '$1').trim();
      // 4. Strip trailing prose punctuation (keeping terminal IPv6 "::").
      let end = s.length;
      while (end > 0) {
        const ch = s[end - 1]!;
        if ('.,;'.includes(ch)) {
          end--;
          continue;
        }
        if (ch === ':' && !(end >= 2 && s[end - 2] === ':')) {
          end--;
          continue;
        }
        break;
      }
      if (end < s.length) s = s.slice(0, end).trim();
      // 5. Unwrap matched outer quotes/emphasis/balanced brackets only when the delimiter encloses the entire label.
      if (s.length >= 2) {
        if (this.hasMatchingOuterSpan(s, '**')) {
          const inner = s.slice(2, -2).trim();
          if (inner) s = inner;
        } else if (this.hasMatchingOuterSpan(s, '~~')) {
          const inner = s.slice(2, -2).trim();
          if (inner) s = inner;
        } else {
          const isMatchedPair =
            this.hasMatchingOuterSpan(s, '"') ||
            this.hasMatchingOuterSpan(s, "'") ||
            this.hasMatchingOuterSpan(s, '`') ||
            this.hasMatchingOuterSpan(s, '*') ||
            this.hasMatchingOuterSpan(s, '_') ||
            this.hasMatchingOuterBracket(s, '\u201c', '\u201d') ||
            this.hasMatchingOuterBracket(s, '\u2018', '\u2019') ||
            this.hasMatchingOuterBracket(s, '(', ')') ||
            this.hasMatchingOuterBracket(s, '[', ']');
          if (isMatchedPair) {
            const inner = s.slice(1, -1).trim();
            if (inner) s = inner;
          }
        }
      }
      // 6. Strip recognized prompt evidence metadata while preserving a closing ")" when outer parens were not yet unwrapped.
      s = s
        .replace(
          /\s*\|\s*credibility\s*:\s*(?:high|medium|low)(?:\s*,\s*stance\s*:\s*(?:supports|contradicts|neutral))?\s*(\)?)$/i,
          '$1',
        )
        .trim();
      // 7. Unwrap inline bold/code spans so formatted identifiers still participate in attribution.
      s = s
        .replace(/\*\*([^*]+)\*\*/g, '$1')
        .replace(/`([^`]+)`/g, '$1')
        .trim();
      if (s === prev) break;
    }
    return s.replace(/\s+/g, ' ').trim();
  }

  private cleanSourceLabel(raw: string): string {
    return this.cleanSourceLabelPreserveCase(raw).toLowerCase();
  }

  private isTechnicalIdentifier(val: string): boolean {
    return (
      /^as\d{1,10}$/i.test(val) ||
      /^\d{1,3}(?:\.\d{1,3}){3}$/.test(val) ||
      (val.includes(':') && /^[0-9a-f:.]+$/i.test(val)) ||
      /^0x[0-9a-f]{3,}$/i.test(val) ||
      /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i.test(val) ||
      /^[a-z0-9_.-]+\/[a-z0-9_.-]+$/i.test(val)
    );
  }

  private isExplicitHostContext(fullText: string, matchIdx: number): boolean {
    const before = fullText.slice(0, matchIdx);
    return /\b(?:host(?:name)?|domain|site|fqdn|server|dns|rdap|crt\.sh|url|target|origin)\s*[:=]\s*["'`\u201c\u2018([{*_~]*\s*$/i.test(
      before,
    );
  }

  private canonicalizeDomainCandidate(
    raw: string,
    allowInitialSurnameAsDomain = false,
  ): string | null {
    const strippedTrailingStop = raw.trim().replace(/[.\u3002\uff0e\uff61]$/, '');
    const usesIdeographicStop = /[\u3002\uff61]/.test(strippedTrailingStop);
    const trimmed = raw
      .trim()
      .replace(/[\u3002\uff0e\uff61]/g, '.')
      .replace(/\.$/, '');
    if (!trimmed || !trimmed.includes('.') || trimmed.includes('..') || /[\s/:@\\]/.test(trimmed)) {
      return null;
    }
    let host: string;
    try {
      host = new URL(`http://${trimmed}`).hostname.toLowerCase();
    } catch {
      return null;
    }
    if (!host || !host.includes('.') || /^(?:\d{1,3}\.){3}\d{1,3}$/.test(host)) return null;
    const lastLabel = host.slice(host.lastIndexOf('.') + 1);
    if (!/^(?:xn--[a-z0-9-]{2,}|[a-z]{2,24})$/.test(lastLabel)) return null;
    const isRealTld =
      Boolean(parseDomain(host).isIcann) || lastLabel === 'onion' || lastLabel === 'arpa';
    if (usesIdeographicStop && !isRealTld) {
      return null;
    }
    const labels = trimmed.split('.');
    if (
      labels.length === 2 &&
      /^\p{Lu}$/u.test(labels[0]!) &&
      /^\p{Lu}\p{Ll}+$/u.test(labels[1]!) &&
      !ONE_LETTER_DOMAIN_OVERRIDE_TLDS.has(lastLabel) &&
      !(allowInitialSurnameAsDomain && isRealTld)
    ) {
      return null;
    }
    return host;
  }

  private parseSentSource(raw: string): {
    full: string;
    fullPreserveCase: string;
    provider: string;
    identifier: string | null;
  } {
    const fullPreserveCase = this.cleanSourceLabelPreserveCase(raw);
    const full = fullPreserveCase.toLowerCase();
    if (!full) return { full: '', fullPreserveCase: '', provider: '', identifier: null };
    const colonIdx = full.indexOf(':');
    if (colonIdx > 0) {
      const provider = this.unwrapOuterFormatting(full.slice(0, colonIdx).trim());
      const afterColon = full[colonIdx + 1] ?? '';
      const rawId = full.slice(colonIdx + 1).trim();
      const looksLikeIpv6 =
        rawId.includes(':') &&
        /^[0-9a-f:]/i.test(rawId) &&
        !/\s/.test(afterColon) &&
        /^[0-9a-f]{1,4}$/i.test(provider);
      if (provider && rawId && !looksLikeIpv6) {
        const unwrapped = this.unwrapIdentifierBrackets(rawId);
        const identifier =
          this.canonicalizeIpv6Literal(unwrapped) ??
          this.canonicalizeDomainCandidate(unwrapped, true) ??
          this.normalizeAsnLike(unwrapped);
        return { full, fullPreserveCase, provider, identifier };
      }
    }
    return { full, fullPreserveCase, provider: full, identifier: null };
  }

  private parseIdentifierPart(
    rawPart: string,
    providerSentIds: ReadonlySet<string>,
    isCountryProvider: boolean,
    knownProviders: ReadonlyArray<string>,
    includeRepos: boolean,
    allowGenericSuffix: boolean,
    rawPartPreserveCase?: string,
  ): { identifier: string | null; allTechIds: string[] } {
    const cand = this.unwrapIdentifierBrackets(rawPart);
    const normCand = this.canonicalizeIpv6Literal(cand) ?? this.normalizeAsnLike(cand);
    const allTechIds = this.extractTechnicalIdentifiers(
      rawPartPreserveCase ?? rawPart,
      knownProviders,
      includeRepos,
      true,
    );
    if (allTechIds.length > 0) {
      const chosenId = allTechIds.find((id) => !providerSentIds.has(id)) ?? allTechIds[0]!;
      return { identifier: chosenId, allTechIds };
    }
    if (isCountryProvider) {
      const parenNoteMatch = /^(.+?)\s*\(([^()]+)\)$/.exec(cand);
      if (parenNoteMatch && parenNoteMatch[1]?.trim() && parenNoteMatch[2]?.trim()) {
        const base = this.unwrapIdentifierBrackets(parenNoteMatch[1].trim());
        const note = this.unwrapIdentifierBrackets(parenNoteMatch[2].trim());
        const baseIso = resolveCountryIso2(base, {
          allowTwoLetterCode: true,
          allowThreeLetterCode: true,
        });
        const noteCandidates = resolveCountryIso2Candidates(note, {
          allowTwoLetterCode: true,
          allowThreeLetterCode: true,
          includeDemonyms: true,
        });
        if (baseIso && noteCandidates && noteCandidates.has(baseIso)) {
          return { identifier: baseIso, allTechIds: [] };
        }
        if (baseIso && noteCandidates && !noteCandidates.has(baseIso)) {
          return { identifier: `${baseIso} (${note})`, allTechIds: [] };
        }
        if (baseIso && GENERIC_PROVIDER_SUFFIXES.has(note)) {
          return { identifier: baseIso, allTechIds: [] };
        }
        if (baseIso) {
          return { identifier: `${baseIso} (${note})`, allTechIds: [] };
        }
      }
      const iso = resolveCountryIso2(cand, {
        allowTwoLetterCode: true,
        allowThreeLetterCode: true,
      });
      if (iso) return { identifier: iso, allTechIds: [] };
    }
    if (allowGenericSuffix) {
      const strippedLeadPrep = cand.replace(/^(?:via|from|by|on|for|of)\s+/i, '').trim();
      if (GENERIC_PROVIDER_SUFFIXES.has(cand) || GENERIC_PROVIDER_SUFFIXES.has(strippedLeadPrep)) {
        return { identifier: null, allTechIds: [] };
      }
    }
    const targetPhrase =
      /^(?:article|page|entry|filing|report|routing|outage|outages|telemetry|data|health|status|overview|alert|alerts|info|lookup|pivot)\s+(?:on|about|for|of|in)\s+(.+)$/i.exec(
        cand,
      );
    if (targetPhrase && targetPhrase[1]?.trim()) {
      const captured = this.unwrapIdentifierBrackets(targetPhrase[1].trim());
      if (isCountryProvider) {
        const capIso = resolveCountryIso2(captured, {
          allowTwoLetterCode: true,
          allowThreeLetterCode: true,
        });
        if (capIso) return { identifier: capIso, allTechIds: [] };
      }
      return { identifier: captured, allTechIds: [] };
    }
    return { identifier: normCand, allTechIds: [] };
  }

  private getProviderIdContext(
    provider: string,
    parsedSnippets: ReadonlyArray<{ full: string; provider: string; identifier: string | null }>,
  ): { providerSentIds: Set<string>; isCountryProvider: boolean } {
    const matching = parsedSnippets.filter(
      (ps) => ps.identifier !== null && this.providerMatches(provider, ps.provider),
    );
    const providerSentIds = new Set(matching.map((ps) => ps.identifier!));
    const hasTwoChar = [...providerSentIds].some((id) => /^[a-z]{2}$/i.test(id));
    const isCountryProvider =
      hasTwoChar &&
      (this.isCountryAwareProvider(provider) ||
        matching.some((ps) => this.isCountryAwareProvider(ps.provider)));
    return { providerSentIds, isCountryProvider };
  }

  private parseCitedSource(
    raw: string,
    parsedSnippets: ReadonlyArray<{ full: string; provider: string; identifier: string | null }>,
    knownProviders: ReadonlyArray<string>,
    isSnippetRepoProvider: (provider: string) => boolean,
    hasAnyRepoProvider: boolean,
  ): { full: string; provider: string; identifier: string | null; allTechIds: string[] } {
    const cleanedCase = this.cleanSourceLabelPreserveCase(raw);
    const cleaned = cleanedCase.toLowerCase();
    if (!cleaned) return { full: '', provider: '', identifier: null, allTechIds: [] };

    const knownProviderSet = new Set(knownProviders.map((kp) => kp.toLowerCase()));
    const prefixSet = new Set<string>(knownProviders);
    for (const rp of RESERVED_PROVIDER_NAMES) {
      prefixSet.add(rp);
    }
    for (const kp of knownProviders) {
      const words = kp.split(' ');
      for (let w = 1; w < words.length; w++) {
        const pref = words.slice(0, w).join(' ');
        if (pref.length >= 3 && !GENERIC_PROVIDER_PREFIX_STOPWORDS.has(pref)) {
          prefixSet.add(pref);
        }
      }
    }
    const providerPrefixes = [...prefixSet].sort((a, b) => b.length - a.length);
    const recognizedProviders = [...new Set([...knownProviders, ...RESERVED_PROVIDER_NAMES])];

    const wholeLabelTechIdsFor = (includeRepos: boolean): string[] =>
      this.extractTechnicalIdentifiers(cleanedCase, knownProviders, includeRepos).filter(
        (id) => !knownProviderSet.has(id),
      );
    const withWholeLabelTechIds = (
      result: {
        full: string;
        provider: string;
        identifier: string | null;
        allTechIds: string[];
      },
      includeRepos: boolean,
    ) => ({
      ...result,
      allTechIds: [...new Set([...wholeLabelTechIdsFor(includeRepos), ...result.allTechIds])],
    });

    // Rule 1: Exact match to a sent snippet's full label (preferring unstructured) or a known provider name.
    const exactUnstructured = parsedSnippets.find(
      (ps) => ps.identifier === null && ps.full === cleaned,
    );
    if (exactUnstructured) {
      return {
        full: cleaned,
        provider: exactUnstructured.provider,
        identifier: null,
        allTechIds: [],
      };
    }
    const exactStructured = parsedSnippets.find((ps) => ps.full === cleaned);
    if (exactStructured) {
      const includeRepos = isSnippetRepoProvider(exactStructured.provider);
      return withWholeLabelTechIds(
        {
          full: cleaned,
          provider: exactStructured.provider,
          identifier: exactStructured.identifier,
          allTechIds: exactStructured.identifier
            ? this.extractTechnicalIdentifiers(
                exactStructured.identifier,
                knownProviders,
                includeRepos,
              )
            : [],
        },
        includeRepos,
      );
    }
    if (knownProviders.includes(cleaned) || prefixSet.has(cleaned)) {
      return { full: cleaned, provider: cleaned, identifier: null, allTechIds: [] };
    }

    // Rule 2: Explicit colon split ("provider: identifier"), guarding against splitting IPv6 literals.
    const colonIdx = cleaned.indexOf(':');
    if (colonIdx > 0) {
      const rawLeft = cleaned.slice(0, colonIdx).trim();
      const afterColon = cleaned[colonIdx + 1] ?? '';
      const rawRight = cleaned.slice(colonIdx + 1).trim();
      const looksLikeIpv6Split =
        afterColon !== ' ' &&
        rawRight.includes(':') &&
        /^[0-9a-f:]/i.test(rawRight) &&
        (/^[0-9a-f]{1,4}$/i.test(rawLeft) ||
          /(?:^|[\s(,/[#\-\u2013\u2014])[0-9a-f]{1,4}$/i.test(rawLeft));
      if (!looksLikeIpv6Split) {
        const provider = this.unwrapOuterFormatting(rawLeft);
        if (provider && rawRight) {
          const includeRepos = isSnippetRepoProvider(provider);
          const { providerSentIds, isCountryProvider } = this.getProviderIdContext(
            provider,
            parsedSnippets,
          );
          const colonIdxCase = cleanedCase.indexOf(':');
          const rawRightCase =
            colonIdxCase > 0 ? cleanedCase.slice(colonIdxCase + 1).trim() : rawRight;
          const parsedId = this.parseIdentifierPart(
            rawRight,
            providerSentIds,
            isCountryProvider,
            knownProviders,
            includeRepos,
            false,
            rawRightCase,
          );
          return withWholeLabelTechIds(
            {
              full: cleaned,
              provider,
              identifier: parsedId.identifier,
              allTechIds: parsedId.allTechIds,
            },
            includeRepos,
          );
        }
      }
    }

    // Rule 3: Longest known provider (or word-boundary prefix) with per-provider identifier scoping.
    for (const kp of providerPrefixes) {
      if (!cleaned.startsWith(kp) || cleaned.length <= kp.length) continue;
      const rest = cleaned.slice(kp.length);
      const sepMatch =
        /^\s*,\s*(.+)$/.exec(rest) ??
        /^\s*[-–—/]\s*(.+)$/.exec(rest) ??
        /^\s*#\s*(.+)$/.exec(rest) ??
        /^\s*\(([^()]+)\)$/.exec(rest) ??
        /^\s*\[([^[\]]+)\]$/.exec(rest) ??
        /^\s+(.+)$/.exec(rest);
      if (sepMatch && sepMatch[1]?.trim()) {
        const includeRepos = isSnippetRepoProvider(kp);
        const { providerSentIds, isCountryProvider } = this.getProviderIdContext(
          kp,
          parsedSnippets,
        );
        const kpEsc = kp.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const kpPrefixCaseMatch = new RegExp(
          `^${kpEsc}(?:\\s*,\\s*(.+)|\\s*[-–—/]\\s*(.+)|\\s*#\\s*(.+)|\\s*\\(([^()]+)\\)|\\s*\\[([^\\[\\]]+)\\]|\\s+(.+))$`,
          'i',
        ).exec(cleanedCase);
        const rawRestCase = kpPrefixCaseMatch
          ? (
              kpPrefixCaseMatch[1] ??
              kpPrefixCaseMatch[2] ??
              kpPrefixCaseMatch[3] ??
              kpPrefixCaseMatch[4] ??
              kpPrefixCaseMatch[5] ??
              kpPrefixCaseMatch[6] ??
              ''
            ).trim()
          : undefined;
        const parsedId = this.parseIdentifierPart(
          sepMatch[1].trim(),
          providerSentIds,
          isCountryProvider,
          knownProviders,
          includeRepos,
          true,
          rawRestCase || undefined,
        );
        return withWholeLabelTechIds(
          {
            full: cleaned,
            provider: kp,
            identifier: parsedId.identifier,
            allTechIds: parsedId.allTechIds,
          },
          includeRepos,
        );
      }
    }

    // Rule 4: Parenthesized reversed ("AS133 (RIPEstat)", "Iraq (RIPEstat Country Routing)"),
    // shortened-provider ("Infra Pivot (foo.bar.com)"), and reversed-delimiter forms ("X via P", "X - P", "Reuters/GDELT").
    const parenMatch = /^(.+?)\s*\(([^()]+)\)$/.exec(cleaned);
    const parenMatchCase = /^(.+?)\s*\(([^()]+)\)$/.exec(cleanedCase);
    if (parenMatch && parenMatch[1]?.trim() && parenMatch[2]?.trim()) {
      const left = this.unwrapOuterFormatting(parenMatch[1].trim());
      const right = this.unwrapOuterFormatting(parenMatch[2].trim());
      const leftCase = parenMatchCase?.[1]?.trim()
        ? this.unwrapOuterFormatting(parenMatchCase[1].trim())
        : undefined;
      const rightCase = parenMatchCase?.[2]?.trim()
        ? this.unwrapOuterFormatting(parenMatchCase[2].trim())
        : undefined;
      if (recognizedProviders.some((kp) => this.providerMatches(right, kp))) {
        const includeRepos = isSnippetRepoProvider(right);
        const { providerSentIds, isCountryProvider } = this.getProviderIdContext(
          right,
          parsedSnippets,
        );
        const parsedId = this.parseIdentifierPart(
          left,
          providerSentIds,
          isCountryProvider,
          knownProviders,
          includeRepos,
          true,
          leftCase,
        );
        return withWholeLabelTechIds(
          {
            full: cleaned,
            provider: right,
            identifier: parsedId.identifier,
            allTechIds: parsedId.allTechIds,
          },
          includeRepos,
        );
      }
      if (recognizedProviders.some((kp) => this.providerMatches(left, kp))) {
        const includeRepos = isSnippetRepoProvider(left);
        const { providerSentIds, isCountryProvider } = this.getProviderIdContext(
          left,
          parsedSnippets,
        );
        const parsedId = this.parseIdentifierPart(
          right,
          providerSentIds,
          isCountryProvider,
          knownProviders,
          includeRepos,
          true,
          rightCase,
        );
        return withWholeLabelTechIds(
          {
            full: cleaned,
            provider: left,
            identifier: parsedId.identifier,
            allTechIds: parsedId.allTechIds,
          },
          includeRepos,
        );
      }
    }

    for (const kp of providerPrefixes) {
      if (!cleaned.endsWith(kp) || cleaned.length <= kp.length) continue;
      const before = cleaned.slice(0, cleaned.length - kp.length);
      const revMatch = /^(.+?)(?:\s+via\s+|\s*[-–—|,/]\s*)$/.exec(before);
      if (revMatch && revMatch[1]?.trim()) {
        const includeRepos = isSnippetRepoProvider(kp);
        const { providerSentIds, isCountryProvider } = this.getProviderIdContext(
          kp,
          parsedSnippets,
        );
        const kpEsc = kp.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const revCaseMatch = new RegExp(
          `^(.+?)(?:\\s+via\\s+|\\s*[-–—|,/]\\s*)${kpEsc}$`,
          'i',
        ).exec(cleanedCase);
        const parsedId = this.parseIdentifierPart(
          revMatch[1].trim(),
          providerSentIds,
          isCountryProvider,
          knownProviders,
          includeRepos,
          true,
          revCaseMatch?.[1]?.trim(),
        );
        return withWholeLabelTechIds(
          {
            full: cleaned,
            provider: kp,
            identifier: parsedId.identifier,
            allTechIds: parsedId.allTechIds,
          },
          includeRepos,
        );
      }
    }

    // Rule 5: Unrecognized generic/paraphrased label (still carry whole-label technical IDs for ownership binding).
    return {
      full: cleaned,
      provider: cleaned,
      identifier: null,
      allTechIds: wholeLabelTechIdsFor(hasAnyRepoProvider),
    };
  }

  private resolveReservedProviderFamily(provider: string): string | null {
    const p = provider.trim().toLowerCase();
    if (!p) return null;
    if (/^infra\s+pivot\s*\(\s*rdap(?:\b|\s*\))/.test(p) || /^rdap(?:\b|\s*\()/.test(p)) {
      return 'rdap';
    }
    if (/^infra\s+pivot\s*\(\s*crt\.sh(?:\b|\s*\))/.test(p) || /^crt\.sh(?:\b|\s*\()/.test(p)) {
      return 'crt.sh';
    }
    if (/^infra\s+pivot\s*\(\s*ripestat(?:\b|\s*\))/.test(p)) {
      return 'ripestat';
    }
    if (/^ripestat\s+country(?:\b|\s*\()/.test(p)) {
      return 'ripestat-country';
    }
    if (/^ripestat(?:\b|\s*\()/.test(p)) {
      return 'ripestat';
    }
    if (/^infra\s+pivot\s*\([^()]+\)/.test(p)) {
      return 'infra-pivot-other';
    }
    if (/^infra\s+pivot(?:\b|$)/.test(p)) {
      return 'infra-pivot';
    }
    if (/^wikipedia(?:\b|\s*\()/.test(p)) return 'wikipedia';
    if (/^gdelt(?:\b|\s*\()/.test(p)) return 'gdelt';
    if (/^ioda(?:\b|\s*\()/.test(p)) return 'ioda';
    if (/^cloudflare\s+radar(?:\b|\s*\()/.test(p)) return 'cloudflare-radar';
    if (/^sec\s+edgar(?:\b|\s*\()/.test(p)) return 'sec-edgar';
    if (/^github(?:\b|\s*\()/.test(p)) return 'github';
    if (/^etherscan(?:\b|\s*\()/.test(p)) return 'etherscan';
    if (/^dexscreener(?:\b|\s*\()/.test(p)) return 'dexscreener';
    if (/^wayback\s+machine(?:\b|\s*\()/.test(p)) return 'wayback';
    if (/^veritas\s+identity(?:\b|\s*\()/.test(p)) return 'veritas-identity';
    if (/^social\s+graph(?:\b|\s*\()/.test(p)) return 'social-graph';
    return null;
  }

  private extractProviderEntityKind(provider: string): 'domain' | 'ip' | 'asn' | null {
    if (/\bdomain\b/i.test(provider)) return 'domain';
    if (/\bip\b/i.test(provider)) return 'ip';
    if (/\basn\b/i.test(provider)) return 'asn';
    return null;
  }

  private inferEntityKindFromIdentifier(
    identifier: string | null | undefined,
  ): 'domain' | 'ip' | 'asn' | 'country' | null {
    if (!identifier) return null;
    const trimmed = identifier.trim();
    if (!trimmed) return null;
    if (/^as\d{1,10}$/i.test(trimmed)) return 'asn';
    if (/^(?:\d{1,3}\.){3}\d{1,3}(?:\/\d{1,2})?$/.test(trimmed)) return 'ip';
    if (trimmed.includes(':') && this.extractCanonicalIpv6FromToken(trimmed) !== null) return 'ip';
    if (/^[a-z]{2}$/i.test(trimmed)) return 'country';
    if (/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i.test(trimmed)) return 'domain';
    return null;
  }

  private providerFamilyMatches(
    citedProvider: string,
    sentProvider: string,
    sentIdentifier?: string | null,
  ): boolean {
    const cf = this.resolveReservedProviderFamily(citedProvider);
    const sf = this.resolveReservedProviderFamily(sentProvider);
    if (cf === null || sf === null) return false;
    if (cf === sf) {
      if (cf === 'rdap' || cf === 'ripestat') {
        const ck = this.extractProviderEntityKind(citedProvider);
        const sk =
          this.extractProviderEntityKind(sentProvider) ??
          this.inferEntityKindFromIdentifier(sentIdentifier);
        if (ck && sk && ck !== sk) return false;
      }
      return true;
    }
    if (cf === 'ripestat' && sf === 'ripestat-country') {
      return this.extractProviderEntityKind(citedProvider) === null;
    }
    if (cf === 'infra-pivot' && sentProvider.trim().toLowerCase().startsWith('infra pivot')) {
      return true;
    }
    return false;
  }

  private providerMatches(a: string, b: string): boolean {
    if (!a || !b) return false;
    if (a === b) return true;
    if (this.providerFamilyMatches(a, b) || this.providerFamilyMatches(b, a)) return true;
    if (a.length < 3 || b.length < 3) return false;
    const isDelimiterPrefix = (prefix: string, full: string): boolean => {
      if (!full.startsWith(prefix)) return false;
      const next = full[prefix.length];
      return next === ' ' || next === '(';
    };
    return isDelimiterPrefix(a, b) || isDelimiterPrefix(b, a);
  }

  private evaluateAttributedPool(
    matches: ReadonlyArray<{
      index: number;
      snippet: RetrievedSnippet;
      verbatim: boolean;
      overlap: number;
    }>,
    attributedIndices: ReadonlySet<number>,
    side: 'supporting' | 'contradicting',
    rawSource: string,
    reasonLabel: string,
  ): RetrievedSnippet | null {
    const attributedPool = matches.filter((m) => attributedIndices.has(m.index));
    if (attributedPool.length === 0) {
      this.logger.debug(
        `Dropping misattributed ${side} citation from "${rawSource}": excerpt matched a different ${reasonLabel}`,
      );
      return null;
    }
    const otherPool = matches.filter((m) => !attributedIndices.has(m.index));
    const attrVerbatim = attributedPool.filter((m) => m.verbatim);
    const otherVerbatim = otherPool.filter((m) => m.verbatim);
    if (otherVerbatim.length > 0 && attrVerbatim.length === 0) {
      this.logger.debug(
        `Dropping misattributed ${side} citation from "${rawSource}": verbatim excerpt belongs to a different ${reasonLabel}`,
      );
      return null;
    }
    if (attrVerbatim.length > 0) {
      const chosen = attrVerbatim.find((m) => !this.isOppositeStance(side, m.snippet.stance));
      if (!chosen) {
        this.logger.debug(
          `Dropping opposite-stance ${side} citation from "${rawSource}": attributed snippet contradicts requested side`,
        );
        return null;
      }
      return chosen.snippet;
    }
    const bestAttrOverlap = Math.max(...attributedPool.map((m) => m.overlap));
    const maxOtherOverlap = otherPool.length > 0 ? Math.max(...otherPool.map((m) => m.overlap)) : 0;
    if (maxOtherOverlap > bestAttrOverlap + 1e-9) {
      this.logger.debug(
        `Dropping misattributed ${side} citation from "${rawSource}": stronger match exists in a different ${reasonLabel}`,
      );
      return null;
    }
    const bestAttr = attributedPool.filter((m) => m.overlap >= bestAttrOverlap - 1e-9);
    if (bestAttr.some((m) => this.isOppositeStance(side, m.snippet.stance))) {
      this.logger.debug(
        `Dropping opposite-stance ${side} citation from "${rawSource}": attributed snippet contradicts requested side`,
      );
      return null;
    }
    return bestAttr[0]!.snippet;
  }

  private checkAndLogGrounding(
    item: EvidenceItem,
    side: 'supporting' | 'contradicting',
    sentSnippets: RetrievedSnippet[],
    prepared?: PreparedGroundingContext,
  ): RetrievedSnippet | null {
    if (item.excerpt.length > MAX_CITATION_EXCERPT_CHARS) {
      this.logger.debug(
        `Dropping oversized ${side} citation excerpt from "${item.source}" (${item.excerpt.length} chars > ${MAX_CITATION_EXCERPT_CHARS})`,
      );
      return null;
    }

    if (item.source.length > MAX_CITATION_SOURCE_CHARS) {
      this.logger.debug(
        `Dropping oversized ${side} citation source (${item.source.length} chars > ${MAX_CITATION_SOURCE_CHARS})`,
      );
      return null;
    }

    if (typeof item.url === 'string' && item.url.length > MAX_CITATION_SOURCE_CHARS) {
      this.logger.debug(
        `Dropping oversized ${side} citation url (${item.url.length} chars > ${MAX_CITATION_SOURCE_CHARS})`,
      );
      return null;
    }

    const ctx = prepared ?? this.prepareGroundingContext(sentSnippets);
    const citationCacheKey = `${side}\0${item.source}\0${item.url ?? ''}\0${item.excerpt}`;
    if (ctx.citationResultCache.has(citationCacheKey)) {
      return ctx.citationResultCache.get(citationCacheKey) ?? null;
    }
    const cacheAndReturn = (val: RetrievedSnippet | null): RetrievedSnippet | null => {
      ctx.citationResultCache.set(citationCacheKey, val);
      return val;
    };

    const citedTokenized = this.tokenizeForGrounding(item.excerpt);
    if (citedTokenized.tokens.length === 0) {
      this.logger.debug(`Dropping empty ${side} citation from "${item.source}"`);
      return cacheAndReturn(null);
    }

    const {
      parsedSnippets,
      knownProviders,
      sentFullSet,
      hasAnyRepoProvider,
      isSnippetRepoProvider,
      normalizedSnippetUrls,
      normalizedSnippetUrlSet,
      anySnippetHasUrl,
      snippetOwnedIds,
    } = ctx.getSourceMeta();

    // Reconcile explicit item.url using an explicit placeholder allowlist; unwrap/scan everything else.
    const citationUrlSet = new Set<string>();
    const itemUrlBareDomains: string[] = [];
    let itemUrlLabelText: string | null = null;
    let explicitItemUrl: string | null = null;
    if (typeof item.url === 'string' && item.url.trim().length > 0) {
      const rawItemUrl = item.url.trim();
      const rawPlaceholder = this.unwrapOuterFormatting(rawItemUrl)
        .replace(/^\[(.*)\]$/, '$1')
        .replace(/^\((.*)\)$/, '$1')
        .trim();
      const placeholderKey = trimTrailingChars(rawPlaceholder, '.,;:').toLowerCase();
      const isEmptyPlaceholder =
        placeholderKey === '' || placeholderKey === '""' || placeholderKey === "''";
      if (!isEmptyPlaceholder && !ITEM_URL_PLACEHOLDERS.has(placeholderKey)) {
        const itemMd = this.parseMarkdownCitationLink(rawItemUrl);
        if (itemMd) {
          if (itemMd.trailing.length > 0) {
            this.logger.debug(
              `Dropping ${side} citation with trailing text in markdown url "${item.url}"`,
            );
            return null;
          }
          const mdLabel = itemMd.label;
          const labelSpans = scanUrlSpans(mdLabel);
          if (labelSpans.length > 0) {
            for (const sp of labelSpans) {
              const normLabelUrl = this.normalizeUrlPreferringRetrieved(
                mdLabel.slice(sp.start, sp.end),
                normalizedSnippetUrlSet,
              );
              if (!normLabelUrl) {
                this.logger.debug(
                  `Dropping ${side} citation with invalid url in markdown url label "${item.url}"`,
                );
                return null;
              }
              citationUrlSet.add(normLabelUrl);
            }
          }
          const strippedLabel = stripUrlSpans(mdLabel);
          itemUrlLabelText = strippedLabel;
          if (
            MALFORMED_HTTP_SCHEME_RE.test(strippedLabel) ||
            NON_HTTP_SCHEME_RE.test(strippedLabel)
          ) {
            this.logger.debug(
              `Dropping ${side} citation with malformed/non-HTTP url in markdown url label "${item.url}"`,
            );
            return null;
          }
          PROTOCOL_RELATIVE_URL_RE.lastIndex = 0;
          for (const pr of strippedLabel.matchAll(PROTOCOL_RELATIVE_URL_RE)) {
            const normPr = this.normalizeUrlPreferringRetrieved(
              `https://${pr[1]!}`,
              normalizedSnippetUrlSet,
            );
            if (!normPr) return null;
            citationUrlSet.add(normPr);
          }
          SCHEMELESS_URL_TOKEN_RE.lastIndex = 0;
          for (const sm of strippedLabel.matchAll(SCHEMELESS_URL_TOKEN_RE)) {
            if (/^\d{1,3}(?:\.\d{1,3}){3}\//.test(sm[1]!)) continue;
            const normSm = this.normalizeUrlPreferringRetrieved(
              `https://${sm[1]!}`,
              normalizedSnippetUrlSet,
            );
            if (!normSm) return null;
            citationUrlSet.add(normSm);
          }
          const normDestForHost = this.normalizeUrlPreferringRetrieved(
            itemMd.dest,
            normalizedSnippetUrlSet,
          );
          let destHost = '';
          if (normDestForHost) {
            try {
              destHost = new URL(normDestForHost).hostname.toLowerCase().replace(/^www\./, '');
            } catch {
              destHost = '';
            }
          }
          if (destHost) {
            for (const dm of strippedLabel.matchAll(BARE_DOMAIN_IN_ITEM_URL_RE)) {
              const canonical = this.canonicalizeDomainCandidate(
                dm[1]!,
                this.isExplicitHostContext(strippedLabel, dm.index ?? 0),
              );
              if (!canonical) continue;
              const labelHost = canonical.replace(/^www\./, '');
              if (labelHost !== destHost && !destHost.endsWith(`.${labelHost}`)) {
                itemUrlBareDomains.push(labelHost);
              }
            }
          }
        }
        const itemCandidate = itemMd ? itemMd.dest : rawItemUrl;
        const unwrappedItemUrl = this.stripUrlCitationWrappers(itemCandidate);
        if (/^[a-z][a-z0-9+.-]*:/i.test(unwrappedItemUrl) || unwrappedItemUrl.startsWith('//')) {
          explicitItemUrl = this.normalizeUrlPreferringRetrieved(
            unwrappedItemUrl,
            normalizedSnippetUrlSet,
          );
          if (!explicitItemUrl) {
            this.logger.debug(`Dropping ${side} citation with invalid url "${item.url}"`);
            return null;
          }
          citationUrlSet.add(explicitItemUrl);
        } else if (SCHEMELESS_DOMAIN_URL_RE.test(unwrappedItemUrl)) {
          explicitItemUrl = this.normalizeUrlPreferringRetrieved(
            `https://${unwrappedItemUrl}`,
            normalizedSnippetUrlSet,
          );
          if (!explicitItemUrl) {
            this.logger.debug(`Dropping ${side} citation with invalid url "${item.url}"`);
            return null;
          }
          citationUrlSet.add(explicitItemUrl);
        } else {
          const itemSpans = scanUrlSpans(itemCandidate);
          if (itemSpans.length === 1) {
            explicitItemUrl = this.normalizeUrlPreferringRetrieved(
              itemCandidate.slice(itemSpans[0]!.start, itemSpans[0]!.end),
              normalizedSnippetUrlSet,
            );
            if (!explicitItemUrl) {
              this.logger.debug(`Dropping ${side} citation with invalid url "${item.url}"`);
              return null;
            }
            citationUrlSet.add(explicitItemUrl);
            const remainingItemUrl = stripUrlSpans(itemCandidate);
            itemUrlLabelText = remainingItemUrl;
            if (
              MALFORMED_HTTP_SCHEME_RE.test(remainingItemUrl) ||
              /https?:\/\//i.test(remainingItemUrl) ||
              NON_HTTP_SCHEME_RE.test(remainingItemUrl)
            ) {
              this.logger.debug(
                `Dropping ${side} citation with malformed/extra url in "${item.url}"`,
              );
              return null;
            }
            PROTOCOL_RELATIVE_URL_RE.lastIndex = 0;
            for (const pr of remainingItemUrl.matchAll(PROTOCOL_RELATIVE_URL_RE)) {
              const normPr = this.normalizeUrlPreferringRetrieved(
                `https://${pr[1]!}`,
                normalizedSnippetUrlSet,
              );
              if (!normPr) return null;
              citationUrlSet.add(normPr);
            }
            SCHEMELESS_URL_TOKEN_RE.lastIndex = 0;
            for (const sm of remainingItemUrl.matchAll(SCHEMELESS_URL_TOKEN_RE)) {
              if (/^\d{1,3}(?:\.\d{1,3}){3}\//.test(sm[1]!)) continue;
              const normSm = this.normalizeUrlPreferringRetrieved(
                `https://${sm[1]!}`,
                normalizedSnippetUrlSet,
              );
              if (!normSm) return null;
              citationUrlSet.add(normSm);
            }
            let destHost = '';
            try {
              destHost = new URL(explicitItemUrl).hostname.toLowerCase().replace(/^www\./, '');
            } catch {
              destHost = '';
            }
            if (destHost) {
              for (const dm of remainingItemUrl.matchAll(BARE_DOMAIN_IN_ITEM_URL_RE)) {
                const canonical = this.canonicalizeDomainCandidate(
                  dm[1]!,
                  this.isExplicitHostContext(remainingItemUrl, dm.index ?? 0),
                );
                if (!canonical) continue;
                const labelHost = canonical.replace(/^www\./, '');
                if (labelHost !== destHost && !destHost.endsWith(`.${labelHost}`)) {
                  itemUrlBareDomains.push(labelHost);
                }
              }
            }
          } else {
            this.logger.debug(`Dropping ${side} citation with unparseable url "${item.url}"`);
            return null;
          }
        }
      }
    }

    let effectiveSource = item.source;
    const mdLink = this.parseMarkdownCitationLink(effectiveSource);
    if (mdLink) {
      effectiveSource = mdLink.trailing ? `${mdLink.label} ${mdLink.trailing}` : mdLink.label;
      const mdDestUrl = this.normalizeUrlPreferringRetrieved(mdLink.dest, normalizedSnippetUrlSet);
      if (!mdDestUrl) {
        this.logger.debug(`Dropping ${side} citation with invalid markdown URL "${item.source}"`);
        return null;
      }
      citationUrlSet.add(mdDestUrl);
    }

    // Preserve exact retrieved labels that legitimately contain URLs or slashes (e.g. Wayback Machine,
    // Wikipedia titles with "Node.js/Deno"), while still enforcing item.url and Markdown destinations above.
    const isExactSentLabel = sentFullSet.has(this.cleanSourceLabel(effectiveSource));
    let directLabelUrl: string | null = null;
    if (!isExactSentLabel) {
      let remainingSource = effectiveSource;
      const unwrappedForUrl = this.stripUrlCitationWrappers(remainingSource);
      if (/^https?:\/\/\S+$/i.test(unwrappedForUrl)) {
        directLabelUrl = this.normalizeUrlPreferringRetrieved(
          unwrappedForUrl,
          normalizedSnippetUrlSet,
        );
        if (!directLabelUrl) {
          this.logger.debug(`Dropping ${side} citation with invalid direct URL "${item.source}"`);
          return null;
        }
        citationUrlSet.add(directLabelUrl);
      } else {
        // Run URL extraction passes sequentially (never mutually exclusively) so mixed explicit +
        // protocol-relative + scheme-less destinations cannot mask a conflicting URL.
        const spans = scanUrlSpans(remainingSource);
        if (spans.length > 0) {
          const chunks: string[] = [];
          let cursor = 0;
          const embeddedUrls: string[] = [];
          for (const span of spans) {
            chunks.push(remainingSource.slice(cursor, span.start));
            const rawSpanUrl = remainingSource.slice(span.start, span.end);
            const normSpanUrl = this.normalizeUrlPreferringRetrieved(
              rawSpanUrl,
              normalizedSnippetUrlSet,
            );
            if (!normSpanUrl) {
              this.logger.debug(
                `Dropping ${side} citation with invalid embedded URL "${rawSpanUrl}" in "${item.source}"`,
              );
              return null;
            }
            citationUrlSet.add(normSpanUrl);
            embeddedUrls.push(normSpanUrl);
            chunks.push(' ');
            cursor = span.end;
          }
          chunks.push(remainingSource.slice(cursor));
          remainingSource = chunks
            .join('')
            .replace(/\(\s*\)/g, ' ')
            .replace(/\[\s*\]/g, ' ')
            .trim();
          if (!this.cleanSourceLabel(remainingSource) && embeddedUrls.length === 1) {
            directLabelUrl = embeddedUrls[0]!;
          }
        }
        if (
          MALFORMED_HTTP_SCHEME_RE.test(remainingSource) ||
          /https?:\/\//i.test(remainingSource)
        ) {
          this.logger.debug(`Dropping ${side} citation with malformed URL "${item.source}"`);
          return null;
        }
        if (NON_HTTP_SCHEME_RE.test(remainingSource)) {
          this.logger.debug(`Dropping ${side} citation with non-HTTP URL scheme "${item.source}"`);
          return null;
        }

        const prMatches: Array<{ start: number; end: number; raw: string; norm: string }> = [];
        PROTOCOL_RELATIVE_URL_RE.lastIndex = 0;
        let prMatch: RegExpExecArray | null;
        while ((prMatch = PROTOCOL_RELATIVE_URL_RE.exec(remainingSource)) !== null) {
          const rawPr = prMatch[1]!;
          const normPr = this.normalizeUrlPreferringRetrieved(
            `https://${rawPr}`,
            normalizedSnippetUrlSet,
          );
          if (!normPr) {
            this.logger.debug(
              `Dropping ${side} citation with invalid protocol-relative URL "//${rawPr}" in "${item.source}"`,
            );
            return null;
          }
          prMatches.push({
            start: prMatch.index,
            end: prMatch.index + prMatch[0].length,
            raw: rawPr,
            norm: normPr,
          });
          citationUrlSet.add(normPr);
        }
        if (prMatches.length > 0) {
          const chunks: string[] = [];
          let cursor = 0;
          for (const m of prMatches) {
            chunks.push(remainingSource.slice(cursor, m.start));
            chunks.push(' ');
            cursor = m.end;
          }
          chunks.push(remainingSource.slice(cursor));
          remainingSource = chunks
            .join('')
            .replace(/\(\s*\)/g, ' ')
            .replace(/\[\s*\]/g, ' ')
            .trim();
          if (
            prMatches.length === 1 &&
            !this.cleanSourceLabel(remainingSource) &&
            citationUrlSet.size === 1
          ) {
            directLabelUrl = prMatches[0]!.norm;
          }
        }

        const schemelessMatches: Array<{ start: number; end: number; raw: string; norm: string }> =
          [];
        SCHEMELESS_URL_TOKEN_RE.lastIndex = 0;
        let smMatch: RegExpExecArray | null;
        while ((smMatch = SCHEMELESS_URL_TOKEN_RE.exec(remainingSource)) !== null) {
          const rawTok = smMatch[1]!;
          const rawTokLower = rawTok.toLowerCase();
          if (
            parsedSnippets.some((ps) => ps.full.includes(rawTokLower)) ||
            /^\d{1,3}(?:\.\d{1,3}){3}\//.test(rawTok)
          ) {
            continue;
          }
          const normTok = this.normalizeUrlPreferringRetrieved(
            `https://${rawTok}`,
            normalizedSnippetUrlSet,
          );
          if (!normTok) {
            this.logger.debug(
              `Dropping ${side} citation with invalid scheme-less URL "${rawTok}" in "${item.source}"`,
            );
            return null;
          }
          schemelessMatches.push({
            start: smMatch.index,
            end: smMatch.index + rawTok.length,
            raw: rawTok,
            norm: normTok,
          });
          citationUrlSet.add(normTok);
        }
        if (schemelessMatches.length > 0) {
          if (
            schemelessMatches.length === 1 &&
            unwrappedForUrl.toLowerCase() === schemelessMatches[0]!.raw.toLowerCase()
          ) {
            directLabelUrl = schemelessMatches[0]!.norm;
          } else {
            const chunks: string[] = [];
            let cursor = 0;
            for (const m of schemelessMatches) {
              chunks.push(remainingSource.slice(cursor, m.start));
              chunks.push(' ');
              cursor = m.end;
            }
            chunks.push(remainingSource.slice(cursor));
            remainingSource = chunks
              .join('')
              .replace(/\(\s*\)/g, ' ')
              .replace(/\[\s*\]/g, ' ')
              .trim();
          }
        }
        effectiveSource = remainingSource;
      }
    }

    if (citationUrlSet.size > 1) {
      this.logger.debug(
        `Dropping conflicting ${side} citation URLs for "${item.source}": ${[...citationUrlSet].join(' vs ')}`,
      );
      return null;
    }
    const citationUrl = citationUrlSet.size === 1 ? [...citationUrlSet][0]! : null;

    // Build all candidate excerpt matches via boundary-preserving token-sequence grounding.
    const matches: Array<{
      index: number;
      snippet: RetrievedSnippet;
      verbatim: boolean;
      overlap: number;
    }> = [];
    const pass2CitBudget = { remaining: GROUNDING_PASS2_PER_CITATION_OPS };
    for (let i = 0; i < sentSnippets.length; i++) {
      const snippet = sentSnippets[i]!;
      let cachedSnip = ctx.tokenizedSnippets[i];
      if (!cachedSnip) {
        cachedSnip = this.createCachedGroundingSnippet(ctx.boundedSnippetTexts[i]!);
        ctx.tokenizedSnippets[i] = cachedSnip;
      }
      const matchKey = `${i}\0${item.excerpt}`;
      let matched: { verbatim: boolean; overlap: number } | null;
      if (ctx.matchCache.has(matchKey)) {
        matched = ctx.matchCache.get(matchKey) ?? null;
      } else {
        matched = this.matchExcerptToSnippet(
          item.excerpt,
          ctx.boundedSnippetTexts[i]!,
          citedTokenized,
          cachedSnip,
          ctx.pass2GlobalBudget,
          pass2CitBudget,
        );
        ctx.matchCache.set(matchKey, matched);
      }
      if (matched) {
        matches.push({ index: i, snippet, verbatim: matched.verbatim, overlap: matched.overlap });
      }
    }

    if (matches.length === 0) {
      this.logger.debug(
        `Dropping ungrounded ${side} citation from "${item.source}": excerpt not found in retrieved evidence ("${item.excerpt.slice(0, 100)}")`,
      );
      return cacheAndReturn(null);
    }

    const snippetAllowsItemUrlLabel = (idx: number): boolean => {
      const owned = snippetOwnedIds[idx]!;
      const ps = parsedSnippets[idx]!;
      if (itemUrlBareDomains.length > 0) {
        const psFull = ps.full;
        const allOwned = itemUrlBareDomains.every((dom) => {
          if (owned.has(dom) || owned.has(`www.${dom}`)) return true;
          const escaped = dom.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          return new RegExp(`(?<![a-z0-9_.-])${escaped}(?![a-z0-9_.-])`, 'i').test(psFull);
        });
        if (!allOwned) return false;
      }
      if (itemUrlLabelText) {
        const cleanedLabelText = itemUrlLabelText
          .replace(/\(\s*\)/g, ' ')
          .replace(/\[\s*\]/g, ' ')
          .trim();
        const snippetHost = (() => {
          const sUrl = sentSnippets[idx]?.url;
          if (!sUrl) return '';
          try {
            return new URL(sUrl).hostname.toLowerCase().replace(/^www\./, '');
          } catch {
            return '';
          }
        })();
        const includeRepos = isSnippetRepoProvider(ps.provider);
        const unwrappedLabelText = cleanedLabelText
          .replace(/\*\*([^*]+)\*\*/g, '$1')
          .replace(/~~([^~]+)~~/g, '$1')
          .replace(/`([^`]+)`/g, '$1')
          .trim();
        const labelTechIds = [
          ...new Set([
            ...this.extractTechnicalIdentifiers(unwrappedLabelText, knownProviders, includeRepos),
            ...this.parseCitedSource(
              unwrappedLabelText,
              parsedSnippets,
              knownProviders,
              isSnippetRepoProvider,
              hasAnyRepoProvider,
            ).allTechIds,
          ]),
        ];
        if (labelTechIds.length > 0) {
          const snippetTextTechIds = new Set(
            this.extractTechnicalIdentifiers(sentSnippets[idx]!.text, knownProviders, includeRepos),
          );
          const sentIdKind = this.inferEntityKindFromIdentifier(ps.identifier);
          const allLabelIdsAllowed = labelTechIds.every((id) => {
            if (owned.has(id) || owned.has(`www.${id}`)) return true;
            if (snippetHost && (snippetHost === id || snippetHost.endsWith(`.${id}`))) {
              return true;
            }
            const idKind = this.inferEntityKindFromIdentifier(id);
            if (idKind !== 'domain' && idKind !== sentIdKind && snippetTextTechIds.has(id)) {
              return true;
            }
            return false;
          });
          if (!allLabelIdsAllowed) return false;
        }
        const cleanedLabel = this.cleanSourceLabel(cleanedLabelText);
        if (cleanedLabel) {
          const matchedProviders: string[] = [];
          if (this.resolveReservedProviderFamily(cleanedLabel) !== null) {
            matchedProviders.push(cleanedLabel);
          }
          let scanText = cleanedLabel;
          for (const rp of RESERVED_PROVIDER_PHRASES) {
            const escaped = rp.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            const phraseRe = new RegExp(`(?<![a-z0-9_.-])${escaped}(?![a-z0-9_.-])`, 'gi');
            if (phraseRe.test(scanText)) {
              if (!matchedProviders.includes(rp)) {
                matchedProviders.push(rp);
              }
              scanText = scanText.replace(phraseRe, (m) => ' '.repeat(m.length));
            }
          }
          const sentFamily = this.resolveReservedProviderFamily(ps.provider);
          for (const matchedProvider of matchedProviders) {
            const escaped = matchedProvider.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            if (
              ps.identifier !== null &&
              (cleanedLabel === ps.identifier ||
                (new RegExp(`(?<![a-z0-9])${escaped}(?![a-z0-9])`, 'i').test(ps.identifier) &&
                  cleanedLabel.includes(ps.identifier)))
            ) {
              continue;
            }
            const matchedFamily = this.resolveReservedProviderFamily(matchedProvider);
            if (sentFamily !== null && sentFamily !== 'gdelt' && sentFamily !== 'wikipedia') {
              if (!this.providerFamilyMatches(matchedProvider, ps.provider, ps.identifier)) {
                return false;
              }
            } else if (
              matchedFamily !== sentFamily &&
              !sentSnippets[idx]!.text.toLowerCase().includes(matchedProvider)
            ) {
              return false;
            }
          }
        }
        if (
          this.isCountryAwareProvider(ps.provider) &&
          ps.identifier !== null &&
          /^[a-z]{2}$/i.test(ps.identifier) &&
          this.hasConflictingCountryInText(cleanedLabelText, ps.identifier.toLowerCase())
        ) {
          return false;
        }
      }
      return true;
    };

    // Direct URL citations match exact snippet URLs directly (checked against all competing matches).
    if (directLabelUrl) {
      const exactUrlIndices = new Set<number>();
      for (let i = 0; i < normalizedSnippetUrls.length; i++) {
        if (normalizedSnippetUrls[i] === directLabelUrl && snippetAllowsItemUrlLabel(i)) {
          exactUrlIndices.add(i);
        }
      }
      if (exactUrlIndices.size > 0) {
        return this.evaluateAttributedPool(
          matches,
          exactUrlIndices,
          side,
          item.source,
          'retrieved URL',
        );
      }
      this.logger.debug(
        `Dropping misattributed ${side} URL citation "${item.source}": URL not present among retrieved snippets`,
      );
      return null;
    }

    const decodedCitationUrlInfo = citationUrl
      ? (() => {
          try {
            const parsedUrl = new URL(citationUrl);
            const rawDecoded = safeDecodePercent(
              `${parsedUrl.pathname} ${parsedUrl.search} ${parsedUrl.hash}`,
            );
            const segments = rawDecoded
              .split(/[/?&#=]+/)
              .map((seg) => seg.trim())
              .filter(Boolean);
            const spaced = rawDecoded.replace(/[/?&#=]/g, ' ');
            const urlIncludeRepos =
              hasAnyRepoProvider &&
              /(?:github|gitlab|bitbucket|codeberg)/i.test(parsedUrl.hostname);
            const techIds = this.extractTechnicalIdentifiers(
              spaced,
              knownProviders,
              urlIncludeRepos,
            );
            return { host: parsedUrl.hostname.toLowerCase(), segments, techIds };
          } catch {
            return null;
          }
        })()
      : null;

    const snippetAllowsCitationUrl = (idx: number): boolean => {
      if (!citationUrl) return true;
      if (!snippetAllowsItemUrlLabel(idx)) return false;
      const snippetNormUrl = normalizedSnippetUrls[idx];
      if (snippetNormUrl !== null) {
        return citationUrl === snippetNormUrl;
      }
      if (explicitItemUrl !== null || anySnippetHasUrl) {
        return false;
      }
      if (!decodedCitationUrlInfo) return false;
      const owned = snippetOwnedIds[idx]!;
      if (!decodedCitationUrlInfo.techIds.every((id) => owned.has(id))) {
        return false;
      }
      const ps = parsedSnippets[idx]!;
      if (
        ps.identifier !== null &&
        this.isCountryAwareProvider(ps.provider) &&
        /^[a-z]{2}$/i.test(ps.identifier)
      ) {
        const expectedIso = ps.identifier.toLowerCase();
        for (let si = 0; si < decodedCitationUrlInfo.segments.length; si++) {
          const seg = decodedCitationUrlInfo.segments[si]!;
          const segLower = seg.toLowerCase();
          const prevLower = si > 0 ? decodedCitationUrlInfo.segments[si - 1]!.toLowerCase() : '';
          const isStructuredPos = STRUCTURED_COUNTRY_URL_PARENTS.has(prevLower);
          if (!isStructuredPos && GENERIC_URL_PATH_TOKENS.has(segLower)) continue;
          if (/^[a-z]{2}$/i.test(seg)) {
            if (!isStructuredPos && seg === segLower && LOWERCASE_ENGLISH_SHORT_WORDS.has(segLower))
              continue;
            const segCandidates = resolveCountryIso2Candidates(seg, { allowTwoLetterCode: true });
            if (segCandidates && !segCandidates.has(expectedIso)) {
              return false;
            }
          } else if (/^[a-z]{3}$/i.test(seg)) {
            if (!isStructuredPos && ENGLISH_UPPER_STOP_WORDS.has(seg.toUpperCase())) continue;
            const segCandidates = resolveCountryIso2Candidates(seg, { allowThreeLetterCode: true });
            if (segCandidates && !segCandidates.has(expectedIso)) {
              return false;
            }
          } else {
            const spacedSeg = seg.replace(/[_-]+/g, ' ');
            const segCandidates = resolveCountryIso2Candidates(spacedSeg, {
              includeDemonyms: true,
            });
            if (segCandidates && !segCandidates.has(expectedIso)) {
              return false;
            }
            if (scanMentionedCountries(spacedSeg).codes.some((iso) => iso !== expectedIso)) {
              return false;
            }
          }
        }
      }
      const cHost = decodedCitationUrlInfo.host;
      if (ps.identifier !== null && /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(ps.identifier)) {
        const idHost = ps.identifier.replace(/^www\./, '');
        return cHost === idHost || cHost.endsWith(`.${idHost}`);
      }
      const allowedEntry = KNOWN_PROVIDER_DOMAINS.find((entry) => entry.match.test(ps.provider));
      if (!allowedEntry) return false;
      return allowedEntry.domains.some((dom) => cHost === dom || cHost.endsWith(`.${dom}`));
    };

    const cited = this.parseCitedSource(
      effectiveSource,
      parsedSnippets,
      knownProviders,
      isSnippetRepoProvider,
      hasAnyRepoProvider,
    );

    const snippetAllowsCitedCountries = (idx: number): boolean => {
      const ps = parsedSnippets[idx]!;
      if (
        !this.isCountryAwareProvider(ps.provider) ||
        ps.identifier === null ||
        !/^[a-z]{2}$/i.test(ps.identifier)
      ) {
        return true;
      }
      const expectedIso = ps.identifier.toLowerCase();
      const sourceForGroups = effectiveSource;
      const verifiedGroupMasked = sourceForGroups.replace(
        /\(([^()]+)\)|\[([^[\]]+)\]/g,
        (fullGroup, g1: string | undefined, g2: string | undefined) => {
          const inner = this.unwrapIdentifierBrackets((g1 ?? g2 ?? '').trim());
          if (!inner) return ' ';
          const innerLower = inner.toLowerCase();
          const wholeCandidates = resolveCountryIso2Candidates(inner, {
            allowTwoLetterCode: true,
            allowThreeLetterCode: true,
            includeDemonyms: true,
          });
          if (wholeCandidates) {
            return wholeCandidates.has(expectedIso) ? ' ' : fullGroup;
          }
          if (GENERIC_PROVIDER_SUFFIXES.has(innerLower)) {
            return ' ';
          }
          return fullGroup;
        },
      );

      for (const groupMatch of verifiedGroupMasked.matchAll(/\(([^()]+)\)|\[([^[\]]+)\]/g)) {
        const inner = this.unwrapIdentifierBrackets((groupMatch[1] ?? groupMatch[2] ?? '').trim());
        if (!inner) continue;
        const innerLower = inner.toLowerCase();
        const wholeCandidates = resolveCountryIso2Candidates(inner, {
          allowTwoLetterCode: true,
          allowThreeLetterCode: true,
          includeDemonyms: true,
        });
        if (wholeCandidates) {
          if (!wholeCandidates.has(expectedIso)) return false;
          continue;
        }
        if (GENERIC_PROVIDER_SUFFIXES.has(innerLower)) continue;

        for (const part of inner.split(/[,;:/|]|\bvs\.?\b|\band\b/i)) {
          const partTrim = part.trim();
          if (!partTrim) continue;
          const partCandidates = resolveCountryIso2Candidates(partTrim, {
            allowTwoLetterCode: true,
            allowThreeLetterCode: true,
            includeDemonyms: true,
          });
          if (partCandidates && !partCandidates.has(expectedIso)) return false;
        }
        if (this.hasConflictingCountryInText(inner, expectedIso)) return false;
      }

      let remainder = verifiedGroupMasked;
      const provPrefixRe = new RegExp(
        `^\\s*${ps.provider.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`,
        'i',
      );
      remainder = remainder.replace(provPrefixRe, '');
      if (this.hasConflictingCountryInText(remainder, expectedIso)) return false;
      return true;
    };

    const snippetOwnsAllCitedTechIds = (idx: number): boolean => {
      const owned = snippetOwnedIds[idx]!;
      if (cited.allTechIds.length > 0 && !cited.allTechIds.every((id) => owned.has(id))) {
        return false;
      }
      if (!snippetAllowsCitedCountries(idx)) {
        return false;
      }
      return snippetAllowsCitationUrl(idx);
    };

    const hasExactProviderInSent = parsedSnippets.some((ps) => ps.provider === cited.provider);
    const isDelimiterPrefix = (prefix: string, full: string): boolean => {
      if (!full.startsWith(prefix)) return false;
      const next = full[prefix.length];
      return next === ' ' || next === '(';
    };
    const providerMatchesForAttribution = (
      citedProvider: string,
      sentProvider: string,
      sentIdentifier?: string | null,
    ): boolean => {
      if (!citedProvider || !sentProvider) return false;
      if (citedProvider === sentProvider) return true;
      if (this.providerFamilyMatches(citedProvider, sentProvider, sentIdentifier)) return true;
      if (citedProvider.length < 3 || sentProvider.length < 3) return false;
      if (isDelimiterPrefix(citedProvider, sentProvider)) return true;
      if (
        !hasExactProviderInSent &&
        !RESERVED_PROVIDER_NAMES.has(citedProvider) &&
        this.resolveReservedProviderFamily(citedProvider) === null &&
        isDelimiterPrefix(sentProvider, citedProvider)
      ) {
        return true;
      }
      return false;
    };

    const exactSourceMatchesFn = (
      ps: { full: string; provider: string; identifier: string | null },
      idx: number,
    ): boolean => {
      if (!snippetOwnsAllCitedTechIds(idx)) return false;
      if (cited.identifier !== null && ps.identifier !== null) {
        return cited.provider === ps.provider && cited.identifier === ps.identifier;
      }
      if (cited.identifier === null && ps.identifier === null) {
        return Boolean(cited.full) && cited.full === ps.full;
      }
      return false;
    };

    const genericSourceMatchesFn = (
      ps: { full: string; provider: string; identifier: string | null },
      idx: number,
    ): boolean => {
      if (!cited.full || !snippetOwnsAllCitedTechIds(idx)) return false;
      if (cited.identifier !== null) {
        if (
          ps.identifier === null ||
          !providerMatchesForAttribution(cited.provider, ps.provider, ps.identifier)
        ) {
          return false;
        }
        if (ps.identifier === cited.identifier) return true;
        if (
          !this.isTechnicalIdentifier(cited.identifier) &&
          (ps.identifier.startsWith(`${cited.identifier} (`) ||
            ps.identifier.startsWith(`${cited.identifier}. (`))
        ) {
          return true;
        }
        if (!this.isTechnicalIdentifier(cited.identifier) && ps.identifier.includes('.')) {
          const labels = ps.identifier.split('.');
          const stem = labels[0] === 'www' && labels.length > 2 ? labels[1] : labels[0];
          if (stem && stem.length >= 3 && cited.identifier === stem) {
            return true;
          }
        }
        if (
          cited.identifier.startsWith(`${ps.identifier} (`) &&
          cited.identifier.endsWith(')') &&
          this.hasMatchingOuterBracket(cited.identifier.slice(ps.identifier.length + 1), '(', ')')
        ) {
          const note = cited.identifier.slice(ps.identifier.length + 2, -1);
          if (this.isCountryAwareProvider(ps.provider) && /^[a-z]{2}$/i.test(ps.identifier)) {
            const noteCandidates = resolveCountryIso2Candidates(note, {
              allowTwoLetterCode: true,
              allowThreeLetterCode: true,
              includeDemonyms: true,
            });
            if (noteCandidates) {
              if (!noteCandidates.has(ps.identifier.toLowerCase())) return false;
            } else if (/^[a-z]{2,3}$/i.test(note) && !GENERIC_PROVIDER_SUFFIXES.has(note)) {
              return false;
            }
          }
          return this.extractTechnicalIdentifiers(
            note,
            knownProviders,
            isSnippetRepoProvider(ps.provider),
          ).every((id) => id === ps.identifier);
        }
        return false;
      }
      if (cited.provider.length < 3) return false;
      return (
        providerMatchesForAttribution(cited.provider, ps.provider, ps.identifier) ||
        providerMatchesForAttribution(cited.full, ps.full, ps.identifier) ||
        (ps.identifier !== null && ps.identifier === cited.full)
      );
    };

    const exactMatchIndices = new Set<number>();
    const sourceMatchIndices = new Set<number>();
    for (let i = 0; i < parsedSnippets.length; i++) {
      const ps = parsedSnippets[i]!;
      const isExact = exactSourceMatchesFn(ps, i);
      if (isExact) {
        exactMatchIndices.add(i);
        sourceMatchIndices.add(i);
      } else if (genericSourceMatchesFn(ps, i)) {
        sourceMatchIndices.add(i);
      }
    }

    const isReservedProvider =
      RESERVED_PROVIDER_NAMES.has(cited.provider) ||
      RESERVED_PROVIDER_NAMES.has(cited.full) ||
      this.resolveReservedProviderFamily(cited.provider) !== null ||
      this.resolveReservedProviderFamily(cited.full) !== null;
    const isRecognizedSource =
      isReservedProvider ||
      (cited.provider.length >= 3 &&
        parsedSnippets.some((ps) =>
          providerMatchesForAttribution(cited.provider, ps.provider, ps.identifier),
        )) ||
      parsedSnippets.some(
        (ps) =>
          ps.full === cited.full ||
          (cited.identifier === null &&
            cited.provider.length >= 3 &&
            (providerMatchesForAttribution(cited.full, ps.full, ps.identifier) ||
              (ps.identifier !== null && ps.identifier === cited.full))),
      );

    if (sourceMatchIndices.size === 0 && isRecognizedSource) {
      this.logger.debug(
        `Dropping misattributed ${side} citation from "${item.source}": recognized provider "${cited.provider}" has no matching snippet/URL/identifier`,
      );
      return cacheAndReturn(null);
    }

    if (exactMatchIndices.size > 0) {
      return cacheAndReturn(
        this.evaluateAttributedPool(
          matches,
          exactMatchIndices,
          side,
          item.source,
          'retrieved source',
        ),
      );
    }
    if (sourceMatchIndices.size > 0) {
      return cacheAndReturn(
        this.evaluateAttributedPool(
          matches,
          sourceMatchIndices,
          side,
          item.source,
          'retrieved source',
        ),
      );
    }

    // Fallback for paraphrased/unmatched source labels: enforce technical IDs, URL compatibility,
    // and country consistency uniformly across candidate snippets.
    if (cited.allTechIds.length > 0 || citationUrl !== null) {
      const ownedIndices = new Set<number>();
      for (let i = 0; i < sentSnippets.length; i++) {
        if (snippetOwnsAllCitedTechIds(i)) ownedIndices.add(i);
      }
      return cacheAndReturn(
        this.evaluateAttributedPool(
          matches,
          ownedIndices,
          side,
          item.source,
          'identifier/URL snippet',
        ),
      );
    }

    const compatibleMatchIndices = new Set<number>();
    for (const m of matches) {
      if (snippetOwnsAllCitedTechIds(m.index)) compatibleMatchIndices.add(m.index);
    }
    return cacheAndReturn(
      this.evaluateAttributedPool(
        matches,
        compatibleMatchIndices,
        side,
        item.source,
        'retrieved source',
      ),
    );
  }

  // ---------------------------------------------------------------------------
  // Evidence ranking: focus the prompt on claim-relevant snippets
  // ---------------------------------------------------------------------------

  /** Normalize every retrieved evidence item into a flat snippet list. */
  private collectSnippets(
    evidence: Array<
      | { source: 'Wikipedia'; items: WikiSearchResult[] }
      | { source: 'GDELT'; items: GdeltArticle[] }
    >,
    adapterEvidence: EvidenceSource[],
  ): RetrievedSnippet[] {
    const snippets: RetrievedSnippet[] = [];

    for (const group of evidence) {
      if (group.source === 'Wikipedia') {
        for (const item of group.items) {
          const text = this.stripHtml(item.snippet);
          if (!text) continue;
          snippets.push({
            text,
            source: `Wikipedia: ${item.title}`,
            url: `https://en.wikipedia.org/wiki/${encodeURIComponent(item.title.replace(/ /g, '_'))}`,
            timestamp: item.timestamp,
            credibility: 'high',
          });
        }
      } else {
        for (const article of group.items) {
          if (!article.title) continue;
          snippets.push({
            text: article.title,
            source: `GDELT: ${article.domain ?? 'news'}`,
            url: article.url,
            timestamp: article.seendate,
            credibility: 'medium',
          });
        }
      }
    }

    for (const es of adapterEvidence) {
      if (!es.excerpt) continue;
      snippets.push({
        text: es.excerpt,
        source: es.source,
        url: es.url,
        timestamp: es.retrievedAt,
        credibility: this.mapCredibilityScore(es.credibilityScore),
        stance: es.stance,
      });
    }

    return snippets;
  }

  /**
   * Rank snippets by lexical overlap with the claim: shared content tokens,
   * each weighted by its inverse document frequency across the snippet set
   * (terms appearing in every snippet carry little signal). Keeps the top
   * `keep` snippets, preserving retrieval order when nothing must be dropped.
   */
  private rankSnippets(
    claim: string,
    snippets: RetrievedSnippet[],
    keep: number,
  ): { kept: RetrievedSnippet[]; dropped: number } {
    if (snippets.length <= keep) {
      return { kept: snippets, dropped: 0 };
    }

    const claimTokens = new Set(this.tokenize(claim));
    const snippetTokenSets = snippets.map((s) => new Set(this.tokenize(s.text)));

    // Document frequency of each term across the snippet set
    const documentFrequency = new Map<string, number>();
    for (const tokens of snippetTokenSets) {
      for (const token of tokens) {
        documentFrequency.set(token, (documentFrequency.get(token) ?? 0) + 1);
      }
    }

    const scored = snippets.map((snippet, index) => {
      let score = 0;
      const tokens = snippetTokenSets[index];
      if (tokens) {
        for (const token of tokens) {
          if (claimTokens.has(token)) {
            score += 1 / (documentFrequency.get(token) ?? 1);
          }
        }
      }
      return { snippet, score, index };
    });

    // Highest score first; ties keep retrieval order.
    scored.sort((a, b) => b.score - a.score || a.index - b.index);

    const kept = scored
      .slice(0, keep)
      .sort((a, b) => a.index - b.index)
      .map((s) => s.snippet);

    return { kept, dropped: snippets.length - keep };
  }

  /** Lowercase content tokens: no stop words, no tokens shorter than 3 chars. */
  private tokenize(text: string): string[] {
    return text
      .toLowerCase()
      .replace(/[^\w\s]/g, ' ')
      .split(/\s+/)
      .filter((w) => w.length > 2 && !STOP_WORDS.has(w));
  }

  /** Format ranked snippets into a numbered evidence block for the prompt. */
  private formatRankedEvidenceForPrompt(snippets: RetrievedSnippet[]): string {
    return snippets
      .map((s, i) => {
        const stance = s.stance ? `, stance: ${s.stance}` : '';
        return `  [${i + 1}] (${s.source} | credibility: ${s.credibility}${stance}) "${s.text}"${s.url ? ` (${s.url})` : ''}`;
      })
      .join('\n');
  }

  private validateEvidenceItems(raw: unknown): EvidenceItem[] {
    if (!Array.isArray(raw)) return [];

    const validCredibility = new Set(['high', 'medium', 'low']);

    return raw
      .filter((item): item is Record<string, unknown> => typeof item === 'object' && item !== null)
      .map((item) => ({
        source: typeof item['source'] === 'string' ? item['source'] : 'Unknown',
        url: typeof item['url'] === 'string' ? item['url'] : undefined,
        excerpt: typeof item['excerpt'] === 'string' ? item['excerpt'] : '',
        credibility: validCredibility.has(item['credibility'] as string)
          ? (item['credibility'] as EvidenceItem['credibility'])
          : 'medium',
        timestamp: typeof item['timestamp'] === 'string' ? item['timestamp'] : undefined,
      }))
      .filter((item) => item.excerpt.length > 0)
      .slice(0, MAX_GROUNDING_CITATIONS_PER_SIDE);
  }

  // ---------------------------------------------------------------------------
  // Heuristic-based verification (fallback when no Gemini key)
  // ---------------------------------------------------------------------------

  heuristicVerification(
    claim: ExtractedClaim,
    evidence: Array<
      | { source: 'Wikipedia'; items: WikiSearchResult[] }
      | { source: 'GDELT'; items: GdeltArticle[] }
    >,
    sourcesChecked: string[],
  ): VerificationResult {
    const supporting: EvidenceItem[] = [];
    const contradicting: EvidenceItem[] = [];

    for (const evidenceGroup of evidence) {
      if (evidenceGroup.source === 'Wikipedia') {
        for (const item of evidenceGroup.items) {
          const snippet = this.stripHtml(item.snippet);
          const relevance = this.computeRelevance(claim.claim, snippet);
          if (relevance > 0.3) {
            supporting.push({
              source: 'Wikipedia',
              url: `https://en.wikipedia.org/wiki/${encodeURIComponent(item.title.replace(/ /g, '_'))}`,
              excerpt: snippet,
              credibility: 'high',
              timestamp: item.timestamp,
            });
          }
        }
      } else if (evidenceGroup.source === 'GDELT') {
        for (const article of evidenceGroup.items) {
          if (article.title) {
            const relevance = this.computeRelevance(claim.claim, article.title);
            if (relevance > 0.2) {
              supporting.push({
                source: `GDELT: ${article.domain ?? 'news'}`,
                url: article.url,
                excerpt: article.title,
                credibility: 'medium',
                timestamp: article.seendate,
              });
            }
          }
        }
      }
    }

    // Determine status based on evidence
    let status: VerificationResult['status'];
    let confidence: number;

    if (supporting.length >= 2 && contradicting.length === 0) {
      status = 'verified';
      confidence = Math.min(0.6, 0.3 + supporting.length * 0.1);
    } else if (contradicting.length >= 2 && supporting.length === 0) {
      status = 'disputed';
      confidence = Math.min(0.6, 0.3 + contradicting.length * 0.1);
    } else if (supporting.length > 0 && contradicting.length > 0) {
      status = 'mixed';
      confidence = 0.3;
    } else if (supporting.length === 1) {
      status = 'unverified';
      confidence = 0.2;
    } else {
      status = 'unverified';
      confidence = 0.1;
    }

    const reasoning =
      supporting.length === 0 && contradicting.length === 0
        ? 'No relevant evidence was found in the searched sources. This does not mean the claim is false -- only that it could not be verified with available data.'
        : `Heuristic assessment based on ${supporting.length} supporting and ${contradicting.length} contradicting evidence items found across ${sourcesChecked.join(', ') || 'searched sources'}.`;

    const citedCount = supporting.length + contradicting.length;

    return {
      claim: claim.claim,
      status,
      confidence,
      analysisMode: 'heuristic',
      evidence: { supporting, contradicting },
      reasoning,
      caveats: [
        'This assessment uses simple keyword-matching heuristics, not LLM reasoning.',
        'Evidence was gathered from a limited set of public sources.',
        'Absence of evidence is not evidence of absence.',
      ],
      sourcesChecked,
      // Heuristic citations ARE retrieved snippets, so they are grounded by construction.
      groundingScore: citedCount > 0 ? 1 : null,
      droppedUngroundedCitations: 0,
      promptVersion: CLAIM_VERIFICATION_PROMPT_VERSION,
      model: 'heuristic',
    };
  }

  // ---------------------------------------------------------------------------
  // Entity extraction
  // ---------------------------------------------------------------------------

  private extractEntities(claim: string): Array<{ type: string; value: string }> {
    const entities: Array<{ type: string; value: string }> = [];

    // Wallet addresses (Ethereum-style)
    const walletMatches = claim.match(/0x[a-fA-F0-9]{40}/g);
    if (walletMatches) {
      for (const addr of walletMatches) {
        entities.push({ type: 'wallet', value: addr });
      }
    }

    // Ticker symbols ($BTC, $ETH, etc.) — exclude URL path/query fragments using shared delimiter-aware URL stripping
    const claimWithoutUrls = stripUrlSpans(claim);
    const tickerMatches = claimWithoutUrls.match(/(?<![A-Za-z0-9$])\$[A-Z]{2,10}\b/g);
    if (tickerMatches) {
      for (const ticker of tickerMatches) {
        entities.push({ type: 'ticker', value: ticker.slice(1) }); // remove $
      }
    }

    // Social handles (@username) — exclude URL userinfo/authority fragments.
    const handleMatches = claimWithoutUrls.match(/@[\w]+/g);
    if (handleMatches) {
      for (const handle of handleMatches) {
        entities.push({ type: 'handle', value: handle });
      }
    }

    // GitHub-style repo references (org/repo) scanned in O(n) around '/' outside URLs and IPv6 CIDRs.
    const claimForRepos = this.stripIpv6CidrSpans(claimWithoutUrls);
    const isRepoChar = (ch: string | undefined): boolean =>
      ch !== undefined && /[a-zA-Z0-9_.-]/.test(ch);
    const isWordChar = (ch: string | undefined): boolean =>
      ch !== undefined && /[a-zA-Z0-9_]/.test(ch);
    let slashIdx = claimForRepos.indexOf('/');
    while (slashIdx !== -1) {
      let leftStart = slashIdx;
      while (leftStart > 0 && isRepoChar(claimForRepos[leftStart - 1])) leftStart--;
      while (leftStart < slashIdx && !isWordChar(claimForRepos[leftStart])) leftStart++;
      let rightEnd = slashIdx + 1;
      while (rightEnd < claimForRepos.length && isRepoChar(claimForRepos[rightEnd])) rightEnd++;
      while (rightEnd > slashIdx + 1 && !isWordChar(claimForRepos[rightEnd - 1])) rightEnd--;
      if (leftStart < slashIdx && rightEnd > slashIdx + 1) {
        const left = claimForRepos.slice(leftStart, slashIdx);
        const right = claimForRepos.slice(slashIdx + 1, rightEnd);
        if (this.isPlausibleRepoSlug(left, right)) {
          entities.push({ type: 'repo', value: `${left}/${right}` });
        }
      }
      slashIdx = claimForRepos.indexOf('/', slashIdx + 1);
    }

    return entities;
  }

  // ---------------------------------------------------------------------------
  // Investigative leads generation
  // ---------------------------------------------------------------------------

  private generateInvestigativeLeads(
    claim: string,
    entities: Array<{ type: string; value: string }>,
    existingEvidence: EvidenceSource[],
  ): InvestigativeLead[] {
    const leads: InvestigativeLead[] = [];
    const claimLower = claim.toLowerCase();

    // For wallet addresses without owner identification
    for (const e of entities.filter((e) => e.type === 'wallet')) {
      const hasOwnerInfo = existingEvidence.some(
        (ev) => ev.source.includes(e.value.slice(0, 10)) && ev.data['ownerIdentified'],
      );
      if (!hasOwnerInfo) {
        leads.push({
          question: `Who controls wallet ${e.value}? Check if it's labeled on Etherscan or linked to any ENS name.`,
          dataSources: ['Etherscan', 'ENS'],
          priority: 'high',
          automatable: false,
        });
      }
    }

    // For token claims without on-chain verification
    if (claimLower.includes('sold') || claimLower.includes('dump') || claimLower.includes('rug')) {
      leads.push({
        question:
          'Were team tokens actually sold? Check deployer wallet and known team wallets for outgoing transfers.',
        dataSources: ['Etherscan', 'DexScreener'],
        priority: 'high',
        automatable: true,
      });
    }

    // For project activity claims
    if (
      claimLower.includes('abandon') ||
      claimLower.includes('dead') ||
      claimLower.includes('inactive')
    ) {
      leads.push({
        question:
          'Is development actually inactive? Check GitHub commit history and recent activity.',
        dataSources: ['GitHub'],
        priority: 'high',
        automatable: true,
      });
    }

    // For partnership/collaboration claims
    if (
      claimLower.includes('partner') ||
      claimLower.includes('collaborat') ||
      claimLower.includes('deal')
    ) {
      leads.push({
        question:
          'Has this partnership been officially announced? Check SEC filings and official press releases.',
        dataSources: ['SEC EDGAR', 'GDELT'],
        priority: 'medium',
        automatable: true,
      });
    }

    // For claims about specific people/accounts
    for (const e of entities.filter((e) => e.type === 'handle')) {
      leads.push({
        question: `What is the credibility history of ${e.value}? Check past claims, bot probability, and cross-platform presence.`,
        dataSources: ['Social Graph', 'Twitter'],
        priority: 'medium',
        automatable: true,
      });
    }

    // For market manipulation claims
    if (
      claimLower.includes('pump') ||
      claimLower.includes('manipulat') ||
      claimLower.includes('wash trad')
    ) {
      leads.push({
        question:
          'Is there evidence of coordinated trading? Check on-chain transaction patterns and DEX volume anomalies.',
        dataSources: ['Etherscan', 'DexScreener'],
        priority: 'high',
        automatable: true,
      });
    }

    // For regulatory claims
    if (
      claimLower.includes('sec') ||
      claimLower.includes('regulat') ||
      claimLower.includes('lawsuit') ||
      claimLower.includes('fine')
    ) {
      leads.push({
        question:
          'Are there actual regulatory filings or enforcement actions? Check SEC EDGAR for official records.',
        dataSources: ['SEC EDGAR'],
        priority: 'high',
        automatable: true,
      });
    }

    return leads;
  }

  // ---------------------------------------------------------------------------
  // Platform credibility weighting
  // ---------------------------------------------------------------------------

  private applyPlatformCredibilityWeighting(
    confidence: number,
    adapterEvidence: EvidenceSource[],
  ): number {
    if (!this.platformCredibility || adapterEvidence.length === 0) {
      return confidence;
    }

    // Weight evidence by source type credibility
    const sourceTypeWeights: Record<string, number> = {
      'on-chain': 0.95,
      governmental: 0.95,
      network: 0.9,
      financial: 0.85,
      journalistic: 0.7,
      social: 0.5,
    };

    let totalWeight = 0;
    let weightedConfidence = 0;

    for (const es of adapterEvidence) {
      if (es.stance === 'neutral') continue;
      const typeWeight = sourceTypeWeights[es.sourceType] ?? 0.5;
      const evidenceWeight = typeWeight * es.credibilityScore * es.relevance;
      totalWeight += evidenceWeight;
      weightedConfidence += evidenceWeight * (es.stance === 'supports' ? 1.0 : -0.5);
    }

    if (totalWeight === 0) return confidence;

    // Blend the adapter-weighted signal with the existing confidence
    const adapterSignal = this.clamp(weightedConfidence / totalWeight, 0, 1);
    const blended = confidence * 0.6 + adapterSignal * 0.4;
    return this.clamp(blended, 0, 1);
  }

  private mapCredibilityScore(score: number): 'high' | 'medium' | 'low' {
    if (score >= 0.8) return 'high';
    if (score >= 0.5) return 'medium';
    return 'low';
  }

  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------

  /**
   * Extract meaningful search terms from a claim.
   * Removes common stop words and limits to key terms.
   */
  extractSearchTerms(claimText: string): string {
    const words = claimText
      .replace(/[^\w\s]/g, ' ')
      .split(/\s+/)
      .filter((w) => w.length > 2 && !STOP_WORDS.has(w.toLowerCase()));

    // Take the most meaningful terms (up to 6)
    return words.slice(0, 6).join(' ');
  }

  /**
   * Compute a rough relevance score between a claim and a text snippet.
   * Based on overlapping significant words.
   */
  private computeRelevance(claim: string, text: string): number {
    const claimWords = new Set(
      claim
        .toLowerCase()
        .replace(/[^\w\s]/g, '')
        .split(/\s+/)
        .filter((w) => w.length > 3),
    );
    const textWords = new Set(
      text
        .toLowerCase()
        .replace(/[^\w\s]/g, '')
        .split(/\s+/)
        .filter((w) => w.length > 3),
    );

    if (claimWords.size === 0) return 0;

    let overlap = 0;
    for (const word of claimWords) {
      if (textWords.has(word)) overlap++;
    }

    return overlap / claimWords.size;
  }

  /** Strip HTML tags from Wikipedia snippet. */
  stripHtml(html: string): string {
    return html
      .replace(/<[^>]*>/g, '')
      .replace(/&[^;]+;/g, ' ')
      .trim();
  }

  private buildBatchSummary(
    results: VerificationResult[],
    verifiableCount: number,
    skippedCount: number,
  ): string {
    const verified = results.filter((r) => r.status === 'verified').length;
    const disputed = results.filter((r) => r.status === 'disputed' || r.status === 'false').length;
    const mixed = results.filter((r) => r.status === 'mixed').length;
    const unverified = results.filter((r) => r.status === 'unverified').length;

    const parts = [
      `Checked ${verifiableCount} verifiable claim${verifiableCount !== 1 ? 's' : ''}.`,
    ];

    if (skippedCount > 0) {
      parts.push(
        `Skipped ${skippedCount} non-verifiable (subjective/unfalsifiable) claim${skippedCount !== 1 ? 's' : ''}.`,
      );
    }

    const statusParts: string[] = [];
    if (verified > 0) statusParts.push(`${verified} found supporting evidence`);
    if (disputed > 0) statusParts.push(`${disputed} found contradicting evidence`);
    if (mixed > 0) statusParts.push(`${mixed} found mixed evidence`);
    if (unverified > 0) statusParts.push(`${unverified} could not be verified`);

    if (statusParts.length > 0) {
      parts.push(statusParts.join(', ') + '.');
    }

    parts.push(
      'All assessments are based on limited public sources and should be treated as preliminary.',
    );

    return parts.join(' ');
  }

  private unverifiedResult(claimText: string, sourcesChecked: string[]): VerificationResult {
    return {
      claim: claimText,
      status: 'unverified',
      confidence: 0,
      analysisMode: 'unavailable',
      evidence: { supporting: [], contradicting: [] },
      reasoning: 'Verification could not be completed due to an error in processing.',
      caveats: [
        'This claim could not be assessed. This does not indicate truthfulness or falsehood.',
      ],
      sourcesChecked,
      promptVersion: CLAIM_VERIFICATION_PROMPT_VERSION,
      model: this.chatModel,
    };
  }

  private clamp(value: number, min: number, max: number): number {
    return Math.min(Math.max(value, min), max);
  }
}
