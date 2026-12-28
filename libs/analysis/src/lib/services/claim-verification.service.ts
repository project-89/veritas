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
  { match: /\bioda\b/i, domains: ['ioda.inetintel.cc.gatech.edu', 'api.ioda.inetintel.cc.gatech.edu'] },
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

const GROUNDING_TOKEN_RE =
  /<->|-+>|=>|<-(?!\p{Sc}?(?:\p{Nd}|\.\p{Nd}))|[\u2190-\u2194\u21d0-\u21d4\u27f5-\u27fa]|!=|<=|>=|<>|\u2260|\u2264|\u2265|<|>|=|\d{4}-\d{2}-\d{2}(?:t\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:z|[+-]\d{2}:?\d{2})?)?|0x[0-9a-f]+|(?:[0-9a-f]{1,4}:){2,}[0-9a-f:.]*(?:\/\d{1,3})?|::[0-9a-f:.]*(?:\/\d{1,3})?|(?:\d{1,3}\.){3}\d{1,3}(?:\/\d{1,2})?|(?:(?<=^|[\s([,:";=<>!/'{\u2013\u2014\u201c\u201d])[-+])?(?:\p{Sc})?(?:\p{Nd}+(?:,\p{Nd}{3})*(?:\.\p{Nd}+)?|\.\p{Nd}+)(?:%|[\p{L}]+)?|[%\p{Sc}]|[\p{L}][\p{L}\p{N}\p{M}]*(?:['./-][\p{L}\p{N}\p{M}]+)*/giu;

const COMPARISON_OPERATOR_TOKENS = new Set(['=', '!=', '<', '>', '<=', '>=', '<>']);

const LEADING_NEGATION_TOKENS = new Set([
  'not',
  'no',
  'never',
  'none',
  'nothing',
  'nobody',
  'neither',
  'nor',
  'without',
  'cannot',
  "can't",
  "won't",
  "don't",
  "doesn't",
  "didn't",
  "isn't",
  "aren't",
  "wasn't",
  "weren't",
  "hasn't",
  "haven't",
  "hadn't",
  "wouldn't",
  "couldn't",
  "shouldn't",
  "mustn't",
  "mightn't",
  "needn't",
  'hardly',
  'barely',
  'scarcely',
  'deny',
  'denies',
  'denied',
  'denying',
  'denial',
  'dispute',
  'disputes',
  'disputed',
  'disputing',
  'refute',
  'refutes',
  'refuted',
  'refuting',
  'reject',
  'rejects',
  'rejected',
  'rejecting',
  'debunk',
  'debunks',
  'debunked',
  'debunking',
  'dismiss',
  'dismisses',
  'dismissed',
  'dismissing',
  'retract',
  'retracts',
  'retracted',
  'falsely',
  'false',
  'untrue',
  'incorrect',
  'inaccurate',
  'unfounded',
  'baseless',
  'fabricated',
  'hoax',
  'falsehood',
  'unlikely',
  'unverified',
  'unconfirmed',
  'except',
  'excluding',
  'unless',
  '!=',
]);

const CLAUSE_BREAK_TOKENS = new Set([
  'but',
  'while',
  'whereas',
  'however',
  'although',
  'though',
  'yet',
]);

const TRAILING_DENIAL_VALUES = new Set([
  'false',
  'no',
  'none',
  'not',
  '0',
  'unknown',
  'null',
  'unlikely',
  'denied',
  'disputed',
  'refuted',
  'rejected',
  'debunked',
  'unverified',
  'unconfirmed',
  'unfounded',
  'baseless',
  'incorrect',
  'inaccurate',
  'untrue',
  'fabricated',
  'hoax',
  'falsehood',
]);

const POST_PREDICATE_BRIDGE_TOKENS = new Set([
  'is',
  'was',
  'were',
  'are',
  'be',
  'been',
  'has',
  'have',
  'had',
  'remains',
  'proved',
  'proven',
  'a',
  'an',
  'the',
  'this',
  'it',
  'still',
  'actually',
  'really',
  'simply',
  'merely',
  'just',
  'yet',
  'completely',
  'wholly',
  'entirely',
  'widely',
  'officially',
  'later',
  'reportedly',
  'largely',
  'do',
  'does',
  'did',
  'would',
  'could',
  'should',
  'may',
  'might',
  'say',
  'says',
  'said',
  'state',
  'states',
  'stated',
  'claim',
  'claims',
  'claimed',
  'insist',
  'insists',
  'insisted',
  'maintain',
  'maintained',
  'contend',
  'contended',
  'argue',
  'argued',
  'assert',
  'asserted',
  'report',
  'reports',
  'rumor',
  'rumors',
  'allegation',
  'allegations',
  'story',
  'stories',
  'officials',
  'authorities',
  'ministry',
  'government',
  'spokesperson',
  'experts',
  'analysts',
  'monitors',
  'turned',
  'turns',
  'turn',
  'out',
  'to',
  'seem',
  'seems',
  'seemed',
  'appear',
  'appears',
  'appeared',
  'found',
  'shown',
  'deemed',
  'called',
  'labeled',
  'termed',
  'that',
  'which',
  'soon',
  'quickly',
  'subsequently',
  'promptly',
  'publicly',
  'strongly',
  'flatly',
  'emphatically',
]);

const HEADLINE_VERDICT_LABEL_TOKENS = new Set([
  'verdict',
  'status',
  'rating',
  'assessment',
  'finding',
  'factcheck',
  'fact-check',
  'claim',
  'report',
]);

const CLAIM_WRAP_DETERMINERS = new Set([
  'the',
  'a',
  'an',
  'this',
  'that',
  'these',
  'those',
  'any',
  'all',
  'such',
  'their',
  'its',
  'his',
  'her',
  'our',
]);

const CLAIM_WRAP_SKIP_TOKENS = new Set([
  ...CLAIM_WRAP_DETERMINERS,
  'false',
  'unverified',
  'unconfirmed',
  'viral',
  'online',
  'recent',
  'latest',
  'widespread',
  'media',
  'social',
  'press',
  'news',
  'baseless',
  'unfounded',
]);

const ATTITUDE_COMPLEMENT_NOUNS = new Set([
  'warning',
  'warnings',
  'fear',
  'fears',
  'concern',
  'concerns',
  'notion',
  'notions',
  'idea',
  'ideas',
  'belief',
  'beliefs',
  'view',
  'views',
  'suspicion',
  'suspicions',
  'doubt',
  'doubts',
  'argument',
  'arguments',
  'charge',
  'charges',
  'threat',
  'threats',
  'hope',
  'hopes',
  'premise',
  'premises',
  'hypothesis',
  'hypotheses',
  'assumption',
  'assumptions',
  'impression',
  'impressions',
  'perception',
  'perceptions',
  'contention',
  'contentions',
  'insinuation',
  'insinuations',
  'implication',
  'implications',
  'finding',
  'findings',
]);

const POST_DELIM_TRANSITIVE_TRUTH_TOKENS = new Set([
  'confirmed',
  'verified',
  'substantiated',
  'corroborated',
  'supported',
  'proven',
  'proved',
]);

const DISRUPTION_SYNONYM_NOUNS = new Set([
  'outage',
  'outages',
  'disruption',
  'disruptions',
  'shutdown',
  'shutdowns',
  'blackout',
  'blackouts',
  'interruption',
  'interruptions',
  'failure',
  'failures',
  'loss',
  'losses',
]);

const COMPLEMENT_FINITE_AUX_VERBS = new Set([
  'was',
  'were',
  'is',
  'are',
  'has',
  'have',
  'had',
  'did',
  'does',
  'do',
  'will',
  'would',
  'could',
  'should',
]);

const DISRUPTION_PREDICATE_TOKENS = new Set([
  'disrupted',
  'interrupted',
  'cut',
  'shut',
  'blocked',
  'lost',
  'down',
  'offline',
  'failed',
  'occurred',
  'happened',
  'dropped',
  'severed',
  'degraded',
  'suspended',
  'halted',
  'terminated',
  'affected',
  'impacted',
  'hit',
  'impaired',
  'restricted',
  'throttled',
  'curtailed',
]);

const INITIALISM_DENIAL_OR_EPISTEMIC_VERBS = new Set([
  'deny',
  'denies',
  'denied',
  'denying',
  'reject',
  'rejects',
  'rejected',
  'rejecting',
  'dismiss',
  'dismisses',
  'dismissed',
  'dismissing',
  'refute',
  'refutes',
  'refuted',
  'refuting',
  'dispute',
  'disputes',
  'disputed',
  'disputing',
  'debunk',
  'debunks',
  'debunked',
  'debunking',
  'retract',
  'retracts',
  'retracted',
  'claim',
  'claims',
  'claimed',
  'allege',
  'alleges',
  'alleged',
  'say',
  'says',
  'said',
  'state',
  'states',
  'stated',
  'confirm',
  'confirms',
  'confirmed',
  'confirming',
  'verify',
  'verifies',
  'verified',
  'verifying',
  'prove',
  'proves',
  'proved',
  'proven',
  'proving',
  'substantiate',
  'substantiated',
  'corroborate',
  'corroborated',
  'believe',
  'believes',
  'believed',
  'think',
  'thinks',
  'thought',
  'know',
  'knows',
  'knew',
  'known',
  'true',
  'accurate',
  'correct',
  'clear',
  'certain',
  'likely',
  'possible',
  'real',
  'valid',
  'factual',
  'indicate',
  'indicates',
  'indicated',
  'suggest',
  'suggests',
  'suggested',
  'imply',
  'implies',
  'implied',
  'show',
  'shows',
  'showed',
  'shown',
  'find',
  'finds',
  'found',
  'establish',
  'established',
]);

const INITIALISM_SPATIAL_LOCATIVE_PREPOSITIONS = new Set([
  'in',
  'across',
  'within',
  'outside',
  'inside',
  'throughout',
  'near',
]);

const INITIALISM_GEOGRAPHIC_IMPACT_VERBS = new Set([
  'affect',
  'affected',
  'affects',
  'reach',
  'reached',
  'reaches',
  'impact',
  'impacted',
  'impacts',
  'spare',
  'spared',
  'spares',
  'bypass',
  'bypassed',
  'bypasses',
]);

const HEADLINE_UNRELATED_SUBJECT_TOKENS = new Set([
  'cause',
  'causes',
  'motive',
  'motives',
  'source',
  'sources',
  'toll',
  'casualties',
  'deaths',
  'fatalities',
  'damage',
  'damages',
  'cost',
  'costs',
  'reason',
  'reasons',
  'origin',
  'origins',
  'culprit',
  'perpetrator',
  'perpetrators',
  'identity',
  'identities',
  'location',
  'timing',
  'date',
  'details',
  'extent',
  'scale',
  'scope',
  'impact',
  'number',
  'numbers',
  'count',
  'figure',
  'figures',
  'author',
  'authors',
]);

const SERVICE_ACCESS_DENIAL_OBJECTS = new Set(['service', 'services', 'access']);

const NON_REFUTING_DENIAL_GERUNDS = new Set([
  'using',
  'deploying',
  'firing',
  'ordering',
  'authorizing',
  'directing',
  'sponsoring',
  'backing',
  'funding',
  'aiding',
  'abetting',
  'assisting',
  'coordinating',
  'planning',
  'plotting',
  'conducting',
  'launching',
  'carrying',
  'targeting',
  'sabotaging',
  'tampering',
  'interfering',
  'colluding',
  'spying',
  'hacking',
]);

const INITIALISM_AUX_VERBS = new Set([
  'is',
  'was',
  'were',
  'are',
  'has',
  'have',
  'had',
  'did',
  'does',
  'do',
  'will',
  'would',
  'could',
  'should',
  'can',
  'may',
  'might',
  'must',
  "didn't",
  "doesn't",
  "don't",
  "wasn't",
  "weren't",
  "isn't",
  "aren't",
  "hasn't",
  "haven't",
  "hadn't",
  "won't",
  "couldn't",
  "wouldn't",
  "shouldn't",
  'cannot',
  "can't",
]);

const INITIALISM_IRREGULAR_FINITE_VERBS = new Set([
  'hit',
  'struck',
  'left',
  'cut',
  'shut',
  'lost',
  'saw',
  'seen',
  'went',
  'came',
  'fell',
  'rose',
  'began',
  'took',
  'made',
  'kept',
  'held',
  'led',
  'sent',
  'met',
  'set',
  'put',
  'ran',
  'got',
  'gave',
  'found',
  'told',
  'knew',
  'brought',
  'caught',
  'sought',
  'fought',
  'bought',
  'thought',
  'spread',
]);

const ACTION_REJECTION_VERBS = new Set([
  'reject',
  'rejects',
  'rejected',
  'rejecting',
  'dismiss',
  'dismisses',
  'dismissed',
  'dismissing',
]);

const HEADLINE_LABEL_BRIDGE_TOKENS = new Set([
  'claim',
  'claims',
  'report',
  'reports',
  'rumor',
  'rumors',
  'status',
  'verdict',
  'assessment',
  'finding',
  'alert',
]);

const HEADLINE_DENIAL_LABELS = new Set([
  'false',
  'unlikely',
  'denied',
  'disputed',
  'refuted',
  'rejected',
  'dismissed',
  'retracted',
  'debunked',
  'unverified',
  'unconfirmed',
  'unfounded',
  'baseless',
  'incorrect',
  'inaccurate',
  'untrue',
  'fabricated',
  'hoax',
  'falsehood',
]);

const EXPLICIT_VERDICT_LABEL_PREFIX_RE =
  /^(?:(?:our|the|fact[\s-]*check)\s+)?(?:verdict|status|rating|assessment|finding|fact[\s-]*check|claim|report)\s*[:\u2014\u2013-]\s*/i;
const VERDICT_DEGREE_PREFIX_SOURCE =
  '(?:(?:mostly|largely|partly|partially|completely|wholly|entirely|totally|patently|demonstrably|categorically|flatly)\\s+)?';
const VERDICT_TAIL_SOURCE = '(?:\\s*(?:[.!,;:\\u2014\\u2013(].*)|\\s+[\\u2014\\u2013-].*|\\s+by\\b.*)?';
const VERDICT_NEGATED_TRUTH_SOURCE =
  `(?:not|never)\\s+(?:(?:at\\s+all|really|actually|even|remotely|wholly|entirely|completely|yet|officially|independently)\\s+)?(?:true|accurate|correct|verified|confirmed|real|valid|factual|substantiated|corroborated|proven|proved)${VERDICT_TAIL_SOURCE}`;
const PURE_VERDICT_ADJ_SOURCE =
  '(?:false|untrue|incorrect|inaccurate|unfounded|baseless|fabricated|hoax|falsehood|misleading|unlikely|unverified|unconfirmed|debunked)';
const VERDICT_PARTICIPLE_SOURCE = '(?:denied|disputed|refuted|rejected|dismissed|retracted)';
const VERDICT_COPULA_PREFIX_SOURCE =
  '(?:(?:(?:this|the|that)(?:\\s+(?:claim|report|rumor|rumour|allegation|story|post|statement))?|it)\\s+(?:is|was|remains?|proved|proven)\\s+)';
const PARTICIPLE_ATTRIBUTION_TAIL_SOURCE =
  '(?:[.!]|\\s+by\\b.*|,\\s*(?:according\\s+to\\b|(?:officials|authorities|government|ministry|spokesperson|experts|analysts|monitors|reuters|ap|afp|police|military)\\s+(?:say|says|said|confirmed|stated|told|reported)\\b|said\\s+(?:officials|authorities|the|a)\\b).*)?';
const STANDALONE_VERDICT_LINE_RE = new RegExp(
  `^(?:` +
    `(?:(?:our|the|fact[\\s-]*check)\\s+)?(?:verdict|status|rating|assessment|finding|fact[\\s-]*check|claim|report)\\s*[:\\u2014\\u2013-]\\s*${VERDICT_COPULA_PREFIX_SOURCE}?(?:${VERDICT_NEGATED_TRUTH_SOURCE}|${VERDICT_DEGREE_PREFIX_SOURCE}(?:${PURE_VERDICT_ADJ_SOURCE}|${VERDICT_PARTICIPLE_SOURCE})${VERDICT_TAIL_SOURCE})` +
    `|` +
    `${VERDICT_COPULA_PREFIX_SOURCE}(?:${VERDICT_NEGATED_TRUTH_SOURCE}|${VERDICT_DEGREE_PREFIX_SOURCE}(?:${PURE_VERDICT_ADJ_SOURCE}|${VERDICT_PARTICIPLE_SOURCE})${VERDICT_TAIL_SOURCE})` +
    `|` +
    `(?:${VERDICT_NEGATED_TRUTH_SOURCE}|${VERDICT_DEGREE_PREFIX_SOURCE}${PURE_VERDICT_ADJ_SOURCE}${VERDICT_TAIL_SOURCE})` +
    `|` +
    `${VERDICT_PARTICIPLE_SOURCE}${PARTICIPLE_ATTRIBUTION_TAIL_SOURCE}` +
    `)$`,
  'i',
);

const CLAUSE_TAKING_CLAIM_NOUNS = new Set([
  'claim',
  'claims',
  'report',
  'reports',
  'rumor',
  'rumors',
  'rumour',
  'rumours',
  'allegation',
  'allegations',
  'story',
  'stories',
  'assertion',
  'assertions',
]);

const EPISTEMIC_CLAIM_NOUNS = new Set([
  'claim',
  'claims',
  'report',
  'reports',
  'rumor',
  'rumors',
  'rumour',
  'rumours',
  'allegation',
  'allegations',
  'story',
  'stories',
  'assertion',
  'assertions',
  'suggestion',
  'suggestions',
  'account',
  'accounts',
  'narrative',
  'narratives',
  'theory',
  'theories',
  'accusation',
  'accusations',
  'speculation',
  'speculations',
  'evidence',
  'proof',
  'statement',
  'statements',
  'myth',
  'myths',
  'lie',
  'lies',
  'propaganda',
  'disinformation',
  'misinformation',
  'fabrication',
  'fabrications',
  'hoax',
  'hoaxes',
  'talk',
  'chatter',
  'gossip',
  'post',
  'posts',
  'tweet',
  'tweets',
  'message',
  'messages',
  'video',
  'videos',
  'image',
  'images',
  'photo',
  'photos',
  'footage',
  'sign',
  'signs',
  'indication',
  'indications',
  'trace',
  'traces',
  'hint',
  'hints',
  'confirmation',
  'verification',
  'news',
]);

const LINE_WRAP_CONTINUATION_TOKENS = new Set([
  ...LEADING_NEGATION_TOKENS,
  'that',
  'which',
  'who',
  'whom',
  'whose',
  'whether',
  'if',
  'because',
  'although',
  'though',
  'while',
  'whereas',
  'when',
  'where',
  'a',
  'an',
  'the',
  'of',
  'in',
  'on',
  'at',
  'to',
  'for',
  'with',
  'by',
  'from',
  'as',
  'into',
  'onto',
  'over',
  'under',
  'between',
  'through',
  'during',
  'after',
  'before',
  'about',
  'against',
  'and',
  'or',
  'but',
  'is',
  'was',
  'were',
  'are',
  'be',
  'been',
  'being',
  'has',
  'have',
  'had',
  'do',
  'does',
  'did',
  'will',
  'would',
  'can',
  'could',
  'shall',
  'should',
  'may',
  'might',
  'must',
  'said',
  'claimed',
  'reported',
  'proved',
  'proven',
  'found',
  'shown',
  'deemed',
  'remains',
  'seemed',
  'appeared',
  'turned',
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

const INITIALISM_END_PREPOSITIONS = new Set([
  'in',
  'across',
  'within',
  'outside',
  'inside',
  'throughout',
  'from',
  'to',
  'by',
  'against',
  'of',
  'with',
  'for',
  'near',
  'toward',
  'towards',
  'at',
  'into',
  'onto',
  'around',
  'over',
  'under',
]);

const DISCOURSE_SENTENCE_STARTERS = new Set([
  'however',
  'meanwhile',
  'therefore',
  'moreover',
  'furthermore',
  'separately',
  'subsequently',
  'otherwise',
  'instead',
]);

const POST_DENIAL_VERB_TOKENS = new Set([
  'deny',
  'denies',
  'denied',
  'reject',
  'rejects',
  'rejected',
  'dispute',
  'disputes',
  'disputed',
  'dismiss',
  'dismisses',
  'dismissed',
]);

const NON_REFUTING_DENIAL_OBJECT_SKIP = new Set([
  'any',
  'all',
  'direct',
  'official',
  'their',
  'its',
  'the',
  'a',
  'an',
  'having',
  'personal',
  'state',
  'government',
]);

const NON_REFUTING_DENIAL_OBJECTS = new Set([
  'responsibility',
  'involvement',
  'culpability',
  'blame',
  'complicity',
  'liability',
  'guilt',
  'wrongdoing',
  'intent',
  'malice',
  'foul',
  'cause',
  'motive',
  'role',
  'hand',
  'part',
  'entry',
  'visa',
  'visas',
  'permit',
  'permits',
  'request',
  'requests',
  'bail',
  'asylum',
  'aid',
  'help',
  'permission',
  'authorization',
  'approval',
  'cyberattack',
  'cyberattacks',
]);

const HOSTILE_ACT_FAMILY_RE = /^(?:attack|hack|cyber|breach|strik|struck)/;

const ACTION_OBJECT_SKIP = new Set([
  ...NON_REFUTING_DENIAL_OBJECT_SKIP,
  'us',
  'u.s',
  'u.s.',
  'foreign',
  'western',
  'international',
  'un',
  'eu',
  'new',
  'fresh',
  'further',
  'additional',
  'economic',
  'diplomatic',
]);

const NON_REFUTING_ACTION_OBJECTS = new Set([
  'criticism',
  'sanctions',
  'sanction',
  'demands',
  'demand',
  'calls',
  'call',
  'appeals',
  'appeal',
  'proposals',
  'proposal',
  'talks',
  'offers',
  'offer',
  'pressure',
  'resolutions',
  'resolution',
  'measures',
  'measure',
  'conditions',
  'terms',
  'ultimatum',
  'ultimatums',
  'condemnation',
  'censure',
  'rebuke',
  'complaints',
  'complaint',
  'protests',
  'protest',
  'objections',
  'objection',
  'petitions',
  'petition',
  'motions',
  'motion',
  'lawsuit',
  'lawsuits',
  'ceasefire',
  'truce',
  'deal',
  'treaty',
  'agreement',
  'accord',
  'draft',
  'bill',
  'amendment',
]);

const POST_DELIM_WEAK_NEGATORS = new Set([
  'not',
  'never',
  'cannot',
  "can't",
  "won't",
  "doesn't",
  "didn't",
  "isn't",
  "aren't",
  "wasn't",
  "weren't",
  "hasn't",
  "haven't",
  "hadn't",
]);

const POST_DELIM_NEGATED_TRUTH_TOKENS = new Set([
  'true',
  'accurate',
  'correct',
  'verified',
  'confirmed',
  'substantiated',
  'corroborated',
  'supported',
  'proven',
  'proved',
  'real',
  'valid',
  'factual',
  'authentic',
  'legitimate',
  'case',
  'occur',
  'occurred',
  'happen',
  'happened',
  'happening',
  'exist',
  'existed',
]);

const POST_DELIM_SKIP_TOKENS = new Set([
  'yet',
  'been',
  'be',
  'ever',
  'actually',
  'really',
  'the',
  'a',
  'an',
  'any',
  'at',
  'all',
  'in',
  'way',
  'even',
  'remotely',
  'necessarily',
  'strictly',
  'wholly',
  'entirely',
  'completely',
  'fully',
  'officially',
  'independently',
  'publicly',
  'so',
  'quite',
  'very',
  'simply',
  'merely',
  'just',
  'still',
]);

const RESERVED_PROVIDER_PHRASES = [...RESERVED_PROVIDER_NAMES].sort(
  (a, b) => b.length - a.length,
);

const POST_PREDICATE_DENIAL_TOKENS = new Set([
  'not',
  'never',
  'false',
  'untrue',
  'incorrect',
  'inaccurate',
  'deny',
  'denies',
  'denied',
  'refute',
  'refutes',
  'refuted',
  'dispute',
  'disputes',
  'disputed',
  'reject',
  'rejects',
  'rejected',
  'dismiss',
  'dismisses',
  'dismissed',
  'retract',
  'retracts',
  'retracted',
  'debunk',
  'debunks',
  'debunked',
  'unverified',
  'unconfirmed',
  'unfounded',
  'baseless',
  'unlikely',
  'fabricated',
  'hoax',
  'falsehood',
  'cannot',
  "can't",
  "won't",
  "doesn't",
  "didn't",
  "isn't",
  "aren't",
  "wasn't",
  "weren't",
  "hasn't",
  "haven't",
  "hadn't",
]);

const DATE_ABBR_RE =
  /^(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec|mon|tue|wed|thu|fri|sat|sun)$/i;

const BARE_DOMAIN_IN_ITEM_URL_RE =
  /(?<![a-z0-9_.-])((?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+(?:xn--[a-z0-9-]{2,}|[a-z]{2,24}))(?:\.(?![a-z0-9_-]))?(?![a-z0-9_.-])/gi;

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
  'AS', 'AT', 'AN', 'AM', 'BE', 'BY', 'DO', 'GO', 'HE', 'IF', 'IN', 'IS', 'IT', 'ME', 'MY', 'NO',
  'OF', 'ON', 'OR', 'SO', 'TO', 'UP', 'WE', 'ID', 'TV', 'AD', 'RE',
  'ALL', 'AND', 'ANY', 'ARE', 'BUT', 'CAN', 'FOR', 'HAD', 'HAS', 'HER', 'HIS', 'HOW', 'ITS', 'MAY',
  'NEW', 'NOT', 'NOW', 'OFF', 'OLD', 'ONE', 'OUR', 'OUT', 'OWN', 'PER', 'RUN', 'SAW', 'SAY', 'SEE',
  'SET', 'SHE', 'THE', 'TWO', 'USE', 'VIA', 'WAS', 'WAY', 'WHO', 'WHY', 'YET', 'YOU',
  'BGP', 'RIS', 'ASN', 'DNS', 'API', 'URL', 'SSL', 'TLS', 'TCP', 'UDP', 'N/A', 'PDF', 'CSV', 'XML',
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

        if (result.status === 'fulfilled' && Array.isArray(result.value) && result.value.length > 0) {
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
    const evidenceText = this.formatRankedEvidenceForPrompt(kept);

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
      return this.parseLlmResponse(claim.claim, responseText, sourcesChecked, kept);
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

    const groundedSupporting: EvidenceItem[] = [];
    for (const item of result.evidence.supporting) {
      const matched = this.checkAndLogGrounding(item, 'supporting', sentSnippets);
      if (!matched) continue;
      const rest: EvidenceItem = { ...item };
      delete rest.url;
      groundedSupporting.push(matched.url ? { ...rest, url: matched.url } : rest);
    }
    const groundedContradicting: EvidenceItem[] = [];
    for (const item of result.evidence.contradicting) {
      const matched = this.checkAndLogGrounding(item, 'contradicting', sentSnippets);
      if (!matched) continue;
      const rest: EvidenceItem = { ...item };
      delete rest.url;
      groundedContradicting.push(matched.url ? { ...rest, url: matched.url } : rest);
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
    const leftStr = groups.slice(0, bestStart).map((v) => v.toString(16)).join(':');
    const rightStr = groups.slice(bestStart + bestLen).map((v) => v.toString(16)).join(':');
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
      s = s
        .replace(/([^\s:,\-–—/#])\s*\[\s*\d{1,2}(?:\s*[,;\-–]\s*\d{1,2})*\s*\]$/, '$1')
        .trim();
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
      s = s
        .replace(/([^\s:,\-–—/#])\s*\[\s*\d{1,2}(?:\s*[,;\-–]\s*\d{1,2})*\s*\]$/, '$1')
        .trim();
      s = trimTrailingChars(s, '.,;').trim();
      s = this.unwrapOuterFormatting(s);
      if (
        this.hasMatchingOuterBracket(s, '(', ')') ||
        this.hasMatchingOuterBracket(s, '<', '>')
      ) {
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
    const trailing =
      rawTrailing && this.isBenignMdTrailingNote(rawTrailing) ? '' : rawTrailing;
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
    return text.replace(
      /[^\s,;|(){}"'`*~\u201c\u201d\u2018\u2019<>#?&=]+/g,
      (rawTok) => {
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
      },
    );
  }

  private tokenizeForGrounding(text: string): {
    normalized: string;
    tokens: Array<{
      value: string;
      start: number;
      end: number;
      sentenceIdx: number;
      skippableCountryCodeParen: boolean;
    }>;
  } {
    const normalized = text
      .replace(/\u2212\s*(?=\p{Sc}?\s*(?:\p{Nd}|\.\p{Nd}))/gu, '-')
      .replace(/\u2013(?=\p{Sc}?\s*(?:\p{Nd}|\.\p{Nd}))/gu, '-')
      .replace(/(?<=^|[\s([,:";=<>!/'{\u2014\u201c\u201d])-\s+(?=\p{Sc}\s*(?:\p{Nd}|\.\p{Nd}))/gu, '-')
      .replace(
        /(?<=[:=(,[<>][ \t]*|\b(?:was|were|is|are|be|been|equals?|at|by|of|to|from|minus)[ \t]+)-\s+(?!\d{4}-\d{2}-\d{2})(?=\p{Nd}|\.\p{Nd})/giu,
        '-',
      )
      .replace(/(\p{Sc})\s+(?=\p{Nd}|\.\p{Nd})/gu, '$1')
      .replace(/[\u2018\u2019]/g, "'");
    const tokens: Array<{
      value: string;
      start: number;
      end: number;
      sentenceIdx: number;
      skippableCountryCodeParen: boolean;
    }> = [];
    GROUNDING_TOKEN_RE.lastIndex = 0;
    let sentenceIdx = 0;
    let prevEnd = 0;
    let match: RegExpExecArray | null;
    while ((match = GROUNDING_TOKEN_RE.exec(normalized)) !== null) {
      let value = match[0]!.toLowerCase();
      if (value === '\u2260') value = '!=';
      else if (value === '\u2264') value = '<=';
      else if (value === '\u2265') value = '>=';
      const start = match.index;
      const end = start + match[0]!.length;
      if (tokens.length > 0) {
        const between = normalized.slice(prevEnd, start).replace(/\.{3,}|\u2026/g, ' ');
        const prevVal = tokens[tokens.length - 1]!.value;
        const nextStartsLower = /^\p{Ll}/u.test(normalized.slice(start, start + 2));
        const isHardBoundary = /[!?;|\u3002\uff01\uff1f\uff1b\u0964\u061f]|\r?\n\s*\r?\n/.test(between);
        let isNonBreakingPeriod = false;
        let isPeriodBoundary = false;
        if (between.includes('.')) {
          const isInitialism = /^(?:[a-z]\.)+[a-z]$/.test(prevVal);
          const isTitleAbbr = NON_SENTENCE_END_ABBREVIATIONS.has(prevVal);
          const isCompanyAbbr = COMPANY_SUFFIX_ABBREVIATIONS.has(prevVal) && nextStartsLower;
          const isMonthAbbr =
            MONTH_ABBREVIATIONS.has(prevVal) && (nextStartsLower || /^\d/.test(value));
          let isInitialismContinuation = false;
          if (isInitialism) {
            if (nextStartsLower) {
              isInitialismContinuation = true;
            } else if (DISCOURSE_SENTENCE_STARTERS.has(value)) {
              isInitialismContinuation = false;
            } else {
              // Fail-closed initialism boundary rule:
              // - Keep merged whenever the clause contains a denial/epistemic verb/predicate or
              //   evidential/epistemic noun (e.g. "did not confirm", "could not verify", "not true",
              //   "no sign of", "denied reports of") so negation is never dropped from complements.
              // - Split after a complete main predicate ending at a locative/agentive preposition
              //   ("in/by/from/near [the] U.S."), excluding "of/against/about/for/to/with/on/over".
              // - Otherwise split after a prep phrase or complete main predicate ending at "the U.S."
              //   ONLY when a country name immediately follows (e.g. "did not affect the U.S. Iran ...").
              // - Fail-closed (keep merged) for all other capitalized continuations.
              const curSentence = tokens[tokens.length - 1]!.sentenceIdx;
              const clauseTokens: string[] = [];
              for (let ci = tokens.length - 2; ci >= 0; ci--) {
                const ct = tokens[ci]!;
                if (ct.sentenceIdx !== curSentence) break;
                const gap = normalized.slice(ct.end, tokens[ci + 1]!.start);
                if (/[,:\u2014]/.test(gap)) break;
                if (ct.value === 'that' || ct.value === 'whether' || ct.value === 'if') break;
                clauseTokens.push(ct.value);
              }
              clauseTokens.reverse();
              const prev1 = clauseTokens[clauseTokens.length - 1];
              const prev2 = clauseTokens[clauseTokens.length - 2];
              let npAnchorEnd = clauseTokens.length;
              if (npAnchorEnd > 0 && clauseTokens[npAnchorEnd - 1] === 'the') npAnchorEnd -= 1;
              if (npAnchorEnd > 0 && INITIALISM_END_PREPOSITIONS.has(clauseTokens[npAnchorEnd - 1]!)) {
                npAnchorEnd -= 1;
              }
              const hasNegationOrEpistemicOpening =
                clauseTokens
                  .slice(Math.max(0, npAnchorEnd - 3), npAnchorEnd)
                  .some((t) => EPISTEMIC_CLAIM_NOUNS.has(t)) ||
                clauseTokens.some((t) => INITIALISM_DENIAL_OR_EPISTEMIC_VERBS.has(t));
              const isEndPrepPhrase =
                !hasNegationOrEpistemicOpening &&
                (INITIALISM_END_PREPOSITIONS.has(prev1 ?? '') ||
                  (prev1 === 'the' && INITIALISM_END_PREPOSITIONS.has(prev2 ?? '')));
              let hasCompleteMainPredicate = false;
              if (!hasNegationOrEpistemicOpening) {
                for (let ci = 0; ci < clauseTokens.length; ci++) {
                  const t = clauseTokens[ci]!;
                  if (INITIALISM_AUX_VERBS.has(t)) {
                    const isBareExistentialNeg =
                      (t === 'is' || t === 'was' || t === 'are' || t === 'were') &&
                      ci > 0 &&
                      clauseTokens[ci - 1] === 'there' &&
                      ci + 1 < clauseTokens.length &&
                      (clauseTokens[ci + 1] === 'no' || clauseTokens[ci + 1] === 'not') &&
                      !clauseTokens
                        .slice(ci + 2)
                        .some(
                          (later) =>
                            /^[a-z]{3,}ed$/.test(later) ||
                            INITIALISM_IRREGULAR_FINITE_VERBS.has(later),
                        );
                    if (!isBareExistentialNeg) {
                      hasCompleteMainPredicate = true;
                      break;
                    }
                  } else if (INITIALISM_IRREGULAR_FINITE_VERBS.has(t)) {
                    hasCompleteMainPredicate = true;
                    break;
                  } else if (
                    ci < clauseTokens.length - 1 &&
                    /^[a-z]{3,}ed$/.test(t) &&
                    !INITIALISM_DENIAL_OR_EPISTEMIC_VERBS.has(t)
                  ) {
                    hasCompleteMainPredicate = true;
                    break;
                  }
                }
              }
              const isSpatialLocativePrep =
                !hasNegationOrEpistemicOpening &&
                (INITIALISM_SPATIAL_LOCATIVE_PREPOSITIONS.has(prev1 ?? '') ||
                  (prev1 === 'the' &&
                    INITIALISM_SPATIAL_LOCATIVE_PREPOSITIONS.has(prev2 ?? '')));
              const hasGeographicImpactVerb =
                !hasNegationOrEpistemicOpening &&
                clauseTokens.some((t) => INITIALISM_GEOGRAPHIC_IMPACT_VERBS.has(t));
              if (hasNegationOrEpistemicOpening) {
                isInitialismContinuation = true;
              } else if (hasCompleteMainPredicate && isSpatialLocativePrep) {
                isInitialismContinuation = false;
              } else if (hasGeographicImpactVerb && prev1 === 'the') {
                isInitialismContinuation = false;
              } else if (
                (isEndPrepPhrase || (hasCompleteMainPredicate && prev1 === 'the')) &&
                resolveCountryIso2Candidates(value, { includeDemonyms: false }) !== null
              ) {
                isInitialismContinuation = false;
              } else {
                isInitialismContinuation = true;
              }
            }
          }
          isNonBreakingPeriod =
            /^\.\s+$/.test(between) &&
            (isTitleAbbr || isCompanyAbbr || isMonthAbbr || isInitialismContinuation);
          if (!isNonBreakingPeriod) {
            isPeriodBoundary = true;
          }
        }
        let isClaimNounWrap = false;
        if (CLAUSE_TAKING_CLAIM_NOUNS.has(prevVal)) {
          const curSentence = tokens[tokens.length - 1]!.sentenceIdx;
          for (let back = 1; back <= 6; back++) {
            const bi = tokens.length - 1 - back;
            if (bi < 0) break;
            const bt = tokens[bi]!;
            if (bt.sentenceIdx !== curSentence) break;
            if (/[,:;\u2014]/.test(normalized.slice(bt.end, tokens[bi + 1]!.start))) break;
            if (bt.value === 'no' || bt.value === 'none' || bt.value === 'without') {
              isClaimNounWrap = false;
              break;
            }
            if (LEADING_NEGATION_TOKENS.has(bt.value)) {
              isClaimNounWrap = true;
              break;
            }
            if (!CLAIM_WRAP_SKIP_TOKENS.has(bt.value)) break;
          }
        }
        const isLineBreakBoundary =
          /\r?\n/.test(between) &&
          (/[!?;]|\r?\n[ \t]*[-*\u2022]\s+/.test(between) ||
            isPeriodBoundary ||
            (!isNonBreakingPeriod &&
              !nextStartsLower &&
              !LINE_WRAP_CONTINUATION_TOKENS.has(prevVal) &&
              !isClaimNounWrap &&
              !/[:,\u2014]/.test(between)));
        if (isHardBoundary || isLineBreakBoundary || isPeriodBoundary) {
          sentenceIdx += 1;
        }
      }
      tokens.push({ value, start, end, sentenceIdx, skippableCountryCodeParen: false });
      prevEnd = end;
    }

    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i]!;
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
          break;
        }
      }
    }

    return { normalized, tokens };
  }

  private isAffirmativeNegationIdiom(tok: string, nextTok: string | undefined): boolean {
    if (!nextTok) return false;
    if (
      (tok === 'no' || tok === 'without') &&
      (nextTok === 'doubt' ||
        nextTok === 'question' ||
        nextTok === 'denying' ||
        nextTok === 'mistake' ||
        nextTok === 'wonder')
    ) {
      return true;
    }
    if (
      (tok === 'not' || tok === 'never') &&
      (nextTok === 'doubt' ||
        nextTok === 'doubted' ||
        nextTok === 'doubtful' ||
        nextTok === 'false' ||
        nextTok === 'untrue' ||
        nextTok === 'incorrect' ||
        nextTok === 'denied' ||
        nextTok === 'disputed' ||
        nextTok === 'refuted')
    ) {
      return true;
    }
    if (
      (tok === 'cannot' || tok === "can't" || tok === "couldn't") &&
      (nextTok === 'deny' || nextTok === 'dispute' || nextTok === 'refute')
    ) {
      return true;
    }
    return false;
  }

  private hasHeadlineDenialLabelAt(
    normalizedText: string,
    snippetTokens: ReadonlyArray<{ value: string; start: number; end: number; sentenceIdx: number }>,
    idx: number,
    sentenceIdx: number,
  ): boolean {
    const tok = snippetTokens[idx];
    if (!tok || tok.sentenceIdx !== sentenceIdx) return false;
    const isNegatedByIdiom = (i: number): boolean => {
      if (i <= 0) return false;
      const before = snippetTokens[i - 1]!;
      if (before.sentenceIdx !== sentenceIdx) return false;
      if (/[:;\u2014,]/.test(normalizedText.slice(before.end, snippetTokens[i]!.start))) return false;
      return this.isAffirmativeNegationIdiom(before.value, snippetTokens[i]!.value);
    };
    if (HEADLINE_DENIAL_LABELS.has(tok.value)) {
      return !isNegatedByIdiom(idx);
    }
    if (POST_DELIM_NEGATED_TRUTH_TOKENS.has(tok.value)) {
      let negIdx = -1;
      for (let k = 1; k <= 4; k++) {
        const earlierIdx = idx - k;
        if (earlierIdx < 0) break;
        const earlier = snippetTokens[earlierIdx]!;
        if (earlier.sentenceIdx !== sentenceIdx) break;
        if (/[,:;\u2014]/.test(normalizedText.slice(earlier.end, snippetTokens[earlierIdx + 1]!.start))) {
          break;
        }
        if (POST_DELIM_WEAK_NEGATORS.has(earlier.value)) {
          negIdx = earlierIdx;
          break;
        }
        if (!POST_DELIM_SKIP_TOKENS.has(earlier.value) || k > 3) break;
      }
      if (negIdx !== -1) {
        if (POST_DELIM_TRANSITIVE_TRUTH_TOKENS.has(tok.value)) {
          const subjSkip = new Set([
            'is',
            'was',
            'are',
            'were',
            'has',
            'have',
            'had',
            'still',
            'yet',
            'officially',
            'independently',
          ]);
          const headPreps = new Set([
            'of',
            'by',
            'from',
            'in',
            'on',
            'at',
            'for',
            'about',
            'with',
            'over',
            'after',
            'during',
            'regarding',
          ]);
          const prefixTokens: string[] = [];
          for (let pi = negIdx - 1; pi >= 0; pi--) {
            const pt = snippetTokens[pi]!;
            if (pt.sentenceIdx !== sentenceIdx) break;
            if (/[,:;\u2014]/.test(normalizedText.slice(pt.end, snippetTokens[pi + 1]!.start))) {
              break;
            }
            prefixTokens.push(pt.value);
          }
          prefixTokens.reverse();
          const firstPrepIdx = prefixTokens.findIndex((t) => headPreps.has(t));
          const headTokens = firstPrepIdx === -1 ? prefixTokens : prefixTokens.slice(0, firstPrepIdx);
          while (headTokens.length > 0 && subjSkip.has(headTokens[headTokens.length - 1]!)) {
            headTokens.pop();
          }
          if (headTokens.some((t) => EPISTEMIC_CLAIM_NOUNS.has(t))) {
            return true;
          }
          if (
            headTokens.length > 0 &&
            HEADLINE_UNRELATED_SUBJECT_TOKENS.has(headTokens[headTokens.length - 1]!)
          ) {
            return false;
          }
        }
        return true;
      }
    }
    if (!HEADLINE_LABEL_BRIDGE_TOKENS.has(tok.value)) return false;
    for (let k = 1; k <= 3; k++) {
      const earlierIdx = idx - k;
      if (earlierIdx < 0) break;
      const earlier = snippetTokens[earlierIdx]!;
      if (earlier.sentenceIdx !== sentenceIdx) break;
      if (/[:;\u2014,]/.test(normalizedText.slice(earlier.end, snippetTokens[earlierIdx + 1]!.start))) {
        break;
      }
      if (HEADLINE_DENIAL_LABELS.has(earlier.value)) {
        return !isNegatedByIdiom(earlierIdx);
      }
      if (!['a', 'an', 'the', 'is', 'was', 'are', 'were'].includes(earlier.value)) break;
    }
    return false;
  }

  private hasLeadingNegation(
    normalizedText: string,
    snippetTokens: ReadonlyArray<{ value: string; start: number; end: number; sentenceIdx: number }>,
    startIdx: number,
  ): boolean {
    const target = snippetTokens[startIdx]!;
    let nextTok = target;
    let p = startIdx - 1;
    let steps = 0;
    let sawAnd = false;
    let closestAndIdx = -1;
    let sawEpistemicBeforeAnd = false;
    let sawThatAfterAnd = false;
    while (p >= 0 && steps < 10) {
      const prev = snippetTokens[p]!;
      if (prev.sentenceIdx !== target.sentenceIdx) break;
      const between = normalizedText.slice(prev.end, nextTok.start);
      if (/[:;\u2014]/.test(between)) {
        if (
          steps <= 3 &&
          /[:\u2014]/.test(between) &&
          this.hasHeadlineDenialLabelAt(normalizedText, snippetTokens, p, target.sentenceIdx)
        ) {
          return true;
        }
        break;
      }
      let evalIdx = p;
      if (between.includes(',')) {
        let jumpedTo = -1;
        for (let k = 1; k <= 4; k++) {
          const openIdx = p - k;
          if (openIdx < 0) break;
          const openTok = snippetTokens[openIdx]!;
          if (openTok.sentenceIdx !== target.sentenceIdx) break;
          const innerSpan = normalizedText.slice(openTok.end, prev.end);
          if (/[:;\u2014]/.test(innerSpan)) break;
          const openGap = normalizedText.slice(openTok.end, snippetTokens[openIdx + 1]!.start);
          if (openGap.includes(',')) {
            jumpedTo = openIdx;
            break;
          }
        }
        if (jumpedTo === -1) {
          if (steps <= 2) {
            for (let back = 0; back <= 1; back++) {
              const curIdx = p - back;
              if (curIdx < 1) break;
              const curTok = snippetTokens[curIdx]!;
              const priorTok = snippetTokens[curIdx - 1]!;
              if (curTok.sentenceIdx !== target.sentenceIdx || priorTok.sentenceIdx !== target.sentenceIdx) {
                break;
              }
              const priorGap = normalizedText.slice(priorTok.end, curTok.start);
              if (
                /[:\u2014]/.test(priorGap) &&
                this.hasHeadlineDenialLabelAt(normalizedText, snippetTokens, curIdx - 1, target.sentenceIdx)
              ) {
                return true;
              }
            }
          }
          break;
        }
        evalIdx = jumpedTo;
      }
      const evalTok = snippetTokens[evalIdx]!;
      if (CLAUSE_BREAK_TOKENS.has(evalTok.value)) break;
      if (evalTok.value === 'and') {
        sawAnd = true;
        if (closestAndIdx === -1) closestAndIdx = evalIdx;
      } else if (!sawAnd && evalTok.value === 'that') {
        const beforeThat = evalIdx > 0 ? snippetTokens[evalIdx - 1] : undefined;
        const beforeBeforeThat = evalIdx > 1 ? snippetTokens[evalIdx - 2] : undefined;
        if (
          beforeThat &&
          beforeThat.sentenceIdx === target.sentenceIdx &&
          (EPISTEMIC_CLAIM_NOUNS.has(beforeThat.value) ||
            ATTITUDE_COMPLEMENT_NOUNS.has(beforeThat.value) ||
            (beforeBeforeThat !== undefined &&
              beforeBeforeThat.sentenceIdx === target.sentenceIdx &&
              CLAIM_WRAP_DETERMINERS.has(beforeBeforeThat.value)))
        ) {
          sawThatAfterAnd = true;
        }
      } else if (sawAnd && (evalTok.value === 'that' || EPISTEMIC_CLAIM_NOUNS.has(evalTok.value))) {
        sawEpistemicBeforeAnd = true;
      }
      if (LEADING_NEGATION_TOKENS.has(evalTok.value)) {
        if (
          evalIdx > 0 &&
          snippetTokens[evalIdx - 1]!.sentenceIdx === target.sentenceIdx &&
          !/[:;\u2014,]/.test(normalizedText.slice(snippetTokens[evalIdx - 1]!.end, evalTok.start)) &&
          this.isAffirmativeNegationIdiom(snippetTokens[evalIdx - 1]!.value, evalTok.value)
        ) {
          nextTok = snippetTokens[evalIdx - 1]!;
          p = evalIdx - 2;
          steps += 2;
          continue;
        }
        if (
          !this.isAffirmativeNegationIdiom(evalTok.value, snippetTokens[evalIdx + 1]?.value) &&
          !(
            ACTION_REJECTION_VERBS.has(evalTok.value) &&
            closestAndIdx > evalIdx + 1 &&
            sawAnd &&
            !sawEpistemicBeforeAnd &&
            !sawThatAfterAnd
          )
        ) {
          return true;
        }
      }
      nextTok = evalTok;
      p = evalIdx - 1;
      steps += 1;
    }
    return false;
  }

  private hasTrailingTruncation(
    normalizedText: string,
    snippetTokens: ReadonlyArray<{ value: string; start: number; end: number; sentenceIdx: number }>,
    endIdx: number,
    citedContentTokens?: ReadonlySet<string>,
  ): boolean {
    const last = snippetTokens[endIdx]!;
    const after = snippetTokens[endIdx + 1];
    if (!after) return false;
    const firstBetween = normalizedText.slice(last.end, after.start);
    if (after.sentenceIdx !== last.sentenceIdx) {
      const hasSingleNewline = /\r?\n/.test(firstBetween) && !/\r?\n\s*\r?\n/.test(firstBetween);
      const hasBlankLine = /\r?\n\s*\r?\n/.test(firstBetween);
      if (
        (hasSingleNewline || hasBlankLine) &&
        !/\r?\n[ \t]*[-*\u2022]\s+/.test(firstBetween) &&
        !/[!;\u3002\uff01\uff1b\u0964]/.test(firstBetween)
      ) {
        const lineEndIdx = normalizedText.indexOf('\n', after.start);
        const rawLine = (
          lineEndIdx === -1
            ? normalizedText.slice(after.start)
            : normalizedText.slice(after.start, lineEndIdx)
        ).trim();
        const cleanedLine = rawLine.replace(/^>+\s*/, '').replace(/[*_`~]+/g, '').trim();
        if (hasBlankLine) {
          return (
            EXPLICIT_VERDICT_LABEL_PREFIX_RE.test(cleanedLine) &&
            STANDALONE_VERDICT_LINE_RE.test(cleanedLine)
          );
        }
        if (after.sentenceIdx === last.sentenceIdx + 1) {
          return STANDALONE_VERDICT_LINE_RE.test(cleanedLine);
        }
      }
      return false;
    }
    if (COMPARISON_OPERATOR_TOKENS.has(after.value)) return true;
    if (firstBetween.includes(';')) return false;

    const isColonOrDash = firstBetween.includes(':') || firstBetween.includes('\u2014');
    const afterClauseDelim = isColonOrDash || firstBetween.includes(',');

    const objStopPreps = new Set([
      'for', 'of', 'in', 'on', 'during', 'by', 'with', 'from', 'over', 'about', 'at', 'against', 'to',
    ]);
    const clauseStopTokens = new Set([
      'who', 'whom', 'whose', 'which', 'where', 'when', 'while', 'because', 'although',
      'though', 'if', 'since', 'after', 'before', 'until', 'unless', 'as',
    ]);

    const stemOverlapsCited = (word: string): boolean => {
      if (!citedContentTokens || citedContentTokens.size === 0) return false;
      if (citedContentTokens.has(word)) return true;
      if (word.length < 4) return false;
      const stem = word.slice(0, 4);
      for (const ct of citedContentTokens) {
        if (ct.length >= 4 && ct.slice(0, 4) === stem) return true;
      }
      return false;
    };

    const hasSubsequentContrastDenial = (fromIdx: number): boolean => {
      const limit = Math.min(snippetTokens.length - 1, fromIdx + 12);
      for (let scan = fromIdx + 1; scan <= limit; scan++) {
        const st = snippetTokens[scan]!;
        if (st.sentenceIdx !== last.sentenceIdx) break;
        if (st.value === 'but' || st.value === 'yet') {
          return this.hasTrailingTruncation(
            normalizedText,
            snippetTokens,
            scan - 1,
            citedContentTokens,
          );
        }
      }
      return false;
    };

    // Fail-closed transitive denial classifier: defaults to `true` (denial refutes the cited clause)
    // and returns `false` only for positively identified unrelated objects/gerunds/non-disruption access.
    const doesTransitiveDenialRefuteClause = (verbIdx: number): boolean => {
      const isActionRejectionVerb = ACTION_REJECTION_VERBS.has(snippetTokens[verbIdx]!.value);
      for (let k = 1; k <= 4; k++) {
        const objTok = snippetTokens[verbIdx + k];
        if (!objTok || objTok.sentenceIdx !== last.sentenceIdx) break;
        const gap = normalizedText.slice(snippetTokens[verbIdx + k - 1]!.end, objTok.start);
        if (/[,:;\u2014]/.test(gap)) break;
        const isExemptObject =
          NON_REFUTING_DENIAL_OBJECTS.has(objTok.value) ||
          (isActionRejectionVerb && NON_REFUTING_ACTION_OBJECTS.has(objTok.value));
        if (isExemptObject) {
          if (
            (objTok.value === 'cyberattack' || objTok.value === 'cyberattacks') &&
            citedContentTokens &&
            [...citedContentTokens].some((ct) => HOSTILE_ACT_FAMILY_RE.test(ct))
          ) {
            return true;
          }
          for (let j = 1; j <= k; j++) {
            if (stemOverlapsCited(snippetTokens[verbIdx + j]!.value)) return true;
          }
          const nextTok = snippetTokens[verbIdx + k + 1];
          if (
            nextTok &&
            nextTok.sentenceIdx === last.sentenceIdx &&
            !/[,:;\u2014]/.test(normalizedText.slice(objTok.end, nextTok.start)) &&
            !objStopPreps.has(nextTok.value) &&
            (DISRUPTION_SYNONYM_NOUNS.has(nextTok.value) ||
              EPISTEMIC_CLAIM_NOUNS.has(nextTok.value))
          ) {
            return true;
          }
          return false;
        }
        if (SERVICE_ACCESS_DENIAL_OBJECTS.has(objTok.value)) {
          if (stemOverlapsCited(objTok.value)) return true;
          for (let s = k + 1; s <= k + 2; s++) {
            const st = snippetTokens[verbIdx + s];
            if (!st || st.sentenceIdx !== last.sentenceIdx) break;
            if (/[,:;\u2014]/.test(normalizedText.slice(snippetTokens[verbIdx + s - 1]!.end, st.start))) {
              break;
            }
            if (objStopPreps.has(st.value) || clauseStopTokens.has(st.value)) break;
            if (DISRUPTION_SYNONYM_NOUNS.has(st.value) || stemOverlapsCited(st.value)) {
              return true;
            }
          }
          let sawFiniteAux = false;
          for (let s = k + 1; s <= k + 8; s++) {
            const scanTok = snippetTokens[verbIdx + s];
            if (!scanTok || scanTok.sentenceIdx !== last.sentenceIdx) break;
            if (
              /[,:;\u2014]/.test(normalizedText.slice(snippetTokens[verbIdx + s - 1]!.end, scanTok.start))
            ) {
              break;
            }
            if (clauseStopTokens.has(scanTok.value)) break;
            if (COMPLEMENT_FINITE_AUX_VERBS.has(scanTok.value)) {
              sawFiniteAux = true;
              continue;
            }
            if (
              sawFiniteAux &&
              (DISRUPTION_PREDICATE_TOKENS.has(scanTok.value) || stemOverlapsCited(scanTok.value))
            ) {
              return true;
            }
          }
          return false;
        }
        if (k === 1 && NON_REFUTING_DENIAL_GERUNDS.has(objTok.value)) {
          for (let g = 1; g <= 5; g++) {
            const gt = snippetTokens[verbIdx + g];
            if (!gt || gt.sentenceIdx !== last.sentenceIdx) break;
            if (
              /[,:;\u2014]/.test(normalizedText.slice(snippetTokens[verbIdx + g - 1]!.end, gt.start))
            ) {
              break;
            }
            if (clauseStopTokens.has(gt.value)) break;
            if (
              EPISTEMIC_CLAIM_NOUNS.has(gt.value) ||
              DISRUPTION_SYNONYM_NOUNS.has(gt.value) ||
              COMPLEMENT_FINITE_AUX_VERBS.has(gt.value) ||
              stemOverlapsCited(gt.value)
            ) {
              return true;
            }
          }
          return false;
        }
        if (
          NON_REFUTING_DENIAL_OBJECT_SKIP.has(objTok.value) ||
          (isActionRejectionVerb && ACTION_OBJECT_SKIP.has(objTok.value))
        ) {
          continue;
        }
        break;
      }
      return true;
    };

    const isWeakNegatorDenial = (negIdx: number): boolean => {
      for (let k = 1; k <= 4; k++) {
        const la = snippetTokens[negIdx + k];
        if (!la || la.sentenceIdx !== last.sentenceIdx) {
          return isColonOrDash && k === 1;
        }
        const gap = normalizedText.slice(snippetTokens[negIdx + k - 1]!.end, la.start);
        if (/[,:;\u2014]/.test(gap)) {
          return isColonOrDash && k === 1;
        }
        if (POST_DELIM_NEGATED_TRUTH_TOKENS.has(la.value)) {
          if (POST_DELIM_TRANSITIVE_TRUTH_TOKENS.has(la.value)) {
            return doesTransitiveDenialRefuteClause(negIdx + k);
          }
          return true;
        }
        if (la.value === 'take' || la.value === 'taken') {
          const placeTok = snippetTokens[negIdx + k + 1];
          return Boolean(
            placeTok &&
              placeTok.sentenceIdx === last.sentenceIdx &&
              !/[,:;\u2014]/.test(normalizedText.slice(la.end, placeTok.start)) &&
              placeTok.value === 'place',
          );
        }
        if (!POST_DELIM_SKIP_TOKENS.has(la.value)) return false;
      }
      return false;
    };

    if (
      isColonOrDash &&
      TRAILING_DENIAL_VALUES.has(after.value) &&
      !this.isAffirmativeNegationIdiom(after.value, snippetTokens[endIdx + 2]?.value)
    ) {
      if (POST_DENIAL_VERB_TOKENS.has(after.value) && !doesTransitiveDenialRefuteClause(endIdx + 1)) {
        return hasSubsequentContrastDenial(endIdx + 1);
      }
      if (!POST_DELIM_WEAK_NEGATORS.has(after.value)) return true;
      return isWeakNegatorDenial(endIdx + 1);
    }

    let prev = last;
    let justSkippedAffirmativeIdiom = false;
    let sawContrastBridge = false;
    let afterLabelColon = false;
    for (let step = 1; step <= 7; step++) {
      const tok = snippetTokens[endIdx + step];
      if (!tok || tok.sentenceIdx !== last.sentenceIdx) return false;
      const between = normalizedText.slice(prev.end, tok.start);
      if (
        (justSkippedAffirmativeIdiom || step === 1) &&
        (tok.value === 'but' || tok.value === 'yet')
      ) {
        if (/[:;\u2014]/.test(between) && step > 1) return false;
        if (between.includes(';')) return false;
        prev = tok;
        justSkippedAffirmativeIdiom = false;
        sawContrastBridge = true;
        continue;
      }
      justSkippedAffirmativeIdiom = false;
      const allowSingleLabelPrefix =
        (afterClauseDelim || /\r?\n/.test(firstBetween)) &&
        step === 1 &&
        HEADLINE_VERDICT_LABEL_TOKENS.has(tok.value) &&
        (() => {
          const next = snippetTokens[endIdx + 2];
          if (!next || next.sentenceIdx !== last.sentenceIdx) return false;
          const ng = normalizedText.slice(tok.end, next.start);
          return /[:\u2014]/.test(ng) && !ng.includes(';');
        })();
      const allowFactCheckPrefix =
        (afterClauseDelim || /\r?\n/.test(firstBetween)) &&
        ((step === 1 &&
          tok.value === 'fact' &&
          (() => {
            const c = snippetTokens[endIdx + 2];
            const v = snippetTokens[endIdx + 3];
            return Boolean(
              c &&
                v &&
                c.sentenceIdx === last.sentenceIdx &&
                v.sentenceIdx === last.sentenceIdx &&
                c.value === 'check' &&
                !/[,:;\u2014]/.test(normalizedText.slice(tok.end, c.start)) &&
                /[:\u2014]/.test(normalizedText.slice(c.end, v.start)) &&
                !normalizedText.slice(c.end, v.start).includes(';'),
            );
          })()) ||
          (step === 2 &&
            prev.value === 'fact' &&
            tok.value === 'check' &&
            !/[,:;\u2014]/.test(between) &&
            (() => {
              const v = snippetTokens[endIdx + 3];
              return Boolean(
                v &&
                  v.sentenceIdx === last.sentenceIdx &&
                  /[:\u2014]/.test(normalizedText.slice(tok.end, v.start)) &&
                  !normalizedText.slice(tok.end, v.start).includes(';'),
              );
            })()));
      const allowLabelColon =
        (afterClauseDelim || /\r?\n/.test(firstBetween)) &&
        ((step === 2 && HEADLINE_VERDICT_LABEL_TOKENS.has(prev.value)) ||
          (step === 3 &&
            prev.value === 'check' &&
            snippetTokens[endIdx + 1]?.value === 'fact')) &&
        /[:\u2014]/.test(between) &&
        !between.includes(';');
      if (allowLabelColon) {
        afterLabelColon = true;
      }
      if (!allowLabelColon && (step === 1 ? /;/.test(between) : /[,:;\u2014]/.test(between))) {
        return false;
      }
      if (POST_PREDICATE_DENIAL_TOKENS.has(tok.value)) {
        const nextTok = snippetTokens[endIdx + step + 1];
        if (nextTok && nextTok.sentenceIdx === last.sentenceIdx && this.isAffirmativeNegationIdiom(tok.value, nextTok.value)) {
          prev = nextTok;
          step += 1;
          justSkippedAffirmativeIdiom = true;
          continue;
        }
        if (POST_DENIAL_VERB_TOKENS.has(tok.value) && !doesTransitiveDenialRefuteClause(endIdx + step)) {
          return hasSubsequentContrastDenial(endIdx + step);
        }
        if ((afterClauseDelim || sawContrastBridge || afterLabelColon) && POST_DELIM_WEAK_NEGATORS.has(tok.value)) {
          return isWeakNegatorDenial(endIdx + step);
        }
        return true;
      }
      if (!allowSingleLabelPrefix && !allowFactCheckPrefix && !POST_PREDICATE_BRIDGE_TOKENS.has(tok.value)) {
        return false;
      }
      prev = tok;
    }
    return false;
  }

  private isSafeSkippableToken(tok: { value: string; skippableCountryCodeParen: boolean }): boolean {
    if (LEADING_NEGATION_TOKENS.has(tok.value)) return false;
    if (NON_SKIPPABLE_VALUE_RE.test(tok.value)) return false;
    return SAFE_ELISION_FILLER_TOKENS.has(tok.value) || tok.skippableCountryCodeParen;
  }

  private matchExcerptToSnippet(
    citedExcerpt: string,
    snippetText: string,
  ): { verbatim: boolean; overlap: number } | null {
    const { tokens: citedTokens } = this.tokenizeForGrounding(citedExcerpt);
    const { normalized: normalizedSnippet, tokens: snippetTokens } =
      this.tokenizeForGrounding(snippetText);
    if (citedTokens.length === 0 || citedTokens.length > snippetTokens.length) {
      return null;
    }
    const citedContentStopWords = new Set([
      'that', 'this', 'with', 'from', 'into', 'onto', 'over', 'under', 'about',
      'after', 'before', 'between', 'during', 'through', 'against', 'their',
      'there', 'these', 'those', 'have', 'been', 'were', 'will', 'would',
      'could', 'should', 'what', 'when', 'where', 'which', 'while', 'they',
      'them', 'then', 'than', 'also', 'more', 'most', 'some', 'such', 'only',
      'very', 'just', 'like', 'said', 'says', 'state', 'states', 'official',
      'officials', 'government', 'authorities', 'ministry', 'spokesperson',
    ]);
    const citedContentTokens = new Set<string>(
      citedTokens
        .map((t) => t.value)
        .filter(
          (v) =>
            v.length >= 4 &&
            !citedContentStopWords.has(v) &&
            resolveCountryIso2Candidates(v, { includeDemonyms: false }) === null,
        ),
    );

    // Pass 1: exact contiguous token-sequence match preserving sentence boundaries, operators, signs, currencies, and digits.
    const maxStart = snippetTokens.length - citedTokens.length;
    for (let s = 0; s <= maxStart; s++) {
      let allMatch = true;
      for (let j = 0; j < citedTokens.length; j++) {
        if (snippetTokens[s + j]!.value !== citedTokens[j]!.value) {
          allMatch = false;
          break;
        }
        if (
          j > 0 &&
          (snippetTokens[s + j]!.sentenceIdx === snippetTokens[s + j - 1]!.sentenceIdx) !==
            (citedTokens[j]!.sentenceIdx === citedTokens[j - 1]!.sentenceIdx)
        ) {
          allMatch = false;
          break;
        }
      }
      if (
        allMatch &&
        !this.hasLeadingNegation(normalizedSnippet, snippetTokens, s) &&
        !this.hasTrailingTruncation(
          normalizedSnippet,
          snippetTokens,
          s + citedTokens.length - 1,
          citedContentTokens,
        )
      ) {
        return { verbatim: true, overlap: 1 };
      }
    }

    // Pass 2: ordered intra-sentence subsequence match permitting only safe filler or balanced matching country-code parentheticals.
    if (citedTokens.length < 2) return null;
    let bestCompactness = 0;
    for (let s = 0; s <= maxStart; s++) {
      if (snippetTokens[s]!.value !== citedTokens[0]!.value) continue;
      if (this.hasLeadingNegation(normalizedSnippet, snippetTokens, s)) continue;
      let cur = s;
      let matched = true;
      for (let j = 1; j < citedTokens.length; j++) {
        const want = citedTokens[j]!.value;
        const citedSameSentence = citedTokens[j]!.sentenceIdx === citedTokens[j - 1]!.sentenceIdx;
        const curSent = snippetTokens[cur]!.sentenceIdx;
        let found = -1;
        for (let p = cur + 1; p < snippetTokens.length; p++) {
          const tok = snippetTokens[p]!;
          const snipSameSentence = tok.sentenceIdx === curSent;
          if (p === cur + 1) {
            if (snipSameSentence !== citedSameSentence) break;
          } else if (!snipSameSentence || !citedSameSentence) {
            break;
          }
          if (tok.value === want) {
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
      }
      if (matched && !this.hasTrailingTruncation(normalizedSnippet, snippetTokens, cur, citedContentTokens)) {
        const spanLen = cur - s + 1;
        const compactness = citedTokens.length / spanLen;
        if (compactness > bestCompactness) bestCompactness = compactness;
      }
    }

    if (bestCompactness >= GROUNDING_OVERLAP_THRESHOLD) {
      return { verbatim: false, overlap: bestCompactness };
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
          words.slice(0, w).join(' ').replace(/^["'`\u201c\u2018]+/, ''),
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
    for (const ctxMatch of text.matchAll(/(?:\b(?:for|in|on|from|about)\s+|[:/|]\s*)([a-z]{2,3})\b/gi)) {
      const rawCode = ctxMatch[1]!;
      const matchStart = (ctxMatch.index ?? 0) + ctxMatch[0].length - rawCode.length;
      if (isDateAbbreviationContext(matchStart, rawCode, matchStart + rawCode.length)) continue;
      const rawLower = rawCode.toLowerCase();
      if (rawCode !== rawCode.toUpperCase() && LOWERCASE_ENGLISH_SHORT_WORDS.has(rawLower)) continue;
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

    const directTok = tok.startsWith('[') && tok.indexOf(']') !== -1
      ? tok.slice(1, tok.indexOf(']'))
      : tok;
    const directResult = tryCandidate(directTok);
    if (directResult) return directResult;

    const openBracketIdx = tok.indexOf('[');
    if (openBracketIdx > 0 && (tok[openBracketIdx - 1] === ':' || tok[openBracketIdx - 1] === '=')) {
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
            const partCanonical = part.includes(':') ? this.extractCanonicalIpv6FromToken(part) : null;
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

    for (const match of text.matchAll(
      /(?<![a-z0-9])(?:asn[\s:#=-]*|as(?:[\s:#=-]+)?)(?=\d)(\d{1,10})(?![a-z0-9])/gi,
    )) {
      const digits = match[1];
      if (!digits) continue;
      const fullTok = match[0];
      if (/^as\s+\d/i.test(fullTok)) {
        const matchStart = match.index ?? 0;
        const before = text.slice(0, matchStart);
        const after = text.slice(matchStart + fullTok.length, matchStart + fullTok.length + 32);
        if (/^\.\d/.test(after)) continue;
        if (digits.length <= 3 && /^(?:,\d{3})+(?!,?\d)/.test(after)) continue;
        const num = Number(digits);
        if (
          /^\s*(?:%|percent\b|million\b|billion\b|thousand\b|hundred\b|k\b|m\b|people\b|users\b|customers\b|citizens\b|subscribers\b|residents\b|victims\b|provinces?\b|regions?\b|districts?\b|countries\b|states\b|cities\b|homes\b|sites\b|companies\b|firms\b|banks\b|workers\b|troops\b|soldiers\b|ships\b|planes\b|vessels\b|protesters\b|officials\b|dead\b|died\b|killed\b|injured\b|arrested\b|cables?\b|operators?\b|links?\b|fibers?\b|lines?\b|towers?\b|servers?\b|nodes?\b|routers?\b|carriers?\b|providers?\b|isps?\b|stations?\b|plants?\b|ports?\b|airports?\b|hospitals?\b|schools?\b|bridges?\b|roads?\b|buildings?\b|bases?\b|drones?\b|missiles?\b|rockets?\b|tanks?\b|boats?\b|satellites?\b|hours\b|days\b|weeks\b|months\b|years\b|minutes\b|seconds\b|points\b|shares\b|tons\b|miles\b|km\b|gb\b|tb\b|mb\b)/i.test(
            after,
          )
        ) {
          continue;
        }
        if (
          num >= 1900 &&
          num <= 2100 &&
          /^\s*(?:ends?|begins?|starts?|approaches?|nears?|closes?|draws?|comes?|wraps?|opens?|looms?|rolls?|hits?|marks?|saw|sees?|brought|brings?|data\b|elections?\b|budget\b|season\b|report\b)/i.test(
            after,
          )
        ) {
          continue;
        }
        const isLowercaseProseFollowing =
          /^\s+[a-z]{2,}\b/.test(after) &&
          !/^\s+(?:outages?|routing|routes?|bgp|rpki|prefix(?:es)?|peering|peers?|transit|network|isp|hijack(?:ed|ing|s)?|leak(?:ed|ing|s)?|down|offline|online|degraded|disrupted|unreachable|telemetry|report|data|overview|status|info|lookup|health|alerts?|originat(?:es?|ed|ing)|announc(?:es?|ed|ing)|unannounced|advertis(?:es?|ed|ing)|withdr(?:ew|awn|aw(?:s|ing)?)|drop(?:s|ped|ping)?|lost|blocked|filtered|went|goes|became|remains?|is|was)\b/i.test(
            after,
          );
        let clauseStart = matchStart;
        while (clauseStart > 0 && !/[\n.!?;|\u2013\u2014]/.test(before[clauseStart - 1]!)) {
          clauseStart--;
        }
        const localClauseBefore = before.slice(clauseStart).toLowerCase();
        const hasBoundedMatch = (haystack: string, needle: string): boolean => {
          if (!needle) return false;
          const esc = needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          return new RegExp(`(?<![a-z0-9])${esc}(?![a-z0-9])`).test(haystack);
        };
        const beforeTrimmed = before.trimEnd().toLowerCase();
        const hasClauseNetOpsCue =
          /\b(?:ripestat|ioda|cloudflare\s+radar|rdap|crt\.sh|bgp|rpki|asn|autonomous\s+system|peering|transit|routing|prefixes?|network|isp)\b/i.test(
            localClauseBefore,
          ) ||
          knownProviders.some((kp) => hasBoundedMatch(localClauseBefore, kp.toLowerCase())) ||
          RESERVED_PROVIDER_PHRASES.some((rp) => hasBoundedMatch(localClauseBefore, rp));
        const hasAsnContextBefore =
          /^\s*$/.test(before) ||
          /[:([,/\-\u2013\u2014]\s*$/.test(before) ||
          /\b(?:bgp|rpki|asn|autonomous\s+system|peering|transit|routing|prefixes?|network|isp|lookup|origin|overview|outages?|health|reports?|data|telemetry|status|upstream|downstream|provider|owner|holder|announced|unannounced)\s*$/i.test(
            before,
          ) ||
          knownProviders.some((kp) => kp && beforeTrimmed.endsWith(kp.toLowerCase())) ||
          RESERVED_PROVIDER_PHRASES.some((rp) => beforeTrimmed.endsWith(rp)) ||
          (hasClauseNetOpsCue &&
            /\b(?:for|on|of|from|by|via|at|to|in|with|about|regarding)\s*$/i.test(before));
        if (/^as\s+/.test(fullTok) && isLowercaseProseFollowing && !hasAsnContextBefore) {
          continue;
        }
      }
      ids.add(`as${digits}`);
    }

    for (const match of withoutIpv6.matchAll(/(?<![\da-z.])(\d{1,3}(?:\.\d{1,3}){3})(?![\da-z]|\.\d)/gi)) {
      const ip = match[1]!;
      const octets = ip.split('.').map(Number);
      if (octets.length === 4 && octets.every((o) => Number.isInteger(o) && o >= 0 && o <= 255)) {
        ids.add(ip);
      }
    }

    for (const match of lower.matchAll(/(?<![a-z0-9])(0x[0-9a-f]{3,})(?![a-z0-9])/gi)) {
      if (match[1]) ids.add(match[1]);
    }

    for (const match of lower.matchAll(
      /(?<![a-z0-9_.-])([a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+)(?![a-z0-9_-]|\.[a-z0-9])/gi,
    )) {
      const domain = match[1]!;
      const lastLabel = domain.slice(domain.lastIndexOf('.') + 1);
      if (/^(?:xn--[a-z0-9-]{2,}|[a-z]{2,24})$/.test(lastLabel)) {
        ids.add(domain);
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

  /** Convergently strip citation indexes, prompt headers, trailing punctuation, and outer wrappers. */
  private cleanSourceLabel(raw: string): string {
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
      s = s
        .replace(/([^\s:,\-–—/#])\s*\[\s*\d{1,2}(?:\s*[,;\-–]\s*\d{1,2})*\s*\]$/, '$1')
        .trim();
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
      // 6. Strip prompt evidence metadata while preserving a closing ")" when outer parens were not yet unwrapped.
      s = s.replace(/\s*\|\s*credibility\s*:[^)]*(\)?).*$/i, '$1').trim();
      // 7. Unwrap leading inline bold/code span around provider prefix when followed by a delimiter.
      s = s
        .replace(/^\*\*([^*]+)\*\*(?=\s*[:\s\-–—(,/[#])/, '$1')
        .replace(/^`([^`]+)`(?=\s*[:\s\-–—(,/[#])/, '$1')
        .trim();
      if (s === prev) break;
    }
    return s.toLowerCase().replace(/\s+/g, ' ').trim();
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

  private isSpecificIdentifier(
    candidate: string,
    sentIds: ReadonlySet<string>,
    hasTwoCharSentId: boolean,
  ): boolean {
    return (
      sentIds.has(candidate) ||
      this.isTechnicalIdentifier(candidate) ||
      (hasTwoCharSentId && /^[a-z]{2}$/i.test(candidate))
    );
  }

  private parseSentSource(raw: string): {
    full: string;
    provider: string;
    identifier: string | null;
  } {
    const full = this.cleanSourceLabel(raw);
    if (!full) return { full: '', provider: '', identifier: null };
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
        const identifier = this.canonicalizeIpv6Literal(unwrapped) ?? this.normalizeAsnLike(unwrapped);
        return { full, provider, identifier };
      }
    }
    return { full, provider: full, identifier: null };
  }

  private parseIdentifierPart(
    rawPart: string,
    providerSentIds: ReadonlySet<string>,
    isCountryProvider: boolean,
    knownProviders: ReadonlyArray<string>,
    includeRepos: boolean,
    allowGenericSuffix: boolean,
  ): { identifier: string | null; allTechIds: string[] } {
    const cand = this.unwrapIdentifierBrackets(rawPart);
    const normCand = this.canonicalizeIpv6Literal(cand) ?? this.normalizeAsnLike(cand);
    const allTechIds = this.extractTechnicalIdentifiers(rawPart, knownProviders, includeRepos);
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
    const cleaned = this.cleanSourceLabel(raw);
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
      this.extractTechnicalIdentifiers(cleaned, knownProviders, includeRepos).filter(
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
    const exactUnstructured = parsedSnippets.find((ps) => ps.identifier === null && ps.full === cleaned);
    if (exactUnstructured) {
      return { full: cleaned, provider: exactUnstructured.provider, identifier: null, allTechIds: [] };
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
            ? this.extractTechnicalIdentifiers(exactStructured.identifier, knownProviders, includeRepos)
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
          const parsedId = this.parseIdentifierPart(
            rawRight,
            providerSentIds,
            isCountryProvider,
            knownProviders,
            includeRepos,
            false,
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
        const { providerSentIds, isCountryProvider } = this.getProviderIdContext(kp, parsedSnippets);
        const parsedId = this.parseIdentifierPart(
          sepMatch[1].trim(),
          providerSentIds,
          isCountryProvider,
          knownProviders,
          includeRepos,
          true,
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
    if (parenMatch && parenMatch[1]?.trim() && parenMatch[2]?.trim()) {
      const left = this.unwrapOuterFormatting(parenMatch[1].trim());
      const right = this.unwrapOuterFormatting(parenMatch[2].trim());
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
        const { providerSentIds, isCountryProvider } = this.getProviderIdContext(kp, parsedSnippets);
        const parsedId = this.parseIdentifierPart(
          revMatch[1].trim(),
          providerSentIds,
          isCountryProvider,
          knownProviders,
          includeRepos,
          true,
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
    const maxOtherOverlap =
      otherPool.length > 0 ? Math.max(...otherPool.map((m) => m.overlap)) : 0;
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
  ): RetrievedSnippet | null {
    if (this.tokenizeForGrounding(item.excerpt).tokens.length === 0) {
      this.logger.debug(`Dropping empty ${side} citation from "${item.source}"`);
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
            this.logger.debug(`Dropping ${side} citation with trailing text in markdown url "${item.url}"`);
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
                this.logger.debug(`Dropping ${side} citation with invalid url in markdown url label "${item.url}"`);
                return null;
              }
              citationUrlSet.add(normLabelUrl);
            }
          }
          const strippedLabel = stripUrlSpans(mdLabel);
          itemUrlLabelText = strippedLabel;
          if (MALFORMED_HTTP_SCHEME_RE.test(strippedLabel) || NON_HTTP_SCHEME_RE.test(strippedLabel)) {
            this.logger.debug(`Dropping ${side} citation with malformed/non-HTTP url in markdown url label "${item.url}"`);
            return null;
          }
          PROTOCOL_RELATIVE_URL_RE.lastIndex = 0;
          for (const pr of strippedLabel.matchAll(PROTOCOL_RELATIVE_URL_RE)) {
            const normPr = this.normalizeUrlPreferringRetrieved(`https://${pr[1]!}`, normalizedSnippetUrlSet);
            if (!normPr) return null;
            citationUrlSet.add(normPr);
          }
          SCHEMELESS_URL_TOKEN_RE.lastIndex = 0;
          for (const sm of strippedLabel.matchAll(SCHEMELESS_URL_TOKEN_RE)) {
            if (/^\d{1,3}(?:\.\d{1,3}){3}\//.test(sm[1]!)) continue;
            const normSm = this.normalizeUrlPreferringRetrieved(`https://${sm[1]!}`, normalizedSnippetUrlSet);
            if (!normSm) return null;
            citationUrlSet.add(normSm);
          }
          const normDestForHost = this.normalizeUrlPreferringRetrieved(itemMd.dest, normalizedSnippetUrlSet);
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
              const labelHost = dm[1]!.toLowerCase().replace(/^www\./, '');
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
              this.logger.debug(`Dropping ${side} citation with malformed/extra url in "${item.url}"`);
              return null;
            }
            PROTOCOL_RELATIVE_URL_RE.lastIndex = 0;
            for (const pr of remainingItemUrl.matchAll(PROTOCOL_RELATIVE_URL_RE)) {
              const normPr = this.normalizeUrlPreferringRetrieved(`https://${pr[1]!}`, normalizedSnippetUrlSet);
              if (!normPr) return null;
              citationUrlSet.add(normPr);
            }
            SCHEMELESS_URL_TOKEN_RE.lastIndex = 0;
            for (const sm of remainingItemUrl.matchAll(SCHEMELESS_URL_TOKEN_RE)) {
              if (/^\d{1,3}(?:\.\d{1,3}){3}\//.test(sm[1]!)) continue;
              const normSm = this.normalizeUrlPreferringRetrieved(`https://${sm[1]!}`, normalizedSnippetUrlSet);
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
                const labelHost = dm[1]!.toLowerCase().replace(/^www\./, '');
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
          remainingSource = chunks.join('').replace(/\(\s*\)/g, ' ').replace(/\[\s*\]/g, ' ').trim();
          if (!this.cleanSourceLabel(remainingSource) && embeddedUrls.length === 1) {
            directLabelUrl = embeddedUrls[0]!;
          }
        }
        if (MALFORMED_HTTP_SCHEME_RE.test(remainingSource) || /https?:\/\//i.test(remainingSource)) {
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
          remainingSource = chunks.join('').replace(/\(\s*\)/g, ' ').replace(/\[\s*\]/g, ' ').trim();
          if (
            prMatches.length === 1 &&
            !this.cleanSourceLabel(remainingSource) &&
            citationUrlSet.size === 1
          ) {
            directLabelUrl = prMatches[0]!.norm;
          }
        }

        const schemelessMatches: Array<{ start: number; end: number; raw: string; norm: string }> = [];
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
            remainingSource = chunks.join('').replace(/\(\s*\)/g, ' ').replace(/\[\s*\]/g, ' ').trim();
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
    for (let i = 0; i < sentSnippets.length; i++) {
      const snippet = sentSnippets[i]!;
      const matched = this.matchExcerptToSnippet(item.excerpt, snippet.text);
      if (matched) {
        matches.push({ index: i, snippet, verbatim: matched.verbatim, overlap: matched.overlap });
      }
    }

    if (matches.length === 0) {
      this.logger.debug(
        `Dropping ungrounded ${side} citation from "${item.source}": excerpt not found in retrieved evidence ("${item.excerpt.slice(0, 100)}")`,
      );
      return null;
    }

    const snippetOwnedIds: Set<string>[] = sentSnippets.map((snippet, i) => {
      const owned = new Set<string>();
      const ps = parsedSnippets[i]!;
      if (ps.identifier !== null) owned.add(ps.identifier);
      if (ps.full) owned.add(ps.full);
      const includeRepos = isSnippetRepoProvider(ps.provider);
      for (const id of this.extractTechnicalIdentifiers(ps.full, knownProviders, includeRepos)) {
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
            hasAnyRepoProvider && /(?:github|gitlab|bitbucket|codeberg)/i.test(parsedUrl.hostname);
          for (const id of this.extractTechnicalIdentifiers(decodedPath, knownProviders, urlIncludeRepos)) {
            owned.add(id);
          }
        } catch {
          // ignore invalid URL
        }
      }
      return owned;
    });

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
        const labelTechIds = this.extractTechnicalIdentifiers(
          cleanedLabelText,
          knownProviders,
          includeRepos,
        );
        if (labelTechIds.length > 0) {
          const snippetTextTechIds = new Set(
            this.extractTechnicalIdentifiers(
              sentSnippets[idx]!.text,
              knownProviders,
              includeRepos,
            ),
          );
          const sentIdKind = this.inferEntityKindFromIdentifier(ps.identifier);
          const allLabelIdsAllowed = labelTechIds.every((id) => {
            if (owned.has(id) || owned.has(`www.${id}`)) return true;
            if (snippetHost && (snippetHost === id || snippetHost.endsWith(`.${id}`))) {
              return true;
            }
            const idKind = this.inferEntityKindFromIdentifier(id);
            if (
              idKind !== 'domain' &&
              idKind !== sentIdKind &&
              snippetTextTechIds.has(id)
            ) {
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
        return this.evaluateAttributedPool(matches, exactUrlIndices, side, item.source, 'retrieved URL');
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
              hasAnyRepoProvider && /(?:github|gitlab|bitbucket|codeberg)/i.test(parsedUrl.hostname);
            const techIds = this.extractTechnicalIdentifiers(spaced, knownProviders, urlIncludeRepos);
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
            if (!isStructuredPos && seg === segLower && LOWERCASE_ENGLISH_SHORT_WORDS.has(segLower)) continue;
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
            const segCandidates = resolveCountryIso2Candidates(spacedSeg, { includeDemonyms: true });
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
      return null;
    }

    if (exactMatchIndices.size > 0) {
      return this.evaluateAttributedPool(matches, exactMatchIndices, side, item.source, 'retrieved source');
    }
    if (sourceMatchIndices.size > 0) {
      return this.evaluateAttributedPool(matches, sourceMatchIndices, side, item.source, 'retrieved source');
    }

    // Fallback for paraphrased/unmatched source labels: enforce technical IDs, URL compatibility,
    // and country consistency uniformly across candidate snippets.
    if (cited.allTechIds.length > 0 || citationUrl !== null) {
      const ownedIndices = new Set<number>();
      for (let i = 0; i < sentSnippets.length; i++) {
        if (snippetOwnsAllCitedTechIds(i)) ownedIndices.add(i);
      }
      return this.evaluateAttributedPool(
        matches,
        ownedIndices,
        side,
        item.source,
        'identifier/URL snippet',
      );
    }

    const compatibleMatchIndices = new Set<number>();
    for (const m of matches) {
      if (snippetOwnsAllCitedTechIds(m.index)) compatibleMatchIndices.add(m.index);
    }
    return this.evaluateAttributedPool(
      matches,
      compatibleMatchIndices,
      side,
      item.source,
      'retrieved source',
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
      .filter((item) => item.excerpt.length > 0);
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
      weightedConfidence +=
        evidenceWeight * (es.stance === 'supports' ? 1.0 : -0.5);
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
