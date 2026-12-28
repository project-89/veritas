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
  'news',
  'page',
  'pages',
  'project',
  'records',
  'registry',
  'report',
  'reports',
  'ripe ncc',
  'routing',
  'search',
  'service',
  'telemetry',
  'the free encyclopedia',
  'tv',
  'web',
]);

const URL_AUTHORITY_STOP_RE = /[\s/?#,;"'`<>(){}\[\]|*~\u2013\u2014\u2026\u2018\u2019\u201C\u201D!]/;

let cachedCountryNameToIso2: Map<string, string> | null = null;

function normalizeCountryLookup(raw: string): string {
  return raw
    .trim()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ');
}

function getCountryNameToIso2Map(): Map<string, string> {
  if (cachedCountryNameToIso2) return cachedCountryNameToIso2;
  const map = new Map<string, string>();
  const displayNames =
    typeof Intl !== 'undefined' && typeof Intl.DisplayNames === 'function'
      ? new Intl.DisplayNames(['en'], { type: 'region' })
      : null;
  if (displayNames) {
    for (let a = 65; a <= 90; a++) {
      for (let b = 65; b <= 90; b++) {
        const code = String.fromCharCode(a, b);
        const name = displayNames.of(code);
        if (!name || name.toUpperCase() === code) continue;
        map.set(normalizeCountryLookup(name), code.toLowerCase());
      }
    }
  }
  const aliases: ReadonlyArray<[string, string]> = [
    ['uk', 'gb'],
    ['usa', 'us'],
    ['u.s.', 'us'],
    ['u.s.a.', 'us'],
    ['uae', 'ae'],
    ['iran', 'ir'],
    ['russia', 'ru'],
    ['south korea', 'kr'],
    ['north korea', 'kp'],
    ['taiwan', 'tw'],
    ['syria', 'sy'],
    ['vietnam', 'vn'],
    ['turkey', 'tr'],
    ['turkiye', 'tr'],
  ];
  for (const [alias, iso] of aliases) {
    map.set(alias, iso);
  }
  cachedCountryNameToIso2 = map;
  return map;
}

function resolveCountryIso2(raw: string): string | null {
  const key = normalizeCountryLookup(raw);
  if (!key) return null;
  return getCountryNameToIso2Map().get(key) ?? null;
}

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

    const groundedSupporting = result.evidence.supporting.filter((item) =>
      this.checkAndLogGrounding(item, 'supporting', sentSnippets),
    );
    const groundedContradicting = result.evidence.contradicting.filter((item) =>
      this.checkAndLogGrounding(item, 'contradicting', sentSnippets),
    );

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
    return s;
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

  private stripUrlsFromText(text: string): string {
    const schemeRe = /https?:\/\//gi;
    const chunks: string[] = [];
    let cursor = 0;
    while (cursor < text.length) {
      schemeRe.lastIndex = cursor;
      const match = schemeRe.exec(text);
      if (!match) {
        chunks.push(text.slice(cursor));
        break;
      }
      const matchStart = match.index;
      const schemeLen = match[0].length;
      chunks.push(text.slice(cursor, matchStart));

      let i = matchStart + schemeLen;
      if (text[i] === '[') {
        const limit = Math.min(text.length, i + 50);
        let j = i + 1;
        while (j < limit && /[0-9a-fA-F:.]/.test(text[j]!)) j++;
        if (j < limit && text[j] === ']') {
          i = j + 1;
          if (text[i] === ':') {
            let k = i + 1;
            while (k < text.length && text[k]! >= '0' && text[k]! <= '9') k++;
            i = k;
          }
        }
      } else {
        while (i < text.length && !URL_AUTHORITY_STOP_RE.test(text[i]!)) i++;
      }

      if (text[i] === '/' || text[i] === '?' || text[i] === '#') {
        let openParens = 0;
        let openBrackets = 0;
        let openBraces = 0;
        while (i < text.length) {
          const ch = text[i]!;
          if (
            /\s/.test(ch) ||
            ch === '"' ||
            ch === "'" ||
            ch === '`' ||
            ch === '<' ||
            ch === '>' ||
            ch === '\u2018' ||
            ch === '\u2019' ||
            ch === '\u201C' ||
            ch === '\u201D' ||
            ch === '\u2013' ||
            ch === '\u2014' ||
            ch === '\u2026' ||
            ch === '|'
          ) {
            break;
          }
          if ((ch === ',' || ch === ';') && /^https?:\/\//i.test(text.slice(i + 1, i + 9))) {
            break;
          }
          if (ch === '(') openParens++;
          else if (ch === ')') {
            if (openParens === 0) break;
            openParens--;
          } else if (ch === '[') openBrackets++;
          else if (ch === ']') {
            if (openBrackets === 0) break;
            openBrackets--;
          } else if (ch === '{') openBraces++;
          else if (ch === '}') {
            if (openBraces === 0) break;
            openBraces--;
          }
          i++;
        }
      }

      const rawEnd = i;
      if (rawEnd === matchStart + schemeLen) {
        chunks.push(text.slice(matchStart, rawEnd));
      } else {
        chunks.push(' ');
      }
      cursor = rawEnd;
    }
    return chunks.join('');
  }

  private normalizeCitationUrl(raw: string): string | null {
    try {
      const parsed = new URL(raw.trim());
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
      parsed.hostname = parsed.hostname.toLowerCase();
      if (parsed.hash === '#') parsed.hash = '';
      if (parsed.pathname.length > 1 && parsed.pathname.endsWith('/')) {
        parsed.pathname = parsed.pathname.slice(0, -1);
      }
      return parsed.toString();
    } catch {
      return null;
    }
  }

  private normalizeAsnLike(val: string): string {
    const match = /^(?:asn[\s:#-]+|as[\s-]+)(\d{1,10})$/i.exec(val.trim());
    return match && match[1] ? `as${match[1]}` : val;
  }

  private extractTechnicalIdentifiers(
    text: string,
    knownProviders: ReadonlyArray<string> = [],
  ): string[] {
    const ids = new Set<string>();
    const lower = text.toLowerCase();

    for (const match of lower.matchAll(/(?<![a-z0-9])(?:asn[\s:#-]*|as(?:\s+|-)?)(?=\d)(\d{1,10})(?![a-z0-9])/gi)) {
      if (match[1]) ids.add(`as${match[1]}`);
    }

    for (const match of lower.matchAll(/(?<![\da-z.:])(\d{1,3}(?:\.\d{1,3}){3})(?![\da-z]|\.\d)/gi)) {
      const ip = match[1]!;
      const octets = ip.split('.').map(Number);
      if (octets.length === 4 && octets.every((o) => Number.isInteger(o) && o >= 0 && o <= 255)) {
        ids.add(ip);
      }
    }

    for (const rawTok of lower.split(/[\s,;|(){}"'\u201c\u201d\u2018\u2019<>#]+/)) {
      if (!rawTok || !rawTok.includes(':')) continue;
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
      if (tok.startsWith('[')) {
        const closeIdx = tok.indexOf(']');
        if (closeIdx !== -1) {
          tok = tok.slice(1, closeIdx);
        }
      }
      tok = tok.replace(/\/\d+$/, '');
      const canonical = this.canonicalizeIpv6Literal(tok);
      if (canonical) ids.add(canonical);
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

    const withoutUrls = this.stripUrlsFromText(lower);
    const knownProviderSet = new Set(knownProviders.map((kp) => kp.toLowerCase()));
    for (const match of withoutUrls.matchAll(
      /(?<![a-z0-9_.-])([a-z0-9_.-]+\/[a-z0-9_.-]+)(?![a-z0-9_.-])/gi,
    )) {
      const repo = match[1]!;
      if (/^\d+\/\d+$/.test(repo)) continue;
      const slashIdx = repo.indexOf('/');
      const left = repo.slice(0, slashIdx);
      const right = repo.slice(slashIdx + 1);
      if (knownProviderSet.has(left) || knownProviderSet.has(right)) continue;
      ids.add(repo);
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
        .replace(/^\*\*([^*]+)\*\*(?=\s*[:\s\-–—(,\/\[#])/, '$1')
        .replace(/^`([^`]+)`(?=\s*[:\s\-–—(,\/\[#])/, '$1')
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
    providerHasTwoChar: boolean,
    knownProviders: ReadonlyArray<string>,
    allowGenericSuffix: boolean,
  ): { identifier: string | null; allTechIds: string[] } {
    const cand = this.unwrapIdentifierBrackets(rawPart);
    const normCand = this.canonicalizeIpv6Literal(cand) ?? this.normalizeAsnLike(cand);
    const allTechIds = this.extractTechnicalIdentifiers(rawPart, knownProviders);
    if (allTechIds.length > 0) {
      const chosenId = allTechIds.find((id) => !providerSentIds.has(id)) ?? allTechIds[0]!;
      return { identifier: chosenId, allTechIds };
    }
    if (providerHasTwoChar) {
      const parenNoteMatch = /^(.+?)\s*\(([^()]+)\)$/.exec(cand);
      if (parenNoteMatch && parenNoteMatch[1]?.trim() && parenNoteMatch[2]?.trim()) {
        const base = this.unwrapIdentifierBrackets(parenNoteMatch[1].trim());
        const note = this.unwrapIdentifierBrackets(parenNoteMatch[2].trim());
        const baseIso = /^[a-z]{2}$/.test(base) ? base : resolveCountryIso2(base);
        const noteIso = resolveCountryIso2(note);
        if (baseIso && noteIso && baseIso !== noteIso) {
          return { identifier: `${baseIso} (${noteIso})`, allTechIds: [] };
        }
        if (baseIso && (!noteIso || noteIso === baseIso)) {
          return { identifier: baseIso, allTechIds: [] };
        }
      }
      const iso = resolveCountryIso2(cand);
      if (iso) return { identifier: iso, allTechIds: [] };
    }
    if (allowGenericSuffix && GENERIC_PROVIDER_SUFFIXES.has(cand)) {
      return { identifier: null, allTechIds: [] };
    }
    const targetPhrase = /^(?:article|page|entry|filing|report)\s+(?:on|about|for|of)\s+(.+)$/i.exec(
      cand,
    );
    if (targetPhrase && targetPhrase[1]?.trim()) {
      return { identifier: this.unwrapIdentifierBrackets(targetPhrase[1].trim()), allTechIds: [] };
    }
    return { identifier: normCand, allTechIds: [] };
  }

  private getProviderIdContext(
    provider: string,
    parsedSnippets: ReadonlyArray<{ full: string; provider: string; identifier: string | null }>,
  ): { providerSentIds: Set<string>; providerHasTwoChar: boolean } {
    const providerSentIds = new Set(
      parsedSnippets
        .filter((ps) => ps.identifier !== null && this.providerMatches(provider, ps.provider))
        .map((ps) => ps.identifier!),
    );
    const providerHasTwoChar = [...providerSentIds].some((id) => /^[a-z]{2}$/i.test(id));
    return { providerSentIds, providerHasTwoChar };
  }

  private parseCitedSource(
    raw: string,
    parsedSnippets: ReadonlyArray<{ full: string; provider: string; identifier: string | null }>,
    knownProviders: ReadonlyArray<string>,
  ): { full: string; provider: string; identifier: string | null; allTechIds: string[] } {
    const cleaned = this.cleanSourceLabel(raw);
    if (!cleaned) return { full: '', provider: '', identifier: null, allTechIds: [] };

    // Rule 1: Exact match to a sent snippet's full label (preferring unstructured) or a known provider name.
    const exactUnstructured = parsedSnippets.find((ps) => ps.identifier === null && ps.full === cleaned);
    if (exactUnstructured) {
      return { full: cleaned, provider: exactUnstructured.provider, identifier: null, allTechIds: [] };
    }
    const exactStructured = parsedSnippets.find((ps) => ps.full === cleaned);
    if (exactStructured) {
      return {
        full: cleaned,
        provider: exactStructured.provider,
        identifier: exactStructured.identifier,
        allTechIds: exactStructured.identifier
          ? this.extractTechnicalIdentifiers(exactStructured.identifier, knownProviders)
          : [],
      };
    }
    if (knownProviders.includes(cleaned)) {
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
          /(?:^|[\s(,/\[\-#\u2013\u2014])[0-9a-f]{1,4}$/i.test(rawLeft));
      if (!looksLikeIpv6Split) {
        const provider = this.unwrapOuterFormatting(rawLeft);
        if (provider && rawRight) {
          const { providerSentIds, providerHasTwoChar } = this.getProviderIdContext(
            provider,
            parsedSnippets,
          );
          const parsedId = this.parseIdentifierPart(
            rawRight,
            providerSentIds,
            providerHasTwoChar,
            knownProviders,
            false,
          );
          return {
            full: cleaned,
            provider,
            identifier: parsedId.identifier,
            allTechIds: parsedId.allTechIds,
          };
        }
      }
    }

    // Rule 3: Longest known provider prefix (non-colon separators) with per-provider identifier scoping.
    for (const kp of knownProviders) {
      if (!cleaned.startsWith(kp) || cleaned.length <= kp.length) continue;
      const rest = cleaned.slice(kp.length);
      const sepMatch =
        /^\s*,\s*(.+)$/.exec(rest) ??
        /^\s*[-–—/]\s*(.+)$/.exec(rest) ??
        /^\s*#\s*(.+)$/.exec(rest) ??
        /^\s*\(([^()]+)\)$/.exec(rest) ??
        /^\s*\[([^\[\]]+)\]$/.exec(rest) ??
        /^\s+(.+)$/.exec(rest);
      if (sepMatch && sepMatch[1]?.trim()) {
        const { providerSentIds, providerHasTwoChar } = this.getProviderIdContext(kp, parsedSnippets);
        const parsedId = this.parseIdentifierPart(
          sepMatch[1].trim(),
          providerSentIds,
          providerHasTwoChar,
          knownProviders,
          true,
        );
        return {
          full: cleaned,
          provider: kp,
          identifier: parsedId.identifier,
          allTechIds: parsedId.allTechIds,
        };
      }
    }

    // Rule 4: Parenthesized reversed ("AS133 (RIPEstat)", "Iraq (RIPEstat Country Routing)"),
    // shortened-provider ("Infra Pivot (foo.bar.com)"), and reversed-delimiter forms ("X via P", "X - P", "Reuters/GDELT").
    const parenMatch = /^(.+?)\s*\(([^()]+)\)$/.exec(cleaned);
    if (parenMatch && parenMatch[1]?.trim() && parenMatch[2]?.trim()) {
      const left = this.unwrapOuterFormatting(parenMatch[1].trim());
      const right = this.unwrapOuterFormatting(parenMatch[2].trim());
      if (knownProviders.some((kp) => this.providerMatches(right, kp))) {
        const { providerSentIds, providerHasTwoChar } = this.getProviderIdContext(
          right,
          parsedSnippets,
        );
        const parsedId = this.parseIdentifierPart(
          left,
          providerSentIds,
          providerHasTwoChar,
          knownProviders,
          true,
        );
        return {
          full: cleaned,
          provider: right,
          identifier: parsedId.identifier,
          allTechIds: parsedId.allTechIds,
        };
      }
      if (knownProviders.some((kp) => this.providerMatches(left, kp))) {
        const { providerSentIds, providerHasTwoChar } = this.getProviderIdContext(
          left,
          parsedSnippets,
        );
        const parsedId = this.parseIdentifierPart(
          right,
          providerSentIds,
          providerHasTwoChar,
          knownProviders,
          true,
        );
        return {
          full: cleaned,
          provider: left,
          identifier: parsedId.identifier,
          allTechIds: parsedId.allTechIds,
        };
      }
    }

    for (const kp of knownProviders) {
      if (!cleaned.endsWith(kp) || cleaned.length <= kp.length) continue;
      const before = cleaned.slice(0, cleaned.length - kp.length);
      const revMatch = /^(.+?)(?:\s+via\s+|\s*[-–—|,\/]\s*)$/.exec(before);
      if (revMatch && revMatch[1]?.trim()) {
        const { providerSentIds, providerHasTwoChar } = this.getProviderIdContext(kp, parsedSnippets);
        const parsedId = this.parseIdentifierPart(
          revMatch[1].trim(),
          providerSentIds,
          providerHasTwoChar,
          knownProviders,
          true,
        );
        return {
          full: cleaned,
          provider: kp,
          identifier: parsedId.identifier,
          allTechIds: parsedId.allTechIds,
        };
      }
    }

    // Rule 5: Unrecognized generic/paraphrased label (still extract technical IDs for ownership binding).
    return {
      full: cleaned,
      provider: cleaned,
      identifier: null,
      allTechIds: this.extractTechnicalIdentifiers(cleaned, knownProviders),
    };
  }

  private providerMatches(a: string, b: string): boolean {
    if (!a || !b) return false;
    if (a === b) return true;
    if (a.length < 3 || b.length < 3) return false;
    const isDelimiterPrefix = (prefix: string, full: string): boolean => {
      if (!full.startsWith(prefix)) return false;
      const next = full[prefix.length];
      return next === ' ' || next === '(';
    };
    return isDelimiterPrefix(a, b) || isDelimiterPrefix(b, a);
  }

  private checkAndLogGrounding(
    item: EvidenceItem,
    side: 'supporting' | 'contradicting',
    sentSnippets: RetrievedSnippet[],
  ): boolean {
    const normalizedExcerpt = this.normalizeForGrounding(item.excerpt);
    if (normalizedExcerpt.length === 0) {
      this.logger.debug(`Dropping empty ${side} citation from "${item.source}"`);
      return false;
    }

    // Pre-step A: Unwrap markdown link citations ("[label](url)") while retaining URL target for verification.
    let effectiveSource = item.source;
    let linkUrl: string | null = null;
    const mdLinkMatch = /^\[([^\[\]]+)\]\((https?:\/\/[^\s)]+)\)$/i.exec(item.source.trim());
    if (mdLinkMatch && mdLinkMatch[1]?.trim() && mdLinkMatch[2]?.trim()) {
      effectiveSource = mdLinkMatch[1].trim();
      linkUrl = this.normalizeCitationUrl(mdLinkMatch[2].trim());
    }

    const excerptTokens = new Set(this.tokenize(item.excerpt));
    const parsedSnippets = sentSnippets.map((s) => this.parseSentSource(s.source));
    const knownProviders = [
      ...new Set(
        parsedSnippets
          .filter((ps) => ps.identifier !== null && ps.provider.length >= 3)
          .map((ps) => ps.provider),
      ),
    ].sort((a, b) => b.length - a.length);

    // Pre-step B: Direct URL citations match against retrieved snippet URLs directly.
    const trimmedEffective = this.unwrapIdentifierBrackets(effectiveSource).replace(/[.,;]+$/, '');
    if (/^https?:\/\/\S+$/i.test(trimmedEffective)) {
      const citedUrl = this.normalizeCitationUrl(trimmedEffective);
      if (citedUrl) {
        const citedHost = new URL(citedUrl).hostname.toLowerCase();
        const exactUrlIndices = new Set<number>();
        let sameHostExists = false;
        for (let i = 0; i < sentSnippets.length; i++) {
          const rawUrl = sentSnippets[i]?.url;
          if (!rawUrl) continue;
          const normUrl = this.normalizeCitationUrl(rawUrl);
          if (!normUrl) continue;
          if (normUrl === citedUrl) {
            exactUrlIndices.add(i);
          } else if (new URL(normUrl).hostname.toLowerCase() === citedHost) {
            sameHostExists = true;
          }
        }
        if (exactUrlIndices.size > 0) {
          const urlMatches: Array<{ snippet: RetrievedSnippet; verbatim: boolean; overlap: number }> = [];
          for (const idx of exactUrlIndices) {
            const snippet = sentSnippets[idx]!;
            const verbatim = this.normalizeForGrounding(snippet.text).includes(normalizedExcerpt);
            let overlap = verbatim ? 1 : 0;
            if (!verbatim && excerptTokens.size > 0) {
              const snippetTokens = new Set(this.tokenize(snippet.text));
              let shared = 0;
              for (const token of excerptTokens) {
                if (snippetTokens.has(token)) shared++;
              }
              overlap = shared / excerptTokens.size;
            }
            if (verbatim || (excerptTokens.size > 0 && overlap >= GROUNDING_OVERLAP_THRESHOLD)) {
              urlMatches.push({ snippet, verbatim, overlap });
            }
          }
          if (urlMatches.length === 0) return false;
          const verbatimMatches = urlMatches.filter((m) => m.verbatim);
          if (verbatimMatches.length > 0) {
            return verbatimMatches.some((m) => !this.isOppositeStance(side, m.snippet.stance));
          }
          const bestOverlap = Math.max(...urlMatches.map((m) => m.overlap));
          return !urlMatches
            .filter((m) => m.overlap >= bestOverlap - 1e-9)
            .some((m) => this.isOppositeStance(side, m.snippet.stance));
        }
        if (sameHostExists) {
          this.logger.debug(
            `Dropping misattributed ${side} URL citation "${item.source}": URL not present among retrieved snippets for ${citedHost}`,
          );
          return false;
        }
      }
    }

    const cited = this.parseCitedSource(effectiveSource, parsedSnippets, knownProviders);

    const snippetOwnedIds: Set<string>[] = sentSnippets.map((snippet, i) => {
      const owned = new Set<string>();
      const ps = parsedSnippets[i]!;
      if (ps.identifier !== null) owned.add(ps.identifier);
      if (ps.full) owned.add(ps.full);
      for (const id of this.extractTechnicalIdentifiers(ps.full, knownProviders)) {
        owned.add(id);
      }
      if (snippet.url) {
        try {
          const parsedUrl = new URL(snippet.url);
          owned.add(parsedUrl.hostname.toLowerCase());
          for (const id of this.extractTechnicalIdentifiers(
            `${parsedUrl.pathname} ${parsedUrl.search}`,
            knownProviders,
          )) {
            owned.add(id);
          }
        } catch {
          // ignore invalid URL
        }
      }
      return owned;
    });

    const extraLinkTechIds = linkUrl
      ? (() => {
          try {
            const u = new URL(linkUrl);
            return this.extractTechnicalIdentifiers(`${u.pathname} ${u.search}`, knownProviders);
          } catch {
            return [];
          }
        })()
      : [];

    const snippetOwnsAllCitedTechIds = (idx: number): boolean => {
      const owned = snippetOwnedIds[idx]!;
      if (cited.allTechIds.length > 0 && !cited.allTechIds.every((id) => owned.has(id))) {
        return false;
      }
      if (
        linkUrl &&
        extraLinkTechIds.length > 0 &&
        this.normalizeCitationUrl(sentSnippets[idx]?.url ?? '') !== linkUrl &&
        !extraLinkTechIds.every((id) => owned.has(id))
      ) {
        return false;
      }
      return true;
    };

    const hasExactProviderInSent = parsedSnippets.some((ps) => ps.provider === cited.provider);
    const isDelimiterPrefix = (prefix: string, full: string): boolean => {
      if (!full.startsWith(prefix)) return false;
      const next = full[prefix.length];
      return next === ' ' || next === '(';
    };
    const providerMatchesForAttribution = (citedProvider: string, sentProvider: string): boolean => {
      if (!citedProvider || !sentProvider) return false;
      if (citedProvider === sentProvider) return true;
      if (citedProvider.length < 3 || sentProvider.length < 3) return false;
      if (isDelimiterPrefix(citedProvider, sentProvider)) return true;
      if (!hasExactProviderInSent && isDelimiterPrefix(sentProvider, citedProvider)) return true;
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
          !providerMatchesForAttribution(cited.provider, ps.provider)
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
          if (/^[a-z]{2}$/i.test(ps.identifier)) {
            const noteIso = /^[a-z]{2}$/i.test(note) ? note.toLowerCase() : resolveCountryIso2(note);
            if (noteIso && noteIso !== ps.identifier.toLowerCase()) {
              return false;
            }
          }
          return this.extractTechnicalIdentifiers(note, knownProviders).every(
            (id) => id === ps.identifier,
          );
        }
        return false;
      }
      if (cited.provider.length < 3) return false;
      return (
        providerMatchesForAttribution(cited.provider, ps.provider) ||
        providerMatchesForAttribution(cited.full, ps.full) ||
        (ps.identifier !== null && ps.identifier === cited.full)
      );
    };

    const hasExactSourceInSent = parsedSnippets.some((ps, i) => exactSourceMatchesFn(ps, i));
    const hasAnySourceInSent =
      hasExactSourceInSent || parsedSnippets.some((ps, i) => genericSourceMatchesFn(ps, i));
    const isAbsentStructuredForKnownProvider =
      !hasAnySourceInSent &&
      cited.identifier !== null &&
      parsedSnippets.some((ps) => providerMatchesForAttribution(cited.provider, ps.provider));

    // Reject structured provider+identifier citations when the provider is present in retrieved
    // snippets but the cited identifier is absent, instead of falling through to unmatched fallback.
    if (isAbsentStructuredForKnownProvider) {
      this.logger.debug(
        `Dropping misattributed ${side} citation from "${item.source}": identifier "${cited.identifier}" not present in retrieved "${cited.provider}" snippets`,
      );
      return false;
    }

    const matches: Array<{
      index: number;
      snippet: RetrievedSnippet;
      verbatim: boolean;
      overlap: number;
      sourceMatches: boolean;
      exactSourceMatches: boolean;
    }> = [];

    for (let i = 0; i < sentSnippets.length; i++) {
      const snippet = sentSnippets[i]!;
      const ps = parsedSnippets[i]!;
      const verbatim = this.normalizeForGrounding(snippet.text).includes(normalizedExcerpt);
      let overlap = verbatim ? 1 : 0;
      if (!verbatim && excerptTokens.size > 0) {
        const snippetTokens = new Set(this.tokenize(snippet.text));
        let shared = 0;
        for (const token of excerptTokens) {
          if (snippetTokens.has(token)) shared++;
        }
        overlap = shared / excerptTokens.size;
      }
      if (verbatim || (excerptTokens.size > 0 && overlap >= GROUNDING_OVERLAP_THRESHOLD)) {
        const isExact = exactSourceMatchesFn(ps, i);
        matches.push({
          index: i,
          snippet,
          verbatim,
          overlap,
          sourceMatches: isExact || genericSourceMatchesFn(ps, i),
          exactSourceMatches: isExact,
        });
      }
    }

    if (matches.length === 0) {
      this.logger.debug(
        `Dropping ungrounded ${side} citation from "${item.source}": excerpt not found in retrieved evidence ("${item.excerpt.slice(0, 100)}")`,
      );
      return false;
    }

    // Enforce source-attribution consistency across all stances (including neutral) whenever
    // the cited source identifies one or more retrieved snippets, without over-blocking
    // compatible generic source labels (e.g. "Etherscan" or "Wikipedia").
    const attributedPool = hasExactSourceInSent
      ? matches.filter((m) => m.exactSourceMatches)
      : hasAnySourceInSent
        ? matches.filter((m) => m.sourceMatches)
        : null;

    if (attributedPool !== null) {
      if (attributedPool.length === 0) {
        this.logger.debug(
          `Dropping misattributed ${side} citation from "${item.source}": excerpt matched a different retrieved source`,
        );
        return false;
      }
      const otherPool = hasExactSourceInSent
        ? matches.filter((m) => !m.exactSourceMatches)
        : matches.filter((m) => !m.sourceMatches);

      const attrVerbatim = attributedPool.filter((m) => m.verbatim);
      const otherVerbatim = otherPool.filter((m) => m.verbatim);
      if (otherVerbatim.length > 0 && attrVerbatim.length === 0) {
        this.logger.debug(
          `Dropping misattributed ${side} citation from "${item.source}": verbatim excerpt belongs to a different retrieved source`,
        );
        return false;
      }
      if (attrVerbatim.length > 0) {
        if (!attrVerbatim.some((m) => !this.isOppositeStance(side, m.snippet.stance))) {
          this.logger.debug(
            `Dropping opposite-stance ${side} citation from "${item.source}": attributed snippet contradicts requested side`,
          );
          return false;
        }
        return true;
      }

      const bestAttrOverlap = Math.max(...attributedPool.map((m) => m.overlap));
      const maxOtherOverlap =
        otherPool.length > 0 ? Math.max(...otherPool.map((m) => m.overlap)) : 0;
      if (maxOtherOverlap > bestAttrOverlap + 1e-9) {
        this.logger.debug(
          `Dropping misattributed ${side} citation from "${item.source}": stronger match exists in a different retrieved source`,
        );
        return false;
      }
      const bestAttr = attributedPool.filter((m) => m.overlap >= bestAttrOverlap - 1e-9);
      if (bestAttr.some((m) => this.isOppositeStance(side, m.snippet.stance))) {
        this.logger.debug(
          `Dropping opposite-stance ${side} citation from "${item.source}": attributed snippet contradicts requested side`,
        );
        return false;
      }
      return true;
    }

    // Fallback for paraphrased/unmatched source labels: when technical identifiers are present,
    // bind excerpt & stance evaluation strictly to snippets owning all cited identifiers.
    if (cited.allTechIds.length > 0 || (linkUrl && extraLinkTechIds.length > 0)) {
      const techAttributedPool = matches.filter((m) => snippetOwnsAllCitedTechIds(m.index));
      if (techAttributedPool.length === 0) {
        this.logger.debug(
          `Dropping misattributed ${side} citation from "${item.source}": no matching snippet owns cited technical identifier(s)`,
        );
        return false;
      }
      const techOtherPool = matches.filter((m) => !snippetOwnsAllCitedTechIds(m.index));
      const techVerbatim = techAttributedPool.filter((m) => m.verbatim);
      const otherVerbatim = techOtherPool.filter((m) => m.verbatim);
      if (otherVerbatim.length > 0 && techVerbatim.length === 0) {
        this.logger.debug(
          `Dropping misattributed ${side} citation from "${item.source}": verbatim excerpt belongs to a different identifier's snippet`,
        );
        return false;
      }
      if (techVerbatim.length > 0) {
        if (!techVerbatim.some((m) => !this.isOppositeStance(side, m.snippet.stance))) {
          this.logger.debug(
            `Dropping opposite-stance ${side} citation from "${item.source}": owning snippet contradicts requested side`,
          );
          return false;
        }
        return true;
      }
      const bestTechOverlap = Math.max(...techAttributedPool.map((m) => m.overlap));
      const maxOtherOverlap =
        techOtherPool.length > 0 ? Math.max(...techOtherPool.map((m) => m.overlap)) : 0;
      if (maxOtherOverlap > bestTechOverlap + 1e-9) {
        this.logger.debug(
          `Dropping misattributed ${side} citation from "${item.source}": stronger match exists in a different identifier's snippet`,
        );
        return false;
      }
      const bestTech = techAttributedPool.filter((m) => m.overlap >= bestTechOverlap - 1e-9);
      if (bestTech.some((m) => this.isOppositeStance(side, m.snippet.stance))) {
        this.logger.debug(
          `Dropping opposite-stance ${side} citation from "${item.source}": owning snippet contradicts requested side`,
        );
        return false;
      }
      return true;
    }

    const verbatimMatches = matches.filter((m) => m.verbatim);
    if (verbatimMatches.length > 0) {
      if (!verbatimMatches.some((m) => !this.isOppositeStance(side, m.snippet.stance))) {
        this.logger.debug(
          `Dropping opposite-stance ${side} citation from "${item.source}": matched snippet contradicts requested side`,
        );
        return false;
      }
      return true;
    }

    const bestOverlap = Math.max(...matches.map((m) => m.overlap));
    const best = matches.filter((m) => m.overlap >= bestOverlap - 1e-9);
    if (best.some((m) => this.isOppositeStance(side, m.snippet.stance))) {
      this.logger.debug(
        `Dropping opposite-stance ${side} citation from "${item.source}": best matching snippet contradicts requested side`,
      );
      return false;
    }
    return true;
  }

  /** Lowercase, strip punctuation, collapse whitespace. */
  private normalizeForGrounding(text: string): string {
    return text
      .toLowerCase()
      .replace(/[^\w\s]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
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

    // Ticker symbols ($BTC, $ETH, etc.) — exclude URL path/query fragments using delimiter-aware URL stripping
    const claimWithoutUrls = this.stripUrlsFromText(claim);
    const tickerMatches = claimWithoutUrls.match(/(?<![A-Za-z0-9$])\$[A-Z]{2,10}\b/g);
    if (tickerMatches) {
      for (const ticker of tickerMatches) {
        entities.push({ type: 'ticker', value: ticker.slice(1) }); // remove $
      }
    }

    // Social handles (@username)
    const handleMatches = claim.match(/@[\w]+/g);
    if (handleMatches) {
      for (const handle of handleMatches) {
        entities.push({ type: 'handle', value: handle });
      }
    }

    // GitHub-style repo references (org/repo) scanned in O(n) around '/' to avoid regex backtracking.
    const isRepoChar = (ch: string | undefined): boolean =>
      ch !== undefined && /[a-zA-Z0-9_.-]/.test(ch);
    const isWordChar = (ch: string | undefined): boolean =>
      ch !== undefined && /[a-zA-Z0-9_]/.test(ch);
    let slashIdx = claim.indexOf('/');
    while (slashIdx !== -1) {
      let leftStart = slashIdx;
      while (leftStart > 0 && isRepoChar(claim[leftStart - 1])) leftStart--;
      while (leftStart < slashIdx && !isWordChar(claim[leftStart])) leftStart++;
      let rightEnd = slashIdx + 1;
      while (rightEnd < claim.length && isRepoChar(claim[rightEnd])) rightEnd++;
      while (rightEnd > slashIdx + 1 && !isWordChar(claim[rightEnd - 1])) rightEnd--;
      if (leftStart < slashIdx && rightEnd > slashIdx + 1) {
        const left = claim.slice(leftStart, slashIdx);
        const right = claim.slice(slashIdx + 1, rightEnd);
        if (!/^\d+$/.test(left) || !/^\d+$/.test(right)) {
          entities.push({ type: 'repo', value: `${left}/${right}` });
        }
      }
      slashIdx = claim.indexOf('/', slashIdx + 1);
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
