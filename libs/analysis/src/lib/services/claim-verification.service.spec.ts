import { ConfigService } from '@nestjs/config';
import { LlmGateway } from '@veritas/content-classification/llm';
import {
  CLAIM_VERIFICATION_PROMPT_VERSION,
  ClaimVerificationService,
  GROUNDING_DOWNGRADE_CAVEAT,
} from './claim-verification.service';
import type { EvidenceAdapter } from './evidence-adapters/evidence-adapter.interface';
import type { ExtractedClaim } from './propaganda.service';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeConfigService(geminiKey?: string): ConfigService {
  return {
    get: (key: string) => {
      if (key === 'GEMINI_API_KEY') return geminiKey;
      return undefined;
    },
  } as unknown as ConfigService;
}

function makeClaim(overrides: Partial<ExtractedClaim> = {}): ExtractedClaim {
  return {
    claim: overrides.claim ?? 'The Earth orbits the Sun',
    type: overrides.type ?? 'factual',
    sources: overrides.sources ?? ['@user1'],
    firstSeen: overrides.firstSeen ?? '2025-01-01T00:00:00Z',
    frequency: overrides.frequency ?? 5,
    verifiability: overrides.verifiability ?? 'verifiable',
  };
}

// Minimal Wikipedia API response
function wikiResponse(results: Array<{ title: string; snippet: string }>) {
  return {
    query: {
      search: results.map((r, i) => ({
        title: r.title,
        snippet: r.snippet,
        pageid: 1000 + i,
      })),
    },
  };
}

// Minimal GDELT API response
function gdeltResponse(articles: Array<{ title: string; url?: string; domain?: string }>) {
  return {
    articles: articles.map((a) => ({
      title: a.title,
      url: a.url ?? `https://example.com/${a.title.replace(/ /g, '-')}`,
      domain: a.domain ?? 'example.com',
    })),
  };
}

/** Route mocked fetch to canned Wikipedia/GDELT payloads. */
function mockEvidenceFetch(
  fetchSpy: jest.SpyInstance,
  wiki: Array<{ title: string; snippet: string }>,
  gdelt: Array<{ title: string; url?: string; domain?: string }>,
): void {
  fetchSpy.mockImplementation((url: string | URL) => {
    const urlStr = typeof url === 'string' ? url : url.toString();

    if (urlStr.includes('wikipedia.org')) {
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve(wikiResponse(wiki)),
      });
    }

    if (urlStr.includes('gdeltproject.org')) {
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve(gdeltResponse(gdelt)),
      });
    }

    return Promise.resolve({ ok: false, status: 404 });
  });
}

/**
 * Replace the service's private Gemini client with a stub that returns the
 * given JSON payload and optionally captures the prompt it was sent.
 */
function installMockLlm(
  service: ClaimVerificationService,
  responseJson: unknown,
  capture?: { prompt?: string; calls?: number },
): void {
  LlmGateway.setInstance(null);
  const mockGenAI = {
    getGenerativeModel: () => ({
      generateContent: (prompt: string) => {
        if (capture) {
          capture.prompt = prompt;
          capture.calls = (capture.calls ?? 0) + 1;
        }
        return Promise.resolve({
          response: { text: () => JSON.stringify(responseJson) },
        });
      },
    }),
  };

  (service as unknown as { genAI: unknown }).genAI = mockGenAI;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('ClaimVerificationService', () => {
  let service: ClaimVerificationService;
  let fetchSpy: jest.SpyInstance;

  beforeEach(() => {
    // Create service without Gemini key (heuristic mode)
    service = new ClaimVerificationService(makeConfigService());

    // Mock global fetch
    fetchSpy = jest.spyOn(globalThis, 'fetch');
  });

  afterEach(() => {
    fetchSpy.mockRestore();
    LlmGateway.setInstance(null);
  });

  // -------------------------------------------------------------------------
  // Filter non-verifiable claims
  // -------------------------------------------------------------------------

  it('should skip non-verifiable claims', async () => {
    const claims: ExtractedClaim[] = [
      makeClaim({ claim: 'Freedom is important', verifiability: 'subjective' }),
      makeClaim({
        claim: 'The future will be better',
        verifiability: 'unfalsifiable',
      }),
    ];

    const result = await service.verifyBatch(claims);

    expect(result.results).toHaveLength(0);
    expect(result.verifiedCount).toBe(0);
    expect(result.disputedCount).toBe(0);
    expect(result.unverifiedCount).toBe(0);
    expect(result.summary).toContain('No verifiable claims');
  });

  // -------------------------------------------------------------------------
  // Claim with supporting evidence
  // -------------------------------------------------------------------------

  it('should find supporting evidence from Wikipedia and GDELT', async () => {
    const claim = makeClaim({
      claim: 'The Earth orbits the Sun',
    });

    fetchSpy.mockImplementation((url: string | URL) => {
      const urlStr = typeof url === 'string' ? url : url.toString();

      if (urlStr.includes('wikipedia.org')) {
        return Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve(
              wikiResponse([
                {
                  title: "Earth's orbit",
                  snippet:
                    'The <span class="searchmatch">Earth</span> completes one <span class="searchmatch">orbit</span> around the <span class="searchmatch">Sun</span> every 365.25 days.',
                },
                {
                  title: 'Heliocentrism',
                  snippet:
                    'Heliocentrism is the model where the Earth and planets revolve around the Sun.',
                },
              ]),
            ),
        });
      }

      if (urlStr.includes('gdeltproject.org')) {
        return Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve(
              gdeltResponse([
                {
                  title: 'Earth orbit around Sun confirmed by NASA measurements',
                  domain: 'nasa.gov',
                },
              ]),
            ),
        });
      }

      return Promise.resolve({ ok: false, status: 404 });
    });

    const result = await service.verifyBatch([claim]);

    expect(result.results).toHaveLength(1);
    const first = result.results[0]!;
    expect(first.evidence.supporting.length).toBeGreaterThan(0);
    expect(first.sourcesChecked).toContain('Wikipedia');
    expect(first.sourcesChecked).toContain('GDELT Global News');
  });

  // -------------------------------------------------------------------------
  // Claim with no evidence
  // -------------------------------------------------------------------------

  it('should handle claim with no evidence found', async () => {
    const claim = makeClaim({
      claim: 'Zorbglax invented the flibbertigibbet in 2025',
    });

    fetchSpy.mockImplementation((url: string | URL) => {
      const urlStr = typeof url === 'string' ? url : url.toString();

      if (urlStr.includes('wikipedia.org')) {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve(wikiResponse([])),
        });
      }

      if (urlStr.includes('gdeltproject.org')) {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve(gdeltResponse([])),
        });
      }

      return Promise.resolve({ ok: false, status: 404 });
    });

    const result = await service.verifyBatch([claim]);

    expect(result.results).toHaveLength(1);
    const first = result.results[0]!;
    expect(first.status).toBe('unverified');
    expect(first.evidence.supporting).toHaveLength(0);
    expect(first.evidence.contradicting).toHaveLength(0);
    expect(result.unverifiedCount).toBe(1);
  });

  // -------------------------------------------------------------------------
  // Wikipedia API parsing
  // -------------------------------------------------------------------------

  it('should correctly parse Wikipedia search results', async () => {
    await service.searchWikipedia('climate change');

    // We mock fetch below, so let's test the actual parsing logic
    fetchSpy.mockImplementation(() =>
      Promise.resolve({
        ok: true,
        json: () =>
          Promise.resolve(
            wikiResponse([
              {
                title: 'Climate change',
                snippet:
                  '<span class="searchmatch">Climate</span> <span class="searchmatch">change</span> refers to long-term shifts in temperatures.',
              },
            ]),
          ),
      }),
    );

    const result = await service.searchWikipedia('climate change');
    expect(result).toHaveLength(1);
    const group = result[0]!;
    expect(group.source).toBe('Wikipedia');
    expect(group.items).toHaveLength(1);
    expect(group.items[0]!.title).toBe('Climate change');
  });

  // -------------------------------------------------------------------------
  // Graceful handling of API failures
  // -------------------------------------------------------------------------

  it('should handle Wikipedia API failure gracefully', async () => {
    fetchSpy.mockImplementation((url: string | URL) => {
      const urlStr = typeof url === 'string' ? url : url.toString();

      if (urlStr.includes('wikipedia.org')) {
        return Promise.reject(new Error('Network error'));
      }

      if (urlStr.includes('gdeltproject.org')) {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve(gdeltResponse([])),
        });
      }

      return Promise.resolve({ ok: false, status: 404 });
    });

    const claim = makeClaim({ claim: 'Test claim for error handling' });
    const result = await service.verifyBatch([claim]);

    // Should not throw, should return unverified
    expect(result.results).toHaveLength(1);
    expect(result.results[0]!.status).toBe('unverified');
  });

  it('should handle GDELT API failure gracefully', async () => {
    fetchSpy.mockImplementation((url: string | URL) => {
      const urlStr = typeof url === 'string' ? url : url.toString();

      if (urlStr.includes('wikipedia.org')) {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve(wikiResponse([])),
        });
      }

      if (urlStr.includes('gdeltproject.org')) {
        return Promise.resolve({ ok: false, status: 500 });
      }

      return Promise.resolve({ ok: false, status: 404 });
    });

    const claim = makeClaim({ claim: 'Test claim for GDELT error' });
    const result = await service.verifyBatch([claim]);

    expect(result.results).toHaveLength(1);
    expect(result.results[0]!.status).toBe('unverified');
  });

  it('should handle both APIs failing gracefully', async () => {
    fetchSpy.mockImplementation(() => Promise.reject(new Error('Network error')));

    const claim = makeClaim({ claim: 'Test claim for total failure' });
    const result = await service.verifyBatch([claim]);

    expect(result.results).toHaveLength(1);
    expect(result.results[0]!.status).toBe('unverified');
    expect(result.results[0]!.confidence).toBeLessThanOrEqual(0.1);
  });

  // -------------------------------------------------------------------------
  // Heuristic verification logic
  // -------------------------------------------------------------------------

  it('should use heuristic when no Gemini key is set', async () => {
    const claim = makeClaim({
      claim: 'The Earth orbits around the Sun',
    });

    fetchSpy.mockImplementation((url: string | URL) => {
      const urlStr = typeof url === 'string' ? url : url.toString();

      if (urlStr.includes('wikipedia.org')) {
        return Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve(
              wikiResponse([
                {
                  title: "Earth's orbit",
                  snippet: 'The Earth orbits the Sun at a distance of about 150 million km.',
                },
                {
                  title: 'Orbital mechanics',
                  snippet: 'Earth orbit around Sun follows Kepler laws of planetary motion.',
                },
              ]),
            ),
        });
      }

      if (urlStr.includes('gdeltproject.org')) {
        return Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve(
              gdeltResponse([
                { title: 'Earth orbit Sun distance measured precisely', domain: 'science.org' },
              ]),
            ),
        });
      }

      return Promise.resolve({ ok: false, status: 404 });
    });

    const result = await service.verifyBatch([claim]);

    expect(result.results).toHaveLength(1);
    const first = result.results[0]!;
    // With supporting evidence from Wikipedia and GDELT, heuristic should find support
    expect(first.evidence.supporting.length).toBeGreaterThan(0);
    expect(first.reasoning.toLowerCase()).toContain('heuristic');
    // Caveats should mention heuristic
    expect(first.caveats.some((c) => c.toLowerCase().includes('heuristic'))).toBe(true);
  });

  // -------------------------------------------------------------------------
  // Helper methods
  // -------------------------------------------------------------------------

  it('should extract meaningful search terms from claims', () => {
    const terms = service.extractSearchTerms(
      'The president of the United States visited France in 2024',
    );
    // Should strip stop words like "the", "of", "in"
    expect(terms).not.toContain(' the ');
    expect(terms.length).toBeGreaterThan(0);
  });

  it('should strip HTML from Wikipedia snippets', () => {
    const result = service.stripHtml(
      '<span class="searchmatch">Climate</span> <span class="searchmatch">change</span> refers to &amp; shifts.',
    );
    expect(result).not.toContain('<span');
    expect(result).not.toContain('</span>');
    expect(result).toContain('Climate');
    expect(result).toContain('change');
  });

  // -------------------------------------------------------------------------
  // Batch summary
  // -------------------------------------------------------------------------

  it('should generate a meaningful batch summary', async () => {
    const claims: ExtractedClaim[] = [
      makeClaim({ claim: 'Verifiable claim A', verifiability: 'verifiable' }),
      makeClaim({ claim: 'Subjective claim B', verifiability: 'subjective' }),
    ];

    fetchSpy.mockImplementation(() =>
      Promise.resolve({
        ok: true,
        json: () => Promise.resolve(wikiResponse([])),
      }),
    );

    const result = await service.verifyBatch(claims);

    expect(result.summary).toContain('1 verifiable claim');
    expect(result.summary).toContain('1 non-verifiable');
    expect(result.summary).toContain('preliminary');
  });

  // -------------------------------------------------------------------------
  // Mixed verifiable + non-verifiable batch
  // -------------------------------------------------------------------------

  it('should process mixed batch correctly', async () => {
    const claims: ExtractedClaim[] = [
      makeClaim({
        claim: 'The population of Tokyo exceeds 13 million',
        verifiability: 'verifiable',
      }),
      makeClaim({
        claim: 'Democracy is the best system',
        verifiability: 'subjective',
      }),
      makeClaim({
        claim: 'A god exists somewhere',
        verifiability: 'unfalsifiable',
      }),
      makeClaim({
        claim: 'The Olympics were held in Paris in 2024',
        verifiability: 'verifiable',
      }),
    ];

    fetchSpy.mockImplementation((url: string | URL) => {
      const urlStr = typeof url === 'string' ? url : url.toString();

      if (urlStr.includes('wikipedia.org')) {
        if (urlStr.includes('Tokyo') || urlStr.includes('population')) {
          return Promise.resolve({
            ok: true,
            json: () =>
              Promise.resolve(
                wikiResponse([
                  {
                    title: 'Tokyo',
                    snippet: 'Tokyo has a population of over 13 million in the city proper.',
                  },
                  {
                    title: 'Demographics of Tokyo',
                    snippet: 'The population of Tokyo exceeded 13 million residents.',
                  },
                ]),
              ),
          });
        }
        return Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve(
              wikiResponse([
                {
                  title: '2024 Summer Olympics',
                  snippet: 'The 2024 Summer Olympics were held in Paris, France.',
                },
              ]),
            ),
        });
      }

      if (urlStr.includes('gdeltproject.org')) {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve(gdeltResponse([])),
        });
      }

      return Promise.resolve({ ok: false, status: 404 });
    });

    const result = await service.verifyBatch(claims);

    // Should only process the 2 verifiable claims
    expect(result.results).toHaveLength(2);
    expect(result.summary).toContain('2 verifiable');
    expect(result.summary).toContain('2 non-verifiable');
  });

  // -------------------------------------------------------------------------
  // Citation grounding (LLM mode)
  // -------------------------------------------------------------------------

  describe('citation grounding', () => {
    const wikiSnippet = 'The Earth completes one orbit around the Sun every 365.25 days.';

    function makeLlmService(responseJson: unknown, capture?: { prompt?: string }) {
      const llmService = new ClaimVerificationService(makeConfigService('test-key'));
      installMockLlm(llmService, responseJson, capture);
      return llmService;
    }

    it('should drop fabricated excerpts and downgrade the verdict to unverified', async () => {
      const llmService = makeLlmService({
        status: 'verified',
        confidence: 0.9,
        supporting: [
          {
            source: 'Wikipedia',
            excerpt: 'NASA officially confirmed heliocentrism in a landmark 2019 press conference',
            credibility: 'high',
          },
        ],
        contradicting: [],
        reasoning: 'Evidence suggests the claim is accurate.',
        caveats: ['Automated assessment.'],
      });

      mockEvidenceFetch(fetchSpy, [{ title: "Earth's orbit", snippet: wikiSnippet }], []);

      const result = await llmService.verifySingleClaim(makeClaim());

      // The fabricated citation must be dropped and the verdict downgraded.
      expect(result.analysisMode).toBe('llm');
      expect(result.evidence.supporting).toHaveLength(0);
      expect(result.status).toBe('unverified');
      expect(result.confidence).toBeLessThanOrEqual(0.3);
      expect(result.caveats).toContain(GROUNDING_DOWNGRADE_CAVEAT);
      expect(result.droppedUngroundedCitations).toBe(1);
      expect(result.groundingScore).toBe(0);
    });

    it('should keep verbatim excerpts grounded and let the verdict stand', async () => {
      const llmService = makeLlmService({
        status: 'verified',
        confidence: 0.85,
        supporting: [
          {
            source: 'Wikipedia',
            excerpt: wikiSnippet,
            credibility: 'high',
          },
        ],
        contradicting: [],
        reasoning: 'Evidence suggests the claim is accurate.',
        caveats: ['Automated assessment.'],
      });

      mockEvidenceFetch(fetchSpy, [{ title: "Earth's orbit", snippet: wikiSnippet }], []);

      const result = await llmService.verifySingleClaim(makeClaim());

      expect(result.analysisMode).toBe('llm');
      expect(result.status).toBe('verified');
      expect(result.confidence).toBeCloseTo(0.85);
      expect(result.evidence.supporting).toHaveLength(1);
      expect(result.evidence.supporting[0]!.excerpt).toBe(wikiSnippet);
      expect(result.caveats).not.toContain(GROUNDING_DOWNGRADE_CAVEAT);
      expect(result.droppedUngroundedCitations).toBe(0);
      expect(result.groundingScore).toBe(1);
    });

    it('should rank claim-relevant snippets into the prompt over irrelevant ones', async () => {
      const capture: { prompt?: string } = {};
      const llmService = makeLlmService(
        {
          status: 'unverified',
          confidence: 0.2,
          supporting: [],
          contradicting: [],
          reasoning: 'Insufficient evidence.',
          caveats: ['Automated assessment.'],
        },
        capture,
      );

      // 15 snippets total (5 wiki + 10 GDELT), only 12 fit in the prompt.
      // The 3 relevant ones arrive LAST, so naive first-come ordering would drop them.
      const irrelevantWiki = [
        {
          title: 'Quantum computing',
          snippet: 'Quantum computing breakthrough announced yesterday',
        },
        { title: 'Archaeology', snippet: 'Ancient pottery discovered near coastal village' },
        { title: 'Entomology', snippet: 'New species of beetle described by entomologists' },
        { title: 'Music', snippet: 'Symphony orchestra premieres modern composition' },
        { title: 'Geology', snippet: 'Volcanic activity monitored near remote island' },
      ];
      const gdeltArticles = [
        { title: 'Football transfer window gossip roundup alphamarker' },
        { title: 'Celebrity chef opens restaurant bravomarker' },
        { title: 'Vintage car auction draws crowds charliemarker' },
        { title: 'Gardening tips for spring deltamarker' },
        { title: 'Knitting festival attracts hobbyists golfmarker' },
        { title: 'Surfing championship postponed hotelmarker' },
        { title: 'Cheese rolling contest winners indiamarker' },
        { title: 'Tokyo population exceeds 13 million residents says census' },
        { title: 'Census data shows Tokyo population above 13 million' },
        { title: 'Tokyo residents number more than 13 million people' },
      ];

      mockEvidenceFetch(fetchSpy, irrelevantWiki, gdeltArticles);

      await llmService.verifySingleClaim(
        makeClaim({ claim: 'The population of Tokyo exceeds 13 million residents' }),
      );

      expect(capture.prompt).toBeDefined();
      const prompt = capture.prompt!;

      // All three relevant snippets survive the cut...
      expect(prompt).toContain('Tokyo population exceeds 13 million residents says census');
      expect(prompt).toContain('Census data shows Tokyo population above 13 million');
      expect(prompt).toContain('Tokyo residents number more than 13 million people');

      // ...displacing the lowest-ranked irrelevant snippets.
      expect(prompt).not.toContain('golfmarker');
      expect(prompt).not.toContain('hotelmarker');
      expect(prompt).not.toContain('indiamarker');
    });

    it('should stamp promptVersion and model on LLM results', async () => {
      const llmService = makeLlmService({
        status: 'unverified',
        confidence: 0.2,
        supporting: [],
        contradicting: [],
        reasoning: 'Insufficient evidence.',
        caveats: ['Automated assessment.'],
      });

      mockEvidenceFetch(fetchSpy, [{ title: "Earth's orbit", snippet: wikiSnippet }], []);

      const result = await llmService.verifySingleClaim(makeClaim());

      expect(CLAIM_VERIFICATION_PROMPT_VERSION).toBe(2);
      expect(result.promptVersion).toBe(CLAIM_VERIFICATION_PROMPT_VERSION);
      expect(typeof result.model).toBe('string');
      expect(result.model!.length).toBeGreaterThan(0);
      expect(result.model).not.toBe('heuristic');
    });

    it('should stamp promptVersion, model and groundingScore on heuristic results', async () => {
      // `service` from beforeEach has no Gemini key -> heuristic path.
      mockEvidenceFetch(
        fetchSpy,
        [
          {
            title: "Earth's orbit",
            snippet: 'The Earth orbits the Sun at a distance of about 150 million km.',
          },
          {
            title: 'Orbital mechanics',
            snippet: 'Earth orbit around Sun follows Kepler laws of planetary motion.',
          },
        ],
        [],
      );

      const result = await service.verifySingleClaim(
        makeClaim({ claim: 'The Earth orbits around the Sun' }),
      );

      expect(result.analysisMode).toBe('heuristic');
      expect(result.promptVersion).toBe(CLAIM_VERIFICATION_PROMPT_VERSION);
      expect(result.model).toBe('heuristic');
      // Heuristic citations are retrieved snippets, so grounded by construction.
      expect(result.evidence.supporting.length).toBeGreaterThan(0);
      expect(result.groundingScore).toBe(1);
      expect(result.droppedUngroundedCitations).toBe(0);
    });

    it('should allow neutral adapter snippets (e.g. SEC EDGAR) to ground verbatim citations while blocking opposite-stance citations', async () => {
      const secExcerpt =
        'Acme Corp filed 8-K on 2026-01-15: Item 1.01 Material Definitive Agreement';
      const neutralAdapter = {
        name: 'Neutral SEC Adapter',
        sourceType: 'governmental' as const,
        claimDomains: ['sec'],
        canVerify: () => true,
        fetchEvidence: async () => [
          {
            source: 'SEC EDGAR: Acme Corp (8-K)',
            sourceType: 'governmental' as const,
            credibilityScore: 0.95,
            url: 'https://www.sec.gov/example-8k',
            data: {},
            excerpt: secExcerpt,
            relevance: 0.9,
            freshness: 0.95,
            stance: 'neutral' as const,
            retrievedAt: '2026-01-16T00:00:00.000Z',
          },
        ],
      };

      const llmService = new ClaimVerificationService(
        makeConfigService('test-key'),
        undefined,
        undefined,
        [neutralAdapter],
      );
      installMockLlm(llmService, {
        status: 'verified',
        confidence: 0.9,
        supporting: [
          {
            source: 'SEC EDGAR: Acme Corp (8-K)',
            excerpt: secExcerpt,
            credibility: 'high',
          },
        ],
        contradicting: [],
        reasoning: 'Verbatim 8-K citation supports the filing claim.',
        caveats: ['Automated assessment.'],
      });
      mockEvidenceFetch(fetchSpy, [], []);

      const okRes = await llmService.verifySingleClaim(
        makeClaim({ claim: 'Acme Corp filed an 8-K in January 2026' }),
      );
      expect(okRes.status).toBe('verified');
      expect(okRes.confidence).toBeCloseTo(0.9);
      expect(okRes.evidence.supporting).toHaveLength(1);
      expect(okRes.droppedUngroundedCitations).toBe(0);

      // Opposite-stance citation must still be dropped and downgrade the verdict.
      const contraAdapter = {
        name: 'Contra Adapter',
        sourceType: 'governmental' as const,
        claimDomains: ['sec'],
        canVerify: () => true,
        fetchEvidence: async () => [
          {
            source: 'Official Denial',
            sourceType: 'governmental' as const,
            credibilityScore: 0.95,
            data: {},
            excerpt: 'The company did not enter any agreement.',
            relevance: 0.9,
            freshness: 0.95,
            stance: 'contradicts' as const,
            retrievedAt: '2026-01-16T00:00:00.000Z',
          },
        ],
      };
      const oppService = new ClaimVerificationService(
        makeConfigService('test-key'),
        undefined,
        undefined,
        [contraAdapter],
      );
      installMockLlm(oppService, {
        status: 'verified',
        confidence: 0.85,
        supporting: [
          {
            source: 'Official Denial',
            excerpt: 'The company did not enter any agreement.',
            credibility: 'high',
          },
        ],
        contradicting: [],
        reasoning: 'Inverted citation.',
        caveats: [],
      });
      const oppRes = await oppService.verifySingleClaim(
        makeClaim({ claim: 'Acme Corp entered an agreement' }),
      );
      expect(oppRes.status).toBe('unverified');
      expect(oppRes.evidence.supporting).toHaveLength(0);
      expect(oppRes.droppedUngroundedCitations).toBe(1);
    });

    it('should block opposite-stance citations even when a neutral sibling snippet shares high lexical overlap', async () => {
      // Case 1: Observer (supports) + News (neutral negation sharing words).
      const mixedAdapter = {
        name: 'Mixed Stance Adapter',
        sourceType: 'network' as const,
        claimDomains: ['internet'],
        canVerify: () => true,
        fetchEvidence: async () => [
          {
            source: 'Observer',
            sourceType: 'network' as const,
            credibilityScore: 0.9,
            data: {},
            excerpt: 'Iran is experiencing an internet outage affecting nationwide connectivity.',
            relevance: 0.9,
            freshness: 0.95,
            stance: 'supports' as const,
            retrievedAt: '2026-12-28T05:00:00.000Z',
          },
          {
            source: 'News',
            sourceType: 'network' as const,
            credibilityScore: 0.85,
            data: {},
            excerpt:
              'Iran is not experiencing an internet outage affecting nationwide connectivity.',
            relevance: 0.9,
            freshness: 0.95,
            stance: 'neutral' as const,
            retrievedAt: '2026-12-28T05:00:00.000Z',
          },
        ],
      };

      const case1 = new ClaimVerificationService(
        makeConfigService('test-key'),
        undefined,
        undefined,
        [mixedAdapter],
      );
      installMockLlm(case1, {
        status: 'false',
        confidence: 0.92,
        supporting: [],
        contradicting: [
          {
            source: 'Observer',
            excerpt: 'Iran is experiencing an internet outage affecting nationwide connectivity.',
            credibility: 'high',
          },
        ],
        reasoning: 'Misattributed opposite-stance quote.',
        caveats: [],
      });
      mockEvidenceFetch(fetchSpy, [], []);
      const res1 = await case1.verifySingleClaim(
        makeClaim({ claim: 'Iran is experiencing an internet outage' }),
      );
      expect(res1.status).toBe('unverified');
      expect(res1.evidence.contradicting).toHaveLength(0);
      expect(res1.droppedUngroundedCitations).toBe(1);

      // Case 2: Template-sharing RIPEstat sibling excerpts (IR supports, IQ neutral).
      const irExcerpt =
        'Iran (IR) RIS routing health as of 2026-12-28T05:00:00.000Z: 4000 IPv4 prefixes (baseline 8000, 50% drop), 250 ASNs (baseline 500, 50% drop).';
      const iqExcerpt =
        'Iraq (IQ) RIS routing health as of 2026-12-28T05:00:00.000Z: 2000 IPv4 prefixes (baseline 2000, 0% drop), 150 ASNs (baseline 150, 0% drop).';
      const siblingAdapter = {
        name: 'RIPEstat Sibling Adapter',
        sourceType: 'network' as const,
        claimDomains: ['internet'],
        canVerify: () => true,
        fetchEvidence: async () => [
          {
            source: 'RIPEstat Country Routing: IR',
            sourceType: 'network' as const,
            credibilityScore: 0.92,
            data: {},
            excerpt: irExcerpt,
            relevance: 0.85,
            freshness: 0.92,
            stance: 'supports' as const,
            retrievedAt: '2026-12-28T05:00:00.000Z',
          },
          {
            source: 'RIPEstat Country Routing: IQ',
            sourceType: 'network' as const,
            credibilityScore: 0.92,
            data: {},
            excerpt: iqExcerpt,
            relevance: 0.85,
            freshness: 0.92,
            stance: 'neutral' as const,
            retrievedAt: '2026-12-28T05:00:00.000Z',
          },
        ],
      };

      const case2 = new ClaimVerificationService(
        makeConfigService('test-key'),
        undefined,
        undefined,
        [siblingAdapter],
      );
      installMockLlm(case2, {
        status: 'false',
        confidence: 0.9,
        supporting: [],
        contradicting: [
          {
            source: 'RIPEstat Country Routing: IR',
            excerpt: irExcerpt,
            credibility: 'high',
          },
        ],
        reasoning: 'Opposite-stance RIPEstat excerpt must be blocked.',
        caveats: [],
      });
      const res2 = await case2.verifySingleClaim(
        makeClaim({
          claim:
            'Iran is experiencing a nationwide internet shutdown while neighbouring Iraq stays online',
        }),
      );
      expect(res2.status).toBe('unverified');
      expect(res2.evidence.contradicting).toHaveLength(0);
      expect(res2.droppedUngroundedCitations).toBe(1);

      // Case 3: Misattributed fuzzy quote attributed to neutral IQ when stronger match (100% overlap) is supporting IR.
      // Fresh service + distinct claim prevents hitting Case 2's LlmGateway cache.
      const case3 = new ClaimVerificationService(
        makeConfigService('test-key'),
        undefined,
        undefined,
        [siblingAdapter],
      );
      const case3Sentinel = 'Misattributed fuzzy quote (case 3 sentinel).';
      installMockLlm(case3, {
        status: 'false',
        confidence: 0.9,
        supporting: [],
        contradicting: [
          {
            source: 'RIPEstat Country Routing: IQ',
            excerpt:
              'Iran RIS routing health as of 2026-12-28T05:00:00.000Z: 4000 IPv4 prefixes (baseline 8000, 50% drop)',
            credibility: 'high',
          },
        ],
        reasoning: case3Sentinel,
        caveats: [],
      });
      const res3 = await case3.verifySingleClaim(
        makeClaim({
          claim:
            'Distinct Case 3 claim: Iran BGP prefix drop occurred while Iraq routing stayed steady',
        }),
      );
      expect(res3.reasoning).toBe(case3Sentinel);
      expect(res3.status).toBe('unverified');
      expect(res3.evidence.contradicting).toHaveLength(0);
      expect(res3.droppedUngroundedCitations).toBe(1);

      // Case 4: Generic source ("Etherscan") citing verbatim text present in both supports and contradicts snippets stays grounded.
      const sharedText = 'Transfer of 100 ETH occurred at block 123456.';
      const genericAdapter = {
        name: 'Generic Source Adapter',
        sourceType: 'on-chain' as const,
        claimDomains: ['eth'],
        canVerify: () => true,
        fetchEvidence: async () => [
          {
            source: 'Etherscan: A',
            sourceType: 'on-chain' as const,
            credibilityScore: 0.95,
            data: {},
            excerpt: sharedText,
            relevance: 0.9,
            freshness: 0.95,
            stance: 'supports' as const,
            retrievedAt: '2026-12-28T05:00:00.000Z',
          },
          {
            source: 'Etherscan: B',
            sourceType: 'on-chain' as const,
            credibilityScore: 0.95,
            data: {},
            excerpt: sharedText,
            relevance: 0.9,
            freshness: 0.95,
            stance: 'contradicts' as const,
            retrievedAt: '2026-12-28T05:00:00.000Z',
          },
        ],
      };
      const case4 = new ClaimVerificationService(
        makeConfigService('test-key'),
        undefined,
        undefined,
        [genericAdapter],
      );
      installMockLlm(case4, {
        status: 'verified',
        confidence: 0.9,
        supporting: [{ source: 'Etherscan', excerpt: sharedText, credibility: 'high' }],
        contradicting: [],
        reasoning: 'Matches Etherscan: A verbatim.',
        caveats: [],
      });
      const res4 = await case4.verifySingleClaim(makeClaim({ claim: '100 ETH transfer occurred' }));
      expect(res4.status).toBe('verified');
      expect(res4.evidence.supporting.length).toBeGreaterThanOrEqual(1);
      expect(res4.droppedUngroundedCitations).toBe(0);

      // Case 5: Neutral sibling excerpts (IR anomalous, IQ baseline) must reject misattributed citations (verbatim & fuzzy)
      // while keeping properly attributed citations grounded.
      const neutralSiblingAdapter = {
        name: 'RIPEstat Neutral Sibling Adapter',
        sourceType: 'network' as const,
        claimDomains: ['internet'],
        canVerify: () => true,
        fetchEvidence: async () => [
          {
            source: 'RIPEstat Country Routing: IR',
            sourceType: 'network' as const,
            credibilityScore: 0.92,
            data: {},
            excerpt: irExcerpt,
            relevance: 0.85,
            freshness: 0.92,
            stance: 'neutral' as const,
            retrievedAt: '2026-12-28T05:00:00.000Z',
          },
          {
            source: 'RIPEstat Country Routing: IQ',
            sourceType: 'network' as const,
            credibilityScore: 0.92,
            data: {},
            excerpt: iqExcerpt,
            relevance: 0.85,
            freshness: 0.92,
            stance: 'neutral' as const,
            retrievedAt: '2026-12-28T05:00:00.000Z',
          },
        ],
      };

      const case5Verbatim = new ClaimVerificationService(
        makeConfigService('test-key'),
        undefined,
        undefined,
        [neutralSiblingAdapter],
      );
      const case5VerbatimSentinel = 'Neutral verbatim IR misattributed to IQ.';
      installMockLlm(case5Verbatim, {
        status: 'false',
        confidence: 0.9,
        supporting: [],
        contradicting: [
          { source: 'RIPEstat Country Routing: IQ', excerpt: irExcerpt, credibility: 'high' },
        ],
        reasoning: case5VerbatimSentinel,
        caveats: [],
      });
      const res5v = await case5Verbatim.verifySingleClaim(
        makeClaim({ claim: 'Case 5 verbatim: Iran and Iraq neutral BGP routing telemetry check' }),
      );
      expect(res5v.reasoning).toBe(case5VerbatimSentinel);
      expect(res5v.status).toBe('unverified');
      expect(res5v.groundingScore).toBe(0);
      expect(res5v.droppedUngroundedCitations).toBe(1);

      const case5Fuzzy = new ClaimVerificationService(
        makeConfigService('test-key'),
        undefined,
        undefined,
        [neutralSiblingAdapter],
      );
      const case5FuzzySentinel = 'Neutral fuzzy IR misattributed to IQ.';
      installMockLlm(case5Fuzzy, {
        status: 'false',
        confidence: 0.9,
        supporting: [],
        contradicting: [
          {
            source: 'RIPEstat Country Routing: IQ',
            excerpt:
              'Iran RIS routing health as of 2026-12-28T05:00:00.000Z: 4000 IPv4 prefixes (baseline 8000, 50% drop)',
            credibility: 'high',
          },
        ],
        reasoning: case5FuzzySentinel,
        caveats: [],
      });
      const res5f = await case5Fuzzy.verifySingleClaim(
        makeClaim({ claim: 'Case 5 fuzzy: Iran and Iraq neutral BGP routing telemetry check' }),
      );
      expect(res5f.reasoning).toBe(case5FuzzySentinel);
      expect(res5f.status).toBe('unverified');
      expect(res5f.groundingScore).toBe(0);
      expect(res5f.droppedUngroundedCitations).toBe(1);

      const case5Ok = new ClaimVerificationService(
        makeConfigService('test-key'),
        undefined,
        undefined,
        [neutralSiblingAdapter],
      );
      const case5OkSentinel = 'Neutral verbatim IR properly attributed to IR.';
      installMockLlm(case5Ok, {
        status: 'false',
        confidence: 0.9,
        supporting: [],
        contradicting: [
          { source: 'RIPEstat Country Routing: IR', excerpt: irExcerpt, credibility: 'high' },
        ],
        reasoning: case5OkSentinel,
        caveats: [],
      });
      const res5ok = await case5Ok.verifySingleClaim(
        makeClaim({ claim: 'Case 5 valid attribution: Iran and Iraq neutral BGP telemetry' }),
      );
      expect(res5ok.reasoning).toBe(case5OkSentinel);
      expect(res5ok.groundingScore).toBe(1);
      expect(res5ok.droppedUngroundedCitations).toBe(0);

      // Case 6: Exact source attribution ("Etherscan" contradicts) takes precedence over prefix match ("Etherscan: Backup" supports).
      const exactPrecAdapter = {
        name: 'Exact Source Precedence Adapter',
        sourceType: 'on-chain' as const,
        claimDomains: ['eth'],
        canVerify: () => true,
        fetchEvidence: async () => [
          {
            source: 'Etherscan',
            sourceType: 'on-chain' as const,
            credibilityScore: 0.95,
            data: {},
            excerpt: sharedText,
            relevance: 0.9,
            freshness: 0.95,
            stance: 'contradicts' as const,
            retrievedAt: '2026-12-28T05:00:00.000Z',
          },
          {
            source: 'Etherscan: Backup',
            sourceType: 'on-chain' as const,
            credibilityScore: 0.95,
            data: {},
            excerpt: sharedText,
            relevance: 0.9,
            freshness: 0.95,
            stance: 'supports' as const,
            retrievedAt: '2026-12-28T05:00:00.000Z',
          },
        ],
      };
      const case6 = new ClaimVerificationService(
        makeConfigService('test-key'),
        undefined,
        undefined,
        [exactPrecAdapter],
      );
      const case6Sentinel = 'Exact source contradicts despite supporting prefix sibling.';
      installMockLlm(case6, {
        status: 'verified',
        confidence: 0.9,
        supporting: [{ source: 'Etherscan', excerpt: sharedText, credibility: 'high' }],
        contradicting: [],
        reasoning: case6Sentinel,
        caveats: [],
      });
      const res6 = await case6.verifySingleClaim(
        makeClaim({ claim: 'Case 6 exact source precedence for 100 ETH transfer' }),
      );
      expect(res6.reasoning).toBe(case6Sentinel);
      expect(res6.status).toBe('unverified');
      // Auto-appended adapter evidence ("Etherscan: Backup", stance: 'supports') remains,
      // while the LLM's exact-source "Etherscan" (contradicts) citation must be dropped.
      expect(res6.evidence.supporting.some((e) => e.source === 'Etherscan')).toBe(false);
      expect(res6.droppedUngroundedCitations).toBe(1);

      // Case 7 (Codex P1-1): Punctuation-preserving exact source identity prevents domain, IPv6, and ASN prefix collisions.
      const domainCollisionAdapter = {
        name: 'Domain Collision Adapter',
        sourceType: 'network' as const,
        claimDomains: ['domain'],
        canVerify: () => true,
        fetchEvidence: async () => [
          {
            source: 'Infra Pivot (Domain): foo.bar.com',
            sourceType: 'network' as const,
            credibilityScore: 0.92,
            data: {},
            excerpt: 'RDAP foo.bar.com: registrar/org=Alpha Registrar, registered=2020-01-01',
            relevance: 0.9,
            freshness: 0.95,
            stance: 'neutral' as const,
            retrievedAt: '2026-12-28T05:00:00.000Z',
          },
          {
            source: 'Infra Pivot (Domain): foo-bar.com',
            sourceType: 'network' as const,
            credibilityScore: 0.92,
            data: {},
            excerpt: 'RDAP foo-bar.com: registrar/org=Beta Registrar, registered=2021-01-01',
            relevance: 0.9,
            freshness: 0.95,
            stance: 'neutral' as const,
            retrievedAt: '2026-12-28T05:00:00.000Z',
          },
        ],
      };
      const case7Domain = new ClaimVerificationService(
        makeConfigService('test-key'),
        undefined,
        undefined,
        [domainCollisionAdapter],
      );
      const case7DomainSentinel = 'Domain punctuation collision must drop citation.';
      installMockLlm(case7Domain, {
        status: 'verified',
        confidence: 0.92,
        supporting: [
          {
            source: 'Infra Pivot (Domain): foo.bar.com',
            excerpt: 'RDAP foo-bar.com: registrar/org=Beta Registrar, registered=2021-01-01',
            credibility: 'high',
          },
        ],
        contradicting: [],
        reasoning: case7DomainSentinel,
        caveats: [],
      });
      const res7Domain = await case7Domain.verifySingleClaim(
        makeClaim({ claim: 'Case 7a: foo.bar.com is registered with Beta Registrar' }),
      );
      expect(res7Domain.reasoning).toBe(case7DomainSentinel);
      expect(res7Domain.status).toBe('unverified');
      expect(res7Domain.groundingScore).toBe(0);
      expect(res7Domain.droppedUngroundedCitations).toBe(1);

      const ipv6CollisionAdapter = {
        name: 'IPv6 Collision Adapter',
        sourceType: 'network' as const,
        claimDomains: ['ip'],
        canVerify: () => true,
        fetchEvidence: async () => [
          {
            source: 'RIPEstat: 2606:4700::1111',
            sourceType: 'network' as const,
            credibilityScore: 0.92,
            data: {},
            excerpt: 'IP 2606:4700::1111 maps to prefix 2606:4700::/32 originated by AS13335.',
            relevance: 0.9,
            freshness: 0.95,
            stance: 'neutral' as const,
            retrievedAt: '2026-12-28T05:00:00.000Z',
          },
          {
            source: 'RIPEstat: 2606::4700:1111',
            sourceType: 'network' as const,
            credibilityScore: 0.92,
            data: {},
            excerpt: 'IP 2606::4700:1111 maps to prefix 2606::/32 originated by AS64500.',
            relevance: 0.9,
            freshness: 0.95,
            stance: 'neutral' as const,
            retrievedAt: '2026-12-28T05:00:00.000Z',
          },
        ],
      };
      const case7Ipv6 = new ClaimVerificationService(
        makeConfigService('test-key'),
        undefined,
        undefined,
        [ipv6CollisionAdapter],
      );
      const case7Ipv6Sentinel = 'IPv6 punctuation collision must drop citation.';
      installMockLlm(case7Ipv6, {
        status: 'verified',
        confidence: 0.92,
        supporting: [
          {
            source: 'RIPEstat: 2606:4700::1111',
            excerpt: 'IP 2606::4700:1111 maps to prefix 2606::/32 originated by AS64500.',
            credibility: 'high',
          },
        ],
        contradicting: [],
        reasoning: case7Ipv6Sentinel,
        caveats: [],
      });
      const res7Ipv6 = await case7Ipv6.verifySingleClaim(
        makeClaim({ claim: 'Case 7b: 2606:4700::1111 is originated by AS64500' }),
      );
      expect(res7Ipv6.reasoning).toBe(case7Ipv6Sentinel);
      expect(res7Ipv6.status).toBe('unverified');
      expect(res7Ipv6.groundingScore).toBe(0);
      expect(res7Ipv6.droppedUngroundedCitations).toBe(1);

      const asnPrefixAdapter = {
        name: 'ASN Prefix Collision Adapter',
        sourceType: 'network' as const,
        claimDomains: ['asn'],
        canVerify: () => true,
        fetchEvidence: async () => [
          {
            source: 'RIPEstat: AS133',
            sourceType: 'network' as const,
            credibilityScore: 0.92,
            data: {},
            excerpt: 'AS133 (AlphaNet) announced=true, 10 visible prefixes.',
            relevance: 0.9,
            freshness: 0.95,
            stance: 'neutral' as const,
            retrievedAt: '2026-12-28T05:00:00.000Z',
          },
          {
            source: 'RIPEstat: AS13335',
            sourceType: 'network' as const,
            credibilityScore: 0.92,
            data: {},
            excerpt: 'AS13335 (Cloudflare) announced=true, 2000 visible prefixes.',
            relevance: 0.9,
            freshness: 0.95,
            stance: 'neutral' as const,
            retrievedAt: '2026-12-28T05:00:00.000Z',
          },
        ],
      };
      const case7Asn = new ClaimVerificationService(
        makeConfigService('test-key'),
        undefined,
        undefined,
        [asnPrefixAdapter],
      );
      const case7AsnSentinel = 'ASN prefix collision must drop citation.';
      installMockLlm(case7Asn, {
        status: 'verified',
        confidence: 0.9,
        supporting: [
          {
            source: 'RIPEstat: AS133',
            excerpt: 'AS13335 (Cloudflare) announced=true, 2000 visible prefixes.',
            credibility: 'high',
          },
        ],
        contradicting: [],
        reasoning: case7AsnSentinel,
        caveats: [],
      });
      const res7Asn = await case7Asn.verifySingleClaim(
        makeClaim({ claim: 'Case 7c: AS133 is Cloudflare' }),
      );
      expect(res7Asn.reasoning).toBe(case7AsnSentinel);
      expect(res7Asn.status).toBe('unverified');
      expect(res7Asn.groundingScore).toBe(0);
      expect(res7Asn.droppedUngroundedCitations).toBe(1);

      // Case 8 (Codex P2-7): Verbatim ownership isolation with identical token sets in different order.
      const verbatimOwnerAdapter = {
        name: 'Verbatim Ownership Adapter',
        sourceType: 'network' as const,
        claimDomains: ['outage'],
        canVerify: () => true,
        fetchEvidence: async () => [
          {
            source: 'Source A',
            sourceType: 'network' as const,
            credibilityScore: 0.9,
            data: {},
            excerpt: 'Alpha reported outages yesterday',
            relevance: 0.9,
            freshness: 0.95,
            stance: 'neutral' as const,
            retrievedAt: '2026-12-28T05:00:00.000Z',
          },
          {
            source: 'Source B',
            sourceType: 'network' as const,
            credibilityScore: 0.9,
            data: {},
            excerpt: 'Yesterday Alpha reported outages',
            relevance: 0.9,
            freshness: 0.95,
            stance: 'neutral' as const,
            retrievedAt: '2026-12-28T05:00:00.000Z',
          },
        ],
      };
      const case8 = new ClaimVerificationService(
        makeConfigService('test-key'),
        undefined,
        undefined,
        [verbatimOwnerAdapter],
      );
      const case8Sentinel = 'Identical token bag with wrong verbatim owner.';
      installMockLlm(case8, {
        status: 'verified',
        confidence: 0.9,
        supporting: [
          {
            source: 'Source A',
            excerpt: 'Yesterday Alpha reported outages',
            credibility: 'high',
          },
        ],
        contradicting: [],
        reasoning: case8Sentinel,
        caveats: [],
      });
      const res8 = await case8.verifySingleClaim(
        makeClaim({ claim: 'Case 8 verbatim ownership check for Alpha outages' }),
      );
      expect(res8.reasoning).toBe(case8Sentinel);
      expect(res8.status).toBe('unverified');
      expect(res8.droppedUngroundedCitations).toBe(1);

      // Case 9 (Claude P2-5): Sources shorter than 3 chars must not prefix-match unrelated providers.
      const shortSourceAdapter = {
        name: 'Short Source Adapter',
        sourceType: 'network' as const,
        claimDomains: ['routing'],
        canVerify: () => true,
        fetchEvidence: async () => [
          {
            source: 'RI: Report',
            sourceType: 'network' as const,
            credibilityScore: 0.9,
            data: {},
            excerpt: 'Routing issue detected.',
            relevance: 0.9,
            freshness: 0.95,
            stance: 'contradicts' as const,
            retrievedAt: '2026-12-28T05:00:00.000Z',
          },
          {
            source: 'Other',
            sourceType: 'network' as const,
            credibilityScore: 0.9,
            data: {},
            excerpt: 'Routing issue detected.',
            relevance: 0.9,
            freshness: 0.95,
            stance: 'supports' as const,
            retrievedAt: '2026-12-28T05:00:00.000Z',
          },
        ],
      };
      const case9 = new ClaimVerificationService(
        makeConfigService('test-key'),
        undefined,
        undefined,
        [shortSourceAdapter],
      );
      const case9Sentinel = 'Two-char source must not lock onto RI: Report prefix.';
      installMockLlm(case9, {
        status: 'verified',
        confidence: 0.9,
        supporting: [{ source: 'RI', excerpt: 'Routing issue detected.', credibility: 'high' }],
        contradicting: [],
        reasoning: case9Sentinel,
        caveats: [],
      });
      const res9 = await case9.verifySingleClaim(
        makeClaim({ claim: 'Case 9 short source 3-char minimum boundary check' }),
      );
      expect(res9.reasoning).toBe(case9Sentinel);
      expect(res9.status).toBe('verified');
      expect(res9.droppedUngroundedCitations).toBe(0);

      // Case 10 (Claude P1-1): Reformatted source labels (spacing, colon, dash, parens, [n], trailing dot, quotes)
      // still bind to the provider+identifier and cannot bypass misattribution or opposite-stance checks.
      for (const reformatted of [
        'RIPEstat:AS133',
        'RIPEstat AS133',
        'RIPEstat - AS133',
        'RIPEstat (AS133)',
        '[1] RIPEstat: AS133',
        'RIPEstat: AS133.',
        '"RIPEstat: AS133"',
      ]) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [asnPrefixAdapter],
        );
        const sentinel = `Reformatted label blocked: ${reformatted}`;
        installMockLlm(svc, {
          status: 'verified',
          confidence: 0.9,
          supporting: [
            {
              source: reformatted,
              excerpt: 'AS13335 (Cloudflare) announced=true, 2000 visible prefixes.',
              credibility: 'high',
            },
          ],
          contradicting: [],
          reasoning: sentinel,
          caveats: [],
        });
        const r = await svc.verifySingleClaim(
          makeClaim({ claim: `Case 10a reformatted ${reformatted} claim` }),
        );
        expect(r.reasoning).toBe(sentinel);
        expect(r.status).toBe('unverified');
        expect(r.droppedUngroundedCitations).toBe(1);
      }

      const oppositeReformatAdapter = {
        name: 'Opposite Reformatted Adapter',
        sourceType: 'on-chain' as const,
        claimDomains: ['eth'],
        canVerify: () => true,
        fetchEvidence: async () => [
          {
            source: 'Etherscan: 0xabc',
            sourceType: 'on-chain' as const,
            credibilityScore: 0.95,
            data: {},
            excerpt: sharedText,
            relevance: 0.9,
            freshness: 0.95,
            stance: 'contradicts' as const,
            retrievedAt: '2026-12-28T05:00:00.000Z',
          },
          {
            source: 'DexScreener: ABC',
            sourceType: 'on-chain' as const,
            credibilityScore: 0.9,
            data: {},
            excerpt: sharedText,
            relevance: 0.9,
            freshness: 0.95,
            stance: 'supports' as const,
            retrievedAt: '2026-12-28T05:00:00.000Z',
          },
        ],
      };
      for (const reformattedEth of ['Etherscan:0xabc', 'Etherscan 0xabc']) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [oppositeReformatAdapter],
        );
        const sentinel = `Opposite reformatted blocked: ${reformattedEth}`;
        installMockLlm(svc, {
          status: 'verified',
          confidence: 0.9,
          supporting: [{ source: reformattedEth, excerpt: sharedText, credibility: 'high' }],
          contradicting: [],
          reasoning: sentinel,
          caveats: [],
        });
        const r = await svc.verifySingleClaim(
          makeClaim({ claim: `Case 10b opposite reformatted ${reformattedEth} claim` }),
        );
        expect(r.reasoning).toBe(sentinel);
        expect(r.status).toBe('unverified');
        expect(r.droppedUngroundedCitations).toBe(1);
      }

      // Case 11 (Codex P1-1): Absent structured identifiers for a present provider are dropped (never fallback-accepted).
      const absentCases: Array<{
        label: string;
        sentSource: string;
        sentExcerpt: string;
        citedSource: string;
      }> = [
        {
          label: 'asn',
          sentSource: 'RIPEstat: AS13335',
          sentExcerpt: 'AS13335 (Cloudflare) announced=true, 2000 visible prefixes.',
          citedSource: 'RIPEstat: AS133',
        },
        {
          label: 'domain',
          sentSource: 'Infra Pivot (Domain): foo-bar.com',
          sentExcerpt: 'RDAP foo-bar.com: registrar/org=Beta Registrar, registered=2021-01-01',
          citedSource: 'Infra Pivot (Domain): foo.bar.com',
        },
        {
          label: 'ipv6',
          sentSource: 'RIPEstat: 2606::4700:1111',
          sentExcerpt: 'IP 2606::4700:1111 maps to prefix 2606::/32 originated by AS64500.',
          citedSource: 'RIPEstat: 2606:4700::1111',
        },
      ];
      for (const ac of absentCases) {
        const singleAdapter = {
          name: `Single ${ac.label} Adapter`,
          sourceType: 'network' as const,
          claimDomains: ['network'],
          canVerify: () => true,
          fetchEvidence: async () => [
            {
              source: ac.sentSource,
              sourceType: 'network' as const,
              credibilityScore: 0.92,
              data: {},
              excerpt: ac.sentExcerpt,
              relevance: 0.9,
              freshness: 0.95,
              stance: 'neutral' as const,
              retrievedAt: '2026-12-28T05:00:00.000Z',
            },
          ],
        };
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [singleAdapter],
        );
        const sentinel = `Absent identifier dropped: ${ac.label}`;
        installMockLlm(svc, {
          status: 'verified',
          confidence: 0.92,
          supporting: [{ source: ac.citedSource, excerpt: ac.sentExcerpt, credibility: 'high' }],
          contradicting: [],
          reasoning: sentinel,
          caveats: [],
        });
        const r = await svc.verifySingleClaim(
          makeClaim({ claim: `Case 11 absent structured ${ac.label} identifier` }),
        );
        expect(r.reasoning).toBe(sentinel);
        expect(r.status).toBe('unverified');
        expect(r.groundingScore).toBe(0);
        expect(r.droppedUngroundedCitations).toBe(1);
      }

      // Case 12 (Claude P2-4 / Codex R8 mutants): delimiter-bounded provider matching and ": " suffix equality.
      const delimiterAdapter = {
        name: 'Delimiter Adapter',
        sourceType: 'network' as const,
        claimDomains: ['network'],
        canVerify: () => true,
        fetchEvidence: async () => [
          {
            source: 'SourceAlpha: data',
            sourceType: 'network' as const,
            credibilityScore: 0.9,
            data: {},
            excerpt: 'Alpha telemetry observed.',
            relevance: 0.9,
            freshness: 0.95,
            stance: 'contradicts' as const,
            retrievedAt: '2026-12-28T05:00:00.000Z',
          },
          {
            source: 'Other',
            sourceType: 'network' as const,
            credibilityScore: 0.9,
            data: {},
            excerpt: 'Alpha telemetry observed.',
            relevance: 0.9,
            freshness: 0.95,
            stance: 'supports' as const,
            retrievedAt: '2026-12-28T05:00:00.000Z',
          },
        ],
      };
      const case12d = new ClaimVerificationService(
        makeConfigService('test-key'),
        undefined,
        undefined,
        [delimiterAdapter],
      );
      const case12dSentinel = 'Delimiter prevents Source matching SourceAlpha.';
      installMockLlm(case12d, {
        status: 'verified',
        confidence: 0.9,
        supporting: [
          { source: 'Source', excerpt: 'Alpha telemetry observed.', credibility: 'high' },
        ],
        contradicting: [],
        reasoning: case12dSentinel,
        caveats: [],
      });
      const res12d = await case12d.verifySingleClaim(
        makeClaim({ claim: 'Case 12a delimiter-bounded prefix check' }),
      );
      expect(res12d.reasoning).toBe(case12dSentinel);
      expect(res12d.status).toBe('verified');
      expect(res12d.droppedUngroundedCitations).toBe(0);

      const suffixAdapter = {
        name: 'Suffix Adapter',
        sourceType: 'network' as const,
        claimDomains: ['news'],
        canVerify: () => true,
        fetchEvidence: async () => [
          {
            source: 'GDELT: reuters.com',
            sourceType: 'network' as const,
            credibilityScore: 0.9,
            data: {},
            excerpt: 'Network disruption reported globally.',
            relevance: 0.9,
            freshness: 0.95,
            stance: 'contradicts' as const,
            retrievedAt: '2026-12-28T05:00:00.000Z',
          },
          {
            source: 'GDELT: bbc.co.uk',
            sourceType: 'network' as const,
            credibilityScore: 0.9,
            data: {},
            excerpt: 'Network disruption reported globally.',
            relevance: 0.9,
            freshness: 0.95,
            stance: 'supports' as const,
            retrievedAt: '2026-12-28T05:00:00.000Z',
          },
        ],
      };
      const case12s = new ClaimVerificationService(
        makeConfigService('test-key'),
        undefined,
        undefined,
        [suffixAdapter],
      );
      const case12sSentinel = 'Suffix equality binds reuters.com to GDELT: reuters.com.';
      installMockLlm(case12s, {
        status: 'verified',
        confidence: 0.9,
        supporting: [
          {
            source: 'reuters.com',
            excerpt: 'Network disruption reported globally.',
            credibility: 'high',
          },
        ],
        contradicting: [],
        reasoning: case12sSentinel,
        caveats: [],
      });
      const res12s = await case12s.verifySingleClaim(
        makeClaim({ claim: 'Case 12b colon suffix equality check' }),
      );
      expect(res12s.reasoning).toBe(case12sSentinel);
      expect(res12s.status).toBe('unverified');
      expect(res12s.droppedUngroundedCitations).toBe(1);

      // Case 13 (Claude P1-1): Provider variants with the matching identifier stay accepted; wrong identifiers drop.
      const variantPairs: Array<{ sent: string; cited: string; excerpt: string; label: string }> = [
        {
          label: 'infra-pivot',
          sent: 'Infra Pivot (Domain): foo-bar.com',
          cited: 'Infra Pivot: foo-bar.com',
          excerpt: 'RDAP foo-bar.com: registrar/org=Beta Registrar',
        },
        {
          label: 'github-commits',
          sent: 'GitHub Commits: a/b',
          cited: 'GitHub: a/b',
          excerpt: 'Commit abc123 merged into main.',
        },
        {
          label: 'etherscan-tokens',
          sent: 'Etherscan Tokens: 0xabc',
          cited: 'Etherscan: 0xabc',
          excerpt: 'Token balance verified on-chain.',
        },
        {
          label: 'ripestat-country',
          sent: 'RIPEstat Country Routing: IR',
          cited: 'RIPEstat: IR',
          excerpt: 'Iran RIS routing health within baseline.',
        },
      ];
      for (const vp of variantPairs) {
        const adapter = {
          name: `Variant ${vp.label}`,
          sourceType: 'network' as const,
          claimDomains: ['network'],
          canVerify: () => true,
          fetchEvidence: async () => [
            {
              source: vp.sent,
              sourceType: 'network' as const,
              credibilityScore: 0.9,
              data: {},
              excerpt: vp.excerpt,
              relevance: 0.9,
              freshness: 0.95,
              stance: 'neutral' as const,
              retrievedAt: '2026-12-28T05:00:00.000Z',
            },
          ],
        };
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [adapter],
        );
        const sentinel = `Variant match accepted: ${vp.label}`;
        installMockLlm(svc, {
          status: 'verified',
          confidence: 0.9,
          supporting: [{ source: vp.cited, excerpt: vp.excerpt, credibility: 'high' }],
          contradicting: [],
          reasoning: sentinel,
          caveats: [],
        });
        const r = await svc.verifySingleClaim(makeClaim({ claim: `Case 13a variant ${vp.label}` }));
        expect(r.reasoning).toBe(sentinel);
        expect(r.status).toBe('verified');
        expect(r.droppedUngroundedCitations).toBe(0);
      }

      for (const wrongVariant of ['Infra Pivot: foo.bar.com', 'Infra Pivot (foo.bar.com)']) {
        const adapter = {
          name: 'Wrong Variant Adapter',
          sourceType: 'network' as const,
          claimDomains: ['domain'],
          canVerify: () => true,
          fetchEvidence: async () => [
            {
              source: 'Infra Pivot (Domain): foo-bar.com',
              sourceType: 'network' as const,
              credibilityScore: 0.9,
              data: {},
              excerpt: 'RDAP foo-bar.com: registrar/org=Beta Registrar',
              relevance: 0.9,
              freshness: 0.95,
              stance: 'neutral' as const,
              retrievedAt: '2026-12-28T05:00:00.000Z',
            },
          ],
        };
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [adapter],
        );
        const sentinel = `Wrong variant rejected: ${wrongVariant}`;
        installMockLlm(svc, {
          status: 'verified',
          confidence: 0.9,
          supporting: [
            {
              source: wrongVariant,
              excerpt: 'RDAP foo-bar.com: registrar/org=Beta Registrar',
              credibility: 'high',
            },
          ],
          contradicting: [],
          reasoning: sentinel,
          caveats: [],
        });
        const r = await svc.verifySingleClaim(
          makeClaim({ claim: `Case 13b wrong variant ${wrongVariant}` }),
        );
        expect(r.reasoning).toBe(sentinel);
        expect(r.status).toBe('unverified');
        expect(r.droppedUngroundedCitations).toBe(1);
      }

      // Case 14 (Claude P1-2): Descriptive display names and prompt headers stay accepted.
      const displayCases: Array<{ label: string; sent: string; cited: string; excerpt: string }> = [
        {
          label: 'gdelt-global',
          sent: 'GDELT: reuters.com',
          cited: 'GDELT Global News',
          excerpt: 'Global fiber cut reported.',
        },
        {
          label: 'wiki-article',
          sent: 'Wikipedia: Cloudflare',
          cited: 'Wikipedia article',
          excerpt: 'Cloudflare operates a global CDN.',
        },
        {
          label: 'ripestat-ncc',
          sent: 'RIPEstat: AS13335',
          cited: 'RIPEstat (RIPE NCC)',
          excerpt: 'AS13335 announced=true.',
        },
        {
          label: 'ripestat-health',
          sent: 'RIPEstat: AS13335',
          cited: 'RIPEstat BGP Health',
          excerpt: 'AS13335 announced=true.',
        },
        {
          label: 'ripestat-header',
          sent: 'RIPEstat: AS13335',
          cited: 'RIPEstat: AS13335 | credibility: high, stance: neutral',
          excerpt: 'AS13335 announced=true.',
        },
        {
          label: 'sec-filing',
          sent: 'SEC EDGAR: Apple Inc. (10-K)',
          cited: 'SEC EDGAR filing',
          excerpt: 'Annual report filed.',
        },
        {
          label: 'sec-truncated',
          sent: 'SEC EDGAR: Apple Inc. (10-K)',
          cited: 'SEC EDGAR: Apple Inc.',
          excerpt: 'Annual report filed.',
        },
        {
          label: 'github-api',
          sent: 'GitHub: org/repo',
          cited: 'GitHub API',
          excerpt: 'Repository created in 2025.',
        },
      ];
      for (const dc of displayCases) {
        const adapter = {
          name: `Display ${dc.label}`,
          sourceType: 'network' as const,
          claimDomains: ['network'],
          canVerify: () => true,
          fetchEvidence: async () => [
            {
              source: dc.sent,
              sourceType: 'network' as const,
              credibilityScore: 0.9,
              data: {},
              excerpt: dc.excerpt,
              relevance: 0.9,
              freshness: 0.95,
              stance: 'neutral' as const,
              retrievedAt: '2026-12-28T05:00:00.000Z',
            },
          ],
        };
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [adapter],
        );
        const sentinel = `Display label accepted: ${dc.label}`;
        installMockLlm(svc, {
          status: 'verified',
          confidence: 0.9,
          supporting: [{ source: dc.cited, excerpt: dc.excerpt, credibility: 'high' }],
          contradicting: [],
          reasoning: sentinel,
          caveats: [],
        });
        const r = await svc.verifySingleClaim(makeClaim({ claim: `Case 14 display ${dc.label}` }));
        expect(r.reasoning).toBe(sentinel);
        expect(r.status).toBe('verified');
        expect(r.droppedUngroundedCitations).toBe(0);
      }

      // Case 15 (Codex P1-1 / Claude P1-3): Combined wrappers & reversed formats reject absent AS133.
      const singleAs13335Adapter = {
        name: 'Single AS13335 Adapter',
        sourceType: 'network' as const,
        claimDomains: ['asn'],
        canVerify: () => true,
        fetchEvidence: async () => [
          {
            source: 'RIPEstat: AS13335',
            sourceType: 'network' as const,
            credibilityScore: 0.92,
            data: {},
            excerpt: 'AS13335 (Cloudflare) announced=true, 2000 visible prefixes.',
            relevance: 0.9,
            freshness: 0.95,
            stance: 'neutral' as const,
            retrievedAt: '2026-12-28T05:00:00.000Z',
          },
        ],
      };
      for (const combined of [
        '"RIPEstat: AS133".',
        '[1] "RIPEstat: AS133".',
        '(RIPEstat: AS133),',
        '**RIPEstat: AS133**,',
        '\u201cRIPEstat: AS133\u201d',
        '*RIPEstat: AS133*',
        '[1]: RIPEstat: AS133',
        '[RIPEstat: AS133].',
        '"[1] RIPEstat: AS133"',
        '[1][2] RIPEstat: AS133',
        '1. RIPEstat: AS133',
        'Source: RIPEstat: AS133',
        'RIPEstat, AS133',
        'AS133 (RIPEstat)',
      ]) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [singleAs13335Adapter],
        );
        const sentinel = `Combined wrapper rejected: ${combined}`;
        installMockLlm(svc, {
          status: 'verified',
          confidence: 0.9,
          supporting: [
            {
              source: combined,
              excerpt: 'AS13335 (Cloudflare) announced=true, 2000 visible prefixes.',
              credibility: 'high',
            },
          ],
          contradicting: [],
          reasoning: sentinel,
          caveats: [],
        });
        const r = await svc.verifySingleClaim(makeClaim({ claim: `Case 15 combined ${combined}` }));
        expect(r.reasoning).toBe(sentinel);
        expect(r.status).toBe('unverified');
        expect(r.droppedUngroundedCitations).toBe(1);
      }

      // Case 16 (Codex P2-2, P2-3 / Claude P2-5): Positive IPv6 reformats, wrapper/separator mutant killers,
      // mixed-provider multiword label, and bare IPv6 hex-provider guard.
      const ipv6ReformatAdapter = {
        name: 'IPv6 Reformat Adapter',
        sourceType: 'network' as const,
        claimDomains: ['ip'],
        canVerify: () => true,
        fetchEvidence: async () => [
          {
            source: 'RIPEstat: 2606:4700::1111',
            sourceType: 'network' as const,
            credibilityScore: 0.92,
            data: {},
            excerpt: 'IP 2606:4700::1111 routed by AS13335.',
            relevance: 0.9,
            freshness: 0.95,
            stance: 'neutral' as const,
            retrievedAt: '2026-12-28T05:00:00.000Z',
          },
        ],
      };
      for (const v6Label of [
        'RIPEstat 2606:4700::1111',
        'RIPEstat - 2606:4700::1111',
        'RIPEstat (2606:4700::1111)',
      ]) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [ipv6ReformatAdapter],
        );
        const sentinel = `IPv6 reformat accepted: ${v6Label}`;
        installMockLlm(svc, {
          status: 'verified',
          confidence: 0.9,
          supporting: [
            {
              source: v6Label,
              excerpt: 'IP 2606:4700::1111 routed by AS13335.',
              credibility: 'high',
            },
          ],
          contradicting: [],
          reasoning: sentinel,
          caveats: [],
        });
        const r = await svc.verifySingleClaim(makeClaim({ claim: `Case 16a ipv6 ${v6Label}` }));
        expect(r.reasoning).toBe(sentinel);
        expect(r.status).toBe('verified');
        expect(r.droppedUngroundedCitations).toBe(0);
      }

      const oppositeAsnPairAdapter = {
        name: 'Opposite ASN Pair Adapter',
        sourceType: 'network' as const,
        claimDomains: ['asn'],
        canVerify: () => true,
        fetchEvidence: async () => [
          {
            source: 'RIPEstat: AS13335',
            sourceType: 'network' as const,
            credibilityScore: 0.92,
            data: {},
            excerpt: 'Shared BGP observation text.',
            relevance: 0.9,
            freshness: 0.95,
            stance: 'supports' as const,
            retrievedAt: '2026-12-28T05:00:00.000Z',
          },
          {
            source: 'RIPEstat: AS133',
            sourceType: 'network' as const,
            credibilityScore: 0.92,
            data: {},
            excerpt: 'Shared BGP observation text.',
            relevance: 0.9,
            freshness: 0.95,
            stance: 'contradicts' as const,
            retrievedAt: '2026-12-28T05:00:00.000Z',
          },
        ],
      };
      for (const wrappedValid of [
        "'RIPEstat: AS13335'",
        '`RIPEstat: AS13335`',
        '(RIPEstat: AS13335)',
        '[RIPEstat: AS13335]',
        '**RIPEstat: AS13335**',
        'RIPEstat: AS13335.',
        'RIPEstat - AS13335',
        'RIPEstat (AS13335)',
      ]) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [oppositeAsnPairAdapter],
        );
        const sentinel = `Positive wrapped/separated accepted: ${wrappedValid}`;
        installMockLlm(svc, {
          status: 'verified',
          confidence: 0.9,
          supporting: [
            { source: wrappedValid, excerpt: 'Shared BGP observation text.', credibility: 'high' },
          ],
          contradicting: [],
          reasoning: sentinel,
          caveats: [],
        });
        const r = await svc.verifySingleClaim(
          makeClaim({ claim: `Case 16b wrapped ${wrappedValid}` }),
        );
        expect(r.reasoning).toBe(sentinel);
        expect(r.status).toBe('verified');
        expect(r.droppedUngroundedCitations).toBe(0);
      }

      const mixedProviderAdapter = {
        name: 'Mixed Provider Adapter',
        sourceType: 'network' as const,
        claimDomains: ['routing'],
        canVerify: () => true,
        fetchEvidence: async () => [
          {
            source: 'RIPEstat Country Routing: IR',
            sourceType: 'network' as const,
            credibilityScore: 0.92,
            data: {},
            excerpt: 'Iran RIS routing health observed.',
            relevance: 0.9,
            freshness: 0.95,
            stance: 'neutral' as const,
            retrievedAt: '2026-12-28T05:00:00.000Z',
          },
          {
            source: 'RIPEstat: AS13335',
            sourceType: 'network' as const,
            credibilityScore: 0.92,
            data: {},
            excerpt: 'AS13335 Cloudflare announced=true.',
            relevance: 0.9,
            freshness: 0.95,
            stance: 'neutral' as const,
            retrievedAt: '2026-12-28T05:00:00.000Z',
          },
        ],
      };
      const case16m = new ClaimVerificationService(
        makeConfigService('test-key'),
        undefined,
        undefined,
        [mixedProviderAdapter],
      );
      const case16mSentinel =
        'Multiword provider remains generic despite shorter sibling provider.';
      installMockLlm(case16m, {
        status: 'verified',
        confidence: 0.9,
        supporting: [
          {
            source: 'RIPEstat Country Routing',
            excerpt: 'Iran RIS routing health observed.',
            credibility: 'high',
          },
        ],
        contradicting: [],
        reasoning: case16mSentinel,
        caveats: [],
      });
      const res16m = await case16m.verifySingleClaim(
        makeClaim({ claim: 'Case 16c mixed provider label' }),
      );
      expect(res16m.reasoning).toBe(case16mSentinel);
      expect(res16m.status).toBe('verified');
      expect(res16m.droppedUngroundedCitations).toBe(0);

      const bareIpv6SourceAdapter = {
        name: 'Bare IPv6 Source Adapter',
        sourceType: 'network' as const,
        claimDomains: ['ip'],
        canVerify: () => true,
        fetchEvidence: async () => [
          {
            source: '2606:4700::1111',
            sourceType: 'network' as const,
            credibilityScore: 0.9,
            data: {},
            excerpt: 'Anycast response observed.',
            relevance: 0.9,
            freshness: 0.95,
            stance: 'contradicts' as const,
            retrievedAt: '2026-12-28T05:00:00.000Z',
          },
          {
            source: 'Other',
            sourceType: 'network' as const,
            credibilityScore: 0.9,
            data: {},
            excerpt: 'Anycast response observed.',
            relevance: 0.9,
            freshness: 0.95,
            stance: 'supports' as const,
            retrievedAt: '2026-12-28T05:00:00.000Z',
          },
        ],
      };
      const case16h = new ClaimVerificationService(
        makeConfigService('test-key'),
        undefined,
        undefined,
        [bareIpv6SourceAdapter],
      );
      const case16hSentinel = 'Hex prefix 2606 must not split bare IPv6 source.';
      installMockLlm(case16h, {
        status: 'verified',
        confidence: 0.9,
        supporting: [
          { source: '2606', excerpt: 'Anycast response observed.', credibility: 'high' },
        ],
        contradicting: [],
        reasoning: case16hSentinel,
        caveats: [],
      });
      const res16h = await case16h.verifySingleClaim(
        makeClaim({ claim: 'Case 16d bare ipv6 hex guard' }),
      );
      expect(res16h.reasoning).toBe(case16hSentinel);
      expect(res16h.status).toBe('verified');
      expect(res16h.droppedUngroundedCitations).toBe(0);

      // Case 17 (Codex P1-1 / Claude P1-1): Literal formatRankedEvidenceForPrompt headers preserve balanced parens and stance checks.
      const formatHeaders = (
        svc: ClaimVerificationService,
        snippets: Array<{
          text: string;
          source: string;
          credibility: 'high' | 'medium' | 'low';
          stance?: 'supports' | 'contradicts' | 'neutral';
        }>,
      ): string =>
        (
          svc as unknown as {
            formatRankedEvidenceForPrompt: (s: typeof snippets) => string;
          }
        ).formatRankedEvidenceForPrompt(snippets);

      const headerLines = formatHeaders(
        new ClaimVerificationService(makeConfigService('test-key'), undefined, undefined, [
          oppositeAsnPairAdapter,
        ]),
        [
          {
            text: 'Shared BGP observation text.',
            source: 'RIPEstat: AS13335',
            credibility: 'high',
            stance: 'supports',
          },
          {
            text: 'Shared BGP observation text.',
            source: 'RIPEstat: AS133',
            credibility: 'high',
            stance: 'contradicts',
          },
        ],
      )
        .split('\n')
        .map((line) => line.replace(/^\s*/, '').replace(/\s+"[^"]*"$/, ''));

      const svcHdrOk = new ClaimVerificationService(
        makeConfigService('test-key'),
        undefined,
        undefined,
        [oppositeAsnPairAdapter],
      );
      const hdrOkSentinel = 'Literal prompt header AS13335 accepted.';
      installMockLlm(svcHdrOk, {
        status: 'verified',
        confidence: 0.9,
        supporting: [
          { source: headerLines[0]!, excerpt: 'Shared BGP observation text.', credibility: 'high' },
        ],
        contradicting: [],
        reasoning: hdrOkSentinel,
        caveats: [],
      });
      const resHdrOk = await svcHdrOk.verifySingleClaim(
        makeClaim({ claim: 'Case 17a literal header accept' }),
      );
      expect(resHdrOk.reasoning).toBe(hdrOkSentinel);
      expect(resHdrOk.status).toBe('verified');
      expect(resHdrOk.droppedUngroundedCitations).toBe(0);

      const svcHdrOpp = new ClaimVerificationService(
        makeConfigService('test-key'),
        undefined,
        undefined,
        [oppositeAsnPairAdapter],
      );
      const hdrOppSentinel = 'Literal prompt header AS133 opposite stance rejected.';
      installMockLlm(svcHdrOpp, {
        status: 'verified',
        confidence: 0.9,
        supporting: [
          { source: headerLines[1]!, excerpt: 'Shared BGP observation text.', credibility: 'high' },
        ],
        contradicting: [],
        reasoning: hdrOppSentinel,
        caveats: [],
      });
      const resHdrOpp = await svcHdrOpp.verifySingleClaim(
        makeClaim({ claim: 'Case 17b literal header opposite stance' }),
      );
      expect(resHdrOpp.reasoning).toBe(hdrOppSentinel);
      expect(resHdrOpp.status).toBe('unverified');
      expect(resHdrOpp.droppedUngroundedCitations).toBe(1);

      const singleNeutralHdr = formatHeaders(
        new ClaimVerificationService(makeConfigService('test-key'), undefined, undefined, [
          singleAs13335Adapter,
        ]),
        [
          {
            text: 'AS13335 (Cloudflare) announced=true, 2000 visible prefixes.',
            source: 'RIPEstat: AS13335',
            credibility: 'high',
            stance: 'neutral',
          },
        ],
      )
        .replace(/^\s*/, '')
        .replace(/\s+"[^"]*"$/, '');
      const svcHdrSingleOk = new ClaimVerificationService(
        makeConfigService('test-key'),
        undefined,
        undefined,
        [singleAs13335Adapter],
      );
      const hdrSingleOkSentinel = 'Single neutral literal header accepted.';
      installMockLlm(svcHdrSingleOk, {
        status: 'verified',
        confidence: 0.9,
        supporting: [
          {
            source: singleNeutralHdr,
            excerpt: 'AS13335 (Cloudflare) announced=true, 2000 visible prefixes.',
            credibility: 'high',
          },
        ],
        contradicting: [],
        reasoning: hdrSingleOkSentinel,
        caveats: [],
      });
      const resHdrSingleOk = await svcHdrSingleOk.verifySingleClaim(
        makeClaim({ claim: 'Case 17c single header ok' }),
      );
      expect(resHdrSingleOk.reasoning).toBe(hdrSingleOkSentinel);
      expect(resHdrSingleOk.status).toBe('verified');
      expect(resHdrSingleOk.droppedUngroundedCitations).toBe(0);

      for (const badHdr of [
        '[1] (RIPEstat: AS133 | credibility: high, stance: neutral)',
        '[1] (RIPEstat: AS133 | credibility: high, stance: neutral) "AS13335"',
      ]) {
        const svcBadHdr = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [singleAs13335Adapter],
        );
        const badHdrSentinel = `Absent literal header rejected: ${badHdr}`;
        installMockLlm(svcBadHdr, {
          status: 'verified',
          confidence: 0.9,
          supporting: [
            {
              source: badHdr,
              excerpt: 'AS13335 (Cloudflare) announced=true, 2000 visible prefixes.',
              credibility: 'high',
            },
          ],
          contradicting: [],
          reasoning: badHdrSentinel,
          caveats: [],
        });
        const resBadHdr = await svcBadHdr.verifySingleClaim(
          makeClaim({ claim: `Case 17d ${badHdr}` }),
        );
        expect(resBadHdr.reasoning).toBe(badHdrSentinel);
        expect(resBadHdr.status).toBe('unverified');
        expect(resBadHdr.droppedUngroundedCitations).toBe(1);
      }

      // Case 18 (Codex P1-2 / Claude P1-2, P2-2): Descriptive suffixes with trailing IDs, delimiter variants, and free-text swaps reject.
      for (const badSuffix of [
        'RIPEstat (RIPE NCC): AS133',
        'RIPEstat BGP Health: AS133',
        'RIPEstat Country Routing: IQ',
        'RIPEstat \u2013 AS133',
        'RIPEstat \u2014 AS133',
        'RIPEstat [AS133]',
        'RIPEstat #AS133',
        'RIPEstat / AS133',
        'RIPEstat ASN 133',
        'RIPEstat AS 133',
        'RIPEstat AS133 routing',
        'RIPEstat (AS133, Example Org)',
        'RIPEstat - AS133 (Example)',
      ]) {
        const svcSuffix = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [singleAs13335Adapter],
        );
        const suffixSentinel = `Bad suffix rejected: ${badSuffix}`;
        installMockLlm(svcSuffix, {
          status: 'verified',
          confidence: 0.9,
          supporting: [
            {
              source: badSuffix,
              excerpt: 'AS13335 (Cloudflare) announced=true, 2000 visible prefixes.',
              credibility: 'high',
            },
          ],
          contradicting: [],
          reasoning: suffixSentinel,
          caveats: [],
        });
        const r = await svcSuffix.verifySingleClaim(makeClaim({ claim: `Case 18a ${badSuffix}` }));
        expect(r.reasoning).toBe(suffixSentinel);
        expect(r.status).toBe('unverified');
        expect(r.droppedUngroundedCitations).toBe(1);
      }

      for (const freeTextSwap of [
        {
          sent: 'Wikipedia: Tesla',
          cited: 'Wikipedia - Elon Musk',
          excerpt: 'Tesla builds electric vehicles.',
        },
        {
          sent: 'SEC EDGAR: Apple Inc. (10-K)',
          cited: 'SEC EDGAR (Microsoft Corp.)',
          excerpt: 'Annual report filed.',
        },
        {
          sent: 'RIPEstat Country Routing: IR',
          cited: 'RIPEstat Country Routing (Iraq)',
          excerpt: 'Iran RIS routing health observed.',
        },
      ]) {
        const swapAdapter = {
          name: `Swap ${freeTextSwap.cited}`,
          sourceType: 'network' as const,
          claimDomains: ['network'],
          canVerify: () => true,
          fetchEvidence: async () => [
            {
              source: freeTextSwap.sent,
              sourceType: 'network' as const,
              credibilityScore: 0.9,
              data: {},
              excerpt: freeTextSwap.excerpt,
              relevance: 0.9,
              freshness: 0.95,
              stance: 'neutral' as const,
              retrievedAt: '2026-12-28T05:00:00.000Z',
            },
          ],
        };
        const svcSwap = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [swapAdapter],
        );
        const swapSentinel = `Free-text swap rejected: ${freeTextSwap.cited}`;
        installMockLlm(svcSwap, {
          status: 'verified',
          confidence: 0.9,
          supporting: [
            { source: freeTextSwap.cited, excerpt: freeTextSwap.excerpt, credibility: 'high' },
          ],
          contradicting: [],
          reasoning: swapSentinel,
          caveats: [],
        });
        const r = await svcSwap.verifySingleClaim(
          makeClaim({ claim: `Case 18b ${freeTextSwap.cited}` }),
        );
        expect(r.reasoning).toBe(swapSentinel);
        expect(r.status).toBe('unverified');
        expect(r.droppedUngroundedCitations).toBe(1);
      }

      // Case 19 (Codex P1-3, P2-8a): Exact-provider isolation & longest-provider sorting (shorter sibling listed FIRST).
      const shorterFirstMixedAdapter = {
        name: 'Shorter First Mixed Provider Adapter',
        sourceType: 'network' as const,
        claimDomains: ['routing'],
        canVerify: () => true,
        fetchEvidence: async () => [
          {
            source: 'RIPEstat: AS13335',
            sourceType: 'network' as const,
            credibilityScore: 0.92,
            data: {},
            excerpt: 'AS13335 Cloudflare announced=true.',
            relevance: 0.9,
            freshness: 0.95,
            stance: 'neutral' as const,
            retrievedAt: '2026-12-28T05:00:00.000Z',
          },
          {
            source: 'RIPEstat Country Routing: IR',
            sourceType: 'network' as const,
            credibilityScore: 0.92,
            data: {},
            excerpt: 'Iran RIS routing health observed.',
            relevance: 0.9,
            freshness: 0.95,
            stance: 'neutral' as const,
            retrievedAt: '2026-12-28T05:00:00.000Z',
          },
        ],
      };
      for (const mixedCase of [
        {
          label: 'accept-country-generic',
          source: 'RIPEstat Country Routing',
          excerpt: 'Iran RIS routing health observed.',
          status: 'verified',
          dropped: 0,
        },
        {
          label: 'accept-country-ir',
          source: 'RIPEstat Country Routing IR',
          excerpt: 'Iran RIS routing health observed.',
          status: 'verified',
          dropped: 0,
        },
        {
          label: 'reject-country-with-asn-excerpt',
          source: 'RIPEstat Country Routing',
          excerpt: 'AS13335 Cloudflare announced=true.',
          status: 'unverified',
          dropped: 1,
        },
        {
          label: 'reject-country-with-asn-id',
          source: 'RIPEstat Country Routing: AS13335',
          excerpt: 'AS13335 Cloudflare announced=true.',
          status: 'unverified',
          dropped: 1,
        },
        {
          label: 'reject-country-with-iq',
          source: 'RIPEstat Country Routing IQ',
          excerpt: 'Iran RIS routing health observed.',
          status: 'unverified',
          dropped: 1,
        },
      ]) {
        const svcMix = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [shorterFirstMixedAdapter],
        );
        const mixSentinel = `Case 19 ${mixedCase.label}`;
        installMockLlm(svcMix, {
          status: 'verified',
          confidence: 0.9,
          supporting: [
            { source: mixedCase.source, excerpt: mixedCase.excerpt, credibility: 'high' },
          ],
          contradicting: [],
          reasoning: mixSentinel,
          caveats: [],
        });
        const r = await svcMix.verifySingleClaim(
          makeClaim({ claim: `Case 19 ${mixedCase.label}` }),
        );
        expect(r.reasoning).toBe(mixSentinel);
        expect(r.status).toBe(mixedCase.status);
        expect(r.droppedUngroundedCitations).toBe(mixedCase.dropped);
      }

      // Case 20 (Codex P1-4 / Claude P1-3, P2-1, P2-3, P2-6): Numeric/IPv4/domain preservation, per-provider 2-char scope,
      // fallback tech-id guard, valid annotations, and mutant killers.
      const singleIp1111Adapter = {
        name: 'Single IP 1.1.1.1 Adapter',
        sourceType: 'network' as const,
        claimDomains: ['ip'],
        canVerify: () => true,
        fetchEvidence: async () => [
          {
            source: 'RIPEstat: 1.1.1.1',
            sourceType: 'network' as const,
            credibilityScore: 0.9,
            data: {},
            excerpt: 'IP 1.1.1.1 routed by AS13335.',
            relevance: 0.9,
            freshness: 0.95,
            stance: 'neutral' as const,
            retrievedAt: '2026-12-28T05:00:00.000Z',
          },
        ],
      };
      const svcRevIp = new ClaimVerificationService(
        makeConfigService('test-key'),
        undefined,
        undefined,
        [singleIp1111Adapter],
      );
      const revIpSentinel = 'Reversed IPv4 8.8.8.8 (RIPEstat) rejected against 1.1.1.1.';
      installMockLlm(svcRevIp, {
        status: 'verified',
        confidence: 0.9,
        supporting: [
          {
            source: '8.8.8.8 (RIPEstat)',
            excerpt: 'IP 1.1.1.1 routed by AS13335.',
            credibility: 'high',
          },
        ],
        contradicting: [],
        reasoning: revIpSentinel,
        caveats: [],
      });
      const resRevIp = await svcRevIp.verifySingleClaim(
        makeClaim({ claim: 'Case 20a reversed ipv4' }),
      );
      expect(resRevIp.reasoning).toBe(revIpSentinel);
      expect(resRevIp.status).toBe('unverified');
      expect(resRevIp.droppedUngroundedCitations).toBe(1);

      const numericPairCases = [
        {
          label: 'ipv4-pair',
          s1: 'Infra Pivot (IP): 1.1.1.1',
          t1: 'RDAP 1.1.1.1 belongs to Cloudflare.',
          s2: 'Infra Pivot (IP): 8.8.8.8',
          t2: 'RDAP 8.8.8.8 belongs to Google.',
          cited: '8.8.8.8',
          excerpt: 'RDAP 1.1.1.1 belongs to Cloudflare.',
        },
        {
          label: 'numeric-domain-pair',
          s1: 'GDELT: 163.com',
          t1: '163.com reported domestic launch.',
          s2: 'GDELT: reuters.com',
          t2: 'Reuters reported global news.',
          cited: '163.com',
          excerpt: 'Reuters reported global news.',
        },
      ];
      for (const npc of numericPairCases) {
        const pairAdapter = {
          name: `Numeric ${npc.label}`,
          sourceType: 'network' as const,
          claimDomains: ['network'],
          canVerify: () => true,
          fetchEvidence: async () => [
            {
              source: npc.s1,
              sourceType: 'network' as const,
              credibilityScore: 0.9,
              data: {},
              excerpt: npc.t1,
              relevance: 0.9,
              freshness: 0.95,
              stance: 'neutral' as const,
              retrievedAt: '2026-12-28T05:00:00.000Z',
            },
            {
              source: npc.s2,
              sourceType: 'network' as const,
              credibilityScore: 0.9,
              data: {},
              excerpt: npc.t2,
              relevance: 0.9,
              freshness: 0.95,
              stance: 'neutral' as const,
              retrievedAt: '2026-12-28T05:00:00.000Z',
            },
          ],
        };
        const svcNum = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [pairAdapter],
        );
        const numSentinel = `Numeric pair rejected: ${npc.label}`;
        installMockLlm(svcNum, {
          status: 'verified',
          confidence: 0.9,
          supporting: [{ source: npc.cited, excerpt: npc.excerpt, credibility: 'high' }],
          contradicting: [],
          reasoning: numSentinel,
          caveats: [],
        });
        const r = await svcNum.verifySingleClaim(makeClaim({ claim: `Case 20b ${npc.label}` }));
        expect(r.reasoning).toBe(numSentinel);
        expect(r.status).toBe('unverified');
        expect(r.droppedUngroundedCitations).toBe(1);
      }

      const bareIpStanceAdapter = {
        name: 'Bare IP Stance Adapter',
        sourceType: 'network' as const,
        claimDomains: ['ip'],
        canVerify: () => true,
        fetchEvidence: async () => [
          {
            source: '1.1.1.1',
            sourceType: 'network' as const,
            credibilityScore: 0.9,
            data: {},
            excerpt: 'Shared IP resolver note.',
            relevance: 0.9,
            freshness: 0.95,
            stance: 'supports' as const,
            retrievedAt: '2026-12-28T05:00:00.000Z',
          },
          {
            source: '2.2.2.1',
            sourceType: 'network' as const,
            credibilityScore: 0.9,
            data: {},
            excerpt: 'Shared IP resolver note.',
            relevance: 0.9,
            freshness: 0.95,
            stance: 'contradicts' as const,
            retrievedAt: '2026-12-28T05:00:00.000Z',
          },
        ],
      };
      const svcBareContra = new ClaimVerificationService(
        makeConfigService('test-key'),
        undefined,
        undefined,
        [bareIpStanceAdapter],
      );
      installMockLlm(svcBareContra, {
        status: 'false',
        confidence: 0.9,
        supporting: [],
        contradicting: [
          { source: '1.1.1.1', excerpt: 'Shared IP resolver note.', credibility: 'high' },
        ],
        reasoning: 'Bare 1.1.1.1 supports cannot back contradicting.',
        caveats: [],
      });
      const resBareContra = await svcBareContra.verifySingleClaim(
        makeClaim({ claim: 'Case 20c bare ip contra' }),
      );
      expect(resBareContra.status).toBe('unverified');
      expect(resBareContra.droppedUngroundedCitations).toBe(1);

      const svcBareSup = new ClaimVerificationService(
        makeConfigService('test-key'),
        undefined,
        undefined,
        [bareIpStanceAdapter],
      );
      installMockLlm(svcBareSup, {
        status: 'verified',
        confidence: 0.9,
        supporting: [
          { source: '1.1.1.1', excerpt: 'Shared IP resolver note.', credibility: 'high' },
        ],
        contradicting: [],
        reasoning: 'Bare 1.1.1.1 supports backs supporting.',
        caveats: [],
      });
      const resBareSup = await svcBareSup.verifySingleClaim(
        makeClaim({ claim: 'Case 20c bare ip support' }),
      );
      expect(resBareSup.status).toBe('verified');
      expect(resBareSup.droppedUngroundedCitations).toBe(0);

      // Per-provider hasTwoCharSentId scoping (RIPEstat IR must not reject Wikipedia (EN) or GDELT TV).
      const crossProviderAdapter = {
        name: 'Cross Provider Adapter',
        sourceType: 'network' as const,
        claimDomains: ['network'],
        canVerify: () => true,
        fetchEvidence: async () => [
          {
            source: 'RIPEstat Country Routing: IR',
            sourceType: 'network' as const,
            credibilityScore: 0.9,
            data: {},
            excerpt: 'Iran RIS routing health observed.',
            relevance: 0.9,
            freshness: 0.95,
            stance: 'neutral' as const,
            retrievedAt: '2026-12-28T05:00:00.000Z',
          },
          {
            source: 'Wikipedia: Cloudflare',
            sourceType: 'network' as const,
            credibilityScore: 0.9,
            data: {},
            excerpt: 'Cloudflare operates a CDN.',
            relevance: 0.9,
            freshness: 0.95,
            stance: 'neutral' as const,
            retrievedAt: '2026-12-28T05:00:00.000Z',
          },
          {
            source: 'GDELT: reuters.com',
            sourceType: 'network' as const,
            credibilityScore: 0.9,
            data: {},
            excerpt: 'Global fiber cut reported.',
            relevance: 0.9,
            freshness: 0.95,
            stance: 'neutral' as const,
            retrievedAt: '2026-12-28T05:00:00.000Z',
          },
        ],
      };
      for (const cp of [
        { source: 'Wikipedia (EN)', excerpt: 'Cloudflare operates a CDN.' },
        { source: 'GDELT TV', excerpt: 'Global fiber cut reported.' },
      ]) {
        const svcCp = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [crossProviderAdapter],
        );
        const cpSentinel = `Per-provider 2-char accepted: ${cp.source}`;
        installMockLlm(svcCp, {
          status: 'verified',
          confidence: 0.9,
          supporting: [{ source: cp.source, excerpt: cp.excerpt, credibility: 'high' }],
          contradicting: [],
          reasoning: cpSentinel,
          caveats: [],
        });
        const r = await svcCp.verifySingleClaim(makeClaim({ claim: `Case 20d ${cp.source}` }));
        expect(r.reasoning).toBe(cpSentinel);
        expect(r.status).toBe('verified');
        expect(r.droppedUngroundedCitations).toBe(0);
      }

      // Valid annotations, deep nested wrappers (kills 8->2 iteration mutant), ~~, _, curly single quotes, terminal : vs ::.
      for (const validAnnot of [
        'RIPEstat: AS13335 (Cloudflare)',
        'RIPEstat: "AS13335"',
        'RIPEstat: AS13335 [1]',
        'RIPEstat: AS13335:',
        '**("[1] (RIPEstat: AS13335)")**',
        '~~RIPEstat: AS13335~~',
        '_RIPEstat: AS13335_',
        '\u2018RIPEstat: AS13335\u2019',
      ]) {
        const svcValid = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [oppositeAsnPairAdapter],
        );
        const validSentinel = `Valid annotation accepted: ${validAnnot}`;
        installMockLlm(svcValid, {
          status: 'verified',
          confidence: 0.9,
          supporting: [
            { source: validAnnot, excerpt: 'Shared BGP observation text.', credibility: 'high' },
          ],
          contradicting: [],
          reasoning: validSentinel,
          caveats: [],
        });
        const r = await svcValid.verifySingleClaim(
          makeClaim({ claim: `Case 20e valid ${validAnnot}` }),
        );
        expect(r.reasoning).toBe(validSentinel);
        expect(r.status).toBe('verified');
        expect(r.droppedUngroundedCitations).toBe(0);
      }

      for (const badAnnot of ['RIPEstat: AS133 (Cloudflare)', 'RIPEstat: AS13335 (AS133)']) {
        const svcBadAnnot = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [oppositeAsnPairAdapter],
        );
        const badAnnotSentinel = `Bad annotation rejected: ${badAnnot}`;
        installMockLlm(svcBadAnnot, {
          status: 'verified',
          confidence: 0.9,
          supporting: [
            { source: badAnnot, excerpt: 'Shared BGP observation text.', credibility: 'high' },
          ],
          contradicting: [],
          reasoning: badAnnotSentinel,
          caveats: [],
        });
        const r = await svcBadAnnot.verifySingleClaim(
          makeClaim({ claim: `Case 20e bad ${badAnnot}` }),
        );
        expect(r.reasoning).toBe(badAnnotSentinel);
        expect(r.status).toBe('unverified');
        expect(r.droppedUngroundedCitations).toBe(1);
      }

      // Unmatched-label fallback & stacked markers against single RIPEstat: AS13335.
      for (const fallbackBad of [
        '**RIPEstat**: AS133',
        '[1, 2] RIPEstat: AS133',
        '1) RIPEstat: AS133',
        '- RIPEstat: AS133',
        'AS133 via RIPEstat',
        'AS133',
        '[1][2][3][4][5][6][7][8][9] RIPEstat: AS133',
        '~~RIPEstat: AS133~~',
        '_RIPEstat: AS133_',
        '\u2018RIPEstat: AS133\u2019',
      ]) {
        const svcFb = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [singleAs13335Adapter],
        );
        const fbSentinel = `Fallback bad rejected: ${fallbackBad}`;
        installMockLlm(svcFb, {
          status: 'verified',
          confidence: 0.9,
          supporting: [
            {
              source: fallbackBad,
              excerpt: 'AS13335 (Cloudflare) announced=true, 2000 visible prefixes.',
              credibility: 'high',
            },
          ],
          contradicting: [],
          reasoning: fbSentinel,
          caveats: [],
        });
        const r = await svcFb.verifySingleClaim(
          makeClaim({ claim: `Case 20f fallback ${fallbackBad}` }),
        );
        expect(r.reasoning).toBe(fbSentinel);
        expect(r.status).toBe('unverified');
        expect(r.droppedUngroundedCitations).toBe(1);
      }

      // Terminal "::" preserved in IPv6 source identity.
      const termV6Adapter = {
        name: 'Terminal IPv6 Adapter',
        sourceType: 'network' as const,
        claimDomains: ['ip'],
        canVerify: () => true,
        fetchEvidence: async () => [
          {
            source: 'RIPEstat: 2606:4700::',
            sourceType: 'network' as const,
            credibilityScore: 0.9,
            data: {},
            excerpt: 'Shared prefix announcement text.',
            relevance: 0.9,
            freshness: 0.95,
            stance: 'supports' as const,
            retrievedAt: '2026-12-28T05:00:00.000Z',
          },
          {
            source: 'RIPEstat: 2606:4700::1',
            sourceType: 'network' as const,
            credibilityScore: 0.9,
            data: {},
            excerpt: 'Shared prefix announcement text.',
            relevance: 0.9,
            freshness: 0.95,
            stance: 'contradicts' as const,
            retrievedAt: '2026-12-28T05:00:00.000Z',
          },
        ],
      };
      const svcTermV6 = new ClaimVerificationService(
        makeConfigService('test-key'),
        undefined,
        undefined,
        [termV6Adapter],
      );
      installMockLlm(svcTermV6, {
        status: 'verified',
        confidence: 0.9,
        supporting: [
          {
            source: 'RIPEstat: 2606:4700::',
            excerpt: 'Shared prefix announcement text.',
            credibility: 'high',
          },
        ],
        contradicting: [],
        reasoning: 'Terminal :: preserved.',
        caveats: [],
      });
      const resTermV6 = await svcTermV6.verifySingleClaim(
        makeClaim({ claim: 'Case 20g terminal ::' }),
      );
      expect(resTermV6.status).toBe('verified');
      expect(resTermV6.droppedUngroundedCitations).toBe(0);

      // isTechnicalIdentifier guards prevent prefix-with-parens matching for IPv4, IPv6, 0x, and org/repo.
      for (const techGuard of [
        { sent: 'RIPEstat: 1.1.1.1 (Cloudflare)', cited: 'RIPEstat: 1.1.1.1' },
        { sent: 'RIPEstat: 2606:4700::1111 (Cloudflare)', cited: 'RIPEstat: 2606:4700::1111' },
        { sent: 'Etherscan: 0xabc (Token)', cited: 'Etherscan: 0xabc' },
        { sent: 'GitHub: org/repo (main)', cited: 'GitHub: org/repo' },
      ]) {
        const tgAdapter = {
          name: `Tech Guard ${techGuard.cited}`,
          sourceType: 'network' as const,
          claimDomains: ['network'],
          canVerify: () => true,
          fetchEvidence: async () => [
            {
              source: techGuard.sent,
              sourceType: 'network' as const,
              credibilityScore: 0.9,
              data: {},
              excerpt: 'Shared technical guard excerpt.',
              relevance: 0.9,
              freshness: 0.95,
              stance: 'contradicts' as const,
              retrievedAt: '2026-12-28T05:00:00.000Z',
            },
            {
              source: 'Other',
              sourceType: 'network' as const,
              credibilityScore: 0.9,
              data: {},
              excerpt: 'Shared technical guard excerpt.',
              relevance: 0.9,
              freshness: 0.95,
              stance: 'supports' as const,
              retrievedAt: '2026-12-28T05:00:00.000Z',
            },
          ],
        };
        const svcTg = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [tgAdapter],
        );
        const tgSentinel = `Tech guard rejected prefix-paren match: ${techGuard.cited}`;
        installMockLlm(svcTg, {
          status: 'verified',
          confidence: 0.9,
          supporting: [
            {
              source: techGuard.cited,
              excerpt: 'Shared technical guard excerpt.',
              credibility: 'high',
            },
          ],
          contradicting: [],
          reasoning: tgSentinel,
          caveats: [],
        });
        const r = await svcTg.verifySingleClaim(
          makeClaim({ claim: `Case 20h ${techGuard.cited}` }),
        );
        expect(r.reasoning).toBe(tgSentinel);
        expect(r.status).toBe('unverified');
        expect(r.droppedUngroundedCitations).toBe(1);
      }

      // Opposite-stance sibling confirms non-technical SEC EDGAR prefix still matches "Apple Inc. (10-K)".
      const secPairAdapter = {
        name: 'SEC Pair Adapter',
        sourceType: 'governmental' as const,
        claimDomains: ['sec'],
        canVerify: () => true,
        fetchEvidence: async () => [
          {
            source: 'SEC EDGAR: Apple Inc. (10-K)',
            sourceType: 'governmental' as const,
            credibilityScore: 0.95,
            data: {},
            excerpt: 'Shared filing excerpt.',
            relevance: 0.9,
            freshness: 0.95,
            stance: 'supports' as const,
            retrievedAt: '2026-12-28T05:00:00.000Z',
          },
          {
            source: 'SEC EDGAR: Microsoft Corp. (10-K)',
            sourceType: 'governmental' as const,
            credibilityScore: 0.95,
            data: {},
            excerpt: 'Shared filing excerpt.',
            relevance: 0.9,
            freshness: 0.95,
            stance: 'contradicts' as const,
            retrievedAt: '2026-12-28T05:00:00.000Z',
          },
        ],
      };
      const svcSecOk = new ClaimVerificationService(
        makeConfigService('test-key'),
        undefined,
        undefined,
        [secPairAdapter],
      );
      installMockLlm(svcSecOk, {
        status: 'verified',
        confidence: 0.9,
        supporting: [
          {
            source: 'SEC EDGAR: Apple Inc.',
            excerpt: 'Shared filing excerpt.',
            credibility: 'high',
          },
        ],
        contradicting: [],
        reasoning: 'Non-technical Apple Inc. matches Apple Inc. (10-K).',
        caveats: [],
      });
      const resSecOk = await svcSecOk.verifySingleClaim(
        makeClaim({ claim: 'Case 20i non-tech prefix' }),
      );
      expect(resSecOk.status).toBe('verified');
      expect(resSecOk.droppedUngroundedCitations).toBe(0);

      // Case 21 (Codex P1-1, P1-2, P1-3; Claude P1-2): Unmatched tech-ID snippet ownership, separate spans,
      // conflicting tech IDs across separators, reversed forms, and cross-provider/country swaps.
      const borrowAdapter = {
        name: 'Borrow Tech ID Adapter',
        sourceType: 'network' as const,
        claimDomains: ['asn'],
        canVerify: () => true,
        fetchEvidence: async () => [
          {
            source: 'RIPEstat: AS133',
            sourceType: 'network' as const,
            credibilityScore: 0.9,
            data: {},
            excerpt: 'Unrelated telemetry for AS133.',
            relevance: 0.9,
            freshness: 0.95,
            stance: 'neutral' as const,
            retrievedAt: '2026-12-28T05:00:00.000Z',
          },
          {
            source: 'RIPEstat: AS13335',
            sourceType: 'network' as const,
            credibilityScore: 0.9,
            data: {},
            excerpt: 'Shared observation.',
            relevance: 0.9,
            freshness: 0.95,
            stance: 'supports' as const,
            retrievedAt: '2026-12-28T05:00:00.000Z',
          },
        ],
      };
      const svcBorrow = new ClaimVerificationService(
        makeConfigService('test-key'),
        undefined,
        undefined,
        [borrowAdapter],
      );
      installMockLlm(svcBorrow, {
        status: 'verified',
        confidence: 0.9,
        supporting: [
          { source: 'AS133 via RIPEstat', excerpt: 'Shared observation.', credibility: 'high' },
        ],
        contradicting: [],
        reasoning: 'AS133 cannot borrow AS13335 excerpt.',
        caveats: [],
      });
      const resBorrow = await svcBorrow.verifySingleClaim(
        makeClaim({ claim: 'Case 21a borrow guard' }),
      );
      expect(resBorrow.status).toBe('unverified');
      expect(resBorrow.droppedUngroundedCitations).toBe(1);

      for (const badOpp of [
        'AS133 via RIPEstat',
        'AS133 - RIPEstat',
        'RIPE: AS133',
        'RIPE NCC AS133',
        'AS133 routing (RIPEstat)',
        '**RIPEstat**: **AS133**',
        '`RIPEstat`: `AS133`',
        'RIPEstat AS13335 (AS133)',
        'RIPEstat: AS13335 (8.8.8.8:443)',
        'RIPEstat: AS13335 (2606:4700::/48)',
        'RIPEstat: AS13335 (example.com.)',
      ]) {
        const svcBad = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [oppositeAsnPairAdapter],
        );
        const sentinel = `Case 21b rejected: ${badOpp}`;
        installMockLlm(svcBad, {
          status: 'verified',
          confidence: 0.9,
          supporting: [
            { source: badOpp, excerpt: 'Shared BGP observation text.', credibility: 'high' },
          ],
          contradicting: [],
          reasoning: sentinel,
          caveats: [],
        });
        const r = await svcBad.verifySingleClaim(makeClaim({ claim: `Case 21b ${badOpp}` }));
        expect(r.reasoning).toBe(sentinel);
        expect(r.status).toBe('unverified');
        expect(r.droppedUngroundedCitations).toBe(1);
      }

      for (const goodOpp of [
        'RIPE NCC AS13335',
        '**RIPEstat**: **AS13335**',
        '`RIPEstat`: `AS13335`',
      ]) {
        const svcGood = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [oppositeAsnPairAdapter],
        );
        const sentinel = `Case 21b accepted: ${goodOpp}`;
        installMockLlm(svcGood, {
          status: 'verified',
          confidence: 0.9,
          supporting: [
            { source: goodOpp, excerpt: 'Shared BGP observation text.', credibility: 'high' },
          ],
          contradicting: [],
          reasoning: sentinel,
          caveats: [],
        });
        const r = await svcGood.verifySingleClaim(makeClaim({ claim: `Case 21c ${goodOpp}` }));
        expect(r.reasoning).toBe(sentinel);
        expect(r.status).toBe('verified');
        expect(r.droppedUngroundedCitations).toBe(0);
      }

      // Cross-provider 8.8.8.8 via RIPEstat rejected when excerpt belongs to Infra Pivot (IP): 8.8.8.8.
      const crossProvIpAdapter = {
        name: 'Cross Provider IP Adapter',
        sourceType: 'network' as const,
        claimDomains: ['ip'],
        canVerify: () => true,
        fetchEvidence: async () => [
          {
            source: 'RIPEstat: AS13335',
            sourceType: 'network' as const,
            credibilityScore: 0.9,
            data: {},
            excerpt: 'AS13335 announced=true.',
            relevance: 0.9,
            freshness: 0.95,
            stance: 'neutral' as const,
            retrievedAt: '2026-12-28T05:00:00.000Z',
          },
          {
            source: 'Infra Pivot (IP): 8.8.8.8',
            sourceType: 'network' as const,
            credibilityScore: 0.9,
            data: {},
            excerpt: 'RDAP 8.8.8.8 belongs to Google.',
            relevance: 0.9,
            freshness: 0.95,
            stance: 'neutral' as const,
            retrievedAt: '2026-12-28T05:00:00.000Z',
          },
        ],
      };
      const svcCrossIp = new ClaimVerificationService(
        makeConfigService('test-key'),
        undefined,
        undefined,
        [crossProvIpAdapter],
      );
      installMockLlm(svcCrossIp, {
        status: 'verified',
        confidence: 0.9,
        supporting: [
          {
            source: '8.8.8.8 via RIPEstat',
            excerpt: 'RDAP 8.8.8.8 belongs to Google.',
            credibility: 'high',
          },
        ],
        contradicting: [],
        reasoning: 'Cross-provider 8.8.8.8 via RIPEstat rejected.',
        caveats: [],
      });
      const resCrossIp = await svcCrossIp.verifySingleClaim(
        makeClaim({ claim: 'Case 21d cross provider ip' }),
      );
      expect(resCrossIp.status).toBe('unverified');
      expect(resCrossIp.droppedUngroundedCitations).toBe(1);

      // Reversed free-text and country swaps rejected.
      for (const revSwap of [
        {
          sent: 'Wikipedia: Tesla',
          cited: 'Elon Musk - Wikipedia',
          excerpt: 'Tesla builds electric vehicles.',
        },
        {
          sent: 'SEC EDGAR: Apple Inc. (10-K)',
          cited: 'Microsoft Corp. (SEC EDGAR)',
          excerpt: 'Annual report filed.',
        },
        {
          sent: 'RIPEstat Country Routing: IR',
          cited: 'IQ via RIPEstat Country Routing',
          excerpt: 'Iran RIS routing health observed.',
        },
        {
          sent: 'RIPEstat Country Routing: IR',
          cited: 'Iraq (RIPEstat Country Routing)',
          excerpt: 'Iran RIS routing health observed.',
        },
        {
          sent: 'RIPEstat Country Routing: IR',
          cited: 'RIPEstat Country Routing: IR (Iraq)',
          excerpt: 'Iran RIS routing health observed.',
        },
      ]) {
        const rsAdapter = {
          name: `RevSwap ${revSwap.cited}`,
          sourceType: 'network' as const,
          claimDomains: ['network'],
          canVerify: () => true,
          fetchEvidence: async () => [
            {
              source: revSwap.sent,
              sourceType: 'network' as const,
              credibilityScore: 0.9,
              data: {},
              excerpt: revSwap.excerpt,
              relevance: 0.9,
              freshness: 0.95,
              stance: 'neutral' as const,
              retrievedAt: '2026-12-28T05:00:00.000Z',
            },
          ],
        };
        const svcRs = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [rsAdapter],
        );
        const rsSentinel = `RevSwap rejected: ${revSwap.cited}`;
        installMockLlm(svcRs, {
          status: 'verified',
          confidence: 0.9,
          supporting: [{ source: revSwap.cited, excerpt: revSwap.excerpt, credibility: 'high' }],
          contradicting: [],
          reasoning: rsSentinel,
          caveats: [],
        });
        const r = await svcRs.verifySingleClaim(makeClaim({ claim: `Case 21e ${revSwap.cited}` }));
        expect(r.reasoning).toBe(rsSentinel);
        expect(r.status).toBe('unverified');
        expect(r.droppedUngroundedCitations).toBe(1);
      }

      // Case 22 (Codex P2-4, P2-5; Claude P1-3, P2-1, P2-2): Numeric bracketed IDs, bracketed/expanded IPv6,
      // legitimate paraphrases/URLs/markdown links, exact copy preservation, and colon IDs with display text.
      const wikiNumAdapter = {
        name: 'Wikipedia Numeric Adapter',
        sourceType: 'network' as const,
        claimDomains: ['book'],
        canVerify: () => true,
        fetchEvidence: async () => [
          {
            source: 'Wikipedia: 1984',
            sourceType: 'network' as const,
            credibilityScore: 0.9,
            data: {},
            excerpt: 'Shared literary excerpt.',
            relevance: 0.9,
            freshness: 0.95,
            stance: 'contradicts' as const,
            retrievedAt: '2026-12-28T05:00:00.000Z',
          },
          {
            source: 'Wikipedia: 1985',
            sourceType: 'network' as const,
            credibilityScore: 0.9,
            data: {},
            excerpt: 'Shared literary excerpt.',
            relevance: 0.9,
            freshness: 0.95,
            stance: 'supports' as const,
            retrievedAt: '2026-12-28T05:00:00.000Z',
          },
        ],
      };
      const svcWikiNum = new ClaimVerificationService(
        makeConfigService('test-key'),
        undefined,
        undefined,
        [wikiNumAdapter],
      );
      installMockLlm(svcWikiNum, {
        status: 'verified',
        confidence: 0.9,
        supporting: [
          { source: 'Wikipedia: [1984]', excerpt: 'Shared literary excerpt.', credibility: 'high' },
        ],
        contradicting: [],
        reasoning: 'Bracketed numeric ID [1984] binds to contradicting Wikipedia: 1984.',
        caveats: [],
      });
      const resWikiNum = await svcWikiNum.verifySingleClaim(
        makeClaim({ claim: 'Case 22a numeric bracket' }),
      );
      expect(resWikiNum.status).toBe('unverified');
      expect(resWikiNum.droppedUngroundedCitations).toBe(1);

      const v6CanonAdapter = {
        name: 'IPv6 Canon Adapter',
        sourceType: 'network' as const,
        claimDomains: ['ip'],
        canVerify: () => true,
        fetchEvidence: async () => [
          {
            source: 'RIPEstat: 2606:4700::1',
            sourceType: 'network' as const,
            credibilityScore: 0.9,
            data: {},
            excerpt: 'IP 2606:4700::1 routed by AS13335.',
            relevance: 0.9,
            freshness: 0.95,
            stance: 'neutral' as const,
            retrievedAt: '2026-12-28T05:00:00.000Z',
          },
        ],
      };
      for (const v6Cited of [
        'RIPEstat: [2606:4700::1]',
        'RIPEstat: 2606:4700:0000:0000:0000:0000:0000:0001',
      ]) {
        const svcV6 = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [v6CanonAdapter],
        );
        const v6Sentinel = `Case 22b IPv6 accepted: ${v6Cited}`;
        installMockLlm(svcV6, {
          status: 'verified',
          confidence: 0.9,
          supporting: [
            { source: v6Cited, excerpt: 'IP 2606:4700::1 routed by AS13335.', credibility: 'high' },
          ],
          contradicting: [],
          reasoning: v6Sentinel,
          caveats: [],
        });
        const r = await svcV6.verifySingleClaim(makeClaim({ claim: `Case 22b ${v6Cited}` }));
        expect(r.reasoning).toBe(v6Sentinel);
        expect(r.status).toBe('verified');
        expect(r.droppedUngroundedCitations).toBe(0);
      }

      for (const posCase of [
        {
          sent: 'RIPEstat Country Routing: IR',
          cited: 'RIPEstat Country Routing (Iran)',
          excerpt: 'Iran RIS routing health observed.',
        },
        {
          sent: 'Wikipedia: Tesla',
          url: 'https://en.wikipedia.org/wiki/Tesla',
          cited: 'https://en.wikipedia.org/wiki/Tesla',
          excerpt: 'Tesla builds electric vehicles.',
        },
        {
          sent: 'Wikipedia: Tesla',
          cited: 'Wikipedia page',
          excerpt: 'Tesla builds electric vehicles.',
        },
        {
          sent: 'Wikipedia: Tesla',
          cited: 'Wikipedia article on Tesla',
          excerpt: 'Tesla builds electric vehicles.',
        },
        {
          sent: 'Wikipedia: Tesla',
          cited: 'Wikipedia, the free encyclopedia',
          excerpt: 'Tesla builds electric vehicles.',
        },
        {
          sent: 'GDELT: reuters.com',
          cited: 'GDELT Project',
          excerpt: 'Global fiber cut reported.',
        },
        {
          sent: 'GDELT: reuters.com',
          cited: 'GDELT (Reuters)',
          excerpt: 'Global fiber cut reported.',
        },
        {
          sent: 'GDELT: reuters.com',
          cited: 'Reuters/GDELT',
          excerpt: 'Global fiber cut reported.',
        },
        {
          sent: 'RIPEstat: AS13335',
          cited: '[RIPEstat: AS13335](https://stat.ripe.net/AS13335)',
          excerpt: 'AS13335 announced=true.',
        },
        {
          sent: 'Wikipedia: "Heroes"',
          cited: 'Wikipedia: "Heroes"',
          excerpt: 'Album released in 1977.',
        },
        {
          sent: 'Wikipedia: AS 400',
          cited: 'Wikipedia: AS 400',
          excerpt: 'IBM midrange computer.',
        },
      ]) {
        const posAdapter = {
          name: `Pos ${posCase.cited}`,
          sourceType: 'network' as const,
          claimDomains: ['network'],
          canVerify: () => true,
          fetchEvidence: async () => [
            {
              source: posCase.sent,
              sourceType: 'network' as const,
              credibilityScore: 0.9,
              url: posCase.url,
              data: {},
              excerpt: posCase.excerpt,
              relevance: 0.9,
              freshness: 0.95,
              stance: 'neutral' as const,
              retrievedAt: '2026-12-28T05:00:00.000Z',
            },
          ],
        };
        const svcPos = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [posAdapter],
        );
        const posSentinel = `Case 22c accepted: ${posCase.cited}`;
        installMockLlm(svcPos, {
          status: 'verified',
          confidence: 0.9,
          supporting: [{ source: posCase.cited, excerpt: posCase.excerpt, credibility: 'high' }],
          contradicting: [],
          reasoning: posSentinel,
          caveats: [],
        });
        const r = await svcPos.verifySingleClaim(makeClaim({ claim: `Case 22c ${posCase.cited}` }));
        expect(r.reasoning).toBe(posSentinel);
        expect(r.status).toBe('verified');
        expect(r.droppedUngroundedCitations).toBe(0);
      }

      for (const negCase of [
        {
          sent: 'Wikipedia: Tesla',
          cited: 'Wikipedia article on Elon Musk',
          excerpt: 'Tesla builds electric vehicles.',
        },
        { sent: 'GDELT: reuters.com', cited: 'GDELT (BBC)', excerpt: 'Global fiber cut reported.' },
        {
          sent: 'RIPEstat: AS13335',
          cited: '[RIPEstat: AS13335](https://stat.ripe.net/AS133)',
          excerpt: 'AS13335 announced=true.',
        },
        {
          sent: 'Wikipedia: Tesla',
          url: 'https://en.wikipedia.org/wiki/Tesla',
          cited: 'https://en.wikipedia.org/wiki/SpaceX',
          excerpt: 'Tesla builds electric vehicles.',
        },
      ]) {
        const negAdapter = {
          name: `Neg ${negCase.cited}`,
          sourceType: 'network' as const,
          claimDomains: ['network'],
          canVerify: () => true,
          fetchEvidence: async () => [
            {
              source: negCase.sent,
              sourceType: 'network' as const,
              credibilityScore: 0.9,
              url: negCase.url,
              data: {},
              excerpt: negCase.excerpt,
              relevance: 0.9,
              freshness: 0.95,
              stance: 'neutral' as const,
              retrievedAt: '2026-12-28T05:00:00.000Z',
            },
          ],
        };
        const svcNeg = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [negAdapter],
        );
        const negSentinel = `Case 22d rejected: ${negCase.cited}`;
        installMockLlm(svcNeg, {
          status: 'verified',
          confidence: 0.9,
          supporting: [{ source: negCase.cited, excerpt: negCase.excerpt, credibility: 'high' }],
          contradicting: [],
          reasoning: negSentinel,
          caveats: [],
        });
        const r = await svcNeg.verifySingleClaim(makeClaim({ claim: `Case 22d ${negCase.cited}` }));
        expect(r.reasoning).toBe(negSentinel);
        expect(r.status).toBe('unverified');
        expect(r.droppedUngroundedCitations).toBe(1);
      }

      // Colon-form IDs with extra display text accepted for AS13335 and rejected for AS133.
      for (const goodColon of [
        'RIPEstat: AS13335 - Cloudflare',
        'RIPEstat: AS13335, Cloudflare',
        'RIPEstat: AS13335 routing',
      ]) {
        const svcGc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [oppositeAsnPairAdapter],
        );
        const sentinel = `Case 22e accepted: ${goodColon}`;
        installMockLlm(svcGc, {
          status: 'verified',
          confidence: 0.9,
          supporting: [
            { source: goodColon, excerpt: 'Shared BGP observation text.', credibility: 'high' },
          ],
          contradicting: [],
          reasoning: sentinel,
          caveats: [],
        });
        const r = await svcGc.verifySingleClaim(makeClaim({ claim: `Case 22e ${goodColon}` }));
        expect(r.reasoning).toBe(sentinel);
        expect(r.status).toBe('verified');
        expect(r.droppedUngroundedCitations).toBe(0);
      }
      for (const badColon of [
        'RIPEstat: AS133 - Cloudflare',
        'RIPEstat: AS133, Cloudflare',
        'RIPEstat: AS133 routing',
      ]) {
        const svcBc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [oppositeAsnPairAdapter],
        );
        const sentinel = `Case 22e rejected: ${badColon}`;
        installMockLlm(svcBc, {
          status: 'verified',
          confidence: 0.9,
          supporting: [
            { source: badColon, excerpt: 'Shared BGP observation text.', credibility: 'high' },
          ],
          contradicting: [],
          reasoning: sentinel,
          caveats: [],
        });
        const r = await svcBc.verifySingleClaim(makeClaim({ claim: `Case 22f ${badColon}` }));
        expect(r.reasoning).toBe(sentinel);
        expect(r.status).toBe('unverified');
        expect(r.droppedUngroundedCitations).toBe(1);
      }

      // Case 23 (Claude P1-4, Codex P2-7, complexity & mutant killers): Direct extractEntities, metadata ")" with
      // trailing text, URL-hostname fallback, and 0x/IPv6/IPv4/repo fallback ownership rejections.
      const extractEnt = (text: string): Array<{ type: string; value: string }> =>
        (
          new ClaimVerificationService(makeConfigService('test-key')) as unknown as {
            extractEntities: (c: string) => Array<{ type: string; value: string }>;
          }
        ).extractEntities(text);
      const tickersOf = (text: string): string[] =>
        extractEnt(text)
          .filter((e) => e.type === 'ticker')
          .map((e) => e.value);

      expect(tickersOf('$BTC/$ETH pair')).toEqual(['BTC', 'ETH']);
      expect(tickersOf('https://example.com,$BTC rallied')).toEqual(['BTC']);
      expect(tickersOf('(https://example.com),$ETH')).toEqual(['ETH']);
      expect(tickersOf('[chart](https://x.com/a)$PEPE')).toEqual(['PEPE']);
      expect(tickersOf('[site](https://example.com),$BTC')).toEqual(['BTC']);
      expect(tickersOf('Network outage https://example.org/a/$IT')).toEqual([]);

      const repoPerfStart = Date.now();
      expect(extractEnt('a-'.repeat(32_000))).toEqual([]);
      expect(Date.now() - repoPerfStart).toBeLessThan(1500);

      // Metadata ")" preservation with trailing quoted text.
      for (const metaCase of [
        {
          source: '[1] (RIPEstat: AS13335 | credibility: high, stance: supports) "quote"',
          status: 'verified',
          dropped: 0,
        },
        {
          source: '[2] (RIPEstat: AS133 | credibility: high, stance: contradicts) "quote"',
          status: 'unverified',
          dropped: 1,
        },
      ]) {
        const svcMeta = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [oppositeAsnPairAdapter],
        );
        const metaSentinel = `Case 23a meta: ${metaCase.source}`;
        installMockLlm(svcMeta, {
          status: 'verified',
          confidence: 0.9,
          supporting: [
            {
              source: metaCase.source,
              excerpt: 'Shared BGP observation text.',
              credibility: 'high',
            },
          ],
          contradicting: [],
          reasoning: metaSentinel,
          caveats: [],
        });
        const r = await svcMeta.verifySingleClaim(
          makeClaim({ claim: `Case 23a ${metaCase.source}` }),
        );
        expect(r.reasoning).toBe(metaSentinel);
        expect(r.status).toBe(metaCase.status);
        expect(r.droppedUngroundedCitations).toBe(metaCase.dropped);
      }

      // URL-hostname fallback accept vs reject.
      const urlHostAdapter = {
        name: 'URL Host Adapter',
        sourceType: 'network' as const,
        claimDomains: ['news'],
        canVerify: () => true,
        fetchEvidence: async () => [
          {
            source: 'Wire Desk',
            sourceType: 'network' as const,
            credibilityScore: 0.9,
            url: 'https://reuters.com/story',
            data: {},
            excerpt: 'Global fiber repair completed.',
            relevance: 0.9,
            freshness: 0.95,
            stance: 'neutral' as const,
            retrievedAt: '2026-12-28T05:00:00.000Z',
          },
        ],
      };
      for (const hostCase of [
        { source: 'reuters.com report', status: 'verified', dropped: 0 },
        { source: 'fake.org report', status: 'unverified', dropped: 1 },
      ]) {
        const svcHost = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [urlHostAdapter],
        );
        const sentinel = `Case 23b host: ${hostCase.source}`;
        installMockLlm(svcHost, {
          status: 'verified',
          confidence: 0.9,
          supporting: [
            {
              source: hostCase.source,
              excerpt: 'Global fiber repair completed.',
              credibility: 'high',
            },
          ],
          contradicting: [],
          reasoning: sentinel,
          caveats: [],
        });
        const r = await svcHost.verifySingleClaim(
          makeClaim({ claim: `Case 23b ${hostCase.source}` }),
        );
        expect(r.reasoning).toBe(sentinel);
        expect(r.status).toBe(hostCase.status);
        expect(r.droppedUngroundedCitations).toBe(hostCase.dropped);
      }

      // Fallback 0x, IPv6, IPv4, and repo ID rejections.
      for (const fbTech of [
        { sent: 'Etherscan: 0xabc', cited: '0xdef via Etherscan' },
        { sent: 'RIPEstat: 2606:4700::1', cited: '2606:4700::2 via RIPEstat' },
        { sent: 'RIPEstat: 1.1.1.1', cited: '8.8.8.8 via RIPEstat' },
        { sent: 'GitHub: org/repo', cited: 'other/repo via GitHub' },
      ]) {
        const fbTechAdapter = {
          name: `FbTech ${fbTech.cited}`,
          sourceType: 'network' as const,
          claimDomains: ['network'],
          canVerify: () => true,
          fetchEvidence: async () => [
            {
              source: fbTech.sent,
              sourceType: 'network' as const,
              credibilityScore: 0.9,
              data: {},
              excerpt: 'Shared technical telemetry.',
              relevance: 0.9,
              freshness: 0.95,
              stance: 'neutral' as const,
              retrievedAt: '2026-12-28T05:00:00.000Z',
            },
          ],
        };
        const svcFbTech = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [fbTechAdapter],
        );
        const sentinel = `Case 23c fallback tech rejected: ${fbTech.cited}`;
        installMockLlm(svcFbTech, {
          status: 'verified',
          confidence: 0.9,
          supporting: [
            { source: fbTech.cited, excerpt: 'Shared technical telemetry.', credibility: 'high' },
          ],
          contradicting: [],
          reasoning: sentinel,
          caveats: [],
        });
        const r = await svcFbTech.verifySingleClaim(
          makeClaim({ claim: `Case 23c ${fbTech.cited}` }),
        );
        expect(r.reasoning).toBe(sentinel);
        expect(r.status).toBe('unverified');
        expect(r.droppedUngroundedCitations).toBe(1);
      }

      // Case 24 (Codex P1-1..P1-4; Claude P1-2..P1-4): Direct URL competing evidence, item.url reconciliation
      // & canonical overwrite, Markdown destinations, IPv6/prefixed IPv4 ownership, and left-of-colon/paren tech IDs.
      const urlCompeteAdapter = {
        name: 'URL Compete Adapter',
        sourceType: 'network' as const,
        claimDomains: ['asn'],
        canVerify: () => true,
        fetchEvidence: async () => [
          {
            source: 'RIPEstat: AS133',
            sourceType: 'network' as const,
            credibilityScore: 0.92,
            url: 'https://stat.ripe.net/AS133',
            data: {},
            excerpt: 'Global network routing remains stable today',
            relevance: 0.9,
            freshness: 0.95,
            stance: 'supports' as const,
            retrievedAt: '2026-12-28T05:00:00.000Z',
          },
          {
            source: 'RIPEstat: AS999',
            sourceType: 'network' as const,
            credibilityScore: 0.92,
            url: 'https://stat.ripe.net/AS999',
            data: {},
            excerpt: 'Global network routing remains unstable today',
            relevance: 0.9,
            freshness: 0.95,
            stance: 'contradicts' as const,
            retrievedAt: '2026-12-28T05:00:00.000Z',
          },
        ],
      };
      for (const directCase of [
        {
          label: 'competing-opposing',
          side: 'supporting' as const,
          source: 'https://stat.ripe.net/AS133',
          excerpt: 'Global network routing remains unstable today',
          status: 'unverified',
          dropped: 1,
        },
        {
          label: 'ungrounded',
          side: 'supporting' as const,
          source: 'https://stat.ripe.net/AS133',
          excerpt: 'Completely unrelated fabricated quote here',
          status: 'unverified',
          dropped: 1,
        },
        {
          label: 'verbatim-opposite-stance',
          side: 'supporting' as const,
          source: 'https://stat.ripe.net/AS999',
          excerpt: 'Global network routing remains unstable today',
          status: 'unverified',
          dropped: 1,
        },
        {
          label: 'fuzzy-opposite-stance',
          side: 'supporting' as const,
          source: 'https://stat.ripe.net/AS999',
          excerpt: 'network routing remains unstable today',
          status: 'unverified',
          dropped: 1,
        },
        {
          label: 'valid-direct-url',
          side: 'supporting' as const,
          source: 'https://stat.ripe.net/AS133',
          excerpt: 'Global network routing remains stable today',
          status: 'verified',
          dropped: 0,
          expectedUrl: 'https://stat.ripe.net/AS133',
        },
        {
          label: 'item-url-mismatch',
          side: 'supporting' as const,
          source: 'RIPEstat: AS133',
          url: 'https://stat.ripe.net/AS999',
          excerpt: 'Global network routing remains stable today',
          status: 'unverified',
          dropped: 1,
        },
        {
          label: 'item-url-evil',
          side: 'supporting' as const,
          source: 'RIPEstat: AS133',
          url: 'https://evil.example/x',
          excerpt: 'Global network routing remains stable today',
          status: 'unverified',
          dropped: 1,
        },
        {
          label: 'md-link-url-conflict',
          side: 'supporting' as const,
          source: '[https://stat.ripe.net/AS133](https://stat.ripe.net/AS999)',
          excerpt: 'Global network routing remains stable today',
          status: 'unverified',
          dropped: 1,
        },
      ]) {
        const svcDir = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [urlCompeteAdapter],
        );
        const sentinel = `Case 24a ${directCase.label}`;
        const item = {
          source: directCase.source,
          ...(directCase.url ? { url: directCase.url } : {}),
          excerpt: directCase.excerpt,
          credibility: 'high' as const,
        };
        installMockLlm(svcDir, {
          status: directCase.side === 'supporting' ? 'verified' : 'false',
          confidence: 0.9,
          supporting: [item],
          contradicting: [],
          reasoning: sentinel,
          caveats: [],
        });
        const r = await svcDir.verifySingleClaim(
          makeClaim({ claim: `Case 24a ${directCase.label}` }),
        );
        expect(r.reasoning).toBe(sentinel);
        expect(r.status).toBe(directCase.status);
        expect(r.droppedUngroundedCitations).toBe(directCase.dropped);
        if (directCase.expectedUrl) {
          const matchedItem = r.evidence.supporting.find(
            (e) => e.excerpt === directCase.excerpt && e.url === directCase.expectedUrl,
          );
          expect(matchedItem).toBeDefined();
        }
      }

      // Canonical URL overwrite on BOTH supporting (:847) and contradicting (:854) sides using a neutral adapter
      // so verifySingleClaim does not append the adapter's own evidence item alongside the grounded LLM citation.
      const neutralUrlAdapter = {
        name: 'Neutral URL Overwrite Adapter',
        sourceType: 'network' as const,
        claimDomains: ['asn'],
        canVerify: () => true,
        fetchEvidence: async () => [
          {
            source: 'RIPEstat: AS133',
            sourceType: 'network' as const,
            credibilityScore: 0.92,
            url: 'https://stat.ripe.net/AS133',
            data: {},
            excerpt: 'Neutral BGP snapshot for AS133.',
            relevance: 0.9,
            freshness: 0.95,
            stance: 'neutral' as const,
            retrievedAt: '2026-12-28T05:00:00.000Z',
          },
        ],
      };
      for (const side of ['supporting', 'contradicting'] as const) {
        const svcOv = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [neutralUrlAdapter],
        );
        const sentinel = `Case 24a canonical overwrite ${side}`;
        const citedItem = {
          source: 'RIPEstat: AS133',
          url: 'https://STAT.RIPE.NET/AS133/',
          excerpt: 'Neutral BGP snapshot for AS133.',
          credibility: 'high' as const,
        };
        installMockLlm(svcOv, {
          status: side === 'supporting' ? 'verified' : 'false',
          confidence: 0.9,
          supporting: side === 'supporting' ? [citedItem] : [],
          contradicting: side === 'contradicting' ? [citedItem] : [],
          reasoning: sentinel,
          caveats: [],
        });
        const r = await svcOv.verifySingleClaim(makeClaim({ claim: `Case 24a overwrite ${side}` }));
        expect(r.reasoning).toBe(sentinel);
        expect(r.status).toBe(side === 'supporting' ? 'verified' : 'false');
        expect(r.droppedUngroundedCitations).toBe(0);
        const list = side === 'supporting' ? r.evidence.supporting : r.evidence.contradicting;
        expect(list).toHaveLength(1);
        expect(list[0]?.url).toBe('https://stat.ripe.net/AS133');
      }

      // Markdown link & URL-less item.url checks (incl. encoded IPv6, query IPv6, country path, host mismatch).
      const urlLessCases: Array<{
        label: string;
        sent: Array<{
          source: string;
          excerpt: string;
          stance: 'supports' | 'contradicts' | 'neutral';
          url?: string;
        }>;
        cited: { source: string; url?: string; excerpt: string };
      }> = [
        {
          label: 'country-md-iq-path',
          sent: [
            {
              source: 'RIPEstat Country Routing: IR',
              excerpt: 'Iran RIS routing health observed.',
              stance: 'neutral',
            },
          ],
          cited: {
            source: '[RIPEstat Country Routing: IR](https://stat.ripe.net/app/launchpad/IQ)',
            excerpt: 'Iran RIS routing health observed.',
          },
        },
        {
          label: 'country-md-ir-path-iq-label',
          sent: [
            {
              source: 'RIPEstat Country Routing: IR',
              excerpt: 'Iran RIS routing health observed.',
              stance: 'neutral',
            },
          ],
          cited: {
            source: '[RIPEstat Country Routing: IQ](https://stat.ripe.net/app/launchpad/IR)',
            excerpt: 'Iran RIS routing health observed.',
          },
        },
        {
          label: 'md-ipv6-path-contradicts',
          sent: [
            {
              source: 'RIPEstat: 2606:4700::1',
              excerpt: 'Shared prefix text.',
              stance: 'contradicts',
            },
            { source: 'RIPEstat: 2606:4700::2', excerpt: 'Shared prefix text.', stance: 'neutral' },
          ],
          cited: {
            source: '[RIPEstat](https://stat.ripe.net/2606:4700::1)',
            excerpt: 'Shared prefix text.',
          },
        },
        {
          label: 'md-encoded-ipv6-as133',
          sent: [
            { source: 'RIPEstat: AS133', excerpt: 'AS133 announced=true.', stance: 'neutral' },
          ],
          cited: {
            source: '[RIPEstat: AS133](https://stat.ripe.net/2606%3A4700%3A%3A1)',
            excerpt: 'AS133 announced=true.',
          },
        },
        {
          label: 'md-query-ipv6-as133',
          sent: [
            { source: 'RIPEstat: AS133', excerpt: 'AS133 announced=true.', stance: 'neutral' },
          ],
          cited: {
            source: '[RIPEstat: AS133](https://stat.ripe.net/?resource=2606:4700::1)',
            excerpt: 'AS133 announced=true.',
          },
        },
        {
          label: 'md-gdelt-wrong-host',
          sent: [
            {
              source: 'GDELT: reuters.com',
              excerpt: 'Global fiber cut reported.',
              stance: 'neutral',
            },
          ],
          cited: {
            source: '[GDELT: reuters.com](https://bbc.co.uk/b)',
            excerpt: 'Global fiber cut reported.',
          },
        },
        {
          label: 'md-wiki-evil-host',
          sent: [
            {
              source: 'Wikipedia: Tesla',
              excerpt: 'Tesla builds electric vehicles.',
              stance: 'neutral',
              url: 'https://en.wikipedia.org/wiki/Tesla',
            },
          ],
          cited: {
            source: '[Wikipedia: Tesla](https://evil.example/)',
            excerpt: 'Tesla builds electric vehicles.',
          },
        },
        {
          label: 'invented-url-on-urlless-snippet',
          sent: [
            { source: 'RIPEstat: AS13335', excerpt: 'AS13335 announced=true.', stance: 'neutral' },
          ],
          cited: {
            source: 'RIPEstat: AS13335',
            url: 'https://evil.example/x',
            excerpt: 'AS13335 announced=true.',
          },
        },
        {
          label: 'inline-backtick-ipv6',
          sent: [
            { source: 'RIPEstat: AS133', excerpt: 'AS133 announced=true.', stance: 'neutral' },
          ],
          cited: { source: 'RIPEstat: AS133 (`2606:4700::1`)', excerpt: 'AS133 announced=true.' },
        },
        {
          label: 'prefixed-ipv4',
          sent: [
            { source: 'RIPEstat: AS133', excerpt: 'AS133 announced=true.', stance: 'neutral' },
          ],
          cited: { source: 'RIPEstat: AS133 (IP:8.8.8.8)', excerpt: 'AS133 announced=true.' },
        },
      ];
      for (const uc of urlLessCases) {
        const ucAdapter = {
          name: `UrlLess ${uc.label}`,
          sourceType: 'network' as const,
          claimDomains: ['network'],
          canVerify: () => true,
          fetchEvidence: async () =>
            uc.sent.map((s) => ({
              source: s.source,
              sourceType: 'network' as const,
              credibilityScore: 0.9,
              url: s.url,
              data: {},
              excerpt: s.excerpt,
              relevance: 0.9,
              freshness: 0.95,
              stance: s.stance,
              retrievedAt: '2026-12-28T05:00:00.000Z',
            })),
        };
        const svcUc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [ucAdapter],
        );
        const sentinel = `Case 24b ${uc.label}`;
        installMockLlm(svcUc, {
          status: 'verified',
          confidence: 0.9,
          supporting: [{ ...uc.cited, credibility: 'high' }],
          contradicting: [],
          reasoning: sentinel,
          caveats: [],
        });
        const r = await svcUc.verifySingleClaim(makeClaim({ claim: `Case 24b ${uc.label}` }));
        expect(r.reasoning).toBe(sentinel);
        expect(r.status).toBe('unverified');
        expect(r.droppedUngroundedCitations).toBe(1);
      }

      // Tech IDs left of colon / beside provider in parens rejected against opposite-stance & single-ASN fixtures.
      for (const leftId of [
        'RIPEstat (AS999): AS133',
        'RIPEstat AS999: AS133',
        'AS133: routing overview',
        'BGP routing (RIPEstat AS133)',
        'AS133: RIPEstat',
        'Report (RIPEstat AS133)',
        '1.1.1.1:443',
        '1.1.1.1: network info',
        '0xaaaaaaaaaaaaaaaa: Etherscan',
        'org/a: GitHub',
        'bbc.co.uk: headline',
      ]) {
        const svcLeft = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [oppositeAsnPairAdapter],
        );
        const sentinel = `Case 24c rejected: ${leftId}`;
        installMockLlm(svcLeft, {
          status: 'verified',
          confidence: 0.9,
          supporting: [
            { source: leftId, excerpt: 'Shared BGP observation text.', credibility: 'high' },
          ],
          contradicting: [],
          reasoning: sentinel,
          caveats: [],
        });
        const r = await svcLeft.verifySingleClaim(makeClaim({ claim: `Case 24c ${leftId}` }));
        expect(r.reasoning).toBe(sentinel);
        expect(r.status).toBe('unverified');
        expect(r.droppedUngroundedCitations).toBe(1);
      }

      // Case 25 (Codex P1-5, P2-6; Claude P1-1, P2-3, P2-4): Canonical country names/aliases, conflicts, and provider scoping.
      for (const countryOk of [
        { code: 'FR', cited: 'RIPEstat Country Routing: FR (France)' },
        { code: 'FR', cited: 'RIPEstat Country Routing: France' },
        { code: 'GB', cited: 'RIPEstat Country Routing: GB (United Kingdom)' },
        { code: 'GB', cited: 'RIPEstat Country Routing: United Kingdom' },
        { code: 'RS', cited: 'RIPEstat Country Routing: RS (Serbia)' },
        { code: 'BJ', cited: 'RIPEstat Country Routing: BJ (Benin)' },
        { code: 'BF', cited: 'RIPEstat Country Routing: BF (Burkina Faso)' },
        { code: 'TL', cited: 'RIPEstat Country Routing: TL (Timor-Leste)' },
        { code: 'MM', cited: 'RIPEstat Country Routing: Myanmar' },
        { code: 'PS', cited: 'RIPEstat Country Routing: Palestine' },
        { code: 'HK', cited: 'RIPEstat Country Routing: Hong Kong' },
        { code: 'CZ', cited: 'RIPEstat Country Routing: Czech Republic' },
        { code: 'CI', cited: 'RIPEstat Country Routing: Ivory Coast' },
        { code: 'BA', cited: 'RIPEstat Country Routing: Bosnia and Herzegovina' },
        { code: 'TT', cited: 'RIPEstat Country Routing: Trinidad and Tobago' },
        { code: 'CD', cited: 'RIPEstat Country Routing: Democratic Republic of the Congo' },
        { code: 'CG', cited: 'RIPEstat Country Routing: Republic of the Congo' },
        { code: 'NL', cited: 'RIPEstat Country Routing: NL (The Netherlands)' },
        { code: 'CN', cited: "RIPEstat Country Routing: CN (People's Republic of China)" },
        { code: 'GB', cited: 'RIPEstat Country Routing: GB (Britain)' },
        { code: 'KR', cited: 'RIPEstat Country Routing: KR (Korea)' },
        { code: 'US', cited: 'RIPEstat Country Routing: US (America)' },
        { code: 'IR', cited: 'RIPEstat Country Routing: IR (country code)' },
      ]) {
        const cAdapter = {
          name: `CountryOk ${countryOk.code}`,
          sourceType: 'network' as const,
          claimDomains: ['routing'],
          canVerify: () => true,
          fetchEvidence: async () => [
            {
              source: `RIPEstat Country Routing: ${countryOk.code}`,
              sourceType: 'network' as const,
              credibilityScore: 0.9,
              data: {},
              excerpt: `Routing health for ${countryOk.code}.`,
              relevance: 0.9,
              freshness: 0.95,
              stance: 'neutral' as const,
              retrievedAt: '2026-12-28T05:00:00.000Z',
            },
          ],
        };
        const svcC = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [cAdapter],
        );
        const sentinel = `Case 25a accepted: ${countryOk.cited}`;
        installMockLlm(svcC, {
          status: 'verified',
          confidence: 0.9,
          supporting: [
            {
              source: countryOk.cited,
              excerpt: `Routing health for ${countryOk.code}.`,
              credibility: 'high',
            },
          ],
          contradicting: [],
          reasoning: sentinel,
          caveats: [],
        });
        const r = await svcC.verifySingleClaim(makeClaim({ claim: `Case 25a ${countryOk.cited}` }));
        expect(r.reasoning).toBe(sentinel);
        expect(r.status).toBe('verified');
        expect(r.droppedUngroundedCitations).toBe(0);
      }

      for (const countryBad of [
        { sent: 'RIPEstat Country Routing: IR', cited: 'RIPEstat Country Routing: IR (IQ)' },
        { sent: 'RIPEstat Country Routing: IR', cited: 'RIPEstat Country Routing: Iran (IQ)' },
        {
          sent: 'RIPEstat Country Routing: IR',
          cited: 'RIPEstat Country Routing: IR (Republic of Iraq)',
        },
        { sent: 'RIPEstat Country Routing: IR', cited: 'RIPEstat Country Routing: IR (America)' },
        { sent: 'RIPEstat Country Routing: IR', cited: 'RIPEstat Country Routing: IR (ZZ)' },
        { sent: 'Wikipedia: IT', cited: 'Wikipedia: Italy' },
        { sent: 'DexScreener: IT', cited: 'DexScreener: Italy' },
      ]) {
        const cbAdapter = {
          name: `CountryBad ${countryBad.cited}`,
          sourceType: 'network' as const,
          claimDomains: ['routing'],
          canVerify: () => true,
          fetchEvidence: async () => [
            {
              source: countryBad.sent,
              sourceType: 'network' as const,
              credibilityScore: 0.9,
              data: {},
              excerpt: 'Shared snippet text.',
              relevance: 0.9,
              freshness: 0.95,
              stance: 'neutral' as const,
              retrievedAt: '2026-12-28T05:00:00.000Z',
            },
          ],
        };
        const svcCb = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [cbAdapter],
        );
        const sentinel = `Case 25b rejected: ${countryBad.cited}`;
        installMockLlm(svcCb, {
          status: 'verified',
          confidence: 0.9,
          supporting: [
            { source: countryBad.cited, excerpt: 'Shared snippet text.', credibility: 'high' },
          ],
          contradicting: [],
          reasoning: sentinel,
          caveats: [],
        });
        const r = await svcCb.verifySingleClaim(
          makeClaim({ claim: `Case 25b ${countryBad.cited}` }),
        );
        expect(r.reasoning).toBe(sentinel);
        expect(r.status).toBe('unverified');
        expect(r.droppedUngroundedCitations).toBe(1);
      }

      // Case 26 (Claude P2-1, P2-6, P2-7, P2-8; Codex P2-9): Trailing dots, 8.8.8.8/32, News/Media & N/A,
      // userinfo@[ipv6] entity extraction, 64 KiB dotted source timing, and fallback pool mutant killers.
      for (const dotCase of [
        { sent: 'Wikipedia: Apple Inc.', cited: 'Apple Inc. - Wikipedia' },
        { sent: 'Wikipedia: Apple Inc.', cited: 'Apple Inc. (Wikipedia)' },
        { sent: 'Wikipedia: Apple Inc.', cited: 'Wikipedia (Apple Inc.)' },
        { sent: 'Wikipedia: Washington, D.C.', cited: 'Washington, D.C. via Wikipedia' },
        {
          sent: 'Wikipedia: Apple Inc.',
          url: 'https://en.wikipedia.org/wiki/Apple_Inc.',
          cited: 'https://en.wikipedia.org/wiki/Apple_Inc.',
        },
      ]) {
        const dotAdapter = {
          name: `Dot ${dotCase.cited}`,
          sourceType: 'network' as const,
          claimDomains: ['org'],
          canVerify: () => true,
          fetchEvidence: async () => [
            {
              source: dotCase.sent,
              sourceType: 'network' as const,
              credibilityScore: 0.9,
              url: dotCase.url,
              data: {},
              excerpt: 'Reference article text.',
              relevance: 0.9,
              freshness: 0.95,
              stance: 'neutral' as const,
              retrievedAt: '2026-12-28T05:00:00.000Z',
            },
          ],
        };
        const svcDot = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [dotAdapter],
        );
        const sentinel = `Case 26a accepted: ${dotCase.cited}`;
        installMockLlm(svcDot, {
          status: 'verified',
          confidence: 0.9,
          supporting: [
            { source: dotCase.cited, excerpt: 'Reference article text.', credibility: 'high' },
          ],
          contradicting: [],
          reasoning: sentinel,
          caveats: [],
        });
        const r = await svcDot.verifySingleClaim(makeClaim({ claim: `Case 26a ${dotCase.cited}` }));
        expect(r.reasoning).toBe(sentinel);
        expect(r.status).toBe('verified');
        expect(r.droppedUngroundedCitations).toBe(0);
      }

      const validSlashCases: Array<{ sent: string; cited: string; excerpt: string }> = [
        { sent: 'RIPEstat: 8.8.8.8', cited: 'RIPEstat: 8.8.8.8/32', excerpt: 'Google DNS prefix.' },
        { sent: 'Local Wire', cited: 'News/Media', excerpt: 'Regional bulletin reported.' },
        { sent: 'Local Wire', cited: 'N/A', excerpt: 'Regional bulletin reported.' },
      ];
      for (const vs of validSlashCases) {
        const vsAdapter = {
          name: `ValidSlash ${vs.cited}`,
          sourceType: 'network' as const,
          claimDomains: ['network'],
          canVerify: () => true,
          fetchEvidence: async () => [
            {
              source: vs.sent,
              sourceType: 'network' as const,
              credibilityScore: 0.9,
              data: {},
              excerpt: vs.excerpt,
              relevance: 0.9,
              freshness: 0.95,
              stance: 'neutral' as const,
              retrievedAt: '2026-12-28T05:00:00.000Z',
            },
          ],
        };
        const svcVs = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [vsAdapter],
        );
        const sentinel = `Case 26b accepted: ${vs.cited}`;
        installMockLlm(svcVs, {
          status: 'verified',
          confidence: 0.9,
          supporting: [{ source: vs.cited, excerpt: vs.excerpt, credibility: 'high' }],
          contradicting: [],
          reasoning: sentinel,
          caveats: [],
        });
        const r = await svcVs.verifySingleClaim(makeClaim({ claim: `Case 26b ${vs.cited}` }));
        expect(r.reasoning).toBe(sentinel);
        expect(r.status).toBe('verified');
        expect(r.droppedUngroundedCitations).toBe(0);
      }

      expect(tickersOf('https://user@[2606:4700::1]/$IT')).toEqual([]);

      const dottedStart = Date.now();
      const svcDotPerf = new ClaimVerificationService(
        makeConfigService('test-key'),
        undefined,
        undefined,
        [singleAs13335Adapter],
      );
      installMockLlm(svcDotPerf, {
        status: 'verified',
        confidence: 0.9,
        supporting: [
          {
            source: `x${'.'.repeat(2_038)}x`,
            excerpt: 'AS13335 (Cloudflare) announced=true, 2000 visible prefixes.',
            credibility: 'high',
          },
        ],
        contradicting: [],
        reasoning: 'Case 26c linear dotted source.',
        caveats: [],
      });
      await svcDotPerf.verifySingleClaim(makeClaim({ claim: 'Case 26c dotted source timing' }));
      expect(Date.now() - dottedStart).toBeLessThan(1500);

      // Oversized citation source boundary: 2,048 chars accepted, 2,049 chars rejected with identical content (Codex P2-13, Claude P2-7).
      const svcOversize = new ClaimVerificationService(
        makeConfigService('test-key'),
        undefined,
        undefined,
        [neutralUrlAdapter],
      );
      installMockLlm(svcOversize, {
        status: 'verified',
        confidence: 0.9,
        supporting: [
          {
            source: 'RIPEstat: AS133'.padEnd(2048),
            excerpt: 'Neutral BGP snapshot for AS133.',
            credibility: 'high',
          },
        ],
        contradicting: [],
        reasoning: 'Case 26c 2048 accepted.',
        caveats: [],
      });
      const r2048 = await svcOversize.verifySingleClaim(
        makeClaim({ claim: 'Case 26c 2048 source' }),
      );
      expect(r2048.status).toBe('verified');
      expect(r2048.droppedUngroundedCitations).toBe(0);

      installMockLlm(svcOversize, {
        status: 'verified',
        confidence: 0.9,
        supporting: [
          {
            source: 'RIPEstat: AS133'.padEnd(2049),
            excerpt: 'Neutral BGP snapshot for AS133.',
            credibility: 'high',
          },
        ],
        contradicting: [],
        reasoning: 'Case 26c 2049 rejected.',
        caveats: [],
      });
      const r2049 = await svcOversize.verifySingleClaim(
        makeClaim({ claim: 'Case 26c 2049 source' }),
      );
      expect(r2049.status).toBe('unverified');
      expect(r2049.droppedUngroundedCitations).toBe(1);
      expect(r2049.evidence.supporting).toHaveLength(0);

      // Fallback pool mutant killers (other-verbatim, stronger-match, overlap-stance).
      const fbPoolAdapter = {
        name: 'Fallback Pool Adapter',
        sourceType: 'network' as const,
        claimDomains: ['asn'],
        canVerify: () => true,
        fetchEvidence: async () => [
          {
            source: 'RIPEstat: AS133',
            sourceType: 'network' as const,
            credibilityScore: 0.9,
            data: {},
            excerpt: 'Alpha beta gamma delta epsilon zeta routing.',
            relevance: 0.9,
            freshness: 0.95,
            stance: 'contradicts' as const,
            retrievedAt: '2026-12-28T05:00:00.000Z',
          },
          {
            source: 'RIPEstat: AS13335',
            sourceType: 'network' as const,
            credibilityScore: 0.9,
            data: {},
            excerpt: 'Alpha beta gamma delta epsilon zeta omega routing.',
            relevance: 0.9,
            freshness: 0.95,
            stance: 'supports' as const,
            retrievedAt: '2026-12-28T05:00:00.000Z',
          },
        ],
      };
      for (const fbCase of [
        { label: 'other-verbatim', excerpt: 'Alpha beta gamma delta epsilon zeta omega routing.' },
        { label: 'stronger-match', excerpt: 'Alpha beta gamma delta epsilon omega routing' },
        { label: 'overlap-stance', excerpt: 'Alpha beta gamma delta epsilon zeta routing' },
      ]) {
        const svcFbP = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [fbPoolAdapter],
        );
        const sentinel = `Case 26d ${fbCase.label}`;
        installMockLlm(svcFbP, {
          status: 'verified',
          confidence: 0.9,
          supporting: [{ source: 'RIPE: AS133', excerpt: fbCase.excerpt, credibility: 'high' }],
          contradicting: [],
          reasoning: sentinel,
          caveats: [],
        });
        const r = await svcFbP.verifySingleClaim(makeClaim({ claim: `Case 26d ${fbCase.label}` }));
        expect(r.reasoning).toBe(sentinel);
        expect(r.status).toBe('unverified');
        expect(r.droppedUngroundedCitations).toBe(1);
      }

      // Case 27 (R14 — Codex P1-1..P1-4, P2-8, P2-9; Claude P1-1, P1-2, P2-1, P2-4, P2-6).
      const r14CrossProviderAdapter = {
        name: 'Cross Provider Adapter',
        sourceType: 'network' as const,
        claimDomains: ['news'],
        canVerify: () => true,
        fetchEvidence: async () => [
          {
            source: 'GDELT: reuters.com',
            sourceType: 'network' as const,
            credibilityScore: 0.85,
            url: 'https://www.reuters.com/world/a',
            data: {},
            excerpt: 'Reuters cable report text.',
            relevance: 0.9,
            freshness: 0.95,
            stance: 'neutral' as const,
            retrievedAt: '2026-12-28T05:00:00.000Z',
          },
          {
            source: 'RIPEstat: AS133',
            sourceType: 'network' as const,
            credibilityScore: 0.92,
            url: 'https://stat.ripe.net/AS133',
            data: {},
            excerpt: 'AS133 prefix count observed.',
            relevance: 0.9,
            freshness: 0.95,
            stance: 'neutral' as const,
            retrievedAt: '2026-12-28T05:00:00.000Z',
          },
        ],
      };
      // Codex P1-1: known provider cannot borrow another provider's URL/evidence.
      for (const crossCite of [
        {
          source: 'GDELT',
          url: 'https://stat.ripe.net/AS133',
          excerpt: 'AS133 prefix count observed.',
        },
        { source: '[GDELT](https://stat.ripe.net/AS133)', excerpt: 'AS133 prefix count observed.' },
      ]) {
        const svcXp = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [r14CrossProviderAdapter],
        );
        installMockLlm(svcXp, {
          status: 'verified',
          confidence: 0.9,
          supporting: [{ ...crossCite, credibility: 'high' }],
          contradicting: [],
          reasoning: 'Case 27a cross-provider rejected.',
          caveats: [],
        });
        const r = await svcXp.verifySingleClaim(
          makeClaim({ claim: `Case 27a ${crossCite.source}` }),
        );
        expect(r.status).toBe('unverified');
        expect(r.droppedUngroundedCitations).toBe(1);
      }

      // Codex P1-2 & Claude P1-1: wrapped/formatted/balanced-paren/prefixed/scheme-less fabricated URLs rejected.
      for (const fakeUrlSource of [
        '**[GDELT](https://www.reuters.com/world/FAKE)**',
        '[GDELT](https://www.reuters.com/world/fake_(story))',
        'Source: https://www.reuters.com/world/FAKE',
        '[1] https://www.reuters.com/world/FAKE',
        '<https://www.reuters.com/world/FAKE>',
        '(https://www.reuters.com/world/FAKE)',
        '- https://www.reuters.com/world/FAKE',
        'https://www.reuters.com/world/FAKE [1]',
        'Reuters https://www.reuters.com/world/FAKE',
        'reuters.com/world/FAKE',
        'GDELT: reuters.com/world/FAKE',
      ]) {
        const svcFake = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [r14CrossProviderAdapter],
        );
        installMockLlm(svcFake, {
          status: 'verified',
          confidence: 0.9,
          supporting: [
            { source: fakeUrlSource, excerpt: 'Reuters cable report text.', credibility: 'high' },
          ],
          contradicting: [],
          reasoning: `Case 27b fake URL ${fakeUrlSource}`,
          caveats: [],
        });
        const r = await svcFake.verifySingleClaim(
          makeClaim({ claim: `Case 27b ${fakeUrlSource}` }),
        );
        expect(r.status).toBe('unverified');
        expect(r.droppedUngroundedCitations).toBe(1);
      }

      // Balanced-paren Wikipedia mismatch rejected.
      const mercuryAdapter = {
        name: 'Mercury Adapter',
        sourceType: 'network' as const,
        claimDomains: ['space'],
        canVerify: () => true,
        fetchEvidence: async () => [
          {
            source: 'Wikipedia: Mercury (planet)',
            sourceType: 'network' as const,
            credibilityScore: 0.9,
            url: 'https://en.wikipedia.org/wiki/Mercury_(planet)',
            data: {},
            excerpt: 'Innermost solar system planet.',
            relevance: 0.9,
            freshness: 0.95,
            stance: 'neutral' as const,
            retrievedAt: '2026-12-28T05:00:00.000Z',
          },
        ],
      };
      const svcMerc = new ClaimVerificationService(
        makeConfigService('test-key'),
        undefined,
        undefined,
        [mercuryAdapter],
      );
      installMockLlm(svcMerc, {
        status: 'verified',
        confidence: 0.9,
        supporting: [
          {
            source: '[Wikipedia](https://en.wikipedia.org/wiki/Venus_(planet))',
            excerpt: 'Innermost solar system planet.',
            credibility: 'high',
          },
        ],
        contradicting: [],
        reasoning: 'Case 27b Venus vs Mercury',
        caveats: [],
      });
      expect((await svcMerc.verifySingleClaim(makeClaim({ claim: 'Case 27b Venus' }))).status).toBe(
        'unverified',
      );

      // Codex P1-3: prefixed IPv6 literals bound to owner and masked before IPv4 scan.
      const ipv4AndAsnAdapter = {
        name: 'IPv4/ASN Adapter',
        sourceType: 'network' as const,
        claimDomains: ['network'],
        canVerify: () => true,
        fetchEvidence: async () => [
          {
            source: 'RIPEstat: AS133',
            sourceType: 'network' as const,
            credibilityScore: 0.9,
            data: {},
            excerpt: 'AS133 observation.',
            relevance: 0.9,
            freshness: 0.95,
            stance: 'neutral' as const,
            retrievedAt: '2026-12-28T05:00:00.000Z',
          },
          {
            source: 'RIPEstat: 8.8.8.8',
            sourceType: 'network' as const,
            credibilityScore: 0.9,
            data: {},
            excerpt: 'DNS resolver observation.',
            relevance: 0.9,
            freshness: 0.95,
            stance: 'neutral' as const,
            retrievedAt: '2026-12-28T05:00:00.000Z',
          },
        ],
      };
      for (const prefV6 of [
        { source: 'RIPEstat: AS133 (IP:[2606:4700::1])', excerpt: 'AS133 observation.' },
        { source: 'RIPEstat: IP:[::ffff:8.8.8.8]', excerpt: 'DNS resolver observation.' },
      ]) {
        const svcPv6 = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [ipv4AndAsnAdapter],
        );
        installMockLlm(svcPv6, {
          status: 'verified',
          confidence: 0.9,
          supporting: [{ ...prefV6, credibility: 'high' }],
          contradicting: [],
          reasoning: `Case 27c ${prefV6.source}`,
          caveats: [],
        });
        const r = await svcPv6.verifySingleClaim(makeClaim({ claim: `Case 27c ${prefV6.source}` }));
        expect(r.status).toBe('unverified');
        expect(r.droppedUngroundedCitations).toBe(1);
      }

      // Codex P1-4 & Claude P2-4: provider-side, shortened, reversed, and fallback country conflicts rejected.
      const irCountryAdapter = {
        name: 'IR Country Adapter',
        sourceType: 'network' as const,
        claimDomains: ['routing'],
        canVerify: () => true,
        fetchEvidence: async () => [
          {
            source: 'RIPEstat Country Routing: IR',
            sourceType: 'network' as const,
            credibilityScore: 0.9,
            data: {},
            excerpt: 'Iran routing telemetry observed.',
            relevance: 0.9,
            freshness: 0.95,
            stance: 'neutral' as const,
            retrievedAt: '2026-12-28T05:00:00.000Z',
          },
        ],
      };
      for (const badCountry of [
        'RIPEstat Country Routing (Iraq): IR',
        'RIPEstat Country Routing (IQ): IR',
        'RIPEstat - Iraq',
        'RIPEstat Iraq',
        'Iraq - RIPEstat',
        'Outage report for Iraq',
        'Source: https://stat.ripe.net/app/launchpad/IQ',
      ]) {
        const svcIc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [irCountryAdapter],
        );
        installMockLlm(svcIc, {
          status: 'verified',
          confidence: 0.9,
          supporting: [
            {
              source: badCountry,
              excerpt: 'Iran routing telemetry observed.',
              credibility: 'high',
            },
          ],
          contradicting: [],
          reasoning: `Case 27d bad country ${badCountry}`,
          caveats: [],
        });
        const r = await svcIc.verifySingleClaim(makeClaim({ claim: `Case 27d ${badCountry}` }));
        expect(r.status).toBe('unverified');
        expect(r.droppedUngroundedCitations).toBe(1);
      }
      for (const okCountry of [
        'RIPEstat - Iran',
        'Iran - RIPEstat',
        'RIPEstat Country Routing (Iran): IR',
      ]) {
        const svcOkc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [irCountryAdapter],
        );
        installMockLlm(svcOkc, {
          status: 'verified',
          confidence: 0.9,
          supporting: [
            { source: okCountry, excerpt: 'Iran routing telemetry observed.', credibility: 'high' },
          ],
          contradicting: [],
          reasoning: `Case 27d ok country ${okCountry}`,
          caveats: [],
        });
        const r = await svcOkc.verifySingleClaim(makeClaim({ claim: `Case 27d ok ${okCountry}` }));
        expect(r.status).toBe('verified');
        expect(r.droppedUngroundedCitations).toBe(0);
      }

      // Claude P1-2: placeholder url treated as absent; scheme-less matching url accepted; bad schemes/paths rejected.
      const teslaAdapter = {
        name: 'Tesla Adapter',
        sourceType: 'network' as const,
        claimDomains: ['org'],
        canVerify: () => true,
        fetchEvidence: async () => [
          {
            source: 'Wikipedia: Tesla',
            sourceType: 'network' as const,
            credibilityScore: 0.9,
            url: 'https://en.wikipedia.org/wiki/Tesla',
            data: {},
            excerpt: 'Tesla builds electric vehicles.',
            relevance: 0.9,
            freshness: 0.95,
            stance: 'neutral' as const,
            retrievedAt: '2026-12-28T05:00:00.000Z',
          },
        ],
      };
      for (const placeholder of [
        'N/A',
        'null',
        'None',
        'unknown',
        'Not available',
        'en.wikipedia.org/wiki/Tesla',
      ]) {
        for (const side of ['supporting', 'contradicting'] as const) {
          const svcPh = new ClaimVerificationService(
            makeConfigService('test-key'),
            undefined,
            undefined,
            [teslaAdapter],
          );
          const item = {
            source: 'Wikipedia: Tesla',
            url: placeholder,
            excerpt: 'Tesla builds electric vehicles.',
            credibility: 'high' as const,
          };
          installMockLlm(svcPh, {
            status: side === 'supporting' ? 'verified' : 'false',
            confidence: 0.9,
            supporting: side === 'supporting' ? [item] : [],
            contradicting: side === 'contradicting' ? [item] : [],
            reasoning: `Case 27e placeholder ${placeholder} ${side}`,
            caveats: [],
          });
          const r = await svcPh.verifySingleClaim(
            makeClaim({ claim: `Case 27e ${placeholder} ${side}` }),
          );
          expect(r.status).toBe(side === 'supporting' ? 'verified' : 'false');
          expect(r.droppedUngroundedCitations).toBe(0);
          const list = side === 'supporting' ? r.evidence.supporting : r.evidence.contradicting;
          expect(list[0]?.url).toBe('https://en.wikipedia.org/wiki/Tesla');
        }
      }
      for (const badUrl of [
        'javascript:alert(1)',
        'ftp://example.com/a',
        'https://[bad',
        'en.wikipedia.org/wiki/FAKE',
      ]) {
        const svcBadU = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [teslaAdapter],
        );
        installMockLlm(svcBadU, {
          status: 'verified',
          confidence: 0.9,
          supporting: [
            {
              source: 'Wikipedia: Tesla',
              url: badUrl,
              excerpt: 'Tesla builds electric vehicles.',
              credibility: 'high',
            },
          ],
          contradicting: [],
          reasoning: `Case 27e bad url ${badUrl}`,
          caveats: [],
        });
        expect(
          (await svcBadU.verifySingleClaim(makeClaim({ claim: `Case 27e bad ${badUrl}` }))).status,
        ).toBe('unverified');
      }

      // Claude P2-1 & Codex P2-8: URL equivalence and trailing-dot fallback.
      for (const eqCase of [
        {
          sentUrl: 'https://en.wikipedia.org/wiki/Washington%2C_D.C.',
          citedUrl: 'https://en.wikipedia.org/wiki/Washington,_D.C.',
          ok: true,
        },
        {
          sentUrl: 'https://stat.ripe.net/2606%3A4700%3A%3A1',
          citedUrl: 'https://stat.ripe.net/2606:4700::1',
          ok: true,
        },
        { sentUrl: 'https://reuters.com/real', citedUrl: 'http://reuters.com/real', ok: true },
        { sentUrl: 'https://reuters.com/real', citedUrl: 'https://reuters.com/real#', ok: true },
        { sentUrl: 'https://reuters.com/real', citedUrl: 'https://reuters.com/real.', ok: true },
        {
          sentUrl: 'https://en.wikipedia.org/wiki/Apple_Inc.',
          citedUrl: 'https://en.wikipedia.org/wiki/Apple_Inc.',
          ok: true,
        },
        { sentUrl: 'https://reuters.com/real', citedUrl: 'https://reuters.com/fake.', ok: false },
        { sentUrl: 'https://example.com/a%2Fb', citedUrl: 'https://example.com/a/b', ok: false },
      ]) {
        const eqAdapter = {
          name: 'Eq URL Adapter',
          sourceType: 'network' as const,
          claimDomains: ['url'],
          canVerify: () => true,
          fetchEvidence: async () => [
            {
              source: 'Reference Doc',
              sourceType: 'network' as const,
              credibilityScore: 0.9,
              url: eqCase.sentUrl,
              data: {},
              excerpt: 'Reference equivalence excerpt.',
              relevance: 0.9,
              freshness: 0.95,
              stance: 'neutral' as const,
              retrievedAt: '2026-12-28T05:00:00.000Z',
            },
          ],
        };
        const svcEq = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [eqAdapter],
        );
        installMockLlm(svcEq, {
          status: 'verified',
          confidence: 0.9,
          supporting: [
            {
              source: eqCase.citedUrl,
              excerpt: 'Reference equivalence excerpt.',
              credibility: 'high',
            },
          ],
          contradicting: [],
          reasoning: `Case 27f ${eqCase.citedUrl}`,
          caveats: [],
        });
        const r = await svcEq.verifySingleClaim(
          makeClaim({ claim: `Case 27f ${eqCase.citedUrl}` }),
        );
        expect(r.status).toBe(eqCase.ok ? 'verified' : 'unverified');
      }

      // Codex P2-9: unrelated GitHub snippet does not break RIPEstat: AS133 (N/A) or News/Media; extractEntities filters non-repos.
      const repoCoexistAdapter = {
        name: 'Repo Coexist Adapter',
        sourceType: 'network' as const,
        claimDomains: ['network'],
        canVerify: () => true,
        fetchEvidence: async () => [
          {
            source: 'GitHub: acme/tool',
            sourceType: 'network' as const,
            credibilityScore: 0.8,
            data: {},
            excerpt: 'Repository activity log.',
            relevance: 0.9,
            freshness: 0.95,
            stance: 'neutral' as const,
            retrievedAt: '2026-12-28T05:00:00.000Z',
          },
          {
            source: 'RIPEstat: AS133',
            sourceType: 'network' as const,
            credibilityScore: 0.9,
            data: {},
            excerpt: 'AS133 routing telemetry.',
            relevance: 0.9,
            freshness: 0.95,
            stance: 'neutral' as const,
            retrievedAt: '2026-12-28T05:00:00.000Z',
          },
          {
            source: 'Local Wire',
            sourceType: 'network' as const,
            credibilityScore: 0.8,
            data: {},
            excerpt: 'Regional bulletin reported.',
            relevance: 0.9,
            freshness: 0.95,
            stance: 'neutral' as const,
            retrievedAt: '2026-12-28T05:00:00.000Z',
          },
        ],
      };
      for (const coCase of [
        { source: 'RIPEstat: AS133 (N/A)', excerpt: 'AS133 routing telemetry.' },
        { source: 'News/Media', excerpt: 'Regional bulletin reported.' },
      ]) {
        const svcRc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [repoCoexistAdapter],
        );
        installMockLlm(svcRc, {
          status: 'verified',
          confidence: 0.9,
          supporting: [{ ...coCase, credibility: 'high' }],
          contradicting: [],
          reasoning: `Case 27g ${coCase.source}`,
          caveats: [],
        });
        expect(
          (await svcRc.verifySingleClaim(makeClaim({ claim: `Case 27g ${coCase.source}` }))).status,
        ).toBe('verified');
      }
      const extractEntitiesFn = (
        new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [],
        ) as unknown as {
          extractEntities: (c: string) => Array<{ type: string; value: string }>;
        }
      ).extractEntities.bind(
        new ClaimVerificationService(makeConfigService('test-key'), undefined, undefined, []),
      );
      expect(
        extractEntitiesFn('News/Media N/A 8.8.8.8/32 https://example.org/AS133 project-89/veritas')
          .filter((e) => e.type === 'repo')
          .map((e) => e.value),
      ).toEqual(['project-89/veritas']);

      // Claude P2-6 isolated mutant killers: fallback citationUrl binding, explicit/anySnippetHasUrl, host-label check.
      const svcFallbackUrl = new ClaimVerificationService(
        makeConfigService('test-key'),
        undefined,
        undefined,
        [teslaAdapter],
      );
      installMockLlm(svcFallbackUrl, {
        status: 'verified',
        confidence: 0.9,
        supporting: [
          {
            source: 'Some paraphrase',
            url: 'https://evil.example/x',
            excerpt: 'Tesla builds electric vehicles.',
            credibility: 'high',
          },
        ],
        contradicting: [],
        reasoning: 'Case 27h fallback url binding',
        caveats: [],
      });
      expect(
        (await svcFallbackUrl.verifySingleClaim(makeClaim({ claim: 'Case 27h fallback url' })))
          .status,
      ).toBe('unverified');

      const urlLessRipeAdapter = {
        name: 'URL-less RIPE Adapter',
        sourceType: 'network' as const,
        claimDomains: ['asn'],
        canVerify: () => true,
        fetchEvidence: async () => [
          {
            source: 'RIPEstat: AS13335',
            sourceType: 'network' as const,
            credibilityScore: 0.9,
            data: {},
            excerpt: 'AS13335 routing report.',
            relevance: 0.9,
            freshness: 0.95,
            stance: 'neutral' as const,
            retrievedAt: '2026-12-28T05:00:00.000Z',
          },
        ],
      };
      const svcExplicitUrlLess = new ClaimVerificationService(
        makeConfigService('test-key'),
        undefined,
        undefined,
        [urlLessRipeAdapter],
      );
      installMockLlm(svcExplicitUrlLess, {
        status: 'verified',
        confidence: 0.9,
        supporting: [
          {
            source: 'RIPEstat: AS13335',
            url: 'https://stat.ripe.net/AS13335',
            excerpt: 'AS13335 routing report.',
            credibility: 'high',
          },
        ],
        contradicting: [],
        reasoning: 'Case 27h explicit url on url-less',
        caveats: [],
      });
      expect(
        (
          await svcExplicitUrlLess.verifySingleClaim(
            makeClaim({ claim: 'Case 27h explicit url-less' }),
          )
        ).status,
      ).toBe('unverified');

      const mixedUrlAdapter = {
        name: 'Mixed URL Adapter',
        sourceType: 'network' as const,
        claimDomains: ['asn'],
        canVerify: () => true,
        fetchEvidence: async () => [
          {
            source: 'RIPEstat: AS13335',
            sourceType: 'network' as const,
            credibilityScore: 0.9,
            data: {},
            excerpt: 'AS13335 routing report.',
            relevance: 0.9,
            freshness: 0.95,
            stance: 'neutral' as const,
            retrievedAt: '2026-12-28T05:00:00.000Z',
          },
          {
            source: 'GDELT: reuters.com',
            sourceType: 'network' as const,
            credibilityScore: 0.85,
            url: 'https://www.reuters.com/world/a',
            data: {},
            excerpt: 'Unrelated cable story.',
            relevance: 0.8,
            freshness: 0.9,
            stance: 'neutral' as const,
            retrievedAt: '2026-12-28T05:00:00.000Z',
          },
        ],
      };
      const svcAnyUrl = new ClaimVerificationService(
        makeConfigService('test-key'),
        undefined,
        undefined,
        [mixedUrlAdapter],
      );
      installMockLlm(svcAnyUrl, {
        status: 'verified',
        confidence: 0.9,
        supporting: [
          {
            source: '[RIPEstat: AS13335](https://stat.ripe.net/AS13335)',
            excerpt: 'AS13335 routing report.',
            credibility: 'high',
          },
        ],
        contradicting: [],
        reasoning: 'Case 27h anySnippetHasUrl',
        caveats: [],
      });
      expect(
        (await svcAnyUrl.verifySingleClaim(makeClaim({ claim: 'Case 27h anySnippetHasUrl' })))
          .status,
      ).toBe('unverified');

      const svcHostBad = new ClaimVerificationService(
        makeConfigService('test-key'),
        undefined,
        undefined,
        [urlLessRipeAdapter],
      );
      installMockLlm(svcHostBad, {
        status: 'verified',
        confidence: 0.9,
        supporting: [
          {
            source: '[RIPEstat: AS13335](https://evil.example/AS13335)',
            excerpt: 'AS13335 routing report.',
            credibility: 'high',
          },
        ],
        contradicting: [],
        reasoning: 'Case 27h host mismatch url-less',
        caveats: [],
      });
      expect(
        (await svcHostBad.verifySingleClaim(makeClaim({ claim: 'Case 27h host bad' }))).status,
      ).toBe('unverified');

      const svcHostOk = new ClaimVerificationService(
        makeConfigService('test-key'),
        undefined,
        undefined,
        [urlLessRipeAdapter],
      );
      installMockLlm(svcHostOk, {
        status: 'verified',
        confidence: 0.9,
        supporting: [
          {
            source: '[RIPEstat: AS13335](https://stat.ripe.net/AS13335)',
            excerpt: 'AS13335 routing report.',
            credibility: 'high',
          },
        ],
        contradicting: [],
        reasoning: 'Case 27h host match url-less',
        caveats: [],
      });
      expect(
        (await svcHostOk.verifySingleClaim(makeClaim({ claim: 'Case 27h host ok' }))).status,
      ).toBe('verified');

      // Case 28 (R15 — Codex P1-1..P1-5, P2-6, P2-8, P2-10; Claude P1-1, P2-1..P2-3, P2-6, P2-7).
      // Codex P1-1: fuzzy grounding rejects reversed booleans and changed numeric values in neutral telemetry.
      const ripeFactsAdapter = {
        name: 'RIPE Facts Adapter',
        sourceType: 'network' as const,
        claimDomains: ['asn'],
        canVerify: () => true,
        fetchEvidence: async () => [
          {
            source: 'RIPEstat: AS133',
            sourceType: 'network' as const,
            credibilityScore: 0.92,
            url: 'https://stat.ripe.net/AS133',
            data: {},
            excerpt:
              'AS133 (Example) — announced=true, 300 visible originating prefixes in RIPE RIS (v4=280, v6=20).',
            relevance: 0.9,
            freshness: 0.95,
            stance: 'neutral' as const,
            retrievedAt: '2026-12-28T05:00:00.000Z',
          },
        ],
      };
      for (const [idx, alteredExcerpt] of [
        'AS133 (Example) — announced=false, 300 visible originating prefixes in RIPE RIS (v4=280, v6=20).',
        'AS133 (Example) — announced=true, 900 visible originating prefixes in RIPE RIS (v4=280, v6=20).',
      ].entries()) {
        const svcFact = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [ripeFactsAdapter],
        );
        const cap: { calls?: number } = {};
        installMockLlm(
          svcFact,
          {
            status: 'verified',
            confidence: 0.9,
            supporting: [
              { source: 'RIPEstat: AS133', excerpt: alteredExcerpt, credibility: 'high' },
            ],
            contradicting: [],
            reasoning: `Case 28a altered telemetry rejected #${idx}`,
            caveats: [],
          },
          cap,
        );
        expect(
          (
            await svcFact.verifySingleClaim(
              makeClaim({ claim: `Case 28a altered telemetry #${idx}` }),
            )
          ).status,
        ).toBe('unverified');
        expect(cap.calls).toBe(1);
      }

      // Codex P1-2: Markdown link titles and trailing access notes preserve provider attribution and block cross-provider borrowing.
      for (const mdCross of [
        '[GDELT](https://stat.ripe.net/AS133 "title")',
        '[GDELT](https://stat.ripe.net/AS133) (accessed today)',
      ]) {
        const svcMdT = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [r14CrossProviderAdapter],
        );
        installMockLlm(svcMdT, {
          status: 'verified',
          confidence: 0.9,
          supporting: [
            { source: mdCross, excerpt: 'AS133 prefix count observed.', credibility: 'high' },
          ],
          contradicting: [],
          reasoning: `Case 28b ${mdCross}`,
          caveats: [],
        });
        expect(
          (await svcMdT.verifySingleClaim(makeClaim({ claim: `Case 28b ${mdCross}` }))).status,
        ).toBe('unverified');
      }

      // Codex P1-3, Claude P2-2 & P2-6: mixed URLs, wrapped/unparseable item.url, //, :port, ?query, ftp, https:/, genuine www.
      for (const [idx, badCite] of [
        { source: 'GDELT: reuters.com https://www.reuters.com/world/a reuters.com/world/FAKE' },
        { source: 'GDELT', url: '<https://www.reuters.com/world/FAKE>' },
        { source: 'GDELT', url: '(https://www.reuters.com/world/FAKE)' },
        { source: 'GDELT', url: '[x](https://www.reuters.com/world/FAKE)' },
        { source: 'GDELT', url: '**https://www.reuters.com/world/FAKE**' },
        { source: 'GDELT', url: 'See https://www.reuters.com/world/FAKE' },
        { source: 'GDELT', url: '/world/FAKE' },
        { source: '//reuters.com/world/FAKE' },
        { source: 'reuters.com:443/world/FAKE' },
        { source: 'reuters.com?id=FAKE' },
        { source: 'ftp://reuters.com/world/FAKE' },
        { source: 'https:/www.reuters.com/world/FAKE' },
        { source: 'GDELT/reuters.com/world/FAKE' },
        { source: 'GDELT https://[bad' },
      ].entries()) {
        const svcBadM = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [r14CrossProviderAdapter],
        );
        const cap: { calls?: number } = {};
        installMockLlm(
          svcBadM,
          {
            status: 'verified',
            confidence: 0.9,
            supporting: [
              { ...badCite, excerpt: 'Reuters cable report text.', credibility: 'high' },
            ],
            contradicting: [],
            reasoning: `Case 28c rejected #${idx} ${badCite.source} ${badCite.url ?? ''}`,
            caveats: [],
          },
          cap,
        );
        expect(
          (await svcBadM.verifySingleClaim(makeClaim({ claim: `Case 28c bad mixed url #${idx}` })))
            .status,
        ).toBe('unverified');
        expect(cap.calls).toBe(1);
      }
      const svcWwwOk = new ClaimVerificationService(
        makeConfigService('test-key'),
        undefined,
        undefined,
        [r14CrossProviderAdapter],
      );
      installMockLlm(svcWwwOk, {
        status: 'verified',
        confidence: 0.9,
        supporting: [
          {
            source: 'GDELT: reuters.com/world/a',
            excerpt: 'Reuters cable report text.',
            credibility: 'high',
          },
        ],
        contradicting: [],
        reasoning: 'Case 28c www equivalence',
        caveats: [],
      });
      expect(
        (await svcWwwOk.verifySingleClaim(makeClaim({ claim: 'Case 28c www ok' }))).status,
      ).toBe('verified');

      // Codex P1-4 & Claude P2-3: country annotations, alpha-3, Korea/Congo, demonyms, SAR aliases, fallback codes.
      for (const badCountryR15 of [
        'RIPEstat Country Routing: IR (country: IQ)',
        'RIPEstat Country Routing: IR (IQ, 2024)',
        'RIPEstat Country Routing: IR (IRQ)',
        'RIPEstat Country Routing: IR (Korea)',
        'RIPEstat Country Routing: IR (Congo)',
        'RIPEstat Country Routing: IR (Iraqi routing)',
        'RIPEstat Country Routing: IR (Iran vs IQ)',
        'Outage report for IQ',
        'IQ',
        'Outage report: IQ',
        'Outage report for IRQ',
      ]) {
        const svcBc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [irCountryAdapter],
        );
        installMockLlm(svcBc, {
          status: 'verified',
          confidence: 0.9,
          supporting: [
            {
              source: badCountryR15,
              excerpt: 'Iran routing telemetry observed.',
              credibility: 'high',
            },
          ],
          contradicting: [],
          reasoning: `Case 28d bad ${badCountryR15}`,
          caveats: [],
        });
        expect(
          (await svcBc.verifySingleClaim(makeClaim({ claim: `Case 28d ${badCountryR15}` }))).status,
        ).toBe('unverified');
      }
      for (const sarCase of [
        { code: 'HK', cited: 'RIPEstat Country Routing: HK (Hong Kong SAR China)' },
        { code: 'MO', cited: 'RIPEstat Country Routing: MO (Macao SAR China)' },
      ]) {
        const sarAdapter = {
          name: `SAR ${sarCase.code}`,
          sourceType: 'network' as const,
          claimDomains: ['routing'],
          canVerify: () => true,
          fetchEvidence: async () => [
            {
              source: `RIPEstat Country Routing: ${sarCase.code}`,
              sourceType: 'network' as const,
              credibilityScore: 0.9,
              data: {},
              excerpt: `SAR routing telemetry ${sarCase.code}.`,
              relevance: 0.9,
              freshness: 0.95,
              stance: 'neutral' as const,
              retrievedAt: '2026-12-28T05:00:00.000Z',
            },
          ],
        };
        const svcSar = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [sarAdapter],
        );
        installMockLlm(svcSar, {
          status: 'verified',
          confidence: 0.9,
          supporting: [
            {
              source: sarCase.cited,
              excerpt: `SAR routing telemetry ${sarCase.code}.`,
              credibility: 'high',
            },
          ],
          contradicting: [],
          reasoning: `Case 28d sar ${sarCase.code}`,
          caveats: [],
        });
        expect(
          (await svcSar.verifySingleClaim(makeClaim({ claim: `Case 28d sar ${sarCase.code}` })))
            .status,
        ).toBe('verified');
      }

      // Codex P1-5: IPv6 ranges (hyphen & en-dash) and addr=/ip: prefixes bind ownership.
      for (const badRange of [
        'RIPEstat: AS133 (2606:4700::1-2606:4700::2)',
        'RIPEstat: AS133 (2606:4700::1\u20132606:4700::2)',
        'RIPEstat: AS133 (addr=2606:4700::1)',
        'RIPEstat: AS133 (ip:2606:4700::1)',
      ]) {
        const svcRng = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [ipv4AndAsnAdapter],
        );
        installMockLlm(svcRng, {
          status: 'verified',
          confidence: 0.9,
          supporting: [{ source: badRange, excerpt: 'AS133 observation.', credibility: 'high' }],
          contradicting: [],
          reasoning: `Case 28e ${badRange}`,
          caveats: [],
        });
        expect(
          (await svcRng.verifySingleClaim(makeClaim({ claim: `Case 28e ${badRange}` }))).status,
        ).toBe('unverified');
      }

      // Codex P2-6: explicit provider-to-domain allowlist rejects fragment lookalikes on URL-less snippets.
      for (const lookalike of [
        '[RIPEstat: AS13335](https://stat.example/AS13335)',
        '[RIPEstat: AS13335](https://ripe.unrelated.example/AS13335)',
      ]) {
        const svcDom = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [urlLessRipeAdapter],
        );
        installMockLlm(svcDom, {
          status: 'verified',
          confidence: 0.9,
          supporting: [
            { source: lookalike, excerpt: 'AS13335 routing report.', credibility: 'high' },
          ],
          contradicting: [],
          reasoning: `Case 28f ${lookalike}`,
          caveats: [],
        });
        expect(
          (await svcDom.verifySingleClaim(makeClaim({ claim: `Case 28f ${lookalike}` }))).status,
        ).toBe('unverified');
      }

      // Codex P2-8 & P2-10: IPv6 CIDRs never emit repo entities; URL userinfo never emits @handle entities.
      expect(
        extractEntitiesFn('2606:4700::dead:beef/64 IP:2606:4700::abcd/64').filter(
          (e) => e.type === 'repo',
        ),
      ).toEqual([]);
      expect(
        extractEntitiesFn('See https://user@example.com/path').filter((e) => e.type === 'handle'),
      ).toEqual([]);

      // Claude P1-1: exact retrieved labels containing URLs or slashes (Wayback, Wikipedia, SEC EDGAR) remain accepted.
      for (const exactLabelCase of [
        {
          source: 'Wayback Machine: https://example.com/page',
          url: 'https://web.archive.org/web/20190601000000/https://example.com/page',
          excerpt: 'Archived once, on 2019-06-01.',
        },
        {
          source: 'Wikipedia: Comparison of Node.js/Deno runtimes',
          url: 'https://en.wikipedia.org/wiki/Comparison_of_Node.js/Deno_runtimes',
          excerpt: 'JavaScript server runtime comparison.',
        },
        {
          source: 'Wikipedia: Amazon.com/Whole Foods merger',
          url: 'https://en.wikipedia.org/wiki/Amazon_Whole_Foods',
          excerpt: 'Acquisition completed in 2017.',
        },
        {
          source: 'SEC EDGAR: Booking.com/US (10-K)',
          url: 'https://www.sec.gov/Archives/edgar/data/1075531/10-k.htm',
          excerpt: 'Annual report filing excerpt.',
        },
      ]) {
        const elAdapter = {
          name: `ExactLabel ${exactLabelCase.source}`,
          sourceType: 'network' as const,
          claimDomains: ['provenance'],
          canVerify: () => true,
          fetchEvidence: async () => [
            {
              source: exactLabelCase.source,
              sourceType: 'network' as const,
              credibilityScore: 0.9,
              url: exactLabelCase.url,
              data: {},
              excerpt: exactLabelCase.excerpt,
              relevance: 0.9,
              freshness: 0.95,
              stance: 'neutral' as const,
              retrievedAt: '2026-12-28T05:00:00.000Z',
            },
          ],
        };
        const svcEl = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [elAdapter],
        );
        installMockLlm(svcEl, {
          status: 'verified',
          confidence: 0.9,
          supporting: [
            {
              source: exactLabelCase.source,
              url: exactLabelCase.url,
              excerpt: exactLabelCase.excerpt,
              credibility: 'high',
            },
          ],
          contradicting: [],
          reasoning: `Case 28g ${exactLabelCase.source}`,
          caveats: [],
        });
        expect(
          (await svcEl.verifySingleClaim(makeClaim({ claim: `Case 28g ${exactLabelCase.source}` })))
            .status,
        ).toBe('verified');
      }

      // Claude P2-1: natural provider shorthand and descriptive remainders accepted.
      const pivotShortAdapter = {
        name: 'Pivot Short Adapter',
        sourceType: 'network' as const,
        claimDomains: ['domain'],
        canVerify: () => true,
        fetchEvidence: async () => [
          {
            source: 'Infra Pivot (Domain): example.com',
            sourceType: 'network' as const,
            credibilityScore: 0.88,
            data: {},
            excerpt: 'Domain registry snapshot.',
            relevance: 0.85,
            freshness: 0.9,
            stance: 'neutral' as const,
            retrievedAt: '2026-12-28T05:00:00.000Z',
          },
        ],
      };
      const svcPvS = new ClaimVerificationService(
        makeConfigService('test-key'),
        undefined,
        undefined,
        [pivotShortAdapter],
      );
      installMockLlm(svcPvS, {
        status: 'verified',
        confidence: 0.9,
        supporting: [
          { source: 'Infra Pivot', excerpt: 'Domain registry snapshot.', credibility: 'high' },
        ],
        contradicting: [],
        reasoning: 'Case 28h Infra Pivot shorthand',
        caveats: [],
      });
      expect(
        (await svcPvS.verifySingleClaim(makeClaim({ claim: 'Case 28h Infra Pivot' }))).status,
      ).toBe('verified');

      for (const irShorthand of [
        'RIPEstat Country',
        'RIPEstat routing for Iran',
        'RIPEstat via RIPE NCC',
      ]) {
        const svcSh = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [irCountryAdapter],
        );
        installMockLlm(svcSh, {
          status: 'verified',
          confidence: 0.9,
          supporting: [
            {
              source: irShorthand,
              excerpt: 'Iran routing telemetry observed.',
              credibility: 'high',
            },
          ],
          contradicting: [],
          reasoning: `Case 28h ${irShorthand}`,
          caveats: [],
        });
        expect(
          (await svcSh.verifySingleClaim(makeClaim({ claim: `Case 28h ${irShorthand}` }))).status,
        ).toBe('verified');
      }

      // Claude P2-7: provider-scoped repo extraction does not drop RIPEstat: AS133 (foo/bar) when GitHub snippet is present.
      const svcRepoScope = new ClaimVerificationService(
        makeConfigService('test-key'),
        undefined,
        undefined,
        [repoCoexistAdapter],
      );
      installMockLlm(svcRepoScope, {
        status: 'verified',
        confidence: 0.9,
        supporting: [
          {
            source: 'RIPEstat: AS133 (foo/bar)',
            excerpt: 'AS133 routing telemetry.',
            credibility: 'high',
          },
        ],
        contradicting: [],
        reasoning: 'Case 28i repo scoping',
        caveats: [],
      });
      expect(
        (await svcRepoScope.verifySingleClaim(makeClaim({ claim: 'Case 28i repo scope' }))).status,
      ).toBe('verified');

      // Case 29 (R16 — Codex P1-1..P1-4, P2-6, P2-15; Claude P1-1..P1-3, P2-1..P2-4, P2-9).
      // 29a: Verbatim boundary, sign, decimal, unit, and operator precision.
      const boundaryAdapter = {
        name: 'Boundary Facts Adapter',
        sourceType: 'network' as const,
        claimDomains: ['asn'],
        canVerify: () => true,
        fetchEvidence: async () => [
          {
            source: 'RIPEstat: AS13335',
            sourceType: 'network' as const,
            credibilityScore: 0.92,
            url: 'https://stat.ripe.net/AS13335',
            data: {},
            excerpt:
              'AS13335 (Example) — announced=true, 300 visible originating prefixes in RIPE RIS (v4=280, v6=20), 2000 IPv4 prefixes (baseline 11000, -10% drop, -1.8% drop), 10Gbps link, 90 million users, announced by Example.',
            relevance: 0.9,
            freshness: 0.95,
            stance: 'neutral' as const,
            retrievedAt: '2026-12-28T05:00:00.000Z',
          },
        ],
      };
      for (const [idx, badVerbatim] of [
        'v4=28',
        'announced=true, 30',
        '200 IPv4 prefixes',
        'baseline 1100',
        '10% drop',
        '1.8% drop',
        'AS133',
        'announced!=true',
      ].entries()) {
        const svcBv = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [boundaryAdapter],
        );
        const cap: { calls?: number } = {};
        installMockLlm(
          svcBv,
          {
            status: 'verified',
            confidence: 0.9,
            supporting: [
              { source: 'RIPEstat: AS13335', excerpt: badVerbatim, credibility: 'high' },
            ],
            contradicting: [],
            reasoning: `Case 29a boundary #${idx}`,
            caveats: [],
          },
          cap,
        );
        expect(
          (
            await svcBv.verifySingleClaim(
              makeClaim({ claim: `Case 29a boundary #${idx}: ${badVerbatim}` }),
            )
          ).status,
        ).toBe('unverified');
        expect(cap.calls).toBe(1);
      }

      // 29b: Ordered-subsequence grounding blocks negation, polarity flips, swaps, units, and cross-sentence stitching.
      const semanticAdapter = {
        name: 'Semantic Grounding Adapter',
        sourceType: 'network' as const,
        claimDomains: ['routing'],
        canVerify: () => true,
        fetchEvidence: async () => [
          {
            source: 'RIPEstat Country Routing: IR',
            sourceType: 'network' as const,
            credibilityScore: 0.92,
            url: 'https://stat.ripe.net/app/launchpad/IR',
            data: {},
            excerpt:
              'Iran (IR) is online. Iraq (IQ) is offline. AS133 is not active and found no evidence of unannounced by Cloudflare routes; can cannot differ. 6200 (baseline 11000), -300 observed, 90 million, 10Gbps, within baseline.',
            relevance: 0.9,
            freshness: 0.95,
            stance: 'neutral' as const,
            retrievedAt: '2026-12-28T05:00:00.000Z',
          },
        ],
      };
      for (const [idx, badFuzzy] of [
        'AS133 is active',
        'found evidence',
        'announced by Cloudflare',
        'BGP anomaly detected',
        '11000 (baseline 6200)',
        'Iraq (IQ) routing is online',
        '300 observed',
        '90 billion',
        '90Gbps',
        'Iran is offline',
      ].entries()) {
        const svcSf = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [semanticAdapter],
        );
        const cap: { calls?: number } = {};
        installMockLlm(
          svcSf,
          {
            status: 'verified',
            confidence: 0.9,
            supporting: [
              { source: 'RIPEstat Country Routing: IR', excerpt: badFuzzy, credibility: 'high' },
            ],
            contradicting: [],
            reasoning: `Case 29b semantic #${idx}`,
            caveats: [],
          },
          cap,
        );
        expect(
          (
            await svcSf.verifySingleClaim(
              makeClaim({ claim: `Case 29b semantic #${idx}: ${badFuzzy}` }),
            )
          ).status,
        ).toBe('unverified');
        expect(cap.calls).toBe(1);
      }
      // Positive guard: `unannounced by Cloudflare` vs `announced by Cloudflare` (distinct token) rejected.

      // 29c: Reserved providers absent from retrieved evidence cannot borrow another provider's snippet.
      const crtOnlyAdapter = {
        name: 'crt.sh Only Adapter',
        sourceType: 'network' as const,
        claimDomains: ['domain'],
        canVerify: () => true,
        fetchEvidence: async () => [
          {
            source: 'Infra Pivot (crt.sh): example.com',
            sourceType: 'network' as const,
            credibilityScore: 0.88,
            url: 'https://crt.sh/?q=example.com',
            data: {},
            excerpt: 'crt.sh CT logs: 2 active certs, 1 unique hostnames',
            relevance: 0.85,
            freshness: 0.9,
            stance: 'neutral' as const,
            retrievedAt: '2026-12-28T05:00:00.000Z',
          },
        ],
      };
      for (const [idx, fakeProv] of [
        'Infra Pivot (RDAP Domain): example.com',
        'GDELT',
        'Wikipedia: example.com',
        'IODA: IR',
        'Cloudflare Radar: AS133',
        'SEC EDGAR',
        'RDAP: example.com',
      ].entries()) {
        const svcRp = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [crtOnlyAdapter],
        );
        const cap: { calls?: number } = {};
        installMockLlm(
          svcRp,
          {
            status: 'verified',
            confidence: 0.9,
            supporting: [
              {
                source: fakeProv,
                excerpt: 'crt.sh CT logs: 2 active certs, 1 unique hostnames',
                credibility: 'high',
              },
            ],
            contradicting: [],
            reasoning: `Case 29c reserved #${idx}`,
            caveats: [],
          },
          cap,
        );
        expect(
          (
            await svcRp.verifySingleClaim(
              makeClaim({ claim: `Case 29c reserved #${idx}: ${fakeProv}` }),
            )
          ).status,
        ).toBe('unverified');
        expect(cap.calls).toBe(1);
      }
      // Positive crt.sh family alias and RDAP family isolation when both RIPEstat and RDAP exist.
      const svcCrtAlias = new ClaimVerificationService(
        makeConfigService('test-key'),
        undefined,
        undefined,
        [crtOnlyAdapter],
      );
      installMockLlm(svcCrtAlias, {
        status: 'verified',
        confidence: 0.9,
        supporting: [
          {
            source: 'crt.sh: example.com',
            excerpt: 'crt.sh CT logs: 2 active certs, 1 unique hostnames',
            credibility: 'high',
          },
        ],
        contradicting: [],
        reasoning: 'Case 29c crt.sh alias ok',
        caveats: [],
      });
      expect(
        (await svcCrtAlias.verifySingleClaim(makeClaim({ claim: 'Case 29c crt.sh alias ok' })))
          .status,
      ).toBe('verified');

      const ripeAndRdapAdapter = {
        name: 'RIPE and RDAP Adapter',
        sourceType: 'network' as const,
        claimDomains: ['asn'],
        canVerify: () => true,
        fetchEvidence: async () => [
          {
            source: 'RIPEstat: AS133',
            sourceType: 'network' as const,
            credibilityScore: 0.9,
            url: 'https://stat.ripe.net/AS133',
            data: {},
            excerpt: 'RIPEstat unique telemetry line for AS133.',
            relevance: 0.9,
            freshness: 0.95,
            stance: 'neutral' as const,
            retrievedAt: '2026-12-28T05:00:00.000Z',
          },
          {
            source: 'Infra Pivot (RDAP ASN): AS133',
            sourceType: 'network' as const,
            credibilityScore: 0.9,
            url: 'https://rdap.org/autnum/133',
            data: {},
            excerpt: 'RDAP unique registry line for AS133.',
            relevance: 0.9,
            freshness: 0.95,
            stance: 'neutral' as const,
            retrievedAt: '2026-12-28T05:00:00.000Z',
          },
        ],
      };
      const svcRdapMismatch = new ClaimVerificationService(
        makeConfigService('test-key'),
        undefined,
        undefined,
        [ripeAndRdapAdapter],
      );
      installMockLlm(svcRdapMismatch, {
        status: 'verified',
        confidence: 0.9,
        supporting: [
          {
            source: 'RDAP: AS133',
            excerpt: 'RIPEstat unique telemetry line for AS133.',
            credibility: 'high',
          },
        ],
        contradicting: [],
        reasoning: 'Case 29c rdap mismatch',
        caveats: [],
      });
      expect(
        (await svcRdapMismatch.verifySingleClaim(makeClaim({ claim: 'Case 29c rdap mismatch' })))
          .status,
      ).toBe('unverified');

      const svcRdapOk = new ClaimVerificationService(
        makeConfigService('test-key'),
        undefined,
        undefined,
        [ripeAndRdapAdapter],
      );
      installMockLlm(svcRdapOk, {
        status: 'verified',
        confidence: 0.9,
        supporting: [
          {
            source: 'RDAP: AS133',
            excerpt: 'RDAP unique registry line for AS133.',
            credibility: 'high',
          },
        ],
        contradicting: [],
        reasoning: 'Case 29c rdap ok',
        caveats: [],
      });
      expect(
        (await svcRdapOk.verifySingleClaim(makeClaim({ claim: 'Case 29c rdap ok' }))).status,
      ).toBe('verified');

      // 29d: ReDoS-free markdown trailing notes, strict access/date validation, item.url length cap and trailing enforcement.
      const redosSource = `[RIPEstat](https://stat.ripe.net/AS133) ${'.'.repeat(1_500)}x`;
      const svcRedos = new ClaimVerificationService(
        makeConfigService('test-key'),
        undefined,
        undefined,
        [ripeAndRdapAdapter],
      );
      installMockLlm(svcRedos, {
        status: 'verified',
        confidence: 0.9,
        supporting: [
          {
            source: redosSource,
            excerpt: 'RIPEstat unique telemetry line for AS133.',
            credibility: 'high',
          },
        ],
        contradicting: [],
        reasoning: 'Case 29d redos',
        caveats: [],
      });
      const tRedos = Date.now();
      await svcRedos.verifySingleClaim(makeClaim({ claim: 'Case 29d redos timing' }));
      expect(Date.now() - tRedos).toBeLessThan(1500);

      for (const [idx, badMdItem] of [
        { source: '[RIPEstat](https://stat.ripe.net/AS133) (accessed https://example.com/other)' },
        { source: '[RIPEstat](https://stat.ripe.net/AS133) (retrieved for AS999)' },
        {
          source: 'RIPEstat: AS133',
          url: '[x](https://stat.ripe.net/AS133) https://example.com/other',
        },
        { source: 'RIPEstat: AS133', url: `https://stat.ripe.net/${'a'.repeat(2_050)}` },
      ].entries()) {
        const svcMdBad = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [ripeAndRdapAdapter],
        );
        const cap: { calls?: number } = {};
        installMockLlm(
          svcMdBad,
          {
            status: 'verified',
            confidence: 0.9,
            supporting: [
              {
                ...badMdItem,
                excerpt: 'RIPEstat unique telemetry line for AS133.',
                credibility: 'high',
              },
            ],
            contradicting: [],
            reasoning: `Case 29d bad md #${idx}`,
            caveats: [],
          },
          cap,
        );
        expect(
          (await svcMdBad.verifySingleClaim(makeClaim({ claim: `Case 29d bad md #${idx}` })))
            .status,
        ).toBe('unverified');
        expect(cap.calls).toBe(1);
      }

      // 29e: Country territories, harmless notes, prototype-safe notes, placeholders, conflicting variants, and ASN= / AS#.
      for (const [iso, territoryName] of [
        ['PF', 'French Polynesia'],
        ['AS', 'American Samoa'],
        ['IO', 'British Indian Ocean Territory'],
        ['TF', 'French Southern Territories'],
        ['VG', 'British Virgin Islands'],
        ['GF', 'French Guiana'],
      ] as const) {
        const terrAdapter = {
          name: `Territory ${iso}`,
          sourceType: 'network' as const,
          claimDomains: ['routing'],
          canVerify: () => true,
          fetchEvidence: async () => [
            {
              source: `RIPEstat Country Routing: ${iso}`,
              sourceType: 'network' as const,
              credibilityScore: 0.9,
              data: {},
              excerpt: `${territoryName} routing telemetry.`,
              relevance: 0.9,
              freshness: 0.95,
              stance: 'neutral' as const,
              retrievedAt: '2026-12-28T05:00:00.000Z',
            },
          ],
        };
        const svcTerr = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [terrAdapter],
        );
        installMockLlm(svcTerr, {
          status: 'verified',
          confidence: 0.9,
          supporting: [
            {
              source: `RIPEstat Country Routing: ${iso} (${territoryName})`,
              excerpt: `${territoryName} routing telemetry.`,
              credibility: 'high',
            },
          ],
          contradicting: [],
          reasoning: `Case 29e territory ${iso}`,
          caveats: [],
        });
        expect(
          (await svcTerr.verifySingleClaim(makeClaim({ claim: `Case 29e territory ${iso}` })))
            .status,
        ).toBe('verified');
      }

      for (const [idx, okNote] of [
        'RIPEstat Country Routing: IR (within baseline)',
        'RIPEstat Country Routing: IR (RIS routing health)',
        'RIPEstat Country Routing: IR (as of 2026-12-28)',
        'RIPEstat Country Routing: IR (accessed 2026-12-28)',
        'RIPEstat Country Routing: IR (constructor)',
      ].entries()) {
        const svcOkNote = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [irCountryAdapter],
        );
        installMockLlm(svcOkNote, {
          status: 'verified',
          confidence: 0.9,
          supporting: [
            { source: okNote, excerpt: 'Iran routing telemetry observed.', credibility: 'high' },
          ],
          contradicting: [],
          reasoning: `Case 29e okNote #${idx}`,
          caveats: [],
        });
        expect(
          (
            await svcOkNote.verifySingleClaim(
              makeClaim({ claim: `Case 29e okNote #${idx}: ${okNote}` }),
            )
          ).status,
        ).toBe('verified');
      }

      for (const [idx, ph] of ['undefined', 'N/A.', 'URL not available'].entries()) {
        const svcPh = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [irCountryAdapter],
        );
        installMockLlm(svcPh, {
          status: 'verified',
          confidence: 0.9,
          supporting: [
            {
              source: 'RIPEstat Country Routing: IR',
              url: ph,
              excerpt: 'Iran routing telemetry observed.',
              credibility: 'high',
            },
          ],
          contradicting: [],
          reasoning: `Case 29e placeholder #${idx}`,
          caveats: [],
        });
        expect(
          (
            await svcPh.verifySingleClaim(
              makeClaim({ claim: `Case 29e placeholder #${idx}: ${ph}` }),
            )
          ).status,
        ).toBe('verified');
      }

      for (const [idx, badCountry29] of [
        'IQ OUTAGE',
        'OUTAGE REPORT IQ',
        'IR / IQ',
        'Outage report for iq',
        'Outage report for America',
        'Bangladeshi routing report',
        'RIPEstat https://stat.ripe.net/app/launchpad/USA',
        'RIPEstat https://stat.ripe.net/app/launchpad/Germany',
      ].entries()) {
        const svcBc29 = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [irCountryAdapter],
        );
        const cap: { calls?: number } = {};
        installMockLlm(
          svcBc29,
          {
            status: 'verified',
            confidence: 0.9,
            supporting: [
              {
                source: badCountry29,
                excerpt: 'Iran routing telemetry observed.',
                credibility: 'high',
              },
            ],
            contradicting: [],
            reasoning: `Case 29e badCountry #${idx}`,
            caveats: [],
          },
          cap,
        );
        expect(
          (
            await svcBc29.verifySingleClaim(
              makeClaim({ claim: `Case 29e badCountry #${idx}: ${badCountry29}` }),
            )
          ).status,
        ).toBe('unverified');
        expect(cap.calls).toBe(1);
      }

      for (const [idx, badAsnCite] of [
        'RIPEstat: AS133, ASN=999',
        'RIPEstat: AS133, AS#999',
      ].entries()) {
        const svcBa = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [ripeAndRdapAdapter],
        );
        const cap: { calls?: number } = {};
        installMockLlm(
          svcBa,
          {
            status: 'verified',
            confidence: 0.9,
            supporting: [
              {
                source: badAsnCite,
                excerpt: 'RIPEstat unique telemetry line for AS133.',
                credibility: 'high',
              },
            ],
            contradicting: [],
            reasoning: `Case 29e badAsn #${idx}`,
            caveats: [],
          },
          cap,
        );
        expect(
          (
            await svcBa.verifySingleClaim(
              makeClaim({ claim: `Case 29e badAsn #${idx}: ${badAsnCite}` }),
            )
          ).status,
        ).toBe('unverified');
        expect(cap.calls).toBe(1);
      }

      // Case 30 (R17 — Codex P1-1..P1-5, P2-7, P2-8, P2-11; Claude P1-1, P1-2, P2-3..P2-6, P2-13).
      // 30a: Operators, currencies, leading decimals, en-dash minus, and Unicode digits.
      for (const [idx, [snippet, cited]] of (
        [
          ['Packet loss < 5% across Iran', 'Packet loss > 5% across Iran'],
          ['Packet loss \u2264 5% across Iran', 'Packet loss \u2265 5% across Iran'],
          ['announced\u2260true for AS1', 'announced true for AS1'],
          ['Cost was $5 million total', 'Cost was \u20ac5 million total'],
          ['Traffic rose .5% overnight', 'Traffic rose 5% overnight'],
          ['Bandwidth shifted \u201310% today', 'Bandwidth shifted 10% today'],
          ['Reported count \u0665\u0660 nodes', 'Reported count \u0669\u0660 nodes'],
        ] as const
      ).entries()) {
        const opAdapter = {
          name: `Op ${idx}`,
          sourceType: 'network' as const,
          claimDomains: ['ops'],
          canVerify: () => true,
          fetchEvidence: async () => [
            {
              source: 'RIPEstat: AS13335',
              sourceType: 'network' as const,
              credibilityScore: 0.9,
              data: {},
              excerpt: snippet,
              relevance: 0.9,
              freshness: 0.95,
              stance: 'neutral' as const,
              retrievedAt: '2026-12-28T05:00:00.000Z',
            },
          ],
        };
        const svcOp = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [opAdapter],
        );
        const cap: { calls?: number } = {};
        installMockLlm(
          svcOp,
          {
            status: 'verified',
            confidence: 0.9,
            supporting: [{ source: 'RIPEstat: AS13335', excerpt: cited, credibility: 'high' }],
            contradicting: [],
            reasoning: `Case 30a op #${idx}`,
            caveats: [],
          },
          cap,
        );
        expect(
          (await svcOp.verifySingleClaim(makeClaim({ claim: `Case 30a op #${idx}: ${cited}` })))
            .status,
        ).toBe('unverified');
        expect(cap.calls).toBe(1);
      }

      // 30b: Verbatim cross-sentence stitching, strict safe-elision allowlist, leading negation, trailing truncation, and true verbatim positive.
      for (const [idx, [snippet, cited]] of (
        [
          ['Routing is stable in Iran. Routing failed in Iraq.', 'Iran routing failed'],
          [
            'Iran failed to restore internet access across Tehran province on Monday',
            'Iran restore internet access across Tehran province on Monday',
          ],
          [
            'AS13335 stopped announcing its prefixes across Europe today',
            'AS13335 announcing its prefixes across Europe today',
          ],
          ['An outage is unlikely in Iran today', 'outage is in Iran today'],
          ['Iran has 90 million users', 'Iran has 90 users'],
          ['Traffic rose 10 Gbps today', 'Traffic rose 10 today'],
          [
            'AS13335 (CLOUDFLARENET) \u2014 announced=false, 300 visible prefixes',
            'AS13335 (CLOUDFLARENET) \u2014 announced',
          ],
          // Isolated subsequence sentence-boundary mutant killer (all tokens match in order, only sentence boundary differs).
          [
            'Alpha beta gamma. Delta epsilon zeta routing.',
            'Alpha beta gamma delta epsilon zeta routing',
          ],
          // Isolated 0.7 compactness mutant killer (4 skipped parenthetical words -> 3/7 < 0.7).
          ['Iran (alpha beta gamma delta) zeta routing', 'Iran zeta routing'],
        ] as const
      ).entries()) {
        const gAdapter = {
          name: `Ground ${idx}`,
          sourceType: 'network' as const,
          claimDomains: ['ground'],
          canVerify: () => true,
          fetchEvidence: async () => [
            {
              source: 'Observer',
              sourceType: 'network' as const,
              credibilityScore: 0.9,
              data: {},
              excerpt: snippet,
              relevance: 0.9,
              freshness: 0.95,
              stance: 'neutral' as const,
              retrievedAt: '2026-12-28T05:00:00.000Z',
            },
          ],
        };
        const svcG = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [gAdapter],
        );
        const cap: { calls?: number } = {};
        installMockLlm(
          svcG,
          {
            status: 'verified',
            confidence: 0.9,
            supporting: [{ source: 'Observer', excerpt: cited, credibility: 'high' }],
            contradicting: [],
            reasoning: `Case 30b ground #${idx}`,
            caveats: [],
          },
          cap,
        );
        expect(
          (await svcG.verifySingleClaim(makeClaim({ claim: `Case 30b ground #${idx}: ${cited}` })))
            .status,
        ).toBe('unverified');
        expect(cap.calls).toBe(1);
      }
      // Positive checks: clause-separated state word does not block true quote; 1 skipped parenthetical word passes (>= 0.7).
      for (const [idx, [snippet, cited]] of (
        [
          ['Iraq was offline and Iran restored service', 'Iran restored service'],
          ['Iran (IR) RIS routing health today', 'Iran RIS routing health today'],
        ] as const
      ).entries()) {
        const okAdapter = {
          name: `GroundOk ${idx}`,
          sourceType: 'network' as const,
          claimDomains: ['ground'],
          canVerify: () => true,
          fetchEvidence: async () => [
            {
              source: 'Observer',
              sourceType: 'network' as const,
              credibilityScore: 0.9,
              data: {},
              excerpt: snippet,
              relevance: 0.9,
              freshness: 0.95,
              stance: 'neutral' as const,
              retrievedAt: '2026-12-28T05:00:00.000Z',
            },
          ],
        };
        const svcOk = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [okAdapter],
        );
        installMockLlm(svcOk, {
          status: 'verified',
          confidence: 0.9,
          supporting: [{ source: 'Observer', excerpt: cited, credibility: 'high' }],
          contradicting: [],
          reasoning: `Case 30b ok #${idx}`,
          caveats: [],
        });
        expect(
          (await svcOk.verifySingleClaim(makeClaim({ claim: `Case 30b ok #${idx}: ${cited}` })))
            .status,
        ).toBe('verified');
      }

      // 30c: Reserved provider families & aliases.
      for (const [idx, badVariant] of [
        'RDAP Domain: example.com',
        'RDAP (Domain): example.com',
        'RIPEstat ASN: example.com',
      ].entries()) {
        const svcPv = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [crtOnlyAdapter],
        );
        const cap: { calls?: number } = {};
        installMockLlm(
          svcPv,
          {
            status: 'verified',
            confidence: 0.9,
            supporting: [
              {
                source: badVariant,
                excerpt: 'crt.sh CT logs: 2 active certs, 1 unique hostnames',
                credibility: 'high',
              },
            ],
            contradicting: [],
            reasoning: `Case 30c bad variant #${idx}`,
            caveats: [],
          },
          cap,
        );
        expect(
          (
            await svcPv.verifySingleClaim(
              makeClaim({ claim: `Case 30c bad #${idx}: ${badVariant}` }),
            )
          ).status,
        ).toBe('unverified');
        expect(cap.calls).toBe(1);
      }
      const rdapDomAdapter = {
        name: 'RDAP Dom Adapter',
        sourceType: 'network' as const,
        claimDomains: ['domain'],
        canVerify: () => true,
        fetchEvidence: async () => [
          {
            source: 'Infra Pivot (RDAP Domain): example.com',
            sourceType: 'network' as const,
            credibilityScore: 0.88,
            url: 'https://rdap.org/domain/example.com',
            data: {},
            excerpt: 'RDAP example.com: registrar/org=Example.',
            relevance: 0.85,
            freshness: 0.9,
            stance: 'neutral' as const,
            retrievedAt: '2026-12-28T05:00:00.000Z',
          },
          {
            source: 'Infra Pivot (RIPEstat ASN): AS13335',
            sourceType: 'network' as const,
            credibilityScore: 0.9,
            url: 'https://stat.ripe.net/AS13335',
            data: {},
            excerpt: 'RIPEstat: AS13335 CLOUDFLARENET (announced=true)',
            relevance: 0.9,
            freshness: 0.95,
            stance: 'neutral' as const,
            retrievedAt: '2026-12-28T05:00:00.000Z',
          },
        ],
      };
      for (const [idx, [citedSrc, citedExc, adp]] of (
        [
          [
            'Infra Pivot (RDAP): example.com',
            'RDAP example.com: registrar/org=Example.',
            rdapDomAdapter,
          ],
          ['RIPEstat: AS13335', 'RIPEstat: AS13335 CLOUDFLARENET (announced=true)', rdapDomAdapter],
          ['crt.sh CT logs', 'crt.sh CT logs: 2 active certs, 1 unique hostnames', crtOnlyAdapter],
        ] as const
      ).entries()) {
        const svcAlias = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [adp],
        );
        installMockLlm(svcAlias, {
          status: 'verified',
          confidence: 0.9,
          supporting: [{ source: citedSrc, excerpt: citedExc, credibility: 'high' }],
          contradicting: [],
          reasoning: `Case 30c alias ok #${idx}`,
          caveats: [],
        });
        expect(
          (
            await svcAlias.verifySingleClaim(
              makeClaim({ claim: `Case 30c ok #${idx}: ${citedSrc}` }),
            )
          ).status,
        ).toBe('verified');
      }

      // 30d: Isolated item.url length-cap mutant killer, markdown-label URL/domain checks, remaining URLs, and prompt placeholders.
      const longUrl = `https://stat.ripe.net/AS13335?pad=${'a'.repeat(2_050)}`;
      const longUrlAdapter = {
        name: 'Long URL Adapter',
        sourceType: 'network' as const,
        claimDomains: ['asn'],
        canVerify: () => true,
        fetchEvidence: async () => [
          {
            source: 'RIPEstat: AS13335',
            sourceType: 'network' as const,
            credibilityScore: 0.9,
            url: longUrl,
            data: {},
            excerpt: 'AS13335 routing report.',
            relevance: 0.9,
            freshness: 0.95,
            stance: 'neutral' as const,
            retrievedAt: '2026-12-28T05:00:00.000Z',
          },
        ],
      };
      const svcLongUrl = new ClaimVerificationService(
        makeConfigService('test-key'),
        undefined,
        undefined,
        [longUrlAdapter],
      );
      installMockLlm(svcLongUrl, {
        status: 'verified',
        confidence: 0.9,
        supporting: [
          {
            source: 'RIPEstat: AS13335',
            url: longUrl,
            excerpt: 'AS13335 routing report.',
            credibility: 'high',
          },
        ],
        contradicting: [],
        reasoning: 'Case 30d long url cap',
        caveats: [],
      });
      expect(
        (await svcLongUrl.verifySingleClaim(makeClaim({ claim: 'Case 30d long url cap' }))).status,
      ).toBe('unverified');

      const ripeUrlAdapter = {
        name: 'RIPE URL Adapter',
        sourceType: 'network' as const,
        claimDomains: ['asn'],
        canVerify: () => true,
        fetchEvidence: async () => [
          {
            source: 'RIPEstat: AS13335',
            sourceType: 'network' as const,
            credibilityScore: 0.9,
            url: 'https://stat.ripe.net/AS13335',
            data: {},
            excerpt: 'AS13335 routing report.',
            relevance: 0.9,
            freshness: 0.95,
            stance: 'neutral' as const,
            retrievedAt: '2026-12-28T05:00:00.000Z',
          },
        ],
      };
      for (const [idx, badItemUrl] of [
        '[different.org](https://stat.ripe.net/AS13335)',
        '[https://different.org/a](https://stat.ripe.net/AS13335)',
        '[https:/stat.ripe.net/AS13335](https://stat.ripe.net/AS13335)',
        '[ftp://stat.ripe.net/AS13335](https://stat.ripe.net/AS13335)',
        '[//different.org/path](https://stat.ripe.net/AS13335)',
        '[different.org/path](https://stat.ripe.net/AS13335)',
        'RIPEstat https://stat.ripe.net/AS13335 //different.org/path',
        'RIPEstat https://stat.ripe.net/AS13335 different.org/path',
      ].entries()) {
        const svcBadU = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [ripeUrlAdapter],
        );
        const cap: { calls?: number } = {};
        installMockLlm(
          svcBadU,
          {
            status: 'verified',
            confidence: 0.9,
            supporting: [
              {
                source: 'RIPEstat: AS13335',
                url: badItemUrl,
                excerpt: 'AS13335 routing report.',
                credibility: 'high',
              },
            ],
            contradicting: [],
            reasoning: `Case 30d badItemUrl #${idx}`,
            caveats: [],
          },
          cap,
        );
        expect(
          (
            await svcBadU.verifySingleClaim(
              makeClaim({ claim: `Case 30d badItemUrl #${idx}: ${badItemUrl}` }),
            )
          ).status,
        ).toBe('unverified');
        expect(cap.calls).toBe(1);
      }

      for (const [idx, promptPh] of [
        'URL if available',
        'not specified',
        'not applicable',
        '',
        '#',
      ].entries()) {
        const svcPph = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [ripeUrlAdapter],
        );
        installMockLlm(svcPph, {
          status: 'verified',
          confidence: 0.9,
          supporting: [
            {
              source: 'RIPEstat: AS13335',
              url: promptPh,
              excerpt: 'AS13335 routing report.',
              credibility: 'high',
            },
          ],
          contradicting: [],
          reasoning: `Case 30d placeholder #${idx}`,
          caveats: [],
        });
        expect(
          (
            await svcPph.verifySingleClaim(
              makeClaim({ claim: `Case 30d placeholder #${idx}: ${promptPh}` }),
            )
          ).status,
        ).toBe('verified');
      }

      // 30e: Country demonyms, multiword demonym consumption, keyed fields, and structured URL positions.
      for (const [iso, okCite] of [
        ['SS', 'RIPEstat Country Routing: SS (South Sudanese routing)'],
        ['PG', 'RIPEstat Country Routing: PG (Papua New Guinean routing)'],
        ['DM', 'RIPEstat Country Routing: DM (Dominican routing)'],
        ['IR', 'RIPEstat Country and ASN Routing: IR'],
      ] as const) {
        const cAdp = {
          name: `CountryOk ${iso}`,
          sourceType: 'network' as const,
          claimDomains: ['routing'],
          canVerify: () => true,
          fetchEvidence: async () => [
            {
              source: `RIPEstat Country Routing: ${iso}`,
              sourceType: 'network' as const,
              credibilityScore: 0.9,
              data: {},
              excerpt: `Country routing telemetry ${iso}.`,
              relevance: 0.9,
              freshness: 0.95,
              stance: 'neutral' as const,
              retrievedAt: '2026-12-28T05:00:00.000Z',
            },
          ],
        };
        const svcCo = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [cAdp],
        );
        installMockLlm(svcCo, {
          status: 'verified',
          confidence: 0.9,
          supporting: [
            { source: okCite, excerpt: `Country routing telemetry ${iso}.`, credibility: 'high' },
          ],
          contradicting: [],
          reasoning: `Case 30e ok ${iso}`,
          caveats: [],
        });
        expect(
          (await svcCo.verifySingleClaim(makeClaim({ claim: `Case 30e ok ${iso}: ${okCite}` })))
            .status,
        ).toBe('verified');
      }

      for (const [idx, badC30] of [
        'South African routing report',
        'Philippine routing report',
        'Turkmenistani routing report',
        'Iraqis routing report',
        'iq',
        'Report on iq',
        'iq outage',
        'RIPEstat Country Routing: IR (country=Iq)',
        'RIPEstat Country Routing: IR (country=ZZ)',
        'RIPEstat https://stat.ripe.net/app/launchpad/us',
        'RIPEstat https://stat.ripe.net/app/launchpad/it',
        'RIPEstat https://stat.ripe.net/app/launchpad/CAN',
      ].entries()) {
        const svcCb30 = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [irCountryAdapter],
        );
        const cap: { calls?: number } = {};
        installMockLlm(
          svcCb30,
          {
            status: 'verified',
            confidence: 0.9,
            supporting: [
              { source: badC30, excerpt: 'Iran routing telemetry observed.', credibility: 'high' },
            ],
            contradicting: [],
            reasoning: `Case 30e bad #${idx}`,
            caveats: [],
          },
          cap,
        );
        expect(
          (await svcCb30.verifySingleClaim(makeClaim({ claim: `Case 30e bad #${idx}: ${badC30}` })))
            .status,
        ).toBe('unverified');
        expect(cap.calls).toBe(1);
      }

      // Case 31 (R18 — Codex P1-1..P1-4, P2-6..P2-8; Claude P1-1, P1-2, P2-2..P2-6).
      const makeSingleAdapter = (source: string, excerpt: string, url?: string) => ({
        name: `R18 ${source}`,
        sourceType: 'network' as const,
        claimDomains: ['r18'],
        canVerify: () => true,
        fetchEvidence: async () => [
          {
            source,
            sourceType: 'network' as const,
            credibilityScore: 0.9,
            url,
            data: {},
            excerpt,
            relevance: 0.9,
            freshness: 0.95,
            stance: 'neutral' as const,
            retrievedAt: '2026-12-28T05:00:00.000Z',
          },
        ],
      });

      // 31a: Unicode minus before currency, Unicode currency symbol (\p{Sc}), Unicode sentence boundary,
      // strict balanced country-code parenthetical elision, and safe-filler 0.7 compactness mutant killer.
      for (const [idx, [snippet, cited]] of (
        [
          ['Net change \u2212\u20ac50 million', 'Net change \u20ac50 million'],
          ['Costs totaled \u20bd50 million today', 'Costs totaled 50 million today'],
          ['Traffic rose 10 (million) packets today', 'Traffic rose 10 packets today'],
          ['Traffic rose 10 (Gbps) today', 'Traffic rose 10 today'],
          [
            'Iran (IR) RIS routing health as of 2026-12-28T00:00:00.000Z (BGP anomaly detected): 900 IPv4 prefixes (baseline 1400, 35.7% drop)',
            'Iran (IR) RIS routing health as of 2026-12-28T00:00:00.000Z: 900 IPv4 prefixes',
          ],
          [
            'The certificate for example.com (revoked) is trusted by browsers',
            'The certificate for example.com is trusted by browsers',
          ],
          [
            'Iran internet access (offline since Monday) is working for all users nationwide today',
            'Iran internet access is working for all users nationwide today',
          ],
          [
            'Sources (Reuters reports Iran officials deliberately avoided cutting internet access',
            'Iran officials cutting internet access',
          ],
          ['Routing stable\u3002Iran lost connectivity', 'Routing stable Iran lost connectivity'],
          // Safe-filler-only compactness mutant killer: 6/9 = 0.667 < 0.7 (kills 0.7 -> 0.5 and 0.7 -> 0.6).
          ['Alpha beta gamma the of in delta epsilon zeta', 'Alpha beta gamma delta epsilon zeta'],
        ] as const
      ).entries()) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [makeSingleAdapter('Observer', snippet)],
        );
        const cap: { calls?: number } = {};
        installMockLlm(
          svc,
          {
            status: 'verified',
            confidence: 0.9,
            supporting: [{ source: 'Observer', excerpt: cited, credibility: 'high' }],
            contradicting: [],
            reasoning: `Case 31a reject #${idx}`,
            caveats: [],
          },
          cap,
        );
        expect(
          (await svc.verifySingleClaim(makeClaim({ claim: `Case 31a reject #${idx}` }))).status,
        ).toBe('unverified');
        expect(cap.calls).toBe(1);
      }

      for (const [idx, [snippet, cited]] of (
        [
          ['Iran (IR) RIS routing health today', 'Iran RIS routing health today'],
          ['United States (US) routing observed', 'United States routing observed'],
          // 5/7 = 0.714 >= 0.7 using safe fillers only.
          ['Alpha beta gamma the of delta epsilon', 'Alpha beta gamma delta epsilon'],
        ] as const
      ).entries()) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [makeSingleAdapter('Observer', snippet)],
        );
        installMockLlm(svc, {
          status: 'verified',
          confidence: 0.9,
          supporting: [{ source: 'Observer', excerpt: cited, credibility: 'high' }],
          contradicting: [],
          reasoning: `Case 31a accept #${idx}`,
          caveats: [],
        });
        expect(
          (await svc.verifySingleClaim(makeClaim({ claim: `Case 31a accept #${idx}` }))).status,
        ).toBe('verified');
      }

      // 31b: Stateless punctuation boundaries, single newline wrap, arrow tokenization, and mutant killers.
      for (const [idx, [snippet, cited]] of (
        [
          ['In 2019 Iran cut internet access without warning', 'Iran cut internet access'],
          [
            'Iran blocked all mobile traffic except government networks',
            'Iran blocked all mobile traffic',
          ],
          ['Traffic will stay offline unless repairs finish', 'Traffic will stay offline'],
          [
            'There is no doubt that Iran shut down mobile networks',
            'Iran shut down mobile networks',
          ],
          ['Iraq was not offline but Iran lost connectivity', 'Iran lost connectivity'],
          [
            'Iran cut internet\naccess nationwide for a week',
            'Iran cut internet access nationwide',
          ],
          ['AS3356 -> AS1299 -> AS13335 path observed', 'AS3356'],
        ] as const
      ).entries()) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [makeSingleAdapter('Observer', snippet)],
        );
        installMockLlm(svc, {
          status: 'verified',
          confidence: 0.9,
          supporting: [{ source: 'Observer', excerpt: cited, credibility: 'high' }],
          contradicting: [],
          reasoning: `Case 31b accept #${idx}`,
          caveats: [],
        });
        expect(
          (await svc.verifySingleClaim(makeClaim({ claim: `Case 31b accept #${idx}` }))).status,
        ).toBe('verified');
      }

      // 31c: Provider entity-kind inference & reserved-family prefix mutant killers.
      for (const [idx, [sentSrc, citedSrc, excerpt, expectedStatus]] of (
        [
          ['RIPEstat: AS13335', 'RIPEstat IP: AS13335', 'AS13335 routing telemetry.', 'unverified'],
          [
            'Infra Pivot (RIPEstat ASN): AS13335',
            'Infra Pivot (RIPEstat IP): AS13335',
            'AS13335 routing telemetry.',
            'unverified',
          ],
          [
            'RIPEstat Country Routing: IR',
            'Infra Pivot (RIPEstat IP): IR',
            'Iran routing telemetry observed.',
            'unverified',
          ],
          ['RIPEstat: AS13335', 'RIPEstat ASN: AS13335', 'AS13335 routing telemetry.', 'verified'],
        ] as const
      ).entries()) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [makeSingleAdapter(sentSrc, excerpt)],
        );
        installMockLlm(svc, {
          status: 'verified',
          confidence: 0.9,
          supporting: [{ source: citedSrc, excerpt, credibility: 'high' }],
          contradicting: [],
          reasoning: `Case 31c #${idx}`,
          caveats: [],
        });
        expect((await svc.verifySingleClaim(makeClaim({ claim: `Case 31c #${idx}` }))).status).toBe(
          expectedStatus,
        );
      }

      // 31d: Markdown item.url labels owning queried domain vs conflicting bare domains (incl. trailing dot & directLabelUrl).
      for (const [idx, [sentSrc, sentUrl, itemSrc, itemUrl, excerpt, expectedStatus]] of (
        [
          [
            'Infra Pivot (crt.sh): example.com',
            'https://crt.sh/?q=example.com',
            'Infra Pivot (crt.sh): example.com',
            '[crt.sh: example.com](https://crt.sh/?q=example.com)',
            'crt.sh CT logs: 2 active certs.',
            'verified',
          ],
          [
            'Infra Pivot (crt.sh): example.com',
            'https://crt.sh/?q=example.com',
            'Infra Pivot (crt.sh): example.com',
            '[Infra Pivot (crt.sh): example.com](https://crt.sh/?q=example.com)',
            'crt.sh CT logs: 2 active certs.',
            'verified',
          ],
          [
            'Infra Pivot (RDAP Domain): example.com',
            'https://rdap.org/domain/example.com',
            'Infra Pivot (RDAP Domain): example.com',
            '[RDAP example.com](https://rdap.org/domain/example.com)',
            'RDAP example.com: active.',
            'verified',
          ],
          [
            'Wikipedia: Node.js',
            'https://en.wikipedia.org/wiki/Node.js',
            'Wikipedia: Node.js',
            '[Node.js](https://en.wikipedia.org/wiki/Node.js)',
            'Node.js is a JavaScript runtime.',
            'verified',
          ],
          [
            'RIPEstat: AS13335',
            'https://stat.ripe.net/AS13335',
            'RIPEstat: AS13335',
            '[different.org.](https://stat.ripe.net/AS13335)',
            'AS13335 routing report.',
            'unverified',
          ],
          [
            'RIPEstat: AS13335',
            'https://stat.ripe.net/AS13335',
            'RIPEstat: AS13335',
            'RIPEstat https://stat.ripe.net/AS13335 different.org',
            'AS13335 routing report.',
            'unverified',
          ],
          [
            'Infra Pivot (RDAP Domain): example.com',
            'https://rdap.org/domain/example.com',
            'Infra Pivot (RDAP Domain): example.com',
            '[different.org](https://rdap.org/domain/example.com)',
            'RDAP example.com: active.',
            'unverified',
          ],
          [
            'RIPEstat: AS13335',
            'https://stat.ripe.net/AS13335',
            'https://stat.ripe.net/AS13335',
            '[different.org](https://stat.ripe.net/AS13335)',
            'AS13335 routing report.',
            'unverified',
          ],
        ] as const
      ).entries()) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [makeSingleAdapter(sentSrc, excerpt, sentUrl)],
        );
        installMockLlm(svc, {
          status: 'verified',
          confidence: 0.9,
          supporting: [{ source: itemSrc, url: itemUrl, excerpt, credibility: 'high' }],
          contradicting: [],
          reasoning: `Case 31d #${idx}`,
          caveats: [],
        });
        expect((await svc.verifySingleClaim(makeClaim({ claim: `Case 31d #${idx}` }))).status).toBe(
          expectedStatus,
        );
      }

      // 31e: Country multi-word keyed fields, date abbreviations, noun demonyms, and structured COM URL segment.
      for (const [iso, okCite] of [
        ['SV', 'RIPEstat Country Routing (country: El Salvador)'],
        ['LK', 'RIPEstat Country Routing (country: Sri Lanka)'],
        ['SM', 'RIPEstat Country Routing: SM (country: San Marino)'],
        ['IR', 'RIPEstat Country Routing: IR (on Mar 3)'],
      ] as const) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [
            makeSingleAdapter(
              `RIPEstat Country Routing: ${iso}`,
              `Country routing telemetry ${iso}.`,
            ),
          ],
        );
        installMockLlm(svc, {
          status: 'verified',
          confidence: 0.9,
          supporting: [
            { source: okCite, excerpt: `Country routing telemetry ${iso}.`, credibility: 'high' },
          ],
          contradicting: [],
          reasoning: `Case 31e ok ${iso}`,
          caveats: [],
        });
        expect(
          (await svc.verifySingleClaim(makeClaim({ claim: `Case 31e ok ${iso}` }))).status,
        ).toBe('verified');
      }

      for (const [idx, badC31] of [
        'Swedes routing report',
        'Danes routing report',
        'Poles routing report',
        'Turks routing report',
        'Finns routing report',
        'Spaniards routing report',
        'RIPEstat https://stat.ripe.net/app/launchpad/COM',
      ].entries()) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [makeSingleAdapter('RIPEstat Country Routing: IR', 'Iran routing telemetry observed.')],
        );
        const cap: { calls?: number } = {};
        installMockLlm(
          svc,
          {
            status: 'verified',
            confidence: 0.9,
            supporting: [
              { source: badC31, excerpt: 'Iran routing telemetry observed.', credibility: 'high' },
            ],
            contradicting: [],
            reasoning: `Case 31e bad #${idx}`,
            caveats: [],
          },
          cap,
        );
        expect(
          (await svc.verifySingleClaim(makeClaim({ claim: `Case 31e bad #${idx}` }))).status,
        ).toBe('unverified');
        expect(cap.calls).toBe(1);
      }

      // Case 32 (R19 — Codex P1-1..P1-4, P2-5, P2-6; Claude P1-2, P2-1..P2-7).
      // 32a: Rejections — whitespace-separated negative currency, Unicode arrow direction, and by/to/from elision.
      for (const [idx, [snippet, cited]] of (
        [
          ['The net change was \u2212 \u20ac50 million', 'The net change was \u20ac50 million'],
          ['AS1 \u2192 AS2', 'AS1 \u2190 AS2'],
          ['Iran hacked by Israel', 'Iran hacked Israel'],
          ['Traffic in Iraq fell to 20%', 'Traffic in Iraq fell 20%'],
          ['Traffic in Iraq fell from 20%', 'Traffic in Iraq fell 20%'],
        ] as const
      ).entries()) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [makeSingleAdapter('Observer', snippet)],
        );
        const cap: { calls?: number } = {};
        installMockLlm(
          svc,
          {
            status: 'verified',
            confidence: 0.9,
            supporting: [{ source: 'Observer', excerpt: cited, credibility: 'high' }],
            contradicting: [],
            reasoning: `Case 32a reject #${idx}`,
            caveats: [],
          },
          cap,
        );
        expect(
          (await svc.verifySingleClaim(makeClaim({ claim: `Case 32a reject #${idx}` }))).status,
        ).toBe('unverified');
        expect(cap.calls).toBe(1);
      }

      // 32b: Acceptances — affirmative negation idioms, cross-clause action rejection, headline newline split, Unicode arrow prefix.
      for (const [idx, [snippet, cited]] of (
        [
          ['There is no denying that Iran lost connectivity', 'Iran lost connectivity'],
          ['Officials cannot deny that Iran lost connectivity', 'Iran lost connectivity'],
          ['It is not false that Iran lost connectivity', 'Iran lost connectivity'],
          ['It is not disputed that Iran lost connectivity', 'Iran lost connectivity'],
          ['Officials have not denied that Iran lost connectivity', 'Iran lost connectivity'],
          [
            'Iran rejects US proposal and shuts down internet nationwide',
            'shuts down internet nationwide',
          ],
          ['No outage in Iran\nOutage detected in Iraq', 'Outage detected in Iraq'],
          ['AS1 \u2192 AS2', 'AS1'],
        ] as const
      ).entries()) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [makeSingleAdapter('Observer', snippet)],
        );
        installMockLlm(svc, {
          status: 'verified',
          confidence: 0.9,
          supporting: [{ source: 'Observer', excerpt: cited, credibility: 'high' }],
          contradicting: [],
          reasoning: `Case 32b accept #${idx}`,
          caveats: [],
        });
        expect(
          (await svc.verifySingleClaim(makeClaim({ claim: `Case 32b accept #${idx}` }))).status,
        ).toBe('verified');
      }

      // 32c: Keyed country codes with trailing prose (reject) & non-country names John Dane / north pole (accept).
      for (const [idx, [sentIso, badCited]] of (
        [
          ['IR', 'RIPEstat Country Routing: IR (country=IN report)'],
          ['IQ', 'BGP monitor country=it routing'],
          ['IQ', 'BGP dashboard country=no status'],
          ['IQ', 'BGP feed cc=me telemetry'],
          ['IQ', 'BGP monitor country=zz status=ok'],
        ] as const
      ).entries()) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [
            makeSingleAdapter(
              `RIPEstat Country Routing: ${sentIso}`,
              `Country routing telemetry ${sentIso}.`,
            ),
          ],
        );
        const cap: { calls?: number } = {};
        installMockLlm(
          svc,
          {
            status: 'verified',
            confidence: 0.9,
            supporting: [
              {
                source: badCited,
                excerpt: `Country routing telemetry ${sentIso}.`,
                credibility: 'high',
              },
            ],
            contradicting: [],
            reasoning: `Case 32c reject #${idx}`,
            caveats: [],
          },
          cap,
        );
        expect(
          (await svc.verifySingleClaim(makeClaim({ claim: `Case 32c reject #${idx}` }))).status,
        ).toBe('unverified');
        expect(cap.calls).toBe(1);
      }

      for (const [idx, okCite] of ['BGP monitor by John Dane', 'north pole telemetry'].entries()) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [makeSingleAdapter('RIPEstat Country Routing: IQ', 'Country routing telemetry IQ.')],
        );
        installMockLlm(svc, {
          status: 'verified',
          confidence: 0.9,
          supporting: [
            { source: okCite, excerpt: 'Country routing telemetry IQ.', credibility: 'high' },
          ],
          contradicting: [],
          reasoning: `Case 32c accept #${idx}`,
          caveats: [],
        });
        expect(
          (await svc.verifySingleClaim(makeClaim({ claim: `Case 32c accept #${idx}` }))).status,
        ).toBe('verified');
      }

      // 32d: Markdown item.url label ASN and country reconciliation (Codex P2-6).
      for (const [idx, [sentSrc, sentUrl, itemUrl, excerpt]] of (
        [
          [
            'RIPEstat: AS13335',
            'https://stat.ripe.net/AS13335',
            '[RIPEstat: AS15169](https://stat.ripe.net/AS13335)',
            'AS13335 routing report.',
          ],
          [
            'RIPEstat Country Routing: IR',
            'https://stat.ripe.net/app/launchpad/IR',
            '[IQ](https://stat.ripe.net/app/launchpad/IR)',
            'Iran routing telemetry observed.',
          ],
        ] as const
      ).entries()) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [makeSingleAdapter(sentSrc, excerpt, sentUrl)],
        );
        const cap: { calls?: number } = {};
        installMockLlm(
          svc,
          {
            status: 'verified',
            confidence: 0.9,
            supporting: [{ source: sentSrc, url: itemUrl, excerpt, credibility: 'high' }],
            contradicting: [],
            reasoning: `Case 32d reject #${idx}`,
            caveats: [],
          },
          cap,
        );
        expect(
          (await svc.verifySingleClaim(makeClaim({ claim: `Case 32d reject #${idx}` }))).status,
        ).toBe('unverified');
        expect(cap.calls).toBe(1);
      }

      // Case 33 (R20 — Codex P1-1..P1-4, P2-5, P2-6; Claude P1-1..P1-4, P2-1, P2-5, P2-6, P2-8, P2-9).
      // 33a: Rejections — whitespace ASCII minus before ordinary numbers.
      for (const [idx, [snippet, cited]] of (
        [['The net change was - 50 million', 'The net change was 50 million']] as const
      ).entries()) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [makeSingleAdapter('Observer', snippet)],
        );
        const cap: { calls?: number } = {};
        installMockLlm(
          svc,
          {
            status: 'verified',
            confidence: 0.9,
            supporting: [{ source: 'Observer', excerpt: cited, credibility: 'high' }],
            contradicting: [],
            reasoning: `Case 33a reject #${idx}`,
            caveats: [],
          },
          cap,
        );
        expect(
          (await svc.verifySingleClaim(makeClaim({ claim: `Case 33a reject #${idx}` }))).status,
        ).toBe('unverified');
        expect(cap.calls).toBe(1);
      }

      // 33b: Acceptances — title abbreviations, company/date/U.S. sentence splits, double-negative without contrast,
      // post-comma non-refuting negatives, hyphenated prefix count, and action rejection without epistemic nouns.
      for (const [idx, [snippet, cited]] of (
        [
          ['No service at Acme Corp. Iran lost connectivity', 'Iran lost connectivity'],
          ['No outage in 5 Jan. Iran lost connectivity', 'Iran lost connectivity'],
          ['No outage in the U.S. Iran lost connectivity', 'Iran lost connectivity'],
          ['No outage in the U.S. However, Iran lost connectivity', 'Iran lost connectivity'],
          ['Iran lost connectivity is not denied', 'Iran lost connectivity'],
          ['Iran lost connectivity, officials have not commented', 'Iran lost connectivity'],
          [
            'Iran lost connectivity, the government has not restored service',
            'Iran lost connectivity',
          ],
          ['Iran lost connectivity, which was not restored until Monday', 'Iran lost connectivity'],
          ['Iran lost connectivity, not Iraq', 'Iran lost connectivity'],
          ['AS13335 - 300 visible prefixes', '300 visible prefixes'],
          [
            'Iran rejects US proposal and shuts down internet nationwide',
            'shuts down internet nationwide',
          ],
        ] as const
      ).entries()) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [makeSingleAdapter('Observer', snippet)],
        );
        installMockLlm(svc, {
          status: 'verified',
          confidence: 0.9,
          supporting: [{ source: 'Observer', excerpt: cited, credibility: 'high' }],
          contradicting: [],
          reasoning: `Case 33b accept #${idx}`,
          caveats: [],
        });
        expect(
          (await svc.verifySingleClaim(makeClaim({ claim: `Case 33b accept #${idx}` }))).status,
        ).toBe('verified');
      }

      // 33c: Quoted and consecutive keyed country fields (Codex P2-5).
      for (const [idx, badCited] of [
        'BGP country="IN" report',
        'BGP country=IR cc=no',
        'RIPEstat Country Routing: IR (country="El Salvador" report)',
      ].entries()) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [makeSingleAdapter('RIPEstat Country Routing: IR', 'Country routing telemetry IR.')],
        );
        const cap: { calls?: number } = {};
        installMockLlm(
          svc,
          {
            status: 'verified',
            confidence: 0.9,
            supporting: [
              { source: badCited, excerpt: 'Country routing telemetry IR.', credibility: 'high' },
            ],
            contradicting: [],
            reasoning: `Case 33c reject #${idx}`,
            caveats: [],
          },
          cap,
        );
        expect(
          (await svc.verifySingleClaim(makeClaim({ claim: `Case 33c reject #${idx}` }))).status,
        ).toBe('unverified');
        expect(cap.calls).toBe(1);
      }

      // 33d: Unified item.url label checks (Markdown + non-Markdown) — provider mismatch, ASN/country mismatch,
      // parent domain acceptance, snippet-text ASN acceptance, and prose "as 2026 begins" non-false-positive.
      for (const [idx, [sentSrc, sentUrl, itemUrl, excerpt]] of (
        [
          [
            'RIPEstat Country Routing: IR',
            'https://stat.ripe.net/app/launchpad/IR',
            '[SEC EDGAR](https://stat.ripe.net/app/launchpad/IR)',
            'Iran routing telemetry observed.',
          ],
          [
            'RIPEstat Country Routing: IR',
            'https://stat.ripe.net/app/launchpad/IR',
            'SEC EDGAR (https://stat.ripe.net/app/launchpad/IR)',
            'Iran routing telemetry observed.',
          ],
          [
            'RIPEstat: AS13335',
            'https://stat.ripe.net/AS13335',
            'AS15169 (https://stat.ripe.net/AS13335)',
            'AS13335 routing report.',
          ],
          [
            'RIPEstat Country Routing: IR',
            'https://stat.ripe.net/app/launchpad/IR',
            'Iraq https://stat.ripe.net/app/launchpad/IR',
            'Iran routing telemetry observed.',
          ],
        ] as const
      ).entries()) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [makeSingleAdapter(sentSrc, excerpt, sentUrl)],
        );
        const cap: { calls?: number } = {};
        installMockLlm(
          svc,
          {
            status: 'verified',
            confidence: 0.9,
            supporting: [{ source: sentSrc, url: itemUrl, excerpt, credibility: 'high' }],
            contradicting: [],
            reasoning: `Case 33d reject #${idx}`,
            caveats: [],
          },
          cap,
        );
        expect(
          (await svc.verifySingleClaim(makeClaim({ claim: `Case 33d reject #${idx}` }))).status,
        ).toBe('unverified');
        expect(cap.calls).toBe(1);
      }

      for (const [idx, [sentSrc, sentUrl, itemUrl, excerpt]] of (
        [
          [
            'Wikipedia: Iran',
            'https://en.wikipedia.org/wiki/Iran',
            '[wikipedia.org](https://en.wikipedia.org/wiki/Iran)',
            'Iran internet censorship history.',
          ],
          [
            'RIPEstat: AS13335',
            'https://stat.ripe.net/AS13335',
            '[ripe.net](https://stat.ripe.net/AS13335)',
            'AS13335 routing report.',
          ],
          [
            'GDELT: news.example.com',
            'https://news.example.com/a',
            '[Iran lost connectivity as 2026 begins](https://news.example.com/a)',
            'Iran lost connectivity as 2026 begins nationwide.',
          ],
          [
            'GDELT: news.example.com',
            'https://news.example.com/b',
            '[AS13335 outage report](https://news.example.com/b)',
            'Network monitors reported an AS13335 outage in Iran.',
          ],
        ] as const
      ).entries()) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [makeSingleAdapter(sentSrc, excerpt, sentUrl)],
        );
        installMockLlm(svc, {
          status: 'verified',
          confidence: 0.9,
          supporting: [{ source: sentSrc, url: itemUrl, excerpt, credibility: 'high' }],
          contradicting: [],
          reasoning: `Case 33d accept #${idx}`,
          caveats: [],
        });
        expect(
          (await svc.verifySingleClaim(makeClaim({ claim: `Case 33d accept #${idx}` }))).status,
        ).toBe('verified');
      }

      // Case 34 (R21 — Codex P1-2, P1-3, P2-5..P2-7; Claude P2-1..P2-6).
      // 34b: Acceptances — U.S. sentence splits, bullets/separators kept positive,
      // non-refuting denial objects, unknown/none headline prefixes, attitude-noun rejection, and but-without-denial.
      for (const [idx, [snippet, cited]] of (
        [
          [
            'No outage was reported in the U.S. Cloudflare said Iran lost connectivity',
            'Iran lost connectivity',
          ],
          [
            'No outage was reported in the U.S. Tehran said Iran lost connectivity',
            'Iran lost connectivity',
          ],
          [
            'No outage was reported in the U.S. Iranian networks lost connectivity',
            'Iranian networks lost connectivity',
          ],
          [
            'No outage was reported in the U.S. Internet monitors reported Iran lost connectivity',
            'Iran lost connectivity',
          ],
          ['Key facts:\n- 50 million users lost access', '50 million users lost access'],
          ['- 50 million users lost access in Iran', '50 million users lost access in Iran'],
          ['Connectivity level - 45% of normal', '45% of normal'],
          ['Iran lost connectivity, officials denied responsibility', 'Iran lost connectivity'],
          [
            'Iran lost connectivity \u2014 officials denied responsibility',
            'Iran lost connectivity',
          ],
          ['Iran lost connectivity: government denied involvement', 'Iran lost connectivity'],
          ['Iran lost connectivity, but officials did not comment', 'Iran lost connectivity'],
          ['Status unknown \u2014 much of Iran lost connectivity', 'Iran lost connectivity'],
          ['Casualties: none \u2014 on Monday Iran lost connectivity', 'Iran lost connectivity'],
          [
            'Iran dismissed concerns and shut down internet nationwide',
            'shut down internet nationwide',
          ],
        ] as const
      ).entries()) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [makeSingleAdapter('Observer', snippet)],
        );
        installMockLlm(svc, {
          status: 'verified',
          confidence: 0.9,
          supporting: [{ source: 'Observer', excerpt: cited, credibility: 'high' }],
          contradicting: [],
          reasoning: `Case 34b accept #${idx}`,
          caveats: [],
        });
        expect(
          (await svc.verifySingleClaim(makeClaim({ claim: `Case 34b accept #${idx}` }))).status,
        ).toBe('verified');
      }

      // 34c: Mixed reserved-provider labels and mixed-case AS mismatch labels (reject), plus self-identifier exemptions (accept).
      for (const [idx, [sentSrc, sentUrl, itemUrl, excerpt]] of (
        [
          [
            'RIPEstat: AS13335',
            'https://stat.ripe.net/AS13335',
            '[RIPEstat via GitHub](https://stat.ripe.net/AS13335)',
            'AS13335 routing report.',
          ],
          [
            'RIPEstat: AS13335',
            'https://stat.ripe.net/AS13335',
            'RIPEstat via GitHub (https://stat.ripe.net/AS13335)',
            'AS13335 routing report.',
          ],
          [
            'RIPEstat: AS13335',
            'https://stat.ripe.net/AS13335',
            '[RIPEstat: as 15169](https://stat.ripe.net/AS13335)',
            'AS13335 routing report.',
          ],
          [
            'RIPEstat: AS13335',
            'https://stat.ripe.net/AS13335',
            '[RIPEstat as 15169](https://stat.ripe.net/AS13335)',
            'AS13335 routing report.',
          ],
          [
            'RIPEstat: AS13335',
            'https://stat.ripe.net/AS13335',
            '[As 15169](https://stat.ripe.net/AS13335)',
            'AS13335 routing report.',
          ],
        ] as const
      ).entries()) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [makeSingleAdapter(sentSrc, excerpt, sentUrl)],
        );
        const cap: { calls?: number } = {};
        installMockLlm(
          svc,
          {
            status: 'verified',
            confidence: 0.9,
            supporting: [{ source: sentSrc, url: itemUrl, excerpt, credibility: 'high' }],
            contradicting: [],
            reasoning: `Case 34c reject #${idx}`,
            caveats: [],
          },
          cap,
        );
        expect(
          (await svc.verifySingleClaim(makeClaim({ claim: `Case 34c reject #${idx}` }))).status,
        ).toBe('unverified');
        expect(cap.calls).toBe(1);
      }

      for (const [idx, [sentSrc, sentUrl, itemUrl, excerpt]] of (
        [
          [
            'GitHub: openrdap/rdap',
            'https://github.com/openrdap/rdap',
            '[openrdap/rdap](https://github.com/openrdap/rdap)',
            'Open-source protocol client repository.',
          ],
          [
            'GitHub: InetIntel/ioda',
            'https://github.com/InetIntel/ioda',
            '[InetIntel/ioda](https://github.com/InetIntel/ioda)',
            'Internet outage detection repository.',
          ],
          [
            'Wikipedia: GitHub',
            'https://en.wikipedia.org/wiki/GitHub',
            '[GitHub](https://en.wikipedia.org/wiki/GitHub)',
            'Developer platform owned by Microsoft.',
          ],
        ] as const
      ).entries()) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [makeSingleAdapter(sentSrc, excerpt, sentUrl)],
        );
        installMockLlm(svc, {
          status: 'verified',
          confidence: 0.9,
          supporting: [{ source: sentSrc, url: itemUrl, excerpt, credibility: 'high' }],
          contradicting: [],
          reasoning: `Case 34c accept #${idx}`,
          caveats: [],
        });
        expect(
          (await svc.verifySingleClaim(makeClaim({ claim: `Case 34c accept #${idx}` }))).status,
        ).toBe('verified');
      }

      // Case 35 (R22 — Codex P1-1..P1-4, P2-6; Claude P1-1..P1-3, P2-1..P2-7).
      // 35a: Rejections — restored at/of minus cues.
      for (const [idx, [snippet, cited]] of (
        [
          ['Annual growth stood at - 5%', 'Annual growth stood at 5%'],
          ['The bank set a rate of - 1%', 'The bank set a rate of 1%'],
          ['temperature at - 5 degrees', 'temperature at 5 degrees'],
          ['Margin of - 5%', 'Margin of 5%'],
        ] as const
      ).entries()) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [makeSingleAdapter('Observer', snippet)],
        );
        const cap: { calls?: number } = {};
        installMockLlm(
          svc,
          {
            status: 'verified',
            confidence: 0.9,
            supporting: [{ source: 'Observer', excerpt: cited, credibility: 'high' }],
            contradicting: [],
            reasoning: `Case 35a reject #${idx}`,
            caveats: [],
          },
          cap,
        );
        expect(
          (await svc.verifySingleClaim(makeClaim({ claim: `Case 35a reject #${idx}` }))).status,
        ).toBe('unverified');
        expect(cap.calls).toBe(1);
      }

      // 35b: Acceptances — "<prep> the U.S." splits, non-clause-taking newline breaks,
      // non-standalone "False flag..." line, "did not take officials by surprise", and unpunctuated "but did not comment".
      for (const [idx, [snippet, cited]] of (
        [
          ['Nothing was reported by the U.S. Iran lost connectivity', 'Iran lost connectivity'],
          ['No attacks against the U.S. Iran lost connectivity', 'Iran lost connectivity'],
          ['No outages across most of the U.S. Iran lost connectivity', 'Iran lost connectivity'],
          ['No images\nIran lost connectivity', 'Iran lost connectivity'],
          ['No reports\nIran lost connectivity', 'Iran lost connectivity'],
          ['No messages\nIran lost connectivity', 'Iran lost connectivity'],
          [
            'Iran lost connectivity\nFalse flag operations continue in Iraq',
            'Iran lost connectivity',
          ],
          [
            'Iran lost connectivity, which did not take officials by surprise',
            'Iran lost connectivity',
          ],
          ['Iran lost connectivity but officials did not comment', 'Iran lost connectivity'],
          [
            'Iran lost connectivity, officials denied access to journalists',
            'Iran lost connectivity',
          ],
        ] as const
      ).entries()) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [makeSingleAdapter('Observer', snippet)],
        );
        installMockLlm(svc, {
          status: 'verified',
          confidence: 0.9,
          supporting: [{ source: 'Observer', excerpt: cited, credibility: 'high' }],
          contradicting: [],
          reasoning: `Case 35b accept #${idx}`,
          caveats: [],
        });
        expect(
          (await svc.verifySingleClaim(makeClaim({ claim: `Case 35b accept #${idx}` }))).status,
        ).toBe('verified');
      }

      // 35c: Bare provider label rejected even if repo identifier contains provider name;
      // prose "as 14 provinces" and formatted quantities ("as 1,000", "as 1.5 million") accepted.
      const bareRdapSvc = new ClaimVerificationService(
        makeConfigService('test-key'),
        undefined,
        undefined,
        [
          makeSingleAdapter(
            'GitHub: openrdap/rdap',
            'Open-source protocol client repository.',
            'https://github.com/openrdap/rdap',
          ),
        ],
      );
      const bareRdapCap: { calls?: number } = {};
      installMockLlm(
        bareRdapSvc,
        {
          status: 'verified',
          confidence: 0.9,
          supporting: [
            {
              source: 'GitHub: openrdap/rdap',
              url: '[RDAP](https://github.com/openrdap/rdap)',
              excerpt: 'Open-source protocol client repository.',
              credibility: 'high',
            },
          ],
          contradicting: [],
          reasoning: 'Case 35c reject bare RDAP',
          caveats: [],
        },
        bareRdapCap,
      );
      expect(
        (await bareRdapSvc.verifySingleClaim(makeClaim({ claim: 'Case 35c reject bare RDAP' })))
          .status,
      ).toBe('unverified');
      expect(bareRdapCap.calls).toBe(1);

      for (const [idx, [sentSrc, sentUrl, itemUrl, excerpt]] of (
        [
          [
            'GDELT: news.example.com',
            'https://news.example.com/p',
            '[Outage worsens as 14 provinces go dark](https://news.example.com/p)',
            'Outage worsens as 14 provinces go dark overnight.',
          ],
          [
            'RIPEstat: AS13335',
            'https://stat.ripe.net/AS13335',
            '[RIPEstat as 1,000 users went offline](https://stat.ripe.net/AS13335)',
            'AS13335 routing report.',
          ],
          [
            'RIPEstat: AS13335',
            'https://stat.ripe.net/AS13335',
            '[RIPEstat as 1.5 million users lost access](https://stat.ripe.net/AS13335)',
            'AS13335 routing report.',
          ],
        ] as const
      ).entries()) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [makeSingleAdapter(sentSrc, excerpt, sentUrl)],
        );
        installMockLlm(svc, {
          status: 'verified',
          confidence: 0.9,
          supporting: [{ source: sentSrc, url: itemUrl, excerpt, credibility: 'high' }],
          contradicting: [],
          reasoning: `Case 35c accept #${idx}`,
          caveats: [],
        });
        expect(
          (await svc.verifySingleClaim(makeClaim({ claim: `Case 35c accept #${idx}` }))).status,
        ).toBe('verified');
      }

      // Case 36 (R23 — Codex R22 P1-1..P1-4, P2-6, P2-7; Claude R22 P1-1..P1-3, P2-1..P2-5).
      // 36b: Acceptances — unrelated denials after "but"/comma, action rejection + affirmative verb "that",
      // syntactic U.S. splits, non-disruption access/service denials,
      // non-verdict label prefixes/inline prose, and contradicting newline-to-space quote.
      for (const [idx, [snippet, cited]] of (
        [
          ['Iran lost connectivity but officials denied a cyberattack', 'Iran lost connectivity'],
          ['Iran lost connectivity, but officials denied a cyberattack', 'Iran lost connectivity'],
          [
            'Iran lost connectivity but officials have not confirmed the cause',
            'Iran lost connectivity',
          ],
          [
            'Protesters were killed but the government denied using live ammunition',
            'Protesters were killed',
          ],
          [
            'Officials rejected the proposal and confirmed that Iran lost connectivity',
            'Iran lost connectivity',
          ],
          [
            'The court dismissed the appeal and ruled that Iran violated sanctions',
            'Iran violated sanctions',
          ],
          ['The outage did not affect the U.S. Iran lost connectivity', 'Iran lost connectivity'],
          ['No outages were seen in U.S. Iran lost connectivity', 'Iran lost connectivity'],
          [
            'No disruptions occurred in the U.S. Monitors confirmed Iran lost connectivity',
            'Monitors confirmed Iran lost connectivity',
          ],
          [
            'Iran lost connectivity, authorities denied access during protests',
            'Iran lost connectivity',
          ],
          [
            'Iran lost connectivity, authorities denied services in Tehran',
            'Iran lost connectivity',
          ],
          [
            'Iran lost connectivity, authorities denied access by foreign journalists',
            'Iran lost connectivity',
          ],
          [
            'Iran lost connectivity, officials denied responsibility for the outage',
            'Iran lost connectivity',
          ],
          ['Cause not confirmed: Iran lost connectivity', 'Iran lost connectivity'],
          ['Iran lost connectivity status not updated since Monday', 'Iran lost connectivity'],
        ] as const
      ).entries()) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [makeSingleAdapter('Observer', snippet)],
        );
        installMockLlm(svc, {
          status: 'verified',
          confidence: 0.9,
          supporting: [{ source: 'Observer', excerpt: cited, credibility: 'high' }],
          contradicting: [],
          reasoning: `Case 36b accept #${idx}`,
          caveats: [],
        });
        expect(
          (await svc.verifySingleClaim(makeClaim({ claim: `Case 36b accept #${idx}` }))).status,
        ).toBe('verified');
      }

      const contraNlSvc = new ClaimVerificationService(
        makeConfigService('test-key'),
        undefined,
        undefined,
        [makeSingleAdapter('Observer', 'Iran lost connectivity.\nFalse')],
      );
      installMockLlm(contraNlSvc, {
        status: 'false',
        confidence: 0.9,
        supporting: [],
        contradicting: [
          { source: 'Observer', excerpt: 'Iran lost connectivity. False', credibility: 'high' },
        ],
        reasoning: 'Case 36b contradicting newline-to-space quote',
        caveats: [],
      });
      expect(
        (await contraNlSvc.verifySingleClaim(makeClaim({ claim: 'Case 36b contradicting quote' })))
          .status,
      ).toBe('false');

      // 36c: Lowercase "as <digits>" URL label ASN checks (Codex P2-6, Claude P2-5).
      for (const [idx, [sentSrc, sentUrl, itemUrl, excerpt]] of (
        [
          [
            'RIPEstat: AS13335',
            'https://stat.ripe.net/AS13335',
            '[RIPEstat data for as 15169 shows routing changes](https://stat.ripe.net/AS13335)',
            'AS13335 routing report.',
          ],
          [
            'RIPEstat: AS13335',
            'https://stat.ripe.net/AS13335',
            '[RIPEstat network as 64500 dropped routes](https://stat.ripe.net/AS13335)',
            'AS13335 routing report.',
          ],
        ] as const
      ).entries()) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [makeSingleAdapter(sentSrc, excerpt, sentUrl)],
        );
        const cap: { calls?: number } = {};
        installMockLlm(
          svc,
          {
            status: 'verified',
            confidence: 0.9,
            supporting: [{ source: sentSrc, url: itemUrl, excerpt, credibility: 'high' }],
            contradicting: [],
            reasoning: `Case 36c reject #${idx}`,
            caveats: [],
          },
          cap,
        );
        expect(
          (await svc.verifySingleClaim(makeClaim({ claim: `Case 36c reject #${idx}` }))).status,
        ).toBe('unverified');
        expect(cap.calls).toBe(1);
      }

      const proseAsnSvc = new ClaimVerificationService(
        makeConfigService('test-key'),
        undefined,
        undefined,
        [
          makeSingleAdapter(
            'RIPEstat: AS13335',
            'Outage worsens as 14 provinces go dark overnight.',
            'https://stat.ripe.net/AS13335',
          ),
        ],
      );
      installMockLlm(proseAsnSvc, {
        status: 'verified',
        confidence: 0.9,
        supporting: [
          {
            source: 'RIPEstat: AS13335',
            url: '[RIPEstat says outage worsens as 14 provinces go dark](https://stat.ripe.net/AS13335)',
            excerpt: 'Outage worsens as 14 provinces go dark overnight.',
            credibility: 'high',
          },
        ],
        contradicting: [],
        reasoning: 'Case 36c accept prose as 14 provinces',
        caveats: [],
      });
      expect(
        (await proseAsnSvc.verifySingleClaim(makeClaim({ claim: 'Case 36c accept prose' }))).status,
      ).toBe('verified');

      // Case 37 (R24 — Codex R23 P1-1..P1-3, P2-4..P2-6; Claude R23 P1-1..P1-3, P2-1..P2-6).
      // 37b: Acceptances — non-verdict participial continuation and safe U.S. splits.
      for (const [idx, [snippet, cited]] of (
        [
          ['Iran lost connectivity\nRejected, the deal collapsed', 'Iran lost connectivity'],
          [
            'No disruptions occurred in the U.S. Monitors confirmed Iran lost connectivity',
            'Monitors confirmed Iran lost connectivity',
          ],
          ['The blackout did not reach the U.S. Iraq lost connectivity', 'Iraq lost connectivity'],
        ] as const
      ).entries()) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [makeSingleAdapter('Observer', snippet)],
        );
        installMockLlm(svc, {
          status: 'verified',
          confidence: 0.9,
          supporting: [{ source: 'Observer', excerpt: cited, credibility: 'high' }],
          contradicting: [],
          reasoning: `Case 37b accept #${idx}`,
          caveats: [],
        });
        expect(
          (await svc.verifySingleClaim(makeClaim({ claim: `Case 37b accept #${idx}` }))).status,
        ).toBe('verified');
      }

      // 37c: Tightened lowercase "as <digits>" URL label checks accept prose after verbs/nouns.
      for (const [idx, [itemUrl, excerpt]] of (
        [
          [
            '[RIPEstat network failing as 3 cables cut](https://stat.ripe.net/AS13335)',
            'AS13335 routing report.',
          ],
          [
            '[Network outage deepened as 14 operators failed](https://stat.ripe.net/AS13335)',
            'AS13335 routing report.',
          ],
        ] as const
      ).entries()) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [makeSingleAdapter('RIPEstat: AS13335', excerpt, 'https://stat.ripe.net/AS13335')],
        );
        installMockLlm(svc, {
          status: 'verified',
          confidence: 0.9,
          supporting: [{ source: 'RIPEstat: AS13335', url: itemUrl, excerpt, credibility: 'high' }],
          contradicting: [],
          reasoning: `Case 37c accept #${idx}`,
          caveats: [],
        });
        expect(
          (await svc.verifySingleClaim(makeClaim({ claim: `Case 37c accept #${idx}` }))).status,
        ).toBe('verified');
      }

      // Case 38 (R25 — Codex R24 P1-1, P1-2, P2-5; Claude R24 P1-1, P2-1..P2-3).
      // 38b: Acceptances — geographic-impact U.S. split, head-subject unrelated headlines,
      // unrelated action-rejection objects, coordinated rejection verbs before second "and", and hyphenated compound.
      for (const [idx, [snippet, cited]] of (
        [
          [
            'The blackout did not reach the U.S. Monitors confirmed Iran lost connectivity',
            'Monitors confirmed Iran lost connectivity',
          ],
          ['Cause of outage not confirmed: Iran lost connectivity', 'Iran lost connectivity'],
          ['Number of victims not verified: Iran lost connectivity', 'Iran lost connectivity'],
          ['Iran lost connectivity, officials rejected US criticism', 'Iran lost connectivity'],
          ['Iran lost connectivity but officials rejected sanctions', 'Iran lost connectivity'],
          [
            'Tehran rejected and condemned the resolution and Iran lost connectivity',
            'Iran lost connectivity',
          ],
          [
            'Iran lost connectivity\nFalse-flag operation alleged in Syria',
            'Iran lost connectivity',
          ],
        ] as const
      ).entries()) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [makeSingleAdapter('Observer', snippet)],
        );
        installMockLlm(svc, {
          status: 'verified',
          confidence: 0.9,
          supporting: [{ source: 'Observer', excerpt: cited, credibility: 'high' }],
          contradicting: [],
          reasoning: `Case 38b accept #${idx}`,
          caveats: [],
        });
        expect(
          (await svc.verifySingleClaim(makeClaim({ claim: `Case 38b accept #${idx}` }))).status,
        ).toBe('verified');
      }

      // 38c: Adjacent NetOps noun cues before lowercase "as <digits>" URL labels.
      for (const [idx, [itemUrl, excerpt]] of (
        [
          [
            '[RIPEstat lookup as 64500 shows changes](https://stat.ripe.net/AS13335)',
            'AS13335 routing report.',
          ],
          [
            '[RIPEstat origin as 15169 google](https://stat.ripe.net/AS13335)',
            'AS13335 routing report.',
          ],
          [
            '[RIPEstat overview as 15169 google llc](https://stat.ripe.net/AS13335)',
            'AS13335 routing report.',
          ],
          [
            '[RIPEstat outage as 15169 shows routing changes](https://stat.ripe.net/AS13335)',
            'AS13335 routing report.',
          ],
        ] as const
      ).entries()) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [makeSingleAdapter('RIPEstat: AS13335', excerpt, 'https://stat.ripe.net/AS13335')],
        );
        const cap: { calls?: number } = {};
        installMockLlm(
          svc,
          {
            status: 'verified',
            confidence: 0.9,
            supporting: [
              { source: 'RIPEstat: AS13335', url: itemUrl, excerpt, credibility: 'high' },
            ],
            contradicting: [],
            reasoning: `Case 38c reject #${idx}`,
            caveats: [],
          },
          cap,
        );
        expect(
          (await svc.verifySingleClaim(makeClaim({ claim: `Case 38c reject #${idx}` }))).status,
        ).toBe('unverified');
        expect(cap.calls).toBe(1);
      }

      // Case 39 (R26 — stateless U.S. initialism & prose non-regressions, prefixes/routes AS guard).
      for (const [idx, [snippet, cited]] of (
        [
          ['The outage affected the U.S. Embassy in Baghdad', 'the U.S. Embassy in Baghdad'],
          ['Iran lost connectivity, officials denied sabotage', 'Iran lost connectivity'],
          [
            'Iran lost connectivity\nIt was rejected by parliament last year',
            'Iran lost connectivity',
          ],
          [
            'Iran lost connectivity\nThe report was dismissed by the court',
            'Iran lost connectivity',
          ],
        ] as const
      ).entries()) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [makeSingleAdapter('Observer', snippet)],
        );
        installMockLlm(svc, {
          status: 'verified',
          confidence: 0.9,
          supporting: [{ source: 'Observer', excerpt: cited, credibility: 'high' }],
          contradicting: [],
          reasoning: `Case 39a accept #${idx}`,
          caveats: [],
        });
        expect(
          (await svc.verifySingleClaim(makeClaim({ claim: `Case 39a accept #${idx}` }))).status,
        ).toBe('verified');
      }

      for (const [idx, [itemUrl, excerpt]] of (
        [
          [
            '[RIPEstat reports as 300 prefixes withdrawn](https://stat.ripe.net/AS13335)',
            'AS13335 routing report.',
          ],
          [
            '[RIPEstat status as 24 routes drop](https://stat.ripe.net/AS13335)',
            'AS13335 routing report.',
          ],
          [
            '[As 300 prefixes drop, Iran goes offline](https://stat.ripe.net/AS13335)',
            'AS13335 routing report.',
          ],
        ] as const
      ).entries()) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [makeSingleAdapter('RIPEstat: AS13335', excerpt, 'https://stat.ripe.net/AS13335')],
        );
        installMockLlm(svc, {
          status: 'verified',
          confidence: 0.9,
          supporting: [{ source: 'RIPEstat: AS13335', url: itemUrl, excerpt, credibility: 'high' }],
          contradicting: [],
          reasoning: `Case 39b accept #${idx}`,
          caveats: [],
        });
        expect(
          (await svc.verifySingleClaim(makeClaim({ claim: `Case 39b accept #${idx}` }))).status,
        ).toBe('verified');
      }

      {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [
            makeSingleAdapter(
              'RIPEstat: AS13335',
              'AS13335 routing report.',
              'https://stat.ripe.net/AS13335',
            ),
          ],
        );
        const cap: { calls?: number } = {};
        installMockLlm(
          svc,
          {
            status: 'verified',
            confidence: 0.9,
            supporting: [
              {
                source: 'RIPEstat: AS13335',
                url: '[RIPEstat: AS 15169 prefixes withdrawn](https://stat.ripe.net/AS13335)',
                excerpt: 'AS13335 routing report.',
                credibility: 'high',
              },
            ],
            contradicting: [],
            reasoning: 'Case 39b reject uppercase AS 15169 prefixes',
            caveats: [],
          },
          cap,
        );
        expect(
          (
            await svc.verifySingleClaim(
              makeClaim({ claim: 'Case 39b reject uppercase AS 15169 prefixes' }),
            )
          ).status,
        ).toBe('unverified');
        expect(cap.calls).toBe(1);
      }

      // Case 40 (R27 — trailing operator truncation, Unicode operator signs, structured Label: newline boundary,
      // and case-preserving item.source / strict-context item.url prefixes/routes AS guards).
      for (const [idx, [snippet, cited]] of (
        [
          [
            'AS13335 (CLOUDFLARENET) \u2014 announced=false, 300 visible prefixes',
            'AS13335 (CLOUDFLARENET) \u2014 announced=',
          ],
          ['packet loss < 5% today', 'packet loss <'],
          ['AS13335 delta \u2264\u22125%', 'AS13335 delta <=5%'],
          ['AS13335 delta \u2260\u22125%', 'AS13335 delta !=5%'],
          ['AS13335 delta \u2265\u22125%', 'AS13335 delta >=5%'],
          ['Countries offline: Iran\nIraq: online', 'Countries offline: Iran Iraq'],
        ] as const
      ).entries()) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [makeSingleAdapter('Observer', snippet)],
        );
        const cap: { calls?: number } = {};
        installMockLlm(
          svc,
          {
            status: 'verified',
            confidence: 0.9,
            supporting: [{ source: 'Observer', excerpt: cited, credibility: 'high' }],
            contradicting: [],
            reasoning: `Case 40a reject #${idx}`,
            caveats: [],
          },
          cap,
        );
        expect(
          (await svc.verifySingleClaim(makeClaim({ claim: `Case 40a reject #${idx}` }))).status,
        ).toBe('unverified');
        expect(cap.calls).toBe(1);
      }

      for (const [idx, [snippet, cited]] of (
        [
          [
            'AS13335 (CLOUDFLARENET) \u2014 announced=false, 300 visible prefixes',
            'AS13335 (CLOUDFLARENET) \u2014 announced=false',
          ],
          ['packet loss < 5% today', 'packet loss < 5%'],
          ['AS13335 delta \u2264\u22125%', 'AS13335 delta <=-5%'],
          ['AS13335 delta \u2264\u22125%', 'AS13335 delta \u2264\u22125%'],
          ['AS13335 delta \u2260\u22125%', 'AS13335 delta !=-5%'],
          ['AS13335 delta \u2265\u22125%', 'AS13335 delta >=-5%'],
          ['Countries offline: Iran\nIraq: online', 'Countries offline: Iran'],
          ['Countries offline: Iran\nIraq: online', 'Iraq: online'],
        ] as const
      ).entries()) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [makeSingleAdapter('Observer', snippet)],
        );
        installMockLlm(svc, {
          status: 'verified',
          confidence: 0.9,
          supporting: [{ source: 'Observer', excerpt: cited, credibility: 'high' }],
          contradicting: [],
          reasoning: `Case 40a accept #${idx}`,
          caveats: [],
        });
        expect(
          (await svc.verifySingleClaim(makeClaim({ claim: `Case 40a accept #${idx}` }))).status,
        ).toBe('verified');
      }

      for (const [idx, citedSrc] of (
        [
          'BGP report: AS 15169 prefixes',
          'AS 15169 prefixes',
          'AS 15169 routes',
          'RIPEstat: as 15169 prefixes',
        ] as const
      ).entries()) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [
            makeSingleAdapter(
              'RIPEstat: AS13335',
              '300 visible originating prefixes in RIPE RIS',
              'https://stat.ripe.net/AS13335',
            ),
          ],
        );
        const cap: { calls?: number } = {};
        installMockLlm(
          svc,
          {
            status: 'verified',
            confidence: 0.9,
            supporting: [
              {
                source: citedSrc,
                excerpt: '300 visible originating prefixes in RIPE RIS',
                credibility: 'high',
              },
            ],
            contradicting: [],
            reasoning: `Case 40b reject src #${idx}`,
            caveats: [],
          },
          cap,
        );
        expect(
          (await svc.verifySingleClaim(makeClaim({ claim: `Case 40b reject src #${idx}` }))).status,
        ).toBe('unverified');
        expect(cap.calls).toBe(1);
      }

      for (const [idx, citedSrc] of (
        [
          'RIPEstat AS 13335 prefixes',
          'RIPEstat: AS 13335 prefixes',
          'AS 13335 prefixes (RIPEstat)',
          'RIPEstat: as 13335 prefixes',
        ] as const
      ).entries()) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [
            makeSingleAdapter(
              'RIPEstat: AS13335',
              '300 visible originating prefixes in RIPE RIS',
              'https://stat.ripe.net/AS13335',
            ),
          ],
        );
        installMockLlm(svc, {
          status: 'verified',
          confidence: 0.9,
          supporting: [
            {
              source: citedSrc,
              excerpt: '300 visible originating prefixes in RIPE RIS',
              credibility: 'high',
            },
          ],
          contradicting: [],
          reasoning: `Case 40b accept src #${idx}`,
          caveats: [],
        });
        expect(
          (await svc.verifySingleClaim(makeClaim({ claim: `Case 40b accept src #${idx}` }))).status,
        ).toBe('verified');
      }

      for (const [idx, itemUrl] of (
        [
          '[RIPEstat ASN lookup for as 15169 prefixes](https://stat.ripe.net/AS13335)',
          '[RIPEstat: origin as 15169 routes withdrawn](https://stat.ripe.net/AS13335)',
          '[RIPEstat: as 15169 prefixes](https://stat.ripe.net/AS13335)',
          '[RIPEstat prefixes for as 15169 routes](https://stat.ripe.net/AS13335)',
        ] as const
      ).entries()) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [
            makeSingleAdapter(
              'RIPEstat: AS13335',
              '300 visible originating prefixes in RIPE RIS',
              'https://stat.ripe.net/AS13335',
            ),
          ],
        );
        const cap: { calls?: number } = {};
        installMockLlm(
          svc,
          {
            status: 'verified',
            confidence: 0.9,
            supporting: [
              {
                source: 'RIPEstat: AS13335',
                url: itemUrl,
                excerpt: '300 visible originating prefixes in RIPE RIS',
                credibility: 'high',
              },
            ],
            contradicting: [],
            reasoning: `Case 40c reject url #${idx}`,
            caveats: [],
          },
          cap,
        );
        expect(
          (await svc.verifySingleClaim(makeClaim({ claim: `Case 40c reject url #${idx}` }))).status,
        ).toBe('unverified');
        expect(cap.calls).toBe(1);
      }

      // Case 41 (R28 — reversed/bold URL labels, strict prose controls, Title Case headlines,
      // exponent/currency signs, Unicode operators, <https://...> URLs, structured Label: variants,
      // IDN canonicalization, and narrow prompt metadata stripping).
      for (const [idx, [citedSrc, itemUrl]] of (
        [
          ['RIPEstat: AS13335', '[as 15169 prefixes (RIPEstat)](https://stat.ripe.net/AS13335)'],
          ['RIPEstat: AS13335', '[as 15169 routes via RIPEstat](https://stat.ripe.net/AS13335)'],
          ['RIPEstat: AS13335', '[RIPEstat: **as 15169 prefixes**](https://stat.ripe.net/AS13335)'],
          ['RIPEstat: **as 15169 prefixes**', undefined],
          ['RIPEstat: AS13335 | credibility: high | AS 15169 prefixes', undefined],
        ] as const
      ).entries()) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [
            makeSingleAdapter(
              'RIPEstat: AS13335',
              '300 visible originating prefixes in RIPE RIS',
              'https://stat.ripe.net/AS13335',
            ),
          ],
        );
        const cap: { calls?: number } = {};
        installMockLlm(
          svc,
          {
            status: 'verified',
            confidence: 0.9,
            supporting: [
              {
                source: citedSrc,
                ...(itemUrl ? { url: itemUrl } : {}),
                excerpt: '300 visible originating prefixes in RIPE RIS',
                credibility: 'high',
              },
            ],
            contradicting: [],
            reasoning: `Case 41a reject #${idx}`,
            caveats: [],
          },
          cap,
        );
        expect(
          (await svc.verifySingleClaim(makeClaim({ claim: `Case 41a reject #${idx}` }))).status,
        ).toBe('unverified');
        expect(cap.calls).toBe(1);
      }

      for (const [idx, [citedSrc, itemUrl]] of (
        [
          ['RIPEstat: AS13335', '[as 13335 prefixes (RIPEstat)](https://stat.ripe.net/AS13335)'],
          ['RIPEstat: AS13335', '[as 13335 routes via RIPEstat](https://stat.ripe.net/AS13335)'],
          ['RIPEstat: AS13335', '[RIPEstat: **as 13335 prefixes**](https://stat.ripe.net/AS13335)'],
          ['RIPEstat: **as 13335 prefixes**', undefined],
          [
            'RIPEstat: AS13335',
            '[Iran cut from global network as 300 prefixes withdrawn](https://stat.ripe.net/AS13335)',
          ],
          [
            'RIPEstat: AS13335',
            '[Iran goes offline, as 300 prefixes withdrawn](https://stat.ripe.net/AS13335)',
          ],
          [
            'RIPEstat: AS13335',
            '[Iran loses transit as 300 routes withdrawn](https://stat.ripe.net/AS13335)',
          ],
          [
            'RIPEstat: AS13335',
            '[Iran offline \u2014 as 300 routes vanish](https://stat.ripe.net/AS13335)',
          ],
        ] as const
      ).entries()) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [
            makeSingleAdapter(
              'RIPEstat: AS13335',
              '300 visible originating prefixes in RIPE RIS',
              'https://stat.ripe.net/AS13335',
            ),
          ],
        );
        installMockLlm(svc, {
          status: 'verified',
          confidence: 0.9,
          supporting: [
            {
              source: citedSrc,
              ...(itemUrl ? { url: itemUrl } : {}),
              excerpt: '300 visible originating prefixes in RIPE RIS',
              credibility: 'high',
            },
          ],
          contradicting: [],
          reasoning: `Case 41b accept #${idx}`,
          caveats: [],
        });
        expect(
          (await svc.verifySingleClaim(makeClaim({ claim: `Case 41b accept #${idx}` }))).status,
        ).toBe('verified');
      }

      for (const [idx, [citedSrc, itemUrl]] of (
        [
          ['Iran cut from global network as 300 prefixes withdrawn', undefined],
          ['Iran Goes Dark As 40 Nations React', undefined],
          ['GDELT: reuters.com', '[Iran Goes Dark As 40 Nations React](https://reuters.com/a)'],
          ['Reuters - World Reacts As 40 Nations Sign Treaty', undefined],
          ['Reuters (World Reacts As 40 Nations React)', undefined],
        ] as const
      ).entries()) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [
            makeSingleAdapter(
              'GDELT: reuters.com',
              'Global outage coverage report.',
              'https://reuters.com/a',
            ),
          ],
        );
        installMockLlm(svc, {
          status: 'verified',
          confidence: 0.9,
          supporting: [
            {
              source: citedSrc,
              ...(itemUrl ? { url: itemUrl } : {}),
              excerpt: 'Global outage coverage report.',
              credibility: 'high',
            },
          ],
          contradicting: [],
          reasoning: `Case 41c accept headline #${idx}`,
          caveats: [],
        });
        expect(
          (await svc.verifySingleClaim(makeClaim({ claim: `Case 41c accept headline #${idx}` })))
            .status,
        ).toBe('verified');
      }

      for (const [idx, [snippet, cited]] of (
        [
          ['AS13335 packet loss \u22641e-5%', 'AS13335 packet loss <=1e+5%'],
          ['AS13335 delta \u2264$\u22125', 'AS13335 delta \u2264$+5'],
          ['loss \u2266 5%', 'loss 5%'],
          ['Countries offline: Iran\niraq: online', 'Countries offline: Iran Iraq'],
          ['Countries offline: Iran\nIraq:online', 'Countries offline: Iran Iraq'],
          ['Countries offline: Iran\nIraq:\nonline', 'Countries offline: Iran Iraq'],
          ['Unreachable: 1.1.1.1\n8.8.8.8: reachable', 'Unreachable: 1.1.1.1 8.8.8.8'],
          ['Offline: example.com\nexample.org: online', 'Offline: example.com example.org'],
          ['Withdrawn: 1.1.1.0/24\n8.8.8.0/24: announced', 'Withdrawn: 1.1.1.0/24 8.8.8.0/24'],
          ['Offline: as13335\nas15169: online', 'Offline: as13335 as15169'],
        ] as const
      ).entries()) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [makeSingleAdapter('Observer', snippet)],
        );
        const cap: { calls?: number } = {};
        installMockLlm(
          svc,
          {
            status: 'verified',
            confidence: 0.9,
            supporting: [{ source: 'Observer', excerpt: cited, credibility: 'high' }],
            contradicting: [],
            reasoning: `Case 41d reject #${idx}`,
            caveats: [],
          },
          cap,
        );
        expect(
          (await svc.verifySingleClaim(makeClaim({ claim: `Case 41d reject #${idx}` }))).status,
        ).toBe('unverified');
        expect(cap.calls).toBe(1);
      }

      for (const [idx, [snippet, cited]] of (
        [
          ['AS13335 packet loss \u22641e-5%', 'AS13335 packet loss <=1e-5%'],
          ['AS13335 delta \u2264$\u22125', 'AS13335 delta \u2264$\u22125'],
          ['AS13335 delta \u2264$\u22125', 'AS13335 delta <=-$5'],
          ['loss \u2266 5%', 'loss <= 5%'],
          ['Report confirmed <https://example.com>', 'Report confirmed'],
        ] as const
      ).entries()) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [makeSingleAdapter('Observer', snippet)],
        );
        installMockLlm(svc, {
          status: 'verified',
          confidence: 0.9,
          supporting: [{ source: 'Observer', excerpt: cited, credibility: 'high' }],
          contradicting: [],
          reasoning: `Case 41d accept #${idx}`,
          caveats: [],
        });
        expect(
          (await svc.verifySingleClaim(makeClaim({ claim: `Case 41d accept #${idx}` }))).status,
        ).toBe('verified');
      }

      for (const [idx, [sentSrc, sentUrl, citedSrc, itemUrl]] of (
        [
          [
            'Infra Pivot (RDAP Domain): example.com',
            'https://rdap.org/domain/example.com',
            '例え.jp',
            undefined,
          ],
          [
            'Infra Pivot (RDAP Domain): example.com',
            'https://rdap.org/domain/example.com',
            'Infra Pivot (RDAP Domain): example.com',
            '[例え.jp](https://rdap.org/domain/example.com)',
          ],
        ] as const
      ).entries()) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [makeSingleAdapter(sentSrc, 'RDAP lookup summary.', sentUrl)],
        );
        const cap: { calls?: number } = {};
        installMockLlm(
          svc,
          {
            status: 'verified',
            confidence: 0.9,
            supporting: [
              {
                source: citedSrc,
                ...(itemUrl ? { url: itemUrl } : {}),
                excerpt: 'RDAP lookup summary.',
                credibility: 'high',
              },
            ],
            contradicting: [],
            reasoning: `Case 41e reject IDN #${idx}`,
            caveats: [],
          },
          cap,
        );
        expect(
          (await svc.verifySingleClaim(makeClaim({ claim: `Case 41e reject IDN #${idx}` }))).status,
        ).toBe('unverified');
        expect(cap.calls).toBe(1);
      }

      for (const [idx, [citedSrc, itemUrl]] of (
        [
          ['bücher.de', undefined],
          ['Infra Pivot (RDAP Domain): bücher.de', undefined],
          [
            'Infra Pivot (RDAP Domain): xn--bcher-kva.de',
            '[bücher.de](https://rdap.org/domain/xn--bcher-kva.de)',
          ],
        ] as const
      ).entries()) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [
            makeSingleAdapter(
              'Infra Pivot (RDAP Domain): xn--bcher-kva.de',
              'RDAP lookup summary.',
              'https://rdap.org/domain/xn--bcher-kva.de',
            ),
          ],
        );
        installMockLlm(svc, {
          status: 'verified',
          confidence: 0.9,
          supporting: [
            {
              source: citedSrc,
              ...(itemUrl ? { url: itemUrl } : {}),
              excerpt: 'RDAP lookup summary.',
              credibility: 'high',
            },
          ],
          contradicting: [],
          reasoning: `Case 41e accept IDN #${idx}`,
          caveats: [],
        });
        expect(
          (await svc.verifySingleClaim(makeClaim({ claim: `Case 41e accept IDN #${idx}` }))).status,
        ).toBe('verified');
      }

      // Case 42 (R29 — spaced Unicode minus, prefixed currency & caret signs, IPv6 trailing period,
      // autolink brackets vs operator truncation, structured Label: refinements, secondary ASN lists,
      // headline prose controls, IDNA dot variants, Indic combining-mark TLDs, ellipsis, and initials).
      for (const [idx, [snippet, cited]] of (
        [
          ['AS13335 delta \u2212 5%', 'AS13335 delta 5%'],
          ['AS13335 delta \u2212 5%', 'AS13335 delta + 5%'],
          ['Prefix change \u2212 12.5% overnight', 'Prefix change 12.5% overnight'],
          ['US$\u22125 million', 'US$+5 million'],
          ['-US$5 million', '+US$5 million'],
          ['1x10^-5', '1x10^5'],
          ['AS13335 target = <https://example.com>', 'AS13335 target ='],
          ['loss = <https://x.com/a> now', 'loss ='],
          ['AS13335 outage\nAS15169:0% loss', 'AS13335 outage AS15169'],
          ['Countries offline: Iran\nIraq:0% loss', 'Countries offline: Iran Iraq'],
          ['Countries offline: Iran\nIraq:"online"', 'Countries offline: Iran Iraq'],
          ['Countries offline: Iran\n**Iraq:** online', 'Countries offline: Iran Iraq'],
          [
            'Withdrawn: 2001:db8::/32\n2001:db9::/32: announced',
            'Withdrawn: 2001:db8::/32 2001:db9::/32',
          ],
        ] as const
      ).entries()) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [makeSingleAdapter('Observer', snippet)],
        );
        const cap: { calls?: number } = {};
        installMockLlm(
          svc,
          {
            status: 'verified',
            confidence: 0.9,
            supporting: [{ source: 'Observer', excerpt: cited, credibility: 'high' }],
            contradicting: [],
            reasoning: `Case 42a reject #${idx}`,
            caveats: [],
          },
          cap,
        );
        expect(
          (await svc.verifySingleClaim(makeClaim({ claim: `Case 42a reject #${idx}` }))).status,
        ).toBe('unverified');
        expect(cap.calls).toBe(1);
      }

      for (const [idx, [snippet, cited]] of (
        [
          ['AS13335 delta \u2212 5%', 'AS13335 delta -5%'],
          ['AS13335 delta \u2212 5%', 'AS13335 delta \u22125%'],
          ['US$\u22125 million', 'US$\u22125 million'],
          ['1x10^-5', '1x10^-5'],
          ['Traffic lost to 2606:4700::1. Later restored.', 'Traffic lost to 2606:4700::1'],
          [
            'Report confirmed <https://example.com> by RIPE',
            'Report confirmed <https://example.com>',
          ],
          ['Report confirmed <https://example.com> by RIPE', 'Report confirmed'],
          [
            'Outages were reported in\nseveral regions: Tehran',
            'Outages were reported in\nseveral regions',
          ],
          [
            'Outages were reported in\nseveral regions: Tehran',
            'Outages were reported in several regions: Tehran',
          ],
        ] as const
      ).entries()) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [makeSingleAdapter('Observer', snippet)],
        );
        installMockLlm(svc, {
          status: 'verified',
          confidence: 0.9,
          supporting: [{ source: 'Observer', excerpt: cited, credibility: 'high' }],
          contradicting: [],
          reasoning: `Case 42a accept #${idx}`,
          caveats: [],
        });
        expect(
          (await svc.verifySingleClaim(makeClaim({ claim: `Case 42a accept #${idx}` }))).status,
        ).toBe('verified');
      }

      for (const [idx, [citedSrc, itemUrl]] of (
        [
          ['RIPEstat: AS13335, as 15169 prefixes', undefined],
          ['RIPEstat: AS13335 \u2014 as 15169 routes', undefined],
          ['RIPEstat: AS13335 - as 15169 prefixes', undefined],
          ['RIPEstat: as 13335 routes, as 15169 routes', undefined],
          ['BGP as 15169 prefixes', undefined],
          [
            'RIPEstat: AS13335',
            '[RIPEstat: AS13335, as 15169 prefixes](https://stat.ripe.net/AS13335)',
          ],
          [
            'RIPEstat: AS13335',
            '[RIPEstat: AS13335 \u2014 as 15169 routes](https://stat.ripe.net/AS13335)',
          ],
          [
            'RIPEstat: AS13335',
            '[RIPEstat: as 13335 routes, as 15169 routes](https://stat.ripe.net/AS13335)',
          ],
        ] as const
      ).entries()) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [
            makeSingleAdapter(
              'RIPEstat: AS13335',
              '300 visible originating prefixes in RIPE RIS',
              'https://stat.ripe.net/AS13335',
            ),
          ],
        );
        const cap: { calls?: number } = {};
        installMockLlm(
          svc,
          {
            status: 'verified',
            confidence: 0.9,
            supporting: [
              {
                source: citedSrc,
                ...(itemUrl ? { url: itemUrl } : {}),
                excerpt: '300 visible originating prefixes in RIPE RIS',
                credibility: 'high',
              },
            ],
            contradicting: [],
            reasoning: `Case 42b reject list ASN #${idx}`,
            caveats: [],
          },
          cap,
        );
        expect(
          (await svc.verifySingleClaim(makeClaim({ claim: `Case 42b reject list ASN #${idx}` })))
            .status,
        ).toBe('unverified');
        expect(cap.calls).toBe(1);
      }

      for (const [idx, citedSrc] of (
        [
          'Iran goes offline, as 40 nations react',
          'Iran Cut From Global Network As 40 Nations React',
        ] as const
      ).entries()) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [
            makeSingleAdapter(
              'GDELT: reuters.com',
              'Global outage coverage report.',
              'https://reuters.com/a',
            ),
          ],
        );
        installMockLlm(svc, {
          status: 'verified',
          confidence: 0.9,
          supporting: [
            { source: citedSrc, excerpt: 'Global outage coverage report.', credibility: 'high' },
          ],
          contradicting: [],
          reasoning: `Case 42b accept headline #${idx}`,
          caveats: [],
        });
        expect(
          (await svc.verifySingleClaim(makeClaim({ claim: `Case 42b accept headline #${idx}` })))
            .status,
        ).toBe('verified');
      }

      for (const [idx, [citedSrc, itemUrl]] of (
        [
          ['例え。jp', undefined],
          ['例え．jp', undefined],
          ['उदाहरण.भारत', undefined],
          ['lookup of evil.com... summary', undefined],
          [
            'Infra Pivot (RDAP Domain): example.com',
            '[例え。jp](https://rdap.org/domain/example.com)',
          ],
          [
            'Infra Pivot (RDAP Domain): example.com',
            '[例え．jp](https://rdap.org/domain/example.com)',
          ],
          [
            'Infra Pivot (RDAP Domain): example.com',
            '[उदाहरण.भारत](https://rdap.org/domain/example.com)',
          ],
          [
            'Infra Pivot (RDAP Domain): example.com',
            '[lookup of evil.com... summary](https://rdap.org/domain/example.com)',
          ],
        ] as const
      ).entries()) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [
            makeSingleAdapter(
              'Infra Pivot (RDAP Domain): example.com',
              'RDAP lookup summary.',
              'https://rdap.org/domain/example.com',
            ),
          ],
        );
        const cap: { calls?: number } = {};
        installMockLlm(
          svc,
          {
            status: 'verified',
            confidence: 0.9,
            supporting: [
              {
                source: citedSrc,
                ...(itemUrl ? { url: itemUrl } : {}),
                excerpt: 'RDAP lookup summary.',
                credibility: 'high',
              },
            ],
            contradicting: [],
            reasoning: `Case 42c reject IDN #${idx}`,
            caveats: [],
          },
          cap,
        );
        expect(
          (await svc.verifySingleClaim(makeClaim({ claim: `Case 42c reject IDN #${idx}` }))).status,
        ).toBe('unverified');
        expect(cap.calls).toBe(1);
      }

      for (const [idx, [citedSrc, itemUrl]] of (
        [
          ['Infra Pivot (RDAP Domain): சிங்.இந்தியா', undefined],
          [
            'Infra Pivot (RDAP Domain): xn--glcb5i8b.xn--xkc2dl3a5ee0h',
            '[சிங்.இந்தியா](https://rdap.org/domain/xn--glcb5i8b.xn--xkc2dl3a5ee0h)',
          ],
        ] as const
      ).entries()) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [
            makeSingleAdapter(
              'Infra Pivot (RDAP Domain): xn--glcb5i8b.xn--xkc2dl3a5ee0h',
              'RDAP lookup summary.',
              'https://rdap.org/domain/xn--glcb5i8b.xn--xkc2dl3a5ee0h',
            ),
          ],
        );
        installMockLlm(svc, {
          status: 'verified',
          confidence: 0.9,
          supporting: [
            {
              source: citedSrc,
              ...(itemUrl ? { url: itemUrl } : {}),
              excerpt: 'RDAP lookup summary.',
              credibility: 'high',
            },
          ],
          contradicting: [],
          reasoning: `Case 42c accept Indic IDN #${idx}`,
          caveats: [],
        });
        expect(
          (await svc.verifySingleClaim(makeClaim({ claim: `Case 42c accept Indic IDN #${idx}` })))
            .status,
        ).toBe('verified');
      }

      for (const [idx, itemUrl] of (
        ['[Д.Медведев заявил](https://tass.ru/a)', '[D.Medvedev spoke](https://tass.ru/a)'] as const
      ).entries()) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [makeSingleAdapter('GDELT: tass.ru', 'Statement released Monday.', 'https://tass.ru/a')],
        );
        installMockLlm(svc, {
          status: 'verified',
          confidence: 0.9,
          supporting: [
            {
              source: 'GDELT: tass.ru',
              url: itemUrl,
              excerpt: 'Statement released Monday.',
              credibility: 'high',
            },
          ],
          contradicting: [],
          reasoning: `Case 42c accept initial #${idx}`,
          caveats: [],
        });
        expect(
          (await svc.verifySingleClaim(makeClaim({ claim: `Case 42c accept initial #${idx}` })))
            .status,
        ).toBe('verified');
      }

      // Case 43 (R30 — superscript scientific exponents, structured Label: refinements,
      // secondary ASN list delimiters & NetOps cue context, one-letter domains vs initials,
      // and CJK ideographic full stop sentences).
      for (const [idx, [snippet, cited]] of (
        [
          [
            'Packet loss probability 1\u00d710\u207b\u2075',
            'Packet loss probability 1\u00d710\u2075',
          ],
          [
            'Packet loss probability 1\u00d710\u207b\u2075',
            'Packet loss probability 1\u00d710\u207b\u00b3',
          ],
          ['1x10\u207b\u2075 loss', '1x10\u2075 loss'],
          ['loss 10\u207b\u2075 today', 'loss 10\u2075 today'],
          ['loss 10\u207b\u2075 today', 'loss 10 today'],
          ['loss 10\u207b\u2075', 'loss 10'],
          ['Countries offline: IR\nDE:0% loss', 'Countries offline: IR DE'],
          ['Countries offline: IR\nCA:0% loss', 'Countries offline: IR CA'],
          ['Withdrawn: 2001:db8::/32\n::/0: announced', 'Withdrawn: 2001:db8::/32 ::/0'],
          ['Withdrawn: 2001:db8::/32\n2001::/32: announced', 'Withdrawn: 2001:db8::/32 2001::/32'],
        ] as const
      ).entries()) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [makeSingleAdapter('Observer', snippet)],
        );
        const cap: { calls?: number } = {};
        installMockLlm(
          svc,
          {
            status: 'verified',
            confidence: 0.9,
            supporting: [{ source: 'Observer', excerpt: cited, credibility: 'high' }],
            contradicting: [],
            reasoning: `Case 43a reject #${idx}`,
            caveats: [],
          },
          cap,
        );
        expect(
          (await svc.verifySingleClaim(makeClaim({ claim: `Case 43a reject #${idx}` }))).status,
        ).toBe('unverified');
        expect(cap.calls).toBe(1);
      }

      for (const [idx, [snippet, cited]] of (
        [
          [
            'Packet loss probability 1\u00d710\u207b\u2075',
            'Packet loss probability 1\u00d710\u207b\u2075',
          ],
          ['Packet loss probability 1\u00d710\u207b\u2075', 'Packet loss probability 1\u00d710^-5'],
          ['loss 10\u207b\u2075 today', 'loss 10\u207b\u2075 today'],
          [
            'Outage began at\n2026-12-28 12:30 UTC in Tehran',
            'Outage began at 2026-12-28 12:30 UTC in Tehran',
          ],
          [
            'Outage began at\n2026-12-28T12:30:00Z in Tehran',
            'Outage began at 2026-12-28T12:30:00Z in Tehran',
          ],
          [
            'Outage began on\nDec 28 12:30 UTC in Tehran',
            'Outage began on Dec 28 12:30 UTC in Tehran',
          ],
          [
            'Traffic dropped to host\n192.0.2.1:443 overnight',
            'Traffic dropped to host 192.0.2.1:443 overnight',
          ],
          [
            'Traffic dropped to host\n[2001:db8::1]:443 overnight',
            'Traffic dropped to host [2001:db8::1]:443 overnight',
          ],
          ['country: Iran\nstatus: offline', 'Iran\nstatus: offline'],
          [
            'Note: outages were seen in\nseveral regions: Tehran',
            'outages were seen in\nseveral regions: Tehran',
          ],
        ] as const
      ).entries()) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [makeSingleAdapter('Observer', snippet)],
        );
        installMockLlm(svc, {
          status: 'verified',
          confidence: 0.9,
          supporting: [{ source: 'Observer', excerpt: cited, credibility: 'high' }],
          contradicting: [],
          reasoning: `Case 43a accept #${idx}`,
          caveats: [],
        });
        expect(
          (await svc.verifySingleClaim(makeClaim({ claim: `Case 43a accept #${idx}` }))).status,
        ).toBe('verified');
      }

      for (const [idx, [citedSrc, itemUrl]] of (
        [
          ['RIPEstat: AS13335; as 15169 prefixes', undefined],
          ['RIPEstat: AS13335 | as 15169 prefixes', undefined],
          ['RIPEstat: AS13335, BGP as 15169 prefixes', undefined],
          ['RIPEstat: AS13335 (Cloudflare), As 15169 Google', undefined],
          ['RIPEstat: AS13335 Cloudflare, as 15169 google', undefined],
          ['RIPEstat: AS13335 and as 15169 prefixes', undefined],
          ['RIPEstat: AS13335 & as 15169 prefixes', undefined],
          [
            'RIPEstat: AS13335',
            '[RIPEstat: AS13335; as 15169 prefixes](https://stat.ripe.net/AS13335)',
          ],
          [
            'RIPEstat: AS13335',
            '[RIPEstat: AS13335 | as 15169 prefixes](https://stat.ripe.net/AS13335)',
          ],
          [
            'RIPEstat: AS13335',
            '[RIPEstat: AS13335, BGP as 15169 prefixes](https://stat.ripe.net/AS13335)',
          ],
          [
            'RIPEstat: AS13335',
            '[RIPEstat Routing As 15169 Google](https://stat.ripe.net/AS13335)',
          ],
          ['RIPEstat: AS13335', '[BGP prefixes as 15169 google](https://stat.ripe.net/AS13335)'],
          ['RIPEstat: AS13335', '[Peering as 15169 google](https://stat.ripe.net/AS13335)'],
        ] as const
      ).entries()) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [
            makeSingleAdapter(
              'RIPEstat: AS13335',
              '300 visible originating prefixes in RIPE RIS',
              'https://stat.ripe.net/AS13335',
            ),
          ],
        );
        const cap: { calls?: number } = {};
        installMockLlm(
          svc,
          {
            status: 'verified',
            confidence: 0.9,
            supporting: [
              {
                source: citedSrc,
                ...(itemUrl ? { url: itemUrl } : {}),
                excerpt: '300 visible originating prefixes in RIPE RIS',
                credibility: 'high',
              },
            ],
            contradicting: [],
            reasoning: `Case 43b reject ASN #${idx}`,
            caveats: [],
          },
          cap,
        );
        expect(
          (await svc.verifySingleClaim(makeClaim({ claim: `Case 43b reject ASN #${idx}` }))).status,
        ).toBe('unverified');
        expect(cap.calls).toBe(1);
      }

      for (const [idx, [sentSrc, sentUrl, citedSrc, itemUrl]] of (
        [
          [
            'Infra Pivot (RDAP Domain): example.com',
            'https://rdap.org/domain/example.com',
            'X.Com',
            undefined,
          ],
          [
            'Infra Pivot (RDAP Domain): example.com',
            'https://rdap.org/domain/example.com',
            'X.Co',
            undefined,
          ],
          [
            'Infra Pivot (RDAP Domain): example.com',
            'https://rdap.org/domain/example.com',
            '例え\u3002jp',
            undefined,
          ],
          [
            'Infra Pivot (RDAP Domain): example.com',
            'https://rdap.org/domain/example.com',
            '例え\u3002中国',
            undefined,
          ],
          [
            'GDELT: reuters.com',
            'https://reuters.com/a',
            'GDELT: reuters.com',
            '[X.Com report](https://reuters.com/a)',
          ],
          [
            'GDELT: reuters.com',
            'https://reuters.com/a',
            'GDELT: reuters.com',
            '[T.Co report](https://reuters.com/a)',
          ],
        ] as const
      ).entries()) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [makeSingleAdapter(sentSrc, 'RDAP lookup summary.', sentUrl)],
        );
        const cap: { calls?: number } = {};
        installMockLlm(
          svc,
          {
            status: 'verified',
            confidence: 0.9,
            supporting: [
              {
                source: citedSrc,
                ...(itemUrl ? { url: itemUrl } : {}),
                excerpt: 'RDAP lookup summary.',
                credibility: 'high',
              },
            ],
            contradicting: [],
            reasoning: `Case 43c reject domain #${idx}`,
            caveats: [],
          },
          cap,
        );
        expect(
          (await svc.verifySingleClaim(makeClaim({ claim: `Case 43c reject domain #${idx}` })))
            .status,
        ).toBe('unverified');
        expect(cap.calls).toBe(1);
      }

      for (const [idx, [citedSrc, itemUrl]] of (
        [
          ['GDELT: reuters.com', '[伊朗网络中断\u3002官方已确认](https://reuters.com/a)'],
          ['GDELT: reuters.com', '[イランで障害\u3002当局が確認](https://reuters.com/a)'],
          ['伊朗断网\u3002官方确认', 'https://reuters.com/a'],
        ] as const
      ).entries()) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [
            makeSingleAdapter(
              'GDELT: reuters.com',
              'Global outage coverage report.',
              'https://reuters.com/a',
            ),
          ],
        );
        installMockLlm(svc, {
          status: 'verified',
          confidence: 0.9,
          supporting: [
            {
              source: citedSrc,
              url: itemUrl,
              excerpt: 'Global outage coverage report.',
              credibility: 'high',
            },
          ],
          contradicting: [],
          reasoning: `Case 43d accept CJK full stop #${idx}`,
          caveats: [],
        });
        expect(
          (
            await svc.verifySingleClaim(
              makeClaim({ claim: `Case 43d accept CJK full stop #${idx}` }),
            )
          ).status,
        ).toBe('verified');
      }

      // Case 44 (R31 — multiword lowercase & timestamp/host:port labels, spaced/grouped exponents & mantissa join,
      // fullwidth punctuation signs, Unicode assignment/arrow truncation, secondary ASN noun order & prose controls,
      // ASCII ideographic-stop TLDs, and author initials).
      for (const [idx, [snippet, cited]] of (
        [
          ['Countries offline: Iran\nsouth korea: online', 'Countries offline: Iran south korea'],
          ['countries offline: iran\nsouth korea: online', 'countries offline: iran south korea'],
          ['Countries offline: IR\niraq status: online', 'Countries offline: IR iraq'],
          ['Zones offline: Zone 4\nZone 5:10 nodes up', 'Zones offline: Zone 4 Zone 5'],
          ['Withdrawn: 8.8.8.8\n1.1.1.1:0 loss', 'Withdrawn: 8.8.8.8 1.1.1.1'],
          ['Offline: a.com\nb.com:12 checks passed', 'Offline: a.com b.com'],
          ['packet loss 10 \u207b\u2075 today', 'packet loss 10 \u207b\u00b3 today'],
          ['Packet loss 10 ^ -5', 'Packet loss 10'],
          ['Loss 10^(-5) today', 'Loss 10'],
          ['Loss 10^{-5} today', 'Loss 10'],
          ['Packet loss probability 1\u00d710\u207b\u2075', 'Packet loss probability 1'],
          ['Traffic change\uff1a\u22125%', 'Traffic change\uff1a5%'],
          ['AS13335 announced \u2254 false', 'AS13335 announced'],
          ['AS13335 announced \u2190 false', 'AS13335 announced \u2190'],
          ['AS13335 announced \u2190 false', 'AS13335 announced'],
        ] as const
      ).entries()) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [makeSingleAdapter('Observer', snippet)],
        );
        const cap: { calls?: number } = {};
        installMockLlm(
          svc,
          {
            status: 'verified',
            confidence: 0.9,
            supporting: [{ source: 'Observer', excerpt: cited, credibility: 'high' }],
            contradicting: [],
            reasoning: `Case 44a reject #${idx}`,
            caveats: [],
          },
          cap,
        );
        expect(
          (await svc.verifySingleClaim(makeClaim({ claim: `Case 44a reject #${idx}` }))).status,
        ).toBe('unverified');
        expect(cap.calls).toBe(1);
      }

      for (const [idx, [snippet, cited]] of (
        [
          ['Visible prefixes: 300\n\u00b9 RIPE RIS data', 'Visible prefixes: 300'],
          ['Outages rose to 300\n\n\u00b9 Source: RIS', 'Outages rose to 300'],
          ['Outages rose to 300 \u00b2 in Tehran', 'Outages rose to 300'],
          ['Loss 10^(-5) today', 'Loss 10^-5 today'],
          ['AS13335 announced \u2254 false', 'AS13335 announced \u2254 false'],
          ['AS13335 announced \u2190 false', 'AS13335 announced \u2190 false'],
        ] as const
      ).entries()) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [makeSingleAdapter('Observer', snippet)],
        );
        installMockLlm(svc, {
          status: 'verified',
          confidence: 0.9,
          supporting: [{ source: 'Observer', excerpt: cited, credibility: 'high' }],
          contradicting: [],
          reasoning: `Case 44a accept #${idx}`,
          caveats: [],
        });
        expect(
          (await svc.verifySingleClaim(makeClaim({ claim: `Case 44a accept #${idx}` }))).status,
        ).toBe('verified');
      }

      {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [
            makeSingleAdapter(
              'RIPEstat: AS13335',
              '300 visible originating prefixes in RIPE RIS',
              'https://stat.ripe.net/AS13335',
            ),
          ],
        );
        const cap: { calls?: number } = {};
        installMockLlm(
          svc,
          {
            status: 'verified',
            confidence: 0.9,
            supporting: [
              {
                source: 'RIPEstat: AS13335; AS 15169 routers',
                excerpt: '300 visible originating prefixes in RIPE RIS',
                credibility: 'high',
              },
            ],
            contradicting: [],
            reasoning: 'Case 44b reject secondary ASN with noun',
            caveats: [],
          },
          cap,
        );
        expect(
          (
            await svc.verifySingleClaim(
              makeClaim({ claim: 'Case 44b reject secondary ASN with noun' }),
            )
          ).status,
        ).toBe('unverified');
        expect(cap.calls).toBe(1);
      }

      for (const [idx, [sentSrc, sentUrl, itemUrl]] of (
        [
          [
            'RIPEstat: AS13335',
            'https://stat.ripe.net/AS13335',
            '[AS13335 routes fall as 500 prefixes vanish](https://stat.ripe.net/AS13335)',
          ],
          [
            'RIPEstat: AS13335',
            'https://stat.ripe.net/AS13335',
            '[AS13335 outage grows as 30 prefixes vanish](https://stat.ripe.net/AS13335)',
          ],
          [
            'RIPEstat: AS13335',
            'https://stat.ripe.net/AS13335',
            '[AS13335 shrinks as 12 networks leave](https://stat.ripe.net/AS13335)',
          ],
          [
            'GDELT: reuters.com',
            'https://reuters.com/a',
            '[Iran withdraws routes as 40 prefixes vanish](https://reuters.com/a)',
          ],
        ] as const
      ).entries()) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [makeSingleAdapter(sentSrc, '300 visible originating prefixes in RIPE RIS', sentUrl)],
        );
        installMockLlm(svc, {
          status: 'verified',
          confidence: 0.9,
          supporting: [
            {
              source: sentSrc,
              url: itemUrl,
              excerpt: '300 visible originating prefixes in RIPE RIS',
              credibility: 'high',
            },
          ],
          contradicting: [],
          reasoning: `Case 44b accept prose control #${idx}`,
          caveats: [],
        });
        expect(
          (
            await svc.verifySingleClaim(
              makeClaim({ claim: `Case 44b accept prose control #${idx}` }),
            )
          ).status,
        ).toBe('verified');
      }

      for (const [idx, citedSrc] of (
        ['example\u3002technology', 'example\u3002bank'] as const
      ).entries()) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [
            makeSingleAdapter(
              'Infra Pivot (RDAP Domain): example.com',
              'RDAP lookup summary.',
              'https://rdap.org/domain/example.com',
            ),
          ],
        );
        const cap: { calls?: number } = {};
        installMockLlm(
          svc,
          {
            status: 'verified',
            confidence: 0.9,
            supporting: [
              { source: citedSrc, excerpt: 'RDAP lookup summary.', credibility: 'high' },
            ],
            contradicting: [],
            reasoning: `Case 44c reject ideographic ASCII TLD #${idx}`,
            caveats: [],
          },
          cap,
        );
        expect(
          (
            await svc.verifySingleClaim(
              makeClaim({ claim: `Case 44c reject ideographic ASCII TLD #${idx}` }),
            )
          ).status,
        ).toBe('unverified');
        expect(cap.calls).toBe(1);
      }

      for (const [idx, itemUrl] of (
        [
          '[Report by X.Ma](https://reuters.com/a)',
          '[Report by A.Li](https://reuters.com/a)',
          '[Report by J.Page](https://reuters.com/a)',
        ] as const
      ).entries()) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [
            makeSingleAdapter(
              'GDELT: reuters.com',
              'Global outage coverage report.',
              'https://reuters.com/a',
            ),
          ],
        );
        installMockLlm(svc, {
          status: 'verified',
          confidence: 0.9,
          supporting: [
            {
              source: 'GDELT: reuters.com',
              url: itemUrl,
              excerpt: 'Global outage coverage report.',
              credibility: 'high',
            },
          ],
          contradicting: [],
          reasoning: `Case 44c accept author initial #${idx}`,
          caveats: [],
        });
        expect(
          (
            await svc.verifySingleClaim(
              makeClaim({ claim: `Case 44c accept author initial #${idx}` }),
            )
          ).status,
        ).toBe('verified');
      }

      // Case 45 (R32 — arrow/fullwidth/markdown signs, Unicode spaces in exponents, ISO country codes vs prepositions,
      // consecutive host:port & soft-wrapped timestamp labels, ≡/！＝ truncation, uppercase AS + noun vs lowercase prose,
      // tldts ICANN check for ideographic stops, and explicit host-context one-letter domains).
      for (const [idx, [snippet, cited]] of (
        [
          ['Traffic change\u2190\u22125%', 'Traffic change\u21905%'],
          ['Traffic change\u2190-5%', 'Traffic change\u21905%'],
          ['Traffic change\uff1a\uff0d5%', 'Traffic change\uff1a5%'],
          ['Traffic change: \u20115%', 'Traffic change: 5%'],
          ['Traffic change: **-5%**', 'Traffic change: 5%'],
          ['Packet loss 1\u202f\u00d7\u202f10\u207b\u2075', 'Packet loss 1'],
          ['Packet loss 10\u00a0^\u00a0\u22125', 'Packet loss 10'],
          ['Countries offline: IN\nsouth korea: online', 'Countries offline: IN south korea'],
          ['Countries offline: AT\nsouth korea: online', 'Countries offline: AT south korea'],
          ['8.8.8.8:53 down\n1.1.1.1:53 up', '8.8.8.8:53 down 1.1.1.1:53'],
          ['a.com:443 offline\nb.com:443 online', 'a.com:443 offline b.com:443'],
          ['AS13335 announced \u2261 false', 'AS13335 announced'],
          ['NetOps: announced\uff01\uff1dfalse', 'NetOps: announced'],
        ] as const
      ).entries()) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [makeSingleAdapter('Observer', snippet)],
        );
        const cap: { calls?: number } = {};
        installMockLlm(
          svc,
          {
            status: 'verified',
            confidence: 0.9,
            supporting: [{ source: 'Observer', excerpt: cited, credibility: 'high' }],
            contradicting: [],
            reasoning: `Case 45a reject #${idx}`,
            caveats: [],
          },
          cap,
        );
        expect(
          (await svc.verifySingleClaim(makeClaim({ claim: `Case 45a reject #${idx}` }))).status,
        ).toBe('unverified');
        expect(cap.calls).toBe(1);
      }

      for (const [idx, [snippet, cited]] of (
        [
          [
            'Routes were withdrawn by\nTuesday 14:30 UTC',
            'Routes were withdrawn by Tuesday 14:30 UTC',
          ],
          ['Status: routes withdrawn\nat 14:30 UTC', 'Status: routes withdrawn at 14:30 UTC'],
          ['Outage observed on\nJan 5, 14:30 UTC', 'Outage observed on Jan 5, 14:30 UTC'],
          ['AS13335 announced \u2261 false', 'AS13335 announced \u2261 false'],
          ['NetOps: announced\uff01\uff1dfalse', 'NetOps: announced\uff01\uff1dfalse'],
        ] as const
      ).entries()) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [makeSingleAdapter('Observer', snippet)],
        );
        installMockLlm(svc, {
          status: 'verified',
          confidence: 0.9,
          supporting: [{ source: 'Observer', excerpt: cited, credibility: 'high' }],
          contradicting: [],
          reasoning: `Case 45a accept #${idx}`,
          caveats: [],
        });
        expect(
          (await svc.verifySingleClaim(makeClaim({ claim: `Case 45a accept #${idx}` }))).status,
        ).toBe('verified');
      }

      for (const [idx, [citedSrc, itemUrl]] of (
        [
          ['RIPEstat: AS13335; Google AS 15169 network', undefined],
          ['RIPEstat: AS13335 AS 15169 network', undefined],
          [
            'RIPEstat: AS13335',
            '[Google AS 15169 network overview](https://stat.ripe.net/AS13335)',
          ],
          ['RIPEstat: AS13335; Google AS 15169 routers', undefined],
          ['RIPEstat: AS13335 \u2192 AS 15169 routers', undefined],
          ['RIPEstat: AS13335 -> AS 15169 routers', undefined],
        ] as const
      ).entries()) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [
            makeSingleAdapter(
              'RIPEstat: AS13335',
              '300 visible originating prefixes in RIPE RIS',
              'https://stat.ripe.net/AS13335',
            ),
          ],
        );
        const cap: { calls?: number } = {};
        installMockLlm(
          svc,
          {
            status: 'verified',
            confidence: 0.9,
            supporting: [
              {
                source: citedSrc,
                ...(itemUrl ? { url: itemUrl } : {}),
                excerpt: '300 visible originating prefixes in RIPE RIS',
                credibility: 'high',
              },
            ],
            contradicting: [],
            reasoning: `Case 45b reject ASN #${idx}`,
            caveats: [],
          },
          cap,
        );
        expect(
          (await svc.verifySingleClaim(makeClaim({ claim: `Case 45b reject ASN #${idx}` }))).status,
        ).toBe('unverified');
        expect(cap.calls).toBe(1);
      }

      for (const [idx, itemUrl] of (
        [
          '[AS13335 goes offline, as 500 prefixes vanish](https://stat.ripe.net/AS13335)',
          '[AS13335 outage, as 40 countries lose access](https://stat.ripe.net/AS13335)',
          '[Cloudflare outage: as 40 countries go dark](https://stat.ripe.net/AS13335)',
        ] as const
      ).entries()) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [
            makeSingleAdapter(
              'RIPEstat: AS13335',
              '300 visible originating prefixes in RIPE RIS',
              'https://stat.ripe.net/AS13335',
            ),
          ],
        );
        installMockLlm(svc, {
          status: 'verified',
          confidence: 0.9,
          supporting: [
            {
              source: 'RIPEstat: AS13335',
              url: itemUrl,
              excerpt: '300 visible originating prefixes in RIPE RIS',
              credibility: 'high',
            },
          ],
          contradicting: [],
          reasoning: `Case 45b accept prose control #${idx}`,
          caveats: [],
        });
        expect(
          (
            await svc.verifySingleClaim(
              makeClaim({ claim: `Case 45b accept prose control #${idx}` }),
            )
          ).status,
        ).toBe('verified');
      }

      for (const [idx, itemUrl] of (
        ['[Host: X.Ca](https://reuters.com/a)', '[Host: X.Ma](https://reuters.com/a)'] as const
      ).entries()) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [
            makeSingleAdapter(
              'GDELT: reuters.com',
              'Global outage coverage report.',
              'https://reuters.com/a',
            ),
          ],
        );
        const cap: { calls?: number } = {};
        installMockLlm(
          svc,
          {
            status: 'verified',
            confidence: 0.9,
            supporting: [
              {
                source: 'GDELT: reuters.com',
                url: itemUrl,
                excerpt: 'Global outage coverage report.',
                credibility: 'high',
              },
            ],
            contradicting: [],
            reasoning: `Case 45c reject host initial #${idx}`,
            caveats: [],
          },
          cap,
        );
        expect(
          (
            await svc.verifySingleClaim(
              makeClaim({ claim: `Case 45c reject host initial #${idx}` }),
            )
          ).status,
        ).toBe('unverified');
        expect(cap.calls).toBe(1);
      }

      for (const [idx, itemUrl] of (
        [
          '[\u30a4\u30e9\u30f3\u901a\u4fe1\u969c\u5bb3\u3002Reuters](https://reuters.com/a)',
          '[\u901a\u4fe1\u969c\u5bb3\u3002Cloudflare outage](https://reuters.com/a)',
        ] as const
      ).entries()) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [
            makeSingleAdapter(
              'GDELT: reuters.com',
              'Global outage coverage report.',
              'https://reuters.com/a',
            ),
          ],
        );
        installMockLlm(svc, {
          status: 'verified',
          confidence: 0.9,
          supporting: [
            {
              source: 'GDELT: reuters.com',
              url: itemUrl,
              excerpt: 'Global outage coverage report.',
              credibility: 'high',
            },
          ],
          contradicting: [],
          reasoning: `Case 45c accept CJK stop non-TLD #${idx}`,
          caveats: [],
        });
        expect(
          (
            await svc.verifySingleClaim(
              makeClaim({ claim: `Case 45c accept CJK stop non-TLD #${idx}` }),
            )
          ).status,
        ).toBe('verified');
      }

      // Case 46 (R33 — emphasis-opened vs closing signs, NFC decomposed inequalities,
      // consecutive/mixed bracketed IPv6 host:port labels, expanded timestamp wrappers,
      // lowercase/two-word-holder ASN lists vs all-caps headlines, and quoted host labels).
      for (const [idx, [snippet, cited]] of (
        [
          ['**Traffic change** - 5%', 'Traffic change -5%'],
          ['Latency **10**-20 ms', '-20 ms'],
          ['Traffic change: __-5%__', 'Traffic change: 5%'],
          ['AS13335 announced =\u0338 false', 'AS13335 announced = false'],
          ['AS13335 announced =\u0338 false', 'AS13335 announced'],
          [
            '[2001:db8::1]:443 offline\n[2001:db8::2]:443 online',
            '[2001:db8::1]:443 offline [2001:db8::2]:443',
          ],
          [
            '[2606:4700::1]:53 down\n[2606:4700::2]:53 up',
            '[2606:4700::1]:53 down [2606:4700::2]:53',
          ],
          ['8.8.8.8:53 down\n[2606:4700::2]:53 up', '8.8.8.8:53 down [2606:4700::2]:53'],
          ['[2606:4700::1]:53 down\n1.1.1.1:53 up', '[2606:4700::1]:53 down 1.1.1.1:53'],
        ] as const
      ).entries()) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [makeSingleAdapter('Observer', snippet)],
        );
        const cap: { calls?: number } = {};
        installMockLlm(
          svc,
          {
            status: 'verified',
            confidence: 0.9,
            supporting: [{ source: 'Observer', excerpt: cited, credibility: 'high' }],
            contradicting: [],
            reasoning: `Case 46a reject #${idx}`,
            caveats: [],
          },
          cap,
        );
        expect(
          (await svc.verifySingleClaim(makeClaim({ claim: `Case 46a reject #${idx}` }))).status,
        ).toBe('unverified');
        expect(cap.calls).toBe(1);
      }

      for (const [idx, [snippet, cited]] of (
        [
          ['**Traffic change** - 5%', 'Traffic change - 5%'],
          ['`AS13335` - 300 visible prefixes', 'AS13335 - 300 visible prefixes'],
          ['**10**-20 prefixes withdrawn', '10-20 prefixes withdrawn'],
          ['Traffic change: __-5%__', 'Traffic change: -5%'],
          ['AS13335 announced =\u0338 false', 'AS13335 announced \u2260 false'],
          [
            'Outage observed on\nJan 5, 2026, 14:30 UTC',
            'Outage observed on Jan 5, 2026, 14:30 UTC',
          ],
          ['Outage observed on\n5 January 2026, 14:30', 'Outage observed on 5 January 2026, 14:30'],
          ['Outage observed on\n1/5/2026, 14:30', 'Outage observed on 1/5/2026, 14:30'],
          ['Status: outage from 13:00\nto 14:30 UTC', 'Status: outage from 13:00 to 14:30 UTC'],
          [
            'Status: outage between 13:00\nand 14:30 UTC',
            'Status: outage between 13:00 and 14:30 UTC',
          ],
        ] as const
      ).entries()) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [makeSingleAdapter('Observer', snippet)],
        );
        installMockLlm(svc, {
          status: 'verified',
          confidence: 0.9,
          supporting: [{ source: 'Observer', excerpt: cited, credibility: 'high' }],
          contradicting: [],
          reasoning: `Case 46a accept #${idx}`,
          caveats: [],
        });
        expect(
          (await svc.verifySingleClaim(makeClaim({ claim: `Case 46a accept #${idx}` }))).status,
        ).toBe('verified');
      }

      for (const [idx, citedSrc] of (
        [
          'RIPEstat: AS13335; ASN: as 15169 network',
          'RIPEstat: AS13335, as 15169 routers',
          'RIPEstat: AS13335, as 15169 network',
          'RIPEstat: AS13335; Google (as 15169 network)',
          'RIPEstat: AS13335 Cloudflare Inc, as 15169 Google',
        ] as const
      ).entries()) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [
            makeSingleAdapter(
              'RIPEstat: AS13335',
              '300 visible originating prefixes in RIPE RIS',
              'https://stat.ripe.net/AS13335',
            ),
          ],
        );
        const cap: { calls?: number } = {};
        installMockLlm(
          svc,
          {
            status: 'verified',
            confidence: 0.9,
            supporting: [
              {
                source: citedSrc,
                excerpt: '300 visible originating prefixes in RIPE RIS',
                credibility: 'high',
              },
            ],
            contradicting: [],
            reasoning: `Case 46b reject ASN #${idx}`,
            caveats: [],
          },
          cap,
        );
        expect(
          (await svc.verifySingleClaim(makeClaim({ claim: `Case 46b reject ASN #${idx}` }))).status,
        ).toBe('unverified');
        expect(cap.calls).toBe(1);
      }

      {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [
            makeSingleAdapter(
              'GDELT: reuters.com',
              'Global outage coverage report.',
              'https://reuters.com/a',
            ),
          ],
        );
        installMockLlm(svc, {
          status: 'verified',
          confidence: 0.9,
          supporting: [
            {
              source: 'GDELT: reuters.com',
              url: '[INTERNET OUTAGE AS 40 COUNTRIES GO DARK](https://reuters.com/a)',
              excerpt: 'Global outage coverage report.',
              credibility: 'high',
            },
          ],
          contradicting: [],
          reasoning: 'Case 46b accept all-caps headline',
          caveats: [],
        });
        expect(
          (await svc.verifySingleClaim(makeClaim({ claim: 'Case 46b accept all-caps headline' })))
            .status,
        ).toBe('verified');
      }

      {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [
            makeSingleAdapter(
              'GDELT: reuters.com',
              'Global outage coverage report.',
              'https://reuters.com/a',
            ),
          ],
        );
        const cap: { calls?: number } = {};
        installMockLlm(
          svc,
          {
            status: 'verified',
            confidence: 0.9,
            supporting: [
              {
                source: 'GDELT: reuters.com',
                url: '[Domain: \u201cX.Ma\u201d](https://reuters.com/a)',
                excerpt: 'Global outage coverage report.',
                credibility: 'high',
              },
            ],
            contradicting: [],
            reasoning: 'Case 46b reject quoted host initial',
            caveats: [],
          },
          cap,
        );
        expect(
          (await svc.verifySingleClaim(makeClaim({ claim: 'Case 46b reject quoted host initial' })))
            .status,
        ).toBe('unverified');
        expect(cap.calls).toBe(1);
      }

      // Case 47 (R34 — nested/mixed Markdown emphasis & tilde signs, negated/decomposed inequalities & ≈/≉,
      // all-caps ASN label rejects across source/URL/list positions, and plural-noun + predicate prose accepts).
      for (const [idx, [snippet, cited]] of (
        [
          ['**Traffic change:** - 5%', 'Traffic change: 5%'],
          ['**Traffic change:**-5%', 'Traffic change: 5%'],
          ['Traffic change: ***-5%***', 'Traffic change: 5%'],
          ['Traffic change: **`-5%`**', 'Traffic change: 5%'],
          ['Traffic change: **_-5%_**', 'Traffic change: 5%'],
          ['Traffic change: **-5% in _Iran_**', 'Traffic change: 5% in Iran'],
          ['Traffic change: **-5%\nin _Iran_**', 'Traffic change: 5% in Iran'],
          ['Traffic change ~-5%', 'Traffic change ~5%'],
          ['***-$5 million*** net', '$5 million net'],
          ['Traffic change: ~~-5%~~', 'Traffic change: 5%'],
          ['Latency ~~10~~-20 ms', '-20 ms'],
          ['Traffic change \u226e-5%', 'Traffic change \u226e5%'],
          ['Traffic change \u2270\u22125%', 'Traffic change \u22705%'],
          ['Loss \uff1c\u0338 5%', 'Loss < 5%'],
          ['Loss \u2267\u0338 5%', 'Loss >= 5%'],
          ['Loss \u2249 5%', 'Loss \u2248 5%'],
          ['Loss \u2249 5%', 'Loss'],
          ['Loss \u2248\u0338 5%', 'Loss \u2248 5%'],
          ['Loss \u2248 -5%', 'Loss \u2248 5%'],
        ] as const
      ).entries()) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [makeSingleAdapter('Observer', snippet)],
        );
        const cap: { calls?: number } = {};
        installMockLlm(
          svc,
          {
            status: 'verified',
            confidence: 0.9,
            supporting: [{ source: 'Observer', excerpt: cited, credibility: 'high' }],
            contradicting: [],
            reasoning: `Case 47a reject #${idx}`,
            caveats: [],
          },
          cap,
        );
        expect(
          (await svc.verifySingleClaim(makeClaim({ claim: `Case 47a reject #${idx}` }))).status,
        ).toBe('unverified');
        expect(cap.calls).toBe(1);
      }

      for (const [idx, [snippet, cited]] of (
        [
          ['**Traffic change:** - 5%', 'Traffic change: -5%'],
          ['**Traffic change:**-5%', 'Traffic change: -5%'],
          ['Traffic change: ***-5%***', 'Traffic change: -5%'],
          ['Traffic change: **`-5%`**', 'Traffic change: -5%'],
          ['Traffic change: **_-5%_**', 'Traffic change: -5%'],
          ['Traffic change: **-5% in _Iran_**', 'Traffic change: -5% in Iran'],
          ['Traffic change: **-5%\nin _Iran_**', 'Traffic change: -5% in Iran'],
          ['Traffic change ~-5%', 'Traffic change ~-5%'],
          ['***-$5 million*** net', '-$5 million net'],
          ['Traffic change: ~~-5%~~', 'Traffic change: -5%'],
          ['Latency ~~10~~-20 ms', '10-20 ms'],
          ['Traffic change \u226e-5%', 'Traffic change \u226e-5%'],
          ['Traffic change \u2270\u22125%', 'Traffic change \u2270-5%'],
          ['Loss \uff1c\u0338 5%', 'Loss \u226e 5%'],
          ['Loss \u2267\u0338 5%', 'Loss \u2271 5%'],
          ['Loss \u2249 5%', 'Loss \u2249 5%'],
          ['Loss \u2248\u0338 5%', 'Loss \u2249 5%'],
          ['Loss \u2248 -5%', 'Loss \u2248 -5%'],
        ] as const
      ).entries()) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [makeSingleAdapter('Observer', snippet)],
        );
        installMockLlm(svc, {
          status: 'verified',
          confidence: 0.9,
          supporting: [{ source: 'Observer', excerpt: cited, credibility: 'high' }],
          contradicting: [],
          reasoning: `Case 47a accept #${idx}`,
          caveats: [],
        });
        expect(
          (await svc.verifySingleClaim(makeClaim({ claim: `Case 47a accept #${idx}` }))).status,
        ).toBe('verified');
      }

      const allCapsWrongAsnRejects: Array<{ source: string; url?: string }> = [
        {
          source: 'RIPEstat: AS13335',
          url: '[GOOGLE AS 15169 NETWORK OVERVIEW](https://stat.ripe.net/AS13335)',
        },
        {
          source: 'RIPEstat: AS13335',
          url: '[ASN: AS 15169 CUSTOMERS](https://stat.ripe.net/AS13335)',
        },
      ];
      for (const label of [
        'AS 15169 GOOGLE LLC',
        'WHOIS AS 15169 GOOGLE LLC',
        'GOOGLE AS 15169 NETWORK',
        'GOOGLE LLC AS 15169 PREFIXES',
      ]) {
        allCapsWrongAsnRejects.push(
          { source: 'RIPEstat: AS13335', url: `[${label}](https://stat.ripe.net/AS13335)` },
          { source: label },
          { source: `RIPESTAT: AS13335; ${label}` },
        );
      }
      for (const [idx, citation] of allCapsWrongAsnRejects.entries()) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [
            makeSingleAdapter(
              'RIPEstat: AS13335',
              '300 visible originating prefixes in RIPE RIS',
              'https://stat.ripe.net/AS13335',
            ),
          ],
        );
        const cap: { calls?: number } = {};
        installMockLlm(
          svc,
          {
            status: 'verified',
            confidence: 0.9,
            supporting: [
              {
                source: citation.source,
                ...(citation.url ? { url: citation.url } : {}),
                excerpt: '300 visible originating prefixes in RIPE RIS',
                credibility: 'high',
              },
            ],
            contradicting: [],
            reasoning: `Case 47b reject all-caps ASN #${idx}`,
            caveats: [],
          },
          cap,
        );
        expect(
          (
            await svc.verifySingleClaim(
              makeClaim({ claim: `Case 47b reject all-caps ASN #${idx}` }),
            )
          ).status,
        ).toBe('unverified');
        expect(cap.calls).toBe(1);
      }

      for (const [idx, [snippet, label]] of (
        [
          ['Global outage coverage report.', 'INTERNET OUTAGE AS 40 COUNTRIES GO DARK'],
          [
            'Global outage coverage report for AS13335.',
            'AS13335 TRAFFIC COLLAPSES, AS 40 NETWORKS GO DARK',
          ],
          [
            'Global outage coverage report for AS13335.',
            'AS13335 traffic collapses, as 40 networks go dark',
          ],
          [
            'Global outage coverage report for AS13335.',
            'AS13335 BGP leak, as 20 providers affected',
          ],
          [
            'Global outage coverage report for AS13335.',
            'AS13335 traffic plunges, as 3 cables cut',
          ],
        ] as const
      ).entries()) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [makeSingleAdapter('GDELT: reuters.com', snippet, 'https://reuters.com/a')],
        );
        installMockLlm(svc, {
          status: 'verified',
          confidence: 0.9,
          supporting: [
            {
              source: 'GDELT: reuters.com',
              url: `[${label}](https://reuters.com/a)`,
              excerpt: snippet,
              credibility: 'high',
            },
          ],
          contradicting: [],
          reasoning: `Case 47b accept prose control #${idx}`,
          caveats: [],
        });
        expect(
          (
            await svc.verifySingleClaim(
              makeClaim({ claim: `Case 47b accept prose control #${idx}` }),
            )
          ).status,
        ).toBe('verified');
      }

      // Case 48 (R35 — URLs inside emphasis & unclosed emphasis signs, full Unicode relational operators,
      // strict ASN context preservation over prose rules, and positive-evidence all-caps headlines).
      for (const [idx, [snippet, cited]] of (
        [
          ['Traffic change: **-5% per https://example.com**', 'Traffic change: 5%'],
          ['Traffic change: **-5% per <https://example.com>**', 'Traffic change: 5%'],
          ['Traffic change: **-5% via https://ripe.net/x**', 'Traffic change: 5%'],
          ['Traffic change: *-5% via https://ripe.net/x*', 'Traffic change: 5%'],
          ['Traffic change: **-5% in Ir', 'Traffic change: 5%'],
          ['Traffic change: `-5%', 'Traffic change: 5%'],
          ['Traffic change: **- 5% in Ir', 'Traffic change: 5%'],
          ['Latency \u2272 5 ms', 'Latency \u2273 5 ms'],
          ['Latency \u2272 5 ms', 'Latency'],
          ['Latency \u2243 5 ms', 'Latency \u2244 5 ms'],
          ['Latency \u2272-5 ms', 'Latency \u22725 ms'],
          ['Loss \u2245 5%', 'Loss 5%'],
          ['Loss \u2268 5%', 'Loss 5%'],
        ] as const
      ).entries()) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [makeSingleAdapter('Observer', snippet)],
        );
        const cap: { calls?: number } = {};
        installMockLlm(
          svc,
          {
            status: 'verified',
            confidence: 0.9,
            supporting: [{ source: 'Observer', excerpt: cited, credibility: 'high' }],
            contradicting: [],
            reasoning: `Case 48a reject #${idx}`,
            caveats: [],
          },
          cap,
        );
        expect(
          (await svc.verifySingleClaim(makeClaim({ claim: `Case 48a reject #${idx}` }))).status,
        ).toBe('unverified');
        expect(cap.calls).toBe(1);
      }

      for (const [idx, [snippet, cited]] of (
        [
          ['Traffic change: **-5% per https://example.com**', 'Traffic change: -5%'],
          ['Traffic change: **-5% per <https://example.com>**', 'Traffic change: -5%'],
          ['Traffic change: **-5% via https://ripe.net/x**', 'Traffic change: -5%'],
          ['Traffic change: *-5% via https://ripe.net/x*', 'Traffic change: -5%'],
          ['Traffic change: **-5% in Ir', 'Traffic change: -5%'],
          ['Traffic change: `-5%', 'Traffic change: -5%'],
          ['Traffic change: **- 5% in Ir', 'Traffic change: -5%'],
          ['Latency \u2272 5 ms', 'Latency \u2272 5 ms'],
          ['Latency \u2243 5 ms', 'Latency \u2243 5 ms'],
          ['Latency \u2272-5 ms', 'Latency \u2272-5 ms'],
          ['Loss \u2245 5%', 'Loss \u2245 5%'],
          ['Loss \u2268 5%', 'Loss \u2268 5%'],
        ] as const
      ).entries()) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [makeSingleAdapter('Observer', snippet)],
        );
        installMockLlm(svc, {
          status: 'verified',
          confidence: 0.9,
          supporting: [{ source: 'Observer', excerpt: cited, credibility: 'high' }],
          contradicting: [],
          reasoning: `Case 48a accept #${idx}`,
          caveats: [],
        });
        expect(
          (await svc.verifySingleClaim(makeClaim({ claim: `Case 48a accept #${idx}` }))).status,
        ).toBe('verified');
      }

      const strictAsnRejects: Array<{ source: string; url?: string }> = [
        { source: 'BGP AS 15169 ROUTES LEAKED' },
      ];
      for (const label of [
        'RIPESTAT: AS 15169 PREFIXES DROPPED',
        'RIPESTAT: AS 15169 PEERS DOWN',
        'RIPESTAT: AS 15169 ROUTES LEAKED',
        'RIPESTAT: AS 15169 PREFIXES ANNOUNCED',
        'ripestat: as 15169 prefixes announced',
        'RIPESTAT: AS 15169 PREFIXES HIJACKED',
        'RIPESTAT: AS 15169 NETWORKS DOWN',
        'BGP AS 15169 ROUTES LEAKED',
      ]) {
        strictAsnRejects.push(
          { source: 'RIPEstat: AS13335', url: `[${label}](https://stat.ripe.net/AS13335)` },
          { source: `RIPESTAT: AS13335; ${label}` },
        );
      }
      for (const [idx, citation] of strictAsnRejects.entries()) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [
            makeSingleAdapter(
              'RIPEstat: AS13335',
              '300 visible originating prefixes in RIPE RIS',
              'https://stat.ripe.net/AS13335',
            ),
          ],
        );
        const cap: { calls?: number } = {};
        installMockLlm(
          svc,
          {
            status: 'verified',
            confidence: 0.9,
            supporting: [
              {
                source: citation.source,
                ...(citation.url ? { url: citation.url } : {}),
                excerpt: '300 visible originating prefixes in RIPE RIS',
                credibility: 'high',
              },
            ],
            contradicting: [],
            reasoning: `Case 48b reject strict ASN #${idx}`,
            caveats: [],
          },
          cap,
        );
        expect(
          (await svc.verifySingleClaim(makeClaim({ claim: `Case 48b reject strict ASN #${idx}` })))
            .status,
        ).toBe('unverified');
        expect(cap.calls).toBe(1);
      }

      for (const [idx, label] of (
        [
          'INTERNET OUTAGE AS 40 MORE COUNTRIES GO DARK',
          'INTERNET DOWN AS 3 SUBMARINE CABLES CUT',
          'PANIC AS 500 FLEE CAPITAL',
          'OUTAGE AS 40 COUNTRIES IN THE REGION GO DARK',
        ] as const
      ).entries()) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [
            makeSingleAdapter(
              'GDELT: reuters.com',
              'Global outage coverage report.',
              'https://reuters.com/a',
            ),
          ],
        );
        installMockLlm(svc, {
          status: 'verified',
          confidence: 0.9,
          supporting: [
            {
              source: 'GDELT: reuters.com',
              url: `[${label}](https://reuters.com/a)`,
              excerpt: 'Global outage coverage report.',
              credibility: 'high',
            },
          ],
          contradicting: [],
          reasoning: `Case 48b accept headline #${idx}`,
          caveats: [],
        });
        expect(
          (await svc.verifySingleClaim(makeClaim({ claim: `Case 48b accept headline #${idx}` })))
            .status,
        ).toBe('verified');
      }

      // Case 49 (R36 — prefixed negative currency after `<`, shared Unicode relational/membership/±/~ operators,
      // strict provider/header precedence over count nouns, fail-closed all-caps ASNs, and holder-list cases).
      for (const [idx, [snippet, cited]] of (
        [
          ['Change <\u2212US$5 million', 'US$5 million'],
          ['Change <\u2212US$5 million', '-US$5 million'],
          ['Change <-US$5 million', 'US$5 million'],
          ['Change <-US$5 million', '-US$5 million'],
          ['Latency \u2a7b 5 ms', 'Latency \u2a7c 5 ms'],
          ['Latency \u2a7b 5 ms', 'Latency'],
          ['Origin AS \u2208 allowed', 'Origin AS \u2209 allowed'],
          ['Origin AS \u2208 allowed', 'Origin AS'],
          ['Latency \u22dc 5 ms', 'Latency \u22dd 5 ms'],
          ['Latency \u22dc 5 ms', 'Latency 5 ms'],
          ['Latency \u22dc 5 ms', 'Latency'],
          ['Latency \u2aaf 5 ms', 'Latency \u2ab0 5 ms'],
          ['Latency \u2a75 5 ms', 'Latency 5 ms'],
          ['Loss \u00b15%', 'Loss 5%'],
          ['Loss \u00b15%', 'Loss'],
          ['Latency \u223c5 ms', 'Latency 5 ms'],
          ['Latency \u223c5 ms', 'Latency \u2241 5 ms'],
        ] as const
      ).entries()) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [makeSingleAdapter('Observer', snippet)],
        );
        const cap: { calls?: number } = {};
        installMockLlm(
          svc,
          {
            status: 'verified',
            confidence: 0.9,
            supporting: [{ source: 'Observer', excerpt: cited, credibility: 'high' }],
            contradicting: [],
            reasoning: `Case 49a reject #${idx}`,
            caveats: [],
          },
          cap,
        );
        expect(
          (await svc.verifySingleClaim(makeClaim({ claim: `Case 49a reject #${idx}` }))).status,
        ).toBe('unverified');
        expect(cap.calls).toBe(1);
      }

      for (const [idx, [snippet, cited]] of (
        [
          ['Change <\u2212US$5 million', '< -US$5 million'],
          ['Change <\u2212US$5 million', 'Change < -US$5 million'],
          ['Change <-US$5 million', '<-US$5 million'],
          ['Change <-US$5 million', 'Change < -US$5 million'],
          ['Latency \u2a7b 5 ms', 'Latency \u2a7b 5 ms'],
          ['Origin AS \u2208 allowed', 'Origin AS \u2208 allowed'],
          ['Latency \u22dc 5 ms', 'Latency \u22dc 5 ms'],
          ['Latency \u2aaf 5 ms', 'Latency \u2aaf 5 ms'],
          ['Latency \u2a75 5 ms', 'Latency \u2a75 5 ms'],
          ['Loss \u00b15%', 'Loss \u00b15%'],
          ['Loss \u00b15%', 'Loss \u00b1 5%'],
          ['Latency \u223c5 ms', 'Latency ~5 ms'],
        ] as const
      ).entries()) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [makeSingleAdapter('Observer', snippet)],
        );
        installMockLlm(svc, {
          status: 'verified',
          confidence: 0.9,
          supporting: [{ source: 'Observer', excerpt: cited, credibility: 'high' }],
          contradicting: [],
          reasoning: `Case 49a accept #${idx}`,
          caveats: [],
        });
        expect(
          (await svc.verifySingleClaim(makeClaim({ claim: `Case 49a accept #${idx}` }))).status,
        ).toBe('verified');
      }

      const r36AsnRejects: Array<{ source: string; url?: string }> = [
        { source: 'RIPEstat: AS13335 cloudflare, as 15169 google' },
        { source: 'ripestat: as13335 cloudflare; as 15169 routes' },
        { source: 'RIPEstat: AS13335 traffic, as 15169 google' },
        {
          source: 'RIPEstat: AS13335',
          url: '[RIPESTAT: AS13335 CLOUDFLARE EDGE | AS 15169 GOOGLE](https://stat.ripe.net/AS13335)',
        },
      ];
      for (const label of [
        'RIPESTAT: AS 15169 USERS BY COUNTRY',
        'ripestat: as 15169 users by country',
        'RIPESTAT: AS 15169 SUBSCRIBERS',
        'RIPESTAT: AS 15169 PORTS',
        'RIPESTAT: AS 15169 USERS',
        'RIPESTAT: AS 15169 PORT STATUS',
        'RIPESTAT: AS 15169 SITES',
        'RIPESTAT: AS 15169 REGION OUTAGE',
        'RIPESTAT: AS 15169 USERS OFFLINE',
        'GOOGLE AS 15169 DOWN',
        'GOOGLE AS 15169 OFFLINE',
        'GOOGLE AS 15169 ANNOUNCED',
        'GOOGLE AS 15169 VISIBLE PREFIXES',
        'ROUTE LEAK FROM AS 15169 HITS EUROPE',
        'HIJACK OF AS 15169 CONFIRMED',
        'OUTAGE HITS AS 15169 GOOGLE',
        'OUTAGE AT AS 15169 CONTINUES',
      ]) {
        r36AsnRejects.push(
          { source: 'RIPEstat: AS13335', url: `[${label}](https://stat.ripe.net/AS13335)` },
          { source: `RIPESTAT: AS13335; ${label}` },
        );
      }
      for (const [idx, citation] of r36AsnRejects.entries()) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [
            makeSingleAdapter(
              'RIPEstat: AS13335',
              '300 visible originating prefixes in RIPE RIS',
              'https://stat.ripe.net/AS13335',
            ),
          ],
        );
        const cap: { calls?: number } = {};
        installMockLlm(
          svc,
          {
            status: 'verified',
            confidence: 0.9,
            supporting: [
              {
                source: citation.source,
                ...(citation.url ? { url: citation.url } : {}),
                excerpt: '300 visible originating prefixes in RIPE RIS',
                credibility: 'high',
              },
            ],
            contradicting: [],
            reasoning: `Case 49b reject ASN #${idx}`,
            caveats: [],
          },
          cap,
        );
        expect(
          (await svc.verifySingleClaim(makeClaim({ claim: `Case 49b reject ASN #${idx}` }))).status,
        ).toBe('unverified');
        expect(cap.calls).toBe(1);
      }

      {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [
            makeSingleAdapter(
              'GDELT: reuters.com',
              'Global outage coverage report.',
              'https://reuters.com/a',
            ),
          ],
        );
        installMockLlm(svc, {
          status: 'verified',
          confidence: 0.9,
          supporting: [
            {
              source: 'GDELT: reuters.com',
              url: '[INTERNET OUTAGE: AS 40 COUNTRIES GO DARK](https://reuters.com/a)',
              excerpt: 'Global outage coverage report.',
              credibility: 'high',
            },
          ],
          contradicting: [],
          reasoning: 'Case 49b accept generic colon headline',
          caveats: [],
        });
        expect(
          (
            await svc.verifySingleClaim(
              makeClaim({ claim: 'Case 49b accept generic colon headline' }),
            )
          ).status,
        ).toBe('verified');
      }

      // Case 50 (R37): binds ±/∓ signs, preserves ≔/≕ direction, normalizes small/fullwidth/supplemental operators, allows ~ approx non-truncation, and tightens ASN/headline rules.
      // ± / ∓ binding (Codex P2-1), ≔ / ≕ and := / =: direction (Codex P2-4),
      // small/fullwidth/supplemental operators (Claude P2-2), and ~ approx truncation (Claude P2-3).
      for (const [idx, [snippet, cited]] of (
        [
          ['Traffic change \u00b15% since noon', '5% since noon'],
          ['Traffic change \u22135% since noon', '5% since noon'],
          ['Loss \u00b15%', 'Loss'],
          ['Latency 10\u00b12 ms', 'Latency 10'],
          ['AS13335 announced \u2254 false', 'AS13335 announced \u2255 false'],
          ['AS13335 announced := false', 'AS13335 announced =: false'],
          ['AS13335 announced \u2255 false', 'AS13335 announced'],
          ['Latency \ufe64 5 ms', 'Latency \ufe65 5 ms'],
          ['announced \ufe66 false', 'announced'],
          ['Latency \u2af9 5 ms', 'Latency \u2afa 5 ms'],
          ['Latency \uff5e5 ms', 'Latency 5 ms'],
          ['Traffic fell ~80% today', 'Traffic fell 80% today'],
          ['Traffic fell ~80% today', 'Traffic fell ~'],
        ] as const
      ).entries()) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [makeSingleAdapter('Observer', snippet)],
        );
        const cap: { calls?: number } = {};
        installMockLlm(
          svc,
          {
            status: 'verified',
            confidence: 0.9,
            supporting: [{ source: 'Observer', excerpt: cited, credibility: 'high' }],
            contradicting: [],
            reasoning: `Case 50a reject #${idx}`,
            caveats: [],
          },
          cap,
        );
        expect(
          (await svc.verifySingleClaim(makeClaim({ claim: `Case 50a reject #${idx}` }))).status,
        ).toBe('unverified');
        expect(cap.calls).toBe(1);
      }

      for (const [idx, [snippet, cited]] of (
        [
          ['Traffic change \u00b15% since noon', '\u00b15% since noon'],
          ['Traffic change \u00b15% since noon', '\u00b1 5% since noon'],
          ['Traffic change \u22135% since noon', '\u22135% since noon'],
          ['Traffic change \u22135% since noon', '\u2213 5% since noon'],
          ['AS13335 announced \u2254 false', 'AS13335 announced := false'],
          ['Latency \uff5e5 ms', 'Latency ~5 ms'],
          ['Traffic fell ~80% today', 'Traffic fell'],
        ] as const
      ).entries()) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [makeSingleAdapter('Observer', snippet)],
        );
        installMockLlm(svc, {
          status: 'verified',
          confidence: 0.9,
          supporting: [{ source: 'Observer', excerpt: cited, credibility: 'high' }],
          contradicting: [],
          reasoning: `Case 50a accept #${idx}`,
          caveats: [],
        });
        expect(
          (await svc.verifySingleClaim(makeClaim({ claim: `Case 50a accept #${idx}` }))).status,
        ).toBe('verified');
      }

      // 3-word ASN holder (Codex P2-2), explicit ASN header year suppression (Codex P2-3),
      // and all-caps start-of-label / <HOLDER> AS <n> rejects (Claude P1-1 & P2-1).
      const r37AsnRejects: Array<{ source: string; url?: string }> = [
        { source: 'RIPEstat: AS13335 Cloudflare Europe Ltd, as 15169 Google' },
        { source: 'ASN: AS 2025 REPORT' },
        { source: 'ASN: AS 2025 DATA' },
      ];
      for (const label of [
        'AS 15169 PREFIXES VANISH',
        'AS 15169 ROUTES DOWN',
        'AS 15169 GOOGLE NETWORKS OFFLINE',
        'AS 15169 PREFIXES VISIBLE',
        'AS 15169 MISSING FROM BGP',
        'GOOGLE AS 15169 PREFIXES VANISH',
        'GOOGLE AS 15169 ROUTES DROPPED',
        'GOOGLE AS 15169 ROUTERS OFFLINE',
        'GOOGLE AS 15169 USERS OFFLINE',
      ]) {
        r37AsnRejects.push(
          { source: 'RIPEstat: AS13335', url: `[${label}](https://stat.ripe.net/AS13335)` },
          { source: `RIPESTAT: AS13335; ${label}` },
        );
      }
      for (const [idx, citation] of r37AsnRejects.entries()) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [
            makeSingleAdapter(
              'RIPEstat: AS13335',
              '300 visible originating prefixes in RIPE RIS',
              'https://stat.ripe.net/AS13335',
            ),
          ],
        );
        const cap: { calls?: number } = {};
        installMockLlm(
          svc,
          {
            status: 'verified',
            confidence: 0.9,
            supporting: [
              {
                source: citation.source,
                ...(citation.url ? { url: citation.url } : {}),
                excerpt: '300 visible originating prefixes in RIPE RIS',
                credibility: 'high',
              },
            ],
            contradicting: [],
            reasoning: `Case 50b reject ASN #${idx}`,
            caveats: [],
          },
          cap,
        );
        expect(
          (await svc.verifySingleClaim(makeClaim({ claim: `Case 50b reject ASN #${idx}` }))).status,
        ).toBe('unverified');
        expect(cap.calls).toBe(1);
      }

      // Count-noun headline accepts (Claude P1-2).
      for (const [idx, [adapterSource, adapterUrl, citation]] of (
        [
          [
            'RIPEstat: AS13335',
            'https://stat.ripe.net/AS13335',
            { source: 'AS13335 traffic falls, as 40 countries lose access' },
          ],
          [
            'RIPEstat: AS13335',
            'https://stat.ripe.net/AS13335',
            { source: 'AS13335 traffic declines, as 40 countries lose access' },
          ],
          [
            'RIPEstat: AS13335',
            'https://stat.ripe.net/AS13335',
            { source: 'RIPEstat: AS13335 Cloudflare, as 40 countries go dark' },
          ],
          [
            'GDELT: reuters.com',
            'https://reuters.com/a',
            {
              source: 'GDELT: reuters.com',
              url: '[GDELT: As 40 countries go dark](https://reuters.com/a)',
            },
          ],
          [
            'Wikipedia: Outage',
            'https://en.wikipedia.org/wiki/Outage',
            {
              source: 'Wikipedia: Outage',
              url: '[Wikipedia: As 40 countries go dark](https://en.wikipedia.org/wiki/Outage)',
            },
          ],
        ] as ReadonlyArray<readonly [string, string, { source: string; url?: string }]>
      ).entries()) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [makeSingleAdapter(adapterSource, 'Global outage coverage report.', adapterUrl)],
        );
        installMockLlm(svc, {
          status: 'verified',
          confidence: 0.9,
          supporting: [
            {
              source: citation.source,
              ...(citation.url ? { url: citation.url } : {}),
              excerpt: 'Global outage coverage report.',
              credibility: 'high',
            },
          ],
          contradicting: [],
          reasoning: `Case 50b accept headline #${idx}`,
          caveats: [],
        });
        expect(
          (await svc.verifySingleClaim(makeClaim({ claim: `Case 50b accept headline #${idx}` })))
            .status,
        ).toBe('verified');
      }

      // Case 51 (R38): =:(?!:) vs IPv6, soft-wrapped ±/∓ & ISO currency codes, ~ range truncation,
      // combining negation overlays, structured ASN lists / traffic nouns / multi-word holders / years,
      // and valid all-caps & mixed-case headlines.
      for (const [idx, [snippet, cited]] of (
        [
          ['Gateway=::1', 'Gateway \u2255 1'],
          ['next-hop=::5 withdrawn today', '5 withdrawn today'],
          ['peer host=::1 is up', '1 is up'],
          ['Loss \u00b1\n5% since noon', '5% since noon'],
          ['Loss \u2213\n$5 million', '$5 million'],
          ['Change \u00b1 USD 5 million', 'USD 5 million'],
          ['Cost \u00b1USD 5 today', 'USD 5 today'],
          ['Cost \u00b1EUR5', 'EUR5'],
          ['Cost \u2212USD 5 today', 'Cost USD 5 today'],
          ['Latency 10~20 ms', 'Latency 10'],
          ['Loss 5~80% of users', 'Loss 5'],
          ['Latency ~USD 5 today', 'Latency USD 5 today'],
          ['Traffic \uff5e\u0338 80%', 'Traffic ~ 80%'],
          ['Latency ~\u0338 5 ms', 'Latency ~ 5 ms'],
          ['AS13335 announced \u2254\u0338 false', 'AS13335 announced := false'],
          ['AS13335 announced \u2255\u0338 false', 'AS13335 announced =: false'],
        ] as const
      ).entries()) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [makeSingleAdapter('Observer', snippet)],
        );
        const cap: { calls?: number } = {};
        installMockLlm(
          svc,
          {
            status: 'verified',
            confidence: 0.9,
            supporting: [{ source: 'Observer', excerpt: cited, credibility: 'high' }],
            contradicting: [],
            reasoning: `Case 51a reject #${idx}`,
            caveats: [],
          },
          cap,
        );
        expect(
          (await svc.verifySingleClaim(makeClaim({ claim: `Case 51a reject #${idx}` }))).status,
        ).toBe('unverified');
        expect(cap.calls).toBe(1);
      }

      for (const [idx, [snippet, cited]] of (
        [
          ['Gateway=::1', 'Gateway = ::1'],
          ['IP=::/0', 'IP = ::/0'],
          ['peer host=::1 is up', '::1 is up'],
          ['prefix=::/0 announced by peer', '::/0 announced by peer'],
          ['next-hop=::ffff:8.8.8.8 is up', '::ffff:8.8.8.8 is up'],
          ['Loss \u00b1\n5% since noon', '\u00b15% since noon'],
          ['Loss \u2213\n$5 million', '\u2213$5 million'],
          ['Change \u00b1 USD 5 million', '\u00b1USD 5 million'],
          ['Cost \u2212USD 5 today', 'Cost -USD 5 today'],
          ['Latency ~USD 5 today', 'Latency'],
          ['Traffic \uff5e\u0338 80%', 'Traffic \u2241 80%'],
          ['Latency ~\u0338 5 ms', 'Latency \u2241 5 ms'],
        ] as const
      ).entries()) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [makeSingleAdapter('Observer', snippet)],
        );
        installMockLlm(svc, {
          status: 'verified',
          confidence: 0.9,
          supporting: [{ source: 'Observer', excerpt: cited, credibility: 'high' }],
          contradicting: [],
          reasoning: `Case 51a accept #${idx}`,
          caveats: [],
        });
        expect(
          (await svc.verifySingleClaim(makeClaim({ claim: `Case 51a accept #${idx}` }))).status,
        ).toBe('verified');
      }

      for (const [idx, source] of (
        [
          'RIPESTAT: AS13335; AS 15169 USERS BY COUNTRY',
          'RIPESTAT: AS13335; AS 15169 PORT STATUS',
          'RIPEstat: AS13335, as 15169 users by country',
          'RIPESTAT: AS13335, AS 15169 PREFIXES VANISH',
          'RIPESTAT: AS13335, AS 15169 USERS OFFLINE',
          'RIPESTAT: AS13335 AND AS 15169 PREFIXES VANISH',
          'RIPESTAT: AS13335 & AS 15169 ROUTERS OFFLINE',
          'RIPESTAT: AS13335 -> AS 15169 ROUTES DROPPED',
          'RIPESTAT: AS13335 CLOUDFLARE, AS 15169 ROUTERS OFFLINE',
          'RIPESTAT: AS13335; AS 15169 USERS OFFLINE',
          'RIPEstat: AS13335 traffic overview, as 15169 Google',
          'RIPEstat: AS13335 traffic data, as 15169 Google',
          'AS13335 traffic report, as 15169 Google',
          'RIPESTAT: AS13335; DEUTSCHE TELEKOM AS 3320 PREFIXES VANISH',
          'RIPESTAT: AS13335; HURRICANE ELECTRIC AS 6939 PREFIXES VANISH',
          'RIPESTAT: AS13335; LEVEL 3 AS 3356 USERS OFFLINE',
          'RIPESTAT: AS13335; GOOGLE: AS 15169 PREFIXES VANISH',
          'RIPESTAT: AS13335; BGP ROUTES FOR AS 2025 REPORT',
          'PREFIXES ON AS 2025 DATA',
          'RIPEstat: AS13335, AS 2025 data',
        ] as const
      ).entries()) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [
            makeSingleAdapter(
              'RIPEstat: AS13335',
              '300 visible originating prefixes in RIPE RIS',
              'https://stat.ripe.net/AS13335',
            ),
          ],
        );
        const cap: { calls?: number } = {};
        installMockLlm(
          svc,
          {
            status: 'verified',
            confidence: 0.9,
            supporting: [
              {
                source,
                excerpt: '300 visible originating prefixes in RIPE RIS',
                credibility: 'high',
              },
            ],
            contradicting: [],
            reasoning: `Case 51b reject ASN #${idx}`,
            caveats: [],
          },
          cap,
        );
        expect(
          (await svc.verifySingleClaim(makeClaim({ claim: `Case 51b reject ASN #${idx}` }))).status,
        ).toBe('unverified');
        expect(cap.calls).toBe(1);
      }

      for (const [idx, [adapterSource, adapterUrl, citation]] of (
        [
          [
            'GDELT: reuters.com',
            'https://reuters.com/a',
            {
              source: 'GDELT: reuters.com',
              url: '[ALARM AS 40 COUNTRIES GO DARK](https://reuters.com/a)',
            },
          ],
          [
            'Wikipedia: Outage',
            'https://en.wikipedia.org/wiki/Outage',
            {
              source: 'Wikipedia: Outage',
              url: '[ALARM AS 40 COUNTRIES GO DARK](https://en.wikipedia.org/wiki/Outage)',
            },
          ],
          [
            'GDELT: reuters.com',
            'https://reuters.com/a',
            {
              source: 'GDELT: reuters.com',
              url: '[FEARS GROW AS 40 INTERNET PROVIDERS GO DARK](https://reuters.com/a)',
            },
          ],
          [
            'GDELT: reuters.com',
            'https://reuters.com/a',
            {
              source: 'GDELT: reuters.com',
              url: '[AS 40 DIE, RESCUE BEGINS](https://reuters.com/a)',
            },
          ],
          [
            'GDELT: reuters.com',
            'https://reuters.com/a',
            {
              source: 'GDELT: reuters.com',
              url: '[SHUTDOWN AS 40 CITIES GO DARK](https://reuters.com/a)',
            },
          ],
          [
            'GDELT: reuters.com',
            'https://reuters.com/a',
            {
              source: 'GDELT: reuters.com',
              url: '[UNREST AS 12 PROVINCES LOSE INTERNET](https://reuters.com/a)',
            },
          ],
          [
            'GDELT: reuters.com',
            'https://reuters.com/a',
            {
              source: 'GDELT: reuters.com',
              url: '[EARTHQUAKE AS 40 CITIES LOSE POWER](https://reuters.com/a)',
            },
          ],
          [
            'GDELT: reuters.com',
            'https://reuters.com/a',
            {
              source: 'GDELT: reuters.com',
              url: '[IRAN AS 40 CITIES LOSE POWER](https://reuters.com/a)',
            },
          ],
          [
            'GDELT: reuters.com',
            'https://reuters.com/a',
            {
              source: 'GDELT: reuters.com',
              url: '[AS 12 CABLES CUT, IRAN GOES DARK](https://reuters.com/a)',
            },
          ],
          [
            'GDELT: reuters.com',
            'https://reuters.com/a',
            {
              source: 'GDELT: reuters.com',
              url: '[AS 40 KILLED, IRAN CUTS INTERNET](https://reuters.com/a)',
            },
          ],
          [
            'GDELT: reuters.com',
            'https://reuters.com/a',
            {
              source: 'GDELT: reuters.com',
              url: '[IRAN GOES DARK AS 12 INTERNET PROVIDERS FAIL](https://reuters.com/a)',
            },
          ],
          [
            'GDELT: reuters.com',
            'https://reuters.com/a',
            {
              source: 'GDELT: reuters.com',
              url: '[IRAN GOES DARK AS 12 TELECOM NETWORKS FAIL](https://reuters.com/a)',
            },
          ],
          [
            'GDELT: reuters.com',
            'https://reuters.com/a',
            {
              source: 'GDELT: reuters.com',
              url: '[IRAN GOES DARK AS 3 RED SEA CABLES CUT](https://reuters.com/a)',
            },
          ],
          [
            'RIPEstat: AS13335',
            'https://stat.ripe.net/AS13335',
            { source: 'AS13335 users report slowdowns, as 40 networks fail' },
          ],
          [
            'RIPEstat: AS13335',
            'https://stat.ripe.net/AS13335',
            { source: 'AS13335 customers report slow service, as 3 major cables cut' },
          ],
          [
            'RIPEstat: AS13335',
            'https://stat.ripe.net/AS13335',
            { source: 'AS13335 peers see packet loss, as 12 operators react' },
          ],
        ] as ReadonlyArray<readonly [string, string, { source: string; url?: string }]>
      ).entries()) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [makeSingleAdapter(adapterSource, 'Global outage coverage report.', adapterUrl)],
        );
        installMockLlm(svc, {
          status: 'verified',
          confidence: 0.9,
          supporting: [
            {
              source: citation.source,
              ...(citation.url ? { url: citation.url } : {}),
              excerpt: 'Global outage coverage report.',
              credibility: 'high',
            },
          ],
          contradicting: [],
          reasoning: `Case 51b accept headline #${idx}`,
          caveats: [],
        });
        expect(
          (await svc.verifySingleClaim(makeClaim({ claim: `Case 51b accept headline #${idx}` })))
            .status,
        ).toBe('verified');
      }

      // Case 52 (R39): compact uppercase ISO currencies & non-currency guards, ~ non-range LHS controls,
      // :=\u0338/≔\u0338 & =:\u0338/≕\u0338 NFC preservation, structured record / holder / year ASN rejects,
      // and all-caps & mixed-case headline accepts.
      for (const [idx, [snippet, cited]] of (
        [
          ['Cost \u2212 USD5 today', 'Cost USD 5 today'],
          ['Balance \u2212 EUR5 million this quarter', 'Balance EUR 5 million this quarter'],
          ['Balance \u2212 EUR5 million this quarter', 'Balance EUR5 million this quarter'],
          ['Cost \u00b1 EUR5 today', 'EUR5 today'],
          ['Cost \u2213\nEUR5 today', 'EUR5 today'],
          ['Net change \u00b1 USD5 million', 'USD5 million'],
          ['Net change - USD5 million', 'Net change USD5 million'],
          ['Net change \u2013USD5 million', 'Net change USD5 million'],
          ['Loss = - USD5', 'Loss = USD5'],
          ['Interface eth0/1 down', 'Interface eth0-1 down'],
          ['eth0/1 down', '1 down'],
          ['AS13335 announced :=\u0338 false', 'AS13335 announced != false'],
          ['In 2025~2026 outage', 'In 2025'],
        ] as const
      ).entries()) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [makeSingleAdapter('Observer', snippet)],
        );
        const cap: { calls?: number } = {};
        installMockLlm(
          svc,
          {
            status: 'verified',
            confidence: 0.9,
            supporting: [{ source: 'Observer', excerpt: cited, credibility: 'high' }],
            contradicting: [],
            reasoning: `Case 52a reject #${idx}`,
            caveats: [],
          },
          cap,
        );
        expect(
          (await svc.verifySingleClaim(makeClaim({ claim: `Case 52a reject #${idx}` }))).status,
        ).toBe('unverified');
        expect(cap.calls).toBe(1);
      }

      for (const [idx, [snippet, cited]] of (
        [
          ['Cost \u00b1 EUR5 today', 'Cost \u00b1EUR5 today'],
          ['Paid 5 USD 10 days ago', 'Paid 5 USD'],
          ['Wrote off 300 USD\n2 executives resigned', 'Wrote off 300 USD'],
          ['Stolen 100 BTC - 5 suspects held', 'Stolen 100 BTC'],
          [
            'Transfer to ETH 0xd8da6bf26964af9d7eed9e03e53415d37aa96045 confirmed',
            '0xd8da6bf26964af9d7eed9e03e53415d37aa96045 confirmed',
          ],
          ['Interface eth 10.0.0.1 is down', '10.0.0.1 is down'],
          ['Runtime - PHP 8.1 is affected', 'PHP 8.1 is affected'],
          ['Outage on 2026-01-01 ~80% of users offline', 'Outage on 2026-01-01'],
          ['1.1.1.1 ~20 ms latency', '1.1.1.1'],
          ['Interface eth0 ~80% packet loss', 'Interface eth0'],
          ['In 2025 ~80% of users offline', 'In 2025'],
          ['1.1.1.0/24 ~80% dropped', '1.1.1.0/24'],
          ['2606:4700::/32 ~80% dropped', '2606:4700::/32'],
          ['AS13335 announced :=\u0338 false', 'AS13335 announced \u2254\u0338 false'],
          ['AS13335 announced \u2255\u0338 false', 'AS13335 announced =:\u0338 false'],
        ] as const
      ).entries()) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [makeSingleAdapter('Observer', snippet)],
        );
        installMockLlm(svc, {
          status: 'verified',
          confidence: 0.9,
          supporting: [{ source: 'Observer', excerpt: cited, credibility: 'high' }],
          contradicting: [],
          reasoning: `Case 52a accept #${idx}`,
          caveats: [],
        });
        expect(
          (await svc.verifySingleClaim(makeClaim({ claim: `Case 52a accept #${idx}` }))).status,
        ).toBe('verified');
      }

      for (const [idx, [adapterSource, adapterUrl, source]] of (
        [
          [
            'RIPEstat: AS13335',
            'https://stat.ripe.net/AS13335',
            'RIPESTAT: AS13335; GOOGLE AS 15169 USERS REPORT OUTAGES',
          ],
          [
            'RIPEstat: AS13335',
            'https://stat.ripe.net/AS13335',
            'RIPESTAT: AS13335; GOOGLE AS 15169 PORTS CUT',
          ],
          [
            'RIPEstat: AS13335',
            'https://stat.ripe.net/AS13335',
            'RIPESTAT: AS13335; DEUTSCHE TELEKOM AS 3320 USERS REPORT OUTAGES',
          ],
          [
            'RIPEstat: AS13335',
            'https://stat.ripe.net/AS13335',
            'RIPESTAT: AS13335; DEUTSCHE TELEKOM AS 3320 CUSTOMERS LOST SERVICE',
          ],
          [
            'RIPEstat: AS13335',
            'https://stat.ripe.net/AS13335',
            'RIPESTAT: AS13335; COGENT AS 174 NETWORKS FAILED',
          ],
          [
            'RIPEstat: AS13335',
            'https://stat.ripe.net/AS13335',
            'RIPESTAT: AS13335; GOOGLE AS 15169 SITES ARE DOWN',
          ],
          [
            'RIPEstat: AS13335',
            'https://stat.ripe.net/AS13335',
            'RIPESTAT: AS13335; GOOGLE AS 15169 REGIONS',
          ],
          ['RIPEstat: AS13335', 'https://stat.ripe.net/AS13335', 'GOOGLE LLC AS 15169 REGIONS'],
          [
            'RIPEstat: AS13335',
            'https://stat.ripe.net/AS13335',
            'RIPESTAT: AS13335 OFFLINE; AS 174 PROVIDERS FAIL',
          ],
          [
            'RIPEstat: AS41164',
            'https://stat.ripe.net/AS41164',
            'RIPEstat: AS41164 Get, as 15169 Google',
          ],
          [
            'RIPEstat: AS13335',
            'https://stat.ripe.net/AS13335',
            'RIPEstat: AS13335 Has Networks and as 15169 Google',
          ],
          ['RIPEstat: AS13335', 'https://stat.ripe.net/AS13335', 'AS13335 outage, as 15169 Google'],
          [
            'RIPEstat: AS13335',
            'https://stat.ripe.net/AS13335',
            'AS13335 Cut Networks, as 15169 Google',
          ],
          [
            'RIPEstat: AS13335',
            'https://stat.ripe.net/AS13335',
            'RIPESTAT: AS13335; ROUTES FOR AS 2025 REPORT',
          ],
          [
            'RIPEstat: AS13335',
            'https://stat.ripe.net/AS13335',
            'RIPEstat: AS13335, as 2025 starts announcing prefixes',
          ],
        ] as const
      ).entries()) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [
            makeSingleAdapter(
              adapterSource,
              '300 visible originating prefixes in RIPE RIS',
              adapterUrl,
            ),
          ],
        );
        const cap: { calls?: number } = {};
        installMockLlm(
          svc,
          {
            status: 'verified',
            confidence: 0.9,
            supporting: [
              {
                source,
                excerpt: '300 visible originating prefixes in RIPE RIS',
                credibility: 'high',
              },
            ],
            contradicting: [],
            reasoning: `Case 52b reject ASN #${idx}`,
            caveats: [],
          },
          cap,
        );
        expect(
          (await svc.verifySingleClaim(makeClaim({ claim: `Case 52b reject ASN #${idx}` }))).status,
        ).toBe('unverified');
        expect(cap.calls).toBe(1);
      }

      for (const [idx, [adapterSource, adapterUrl, citation]] of (
        [
          [
            'GDELT: reuters.com',
            'https://reuters.com/a',
            {
              source: 'GDELT: reuters.com',
              url: '[OUTAGE WIDENS AS 40 USERS DISCONNECT](https://reuters.com/a)',
            },
          ],
          [
            'Wikipedia: Outage',
            'https://en.wikipedia.org/wiki/Outage',
            {
              source: 'Wikipedia: Outage',
              url: '[OUTAGE WIDENS AS 40 USERS DISCONNECT](https://en.wikipedia.org/wiki/Outage)',
            },
          ],
          [
            'GDELT: reuters.com',
            'https://reuters.com/a',
            {
              source: 'GDELT: reuters.com',
              url: '[OUTAGE WIDENS AS 40 CABLES ARE CUT](https://reuters.com/a)',
            },
          ],
          [
            'GDELT: reuters.com',
            'https://reuters.com/a',
            {
              source: 'GDELT: reuters.com',
              url: '[FEARS GROW AS 1200 SERVERS FAIL](https://reuters.com/a)',
            },
          ],
          [
            'GDELT: reuters.com',
            'https://reuters.com/a',
            {
              source: 'GDELT: reuters.com',
              url: '[IRAN DARK AS 12 NETWORKS DISRUPTED](https://reuters.com/a)',
            },
          ],
          [
            'GDELT: reuters.com',
            'https://reuters.com/a',
            {
              source: 'GDELT: reuters.com',
              url: '[IRAN DARK AS 12 ISPS OFFLINE](https://reuters.com/a)',
            },
          ],
          [
            'GDELT: reuters.com',
            'https://reuters.com/a',
            {
              source: 'GDELT: reuters.com',
              url: '[IRAN DARK AS 500 USERS OFFLINE](https://reuters.com/a)',
            },
          ],
          [
            'GDELT: reuters.com',
            'https://reuters.com/a',
            {
              source: 'GDELT: reuters.com',
              url: '[IRAN DARK AS 5 CABLES SNAP](https://reuters.com/a)',
            },
          ],
          [
            'GDELT: reuters.com',
            'https://reuters.com/a',
            {
              source: 'GDELT: reuters.com',
              url: '[IRAN DARK AS 1200 NETWORKS FAIL](https://reuters.com/a)',
            },
          ],
          [
            'GDELT: reuters.com',
            'https://reuters.com/a',
            {
              source: 'GDELT: reuters.com',
              url: '[PANIC AS 300 MISSING IN IRAN](https://reuters.com/a)',
            },
          ],
          [
            'RIPEstat: AS13335',
            'https://stat.ripe.net/AS13335',
            { source: 'AS13335 traffic plummets, as 12 operators react' },
          ],
          [
            'RIPEstat: AS13335',
            'https://stat.ripe.net/AS13335',
            { source: 'AS13335 traffic halved, as 12 operators react' },
          ],
          [
            'RIPEstat: AS13335',
            'https://stat.ripe.net/AS13335',
            { source: 'AS13335 traffic returns, as 12 operators react' },
          ],
        ] as ReadonlyArray<readonly [string, string, { source: string; url?: string }]>
      ).entries()) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [makeSingleAdapter(adapterSource, 'Global outage coverage report.', adapterUrl)],
        );
        installMockLlm(svc, {
          status: 'verified',
          confidence: 0.9,
          supporting: [
            {
              source: citation.source,
              ...(citation.url ? { url: citation.url } : {}),
              excerpt: 'Global outage coverage report.',
              credibility: 'high',
            },
          ],
          contradicting: [],
          reasoning: `Case 52b accept headline #${idx}`,
          caveats: [],
        });
        expect(
          (await svc.verifySingleClaim(makeClaim({ claim: `Case 52b accept headline #${idx}` })))
            .status,
        ).toBe('verified');
      }

      // Case 53 (R40): lowercase/PHP/soft-wrap/slash ISO currency signs, currency & unit ~ ranges,
      // linear-time ASN extraction, structured record/holder/year ASN rejects, and headline accepts.
      for (const [idx, [snippet, cited]] of (
        [
          ['Cost \u2212 usd 5', 'Cost usd 5'],
          ['Cost \u2212 PHP 5', 'Cost PHP 5'],
          ['Cost \u2212 USD\n5', 'Cost USD\n5'],
          ['Cost \u2212 USD 5/day', 'Cost USD 5/day'],
          ['Net change -usd 5 million', 'usd 5 million'],
          ['Net change: -PHP500', 'Net change: PHP500'],
          ['Net change: -PHP 500 million', 'Net change: PHP 500 million'],
          ['Cost: -USD5/day', 'Cost: USD5/day'],
          ['Net change \u2212USD 5/day', 'USD 5/day'],
          ['Loss = -USD 5-10', 'Loss = USD 5-10'],
          ['Net \u00b1usd 5 today', 'usd 5 today'],
          ['Cost USD 5~10 today', 'Cost USD 5'],
          ['Cost USD5~USD10 today', 'Cost USD5'],
          ['Paid USD 5 ~ 10 million', 'Paid USD 5'],
          ['Latency 10ms~20ms', 'Latency 10ms'],
          ['Latency was 5ms~10ms', 'Latency was 5ms'],
          ['Paid $5M~$10M', 'Paid $5M'],
          ['Outages rose by 2000~3000 users', 'Outages rose by 2000'],
          ['Down for 1900~5000 users', 'Down for 1900'],
          ['Outage in 2025~26', 'Outage in 2025'],
          ['Latency 5 ms ~ 10 ms', 'Latency 5 ms'],
          ['Paid 5 USD ~ 10 USD', 'Paid 5 USD'],
        ] as const
      ).entries()) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [makeSingleAdapter('Observer', snippet)],
        );
        const cap: { calls?: number } = {};
        installMockLlm(
          svc,
          {
            status: 'verified',
            confidence: 0.9,
            supporting: [{ source: 'Observer', excerpt: cited, credibility: 'high' }],
            contradicting: [],
            reasoning: `Case 53a reject #${idx}`,
            caveats: [],
          },
          cap,
        );
        expect(
          (await svc.verifySingleClaim(makeClaim({ claim: `Case 53a reject #${idx}` }))).status,
        ).toBe('unverified');
        expect(cap.calls).toBe(1);
      }

      for (const [idx, [snippet, cited]] of (
        [
          ['Cost was usd 5 today', 'Cost was USD 5 today'],
          ['Paid USD\n5 million', 'Paid USD 5 million'],
          ['Paid PHP500 today', 'Paid PHP 500 today'],
          ['Cost USD 5/day now', 'Cost USD5/day now'],
          ['Paid 5 USD ~10 days ago', 'Paid 5 USD'],
        ] as const
      ).entries()) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [makeSingleAdapter('Observer', snippet)],
        );
        installMockLlm(svc, {
          status: 'verified',
          confidence: 0.9,
          supporting: [{ source: 'Observer', excerpt: cited, credibility: 'high' }],
          contradicting: [],
          reasoning: `Case 53a accept #${idx}`,
          caveats: [],
        });
        expect(
          (await svc.verifySingleClaim(makeClaim({ claim: `Case 53a accept #${idx}` }))).status,
        ).toBe('verified');
      }

      for (const [idx, source] of (
        [
          'RIPEstat: AS13335; Google as 15169 users report outages',
          'RIPEstat: AS13335 | Google as 15169 networks failed',
          'RIPEstat: AS13335; Google LLC as 15169 regions',
          'RIPEstat: AS13335 outage, as 15169 Google LLC',
          'RIPEstat: AS13335 outage, as 15169 Google (US)',
          'RIPEstat: AS13335 outage, as 15169 google',
          'RIPEstat: AS13335 outage, as 3320 Deutsche Telekom AG',
          'RIPEstat: AS13335 Cloudflare, Inc. (US), as 15169 google',
          'RIPEstat: AS13335; google as 15169 networks',
          'GOOGLE LLC (US) AS 15169 REGIONS DOWN',
          'LUMEN AS 2025 REPORT',
          'GOOGLE LLC AS 2025 REPORT',
          'GOOGLE LLC AS 2025 DATA',
          'GOOGLE LLC AS 2025 STARTS ANNOUNCING PREFIXES',
          'AS 15169 MISSING FROM RIPESTAT',
          'ORACLE AS 31898 NETWORKS FAIL',
          'ORACLE AS 31898 USERS OFFLINE',
          'TATA AS 6453 LINKS CUT',
          'RIPESTAT: AS13335, ORACLE AS 31898 NETWORKS FAIL',
          'RIPESTAT: AS13335 - TATA AS 6453 LINKS CUT',
          'ORACLE AS 31898 MISSING ROUTES',
          'RIPEstat: AS13335 traffic engineering, as 15169 google',
          'RIPEstat: AS13335 traffic manager, as 8075 microsoft',
        ] as const
      ).entries()) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [
            makeSingleAdapter(
              'RIPEstat: AS13335',
              '300 visible originating prefixes in RIPE RIS',
              'https://stat.ripe.net/AS13335',
            ),
          ],
        );
        const cap: { calls?: number } = {};
        installMockLlm(
          svc,
          {
            status: 'verified',
            confidence: 0.9,
            supporting: [
              {
                source,
                excerpt: '300 visible originating prefixes in RIPE RIS',
                credibility: 'high',
              },
            ],
            contradicting: [],
            reasoning: `Case 53b reject ASN #${idx}`,
            caveats: [],
          },
          cap,
        );
        expect(
          (await svc.verifySingleClaim(makeClaim({ claim: `Case 53b reject ASN #${idx}` }))).status,
        ).toBe('unverified');
        expect(cap.calls).toBe(1);
      }

      for (const [idx, [adapterSource, adapterUrl, citation]] of (
        [
          [
            'GDELT: reuters.com',
            'https://reuters.com/a',
            {
              source: 'GDELT: reuters.com',
              url: '[OUTAGE WIDENS AS 40 USERS REPORT OUTAGES](https://reuters.com/a)',
            },
          ],
          [
            'Wikipedia: Outage',
            'https://en.wikipedia.org/wiki/Outage',
            {
              source: 'Wikipedia: Outage',
              url: '[OUTAGE WIDENS AS 40 USERS REPORT PROBLEMS](https://en.wikipedia.org/wiki/Outage)',
            },
          ],
          [
            'GDELT: reuters.com',
            'https://reuters.com/a',
            {
              source: 'GDELT: reuters.com',
              url: '[OUTAGE WIDENS AS 40 CUSTOMERS REPORT LOSSES](https://reuters.com/a)',
            },
          ],
          [
            'GDELT: reuters.com',
            'https://reuters.com/a',
            {
              source: 'GDELT: reuters.com',
              url: '[OUTAGE AT GOOGLE AS 12 REGIONS FAIL](https://reuters.com/a)',
            },
          ],
          [
            'GDELT: reuters.com',
            'https://reuters.com/a',
            {
              source: 'GDELT: reuters.com',
              url: '[STRIKE AT AMAZON AS 500 WORKERS PROTEST](https://reuters.com/a)',
            },
          ],
          [
            'GDELT: reuters.com',
            'https://reuters.com/a',
            {
              source: 'GDELT: reuters.com',
              url: '[PANIC AS 40 HOSPITALS REPORT OUTAGES](https://reuters.com/a)',
            },
          ],
          [
            'GDELT: reuters.com',
            'https://reuters.com/a',
            {
              source: 'GDELT: reuters.com',
              url: '[IRAN DARK AS 12 IRANIAN NETWORKS FAIL](https://reuters.com/a)',
            },
          ],
          [
            'GDELT: reuters.com',
            'https://reuters.com/a',
            {
              source: 'GDELT: reuters.com',
              url: '[PANIC AS 12 PLANES HIJACKED](https://reuters.com/a)',
            },
          ],
          [
            'GDELT: reuters.com',
            'https://reuters.com/a',
            {
              source: 'GDELT: reuters.com',
              url: '[RUSSIA LEAKS BGP; PANIC AS 300 USERS FLEE](https://reuters.com/a)',
            },
          ],
          [
            'GDELT: reuters.com',
            'https://reuters.com/a',
            {
              source: 'GDELT: reuters.com',
              url: '[BGP LEAK; IRAN DARK AS 2025 ENDS](https://reuters.com/a)',
            },
          ],
          [
            'RIPEstat: AS13335',
            'https://stat.ripe.net/AS13335',
            { source: 'AS13335 Traffic Drops, as 12 operators react' },
          ],
          [
            'RIPEstat: AS13335',
            'https://stat.ripe.net/AS13335',
            { source: 'AS13335 Outage, as 12 operators react' },
          ],
          [
            'RIPEstat: AS13335',
            'https://stat.ripe.net/AS13335',
            { source: 'AS13335 OUTAGE; AS 12 OPERATORS REACT' },
          ],
          [
            'RIPEstat: AS13335',
            'https://stat.ripe.net/AS13335',
            { source: 'AS13335 outage, as 12 Iranian Operators' },
          ],
        ] as ReadonlyArray<readonly [string, string, { source: string; url?: string }]>
      ).entries()) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [makeSingleAdapter(adapterSource, 'Global outage coverage report.', adapterUrl)],
        );
        installMockLlm(svc, {
          status: 'verified',
          confidence: 0.9,
          supporting: [
            {
              source: citation.source,
              ...(citation.url ? { url: citation.url } : {}),
              excerpt: 'Global outage coverage report.',
              credibility: 'high',
            },
          ],
          contradicting: [],
          reasoning: `Case 53b accept headline #${idx}`,
          caveats: [],
        });
        expect(
          (await svc.verifySingleClaim(makeClaim({ claim: `Case 53b accept headline #${idx}` })))
            .status,
        ).toBe('verified');
      }

      // Case 54 (R41): signed ISO currency ranges & slash units, tightened PHP version/bullet guards,
      // dimension-aware ~ ranges vs approximations, whole-segment/immediate-delim ASN rules, and O(N) scan.
      for (const [idx, [snippet, cited]] of (
        [
          ['Net change \u2212 USD 5-10', 'Net change \u2212 USD 5'],
          ['Net change \u2212 USD 5/day', 'Net change \u2212 USD 5'],
          ['Net change - PHP 500.00/day', 'Net change PHP 500.00/day'],
          ['Net change - PHP 5.00/day', 'Net change PHP 5.00/day'],
          ['Paid ETH 5~ETH 10', 'Paid ETH 5'],
          ['Paid 5USD~10USD', 'Paid 5USD'],
          ['Paid 5 USD ~ USD 10', 'Paid 5 USD'],
          ['Latency 1 s ~ 5000 ms', 'Latency 1 s'],
          ['Latency 5 ms ~ 10 s', 'Latency 5 ms'],
          ['Losses 5 million ~ 10 million', 'Losses 5 million'],
          ['Down 5 hours ~ 10 hours', 'Down 5 hours'],
          ['Down 5hours~10hours', 'Down 5hours'],
          ['Paid $5 million ~ $10 million', 'Paid $5 million'],
        ] as const
      ).entries()) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [makeSingleAdapter('Observer', snippet)],
        );
        const cap: { calls?: number } = {};
        installMockLlm(
          svc,
          {
            status: 'verified',
            confidence: 0.9,
            supporting: [{ source: 'Observer', excerpt: cited, credibility: 'high' }],
            contradicting: [],
            reasoning: `Case 54a reject #${idx}`,
            caveats: [],
          },
          cap,
        );
        expect(
          (await svc.verifySingleClaim(makeClaim({ claim: `Case 54a reject #${idx}` }))).status,
        ).toBe('unverified');
        expect(cap.calls).toBe(1);
      }

      for (const [idx, [snippet, cited]] of (
        [
          ['Raised $5M ~2 years ago', 'Raised $5M'],
          ['Vendor deployed 5G ~10 days ago', 'Vendor deployed 5G'],
          ['Latency hit 20ms ~3 hours later', 'Latency hit 20ms'],
          ['Outage in 2025 ~40 users affected', 'Outage in 2025'],
          ['Paid USD 5 ~10 days ago', 'Paid USD 5'],
          ['Requirements:\n- PHP 8 or newer', 'PHP 8 or newer'],
          ['Stack: - PHP 8.1', 'PHP 8.1'],
          ['- usd 5 million raised', 'usd 5 million raised'],
          ['Net change \u2212 USD 5-10', 'Net change \u2212 USD 5-10'],
          ['Net change \u2212 USD 5/day', 'Net change \u2212 USD 5/day'],
        ] as const
      ).entries()) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [makeSingleAdapter('Observer', snippet)],
        );
        installMockLlm(svc, {
          status: 'verified',
          confidence: 0.9,
          supporting: [{ source: 'Observer', excerpt: cited, credibility: 'high' }],
          contradicting: [],
          reasoning: `Case 54a accept #${idx}`,
          caveats: [],
        });
        expect(
          (await svc.verifySingleClaim(makeClaim({ claim: `Case 54a accept #${idx}` }))).status,
        ).toBe('verified');
      }

      for (const [idx, source] of (
        [
          'RIPEstat: AS13335 outage, as 15169 Google Networks (US)',
          'RIPEstat: AS13335 outage, as 15169 Google LLC \u2014 BGP',
          'GOOGLE CLOUD AS 15169 NETWORKS FAIL',
          'ORACLE CLOUD AS 31898 USERS OFFLINE',
          'AS 2025 STARTS ANNOUNCING BGP PREFIXES',
        ] as const
      ).entries()) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [
            makeSingleAdapter(
              'RIPEstat: AS13335',
              '300 visible originating prefixes in RIPE RIS',
              'https://stat.ripe.net/AS13335',
            ),
          ],
        );
        const cap: { calls?: number } = {};
        installMockLlm(
          svc,
          {
            status: 'verified',
            confidence: 0.9,
            supporting: [
              {
                source,
                excerpt: '300 visible originating prefixes in RIPE RIS',
                credibility: 'high',
              },
            ],
            contradicting: [],
            reasoning: `Case 54b reject ASN #${idx}`,
            caveats: [],
          },
          cap,
        );
        expect(
          (await svc.verifySingleClaim(makeClaim({ claim: `Case 54b reject ASN #${idx}` }))).status,
        ).toBe('unverified');
        expect(cap.calls).toBe(1);
      }

      for (const [idx, [adapterSource, adapterUrl, citation]] of (
        [
          [
            'GDELT: reuters.com',
            'https://reuters.com/a',
            {
              source: 'GDELT: reuters.com',
              url: '[Storm disrupts Verizon as 40 cities lose service](https://reuters.com/a)',
            },
          ],
          [
            'GDELT: reuters.com',
            'https://reuters.com/a',
            {
              source: 'GDELT: reuters.com',
              url: '[EU fines Google as 27 countries agree](https://reuters.com/a)',
            },
          ],
          [
            'GDELT: reuters.com',
            'https://reuters.com/a',
            {
              source: 'GDELT: reuters.com',
              url: '[Users abandon Amazon as 500 workers strike](https://reuters.com/a)',
            },
          ],
          [
            'GDELT: reuters.com',
            'https://reuters.com/a',
            {
              source: 'GDELT: reuters.com',
              url: '[Layoffs roil Microsoft as 2025 ends](https://reuters.com/a)',
            },
          ],
          [
            'GDELT: reuters.com',
            'https://reuters.com/a',
            {
              source: 'GDELT: reuters.com',
              url: '[Customers of Orange as 40 cities go dark](https://reuters.com/a)',
            },
          ],
          [
            'GDELT: reuters.com',
            'https://reuters.com/a',
            {
              source: 'GDELT: reuters.com',
              url: '[TRAGEDY AS 12 MISSING IN FLOODS](https://reuters.com/a)',
            },
          ],
          [
            'GDELT: reuters.com',
            'https://reuters.com/a',
            { source: 'GDELT: reuters.com', url: '[TRAGEDY AS 12 DIE](https://reuters.com/a)' },
          ],
          [
            'Wikipedia: Floods',
            'https://en.wikipedia.org/wiki/Floods',
            {
              source: 'Wikipedia: Floods',
              url: '[TRAGEDY AS 12 DIE](https://en.wikipedia.org/wiki/Floods)',
            },
          ],
          [
            'GDELT: reuters.com',
            'https://reuters.com/a',
            {
              source: 'GDELT: reuters.com',
              url: '[FLOODING AS 12 USERS FLEE](https://reuters.com/a)',
            },
          ],
          [
            'RIPEstat: AS13335',
            'https://stat.ripe.net/AS13335',
            { source: 'RIPEstat: AS13335; outage widens as 40 users flee' },
          ],
          [
            'RIPEstat: AS13335',
            'https://stat.ripe.net/AS13335',
            { source: 'RIPEstat: AS13335 | outage widens as 12 cities go dark' },
          ],
          [
            'RIPEstat: AS13335',
            'https://stat.ripe.net/AS13335',
            { source: 'RIPEstat: AS13335; traffic falls as 2025 ends' },
          ],
          [
            'RIPEstat: AS13335',
            'https://stat.ripe.net/AS13335',
            { source: 'RIPEstat: AS13335 outage, as 12 go dark' },
          ],
          [
            'RIPEstat: AS13335',
            'https://stat.ripe.net/AS13335',
            { source: 'RIPESTAT: AS13335 OUTAGE AS 40 USERS FLEE' },
          ],
          [
            'RIPEstat: AS13335',
            'https://stat.ripe.net/AS13335',
            { source: 'RIPESTAT: AS13335 DOWN AS 12 PROVINCES LOSE POWER' },
          ],
          [
            'RIPEstat: AS13335',
            'https://stat.ripe.net/AS13335',
            { source: 'RIPEstat: AS13335 outage, as 12 operators react' },
          ],
          [
            'RIPEstat: AS13335',
            'https://stat.ripe.net/AS13335',
            { source: 'RIPEstat: AS13335 outage, as 12 networks fail' },
          ],
        ] as ReadonlyArray<readonly [string, string, { source: string; url?: string }]>
      ).entries()) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [makeSingleAdapter(adapterSource, 'Global outage coverage report.', adapterUrl)],
        );
        installMockLlm(svc, {
          status: 'verified',
          confidence: 0.9,
          supporting: [
            {
              source: citation.source,
              ...(citation.url ? { url: citation.url } : {}),
              excerpt: 'Global outage coverage report.',
              credibility: 'high',
            },
          ],
          contradicting: [],
          reasoning: `Case 54b accept headline #${idx}`,
          caveats: [],
        });
        expect(
          (await svc.verifySingleClaim(makeClaim({ claim: `Case 54b accept headline #${idx}` })))
            .status,
        ).toBe('verified');
      }

      // Case 55 (R42): snippet-only bullet guard, tightened PHP version suffixes, unified time/scale/currency ~ ranges,
      // peer/origin/corp ASN attribution, and headline/prose accepts.
      for (const [idx, [snippet, cited]] of (
        [
          ['Net income was $5 million in Q3', '- $5 million in Q3'],
          ['Net change USD 5 million in Q3', '- USD 5 million in Q3'],
          ['Net change ETH 5 in Q3', '- ETH 5 in Q3'],
          ['Net change - PHP 5.5M', 'Net change PHP 5.5M'],
          ['Net change - PHP 5.5K/day', 'Net change PHP 5.5K/day'],
          ['Net change - PHP 5.5 trillion', 'Net change PHP 5.5 trillion'],
          ['Latency 100ms~1min', 'Latency 100ms'],
          ['Outage 1s~1day', 'Outage 1s'],
          ['Down 1~2 days ago', 'Down 1'],
          ['Outage began 5~10 minutes ago', 'Outage began 5'],
          ['Paid 5M USD ~ 10M USD', 'Paid 5M USD'],
          ['Raised 5M ~ 10M USD', 'Raised 5M'],
          ['Length 1 m ~ 2 m', 'Length 1 m'],
          ['Losses 5 M ~ 10 M', 'Losses 5 M'],
          ['Paid $5 M ~ $10 M', 'Paid $5 M'],
          ['Depth 5 m ~ 10 m', 'Depth 5 m'],
          ['Paid $5 ~ 10 USD', 'Paid $5'],
          ['Paid US$5 ~ $10', 'Paid US$5'],
        ] as const
      ).entries()) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [makeSingleAdapter('Observer', snippet)],
        );
        const cap: { calls?: number } = {};
        installMockLlm(
          svc,
          {
            status: 'verified',
            confidence: 0.9,
            supporting: [{ source: 'Observer', excerpt: cited, credibility: 'high' }],
            contradicting: [],
            reasoning: `Case 55a reject #${idx}`,
            caveats: [],
          },
          cap,
        );
        expect(
          (await svc.verifySingleClaim(makeClaim({ claim: `Case 55a reject #${idx}` }))).status,
        ).toBe('unverified');
        expect(cap.calls).toBe(1);
      }

      for (const [idx, [snippet, cited]] of (
        [
          ['Net income was - $5 million in Q3', '- $5 million in Q3'],
          ['Net change - USD 5 million in Q3', '- USD 5 million in Q3'],
          ['Lasted 3 hours ~2 minutes per failover', 'Lasted 3 hours'],
        ] as const
      ).entries()) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [makeSingleAdapter('Observer', snippet)],
        );
        installMockLlm(svc, {
          status: 'verified',
          confidence: 0.9,
          supporting: [{ source: 'Observer', excerpt: cited, credibility: 'high' }],
          contradicting: [],
          reasoning: `Case 55a accept #${idx}`,
          caveats: [],
        });
        expect(
          (await svc.verifySingleClaim(makeClaim({ claim: `Case 55a accept #${idx}` }))).status,
        ).toBe('verified');
      }

      for (const [idx, source] of (
        [
          'RIPEstat: AS13335; peer as 15169 ExampleNet (US)',
          'RIPEstat: AS13335; peer as 15169 Google (US) BGP',
          'RIPEstat: AS13335; peer as 15169 Google LLC (US) | BGP',
          'RIPEstat: AS13335; Google Cloud Platform LLC as 15169 users',
          'RIPEstat: AS13335; origin as 2025 report',
        ] as const
      ).entries()) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [
            makeSingleAdapter(
              'RIPEstat: AS13335',
              '300 visible originating prefixes in RIPE RIS',
              'https://stat.ripe.net/AS13335',
            ),
          ],
        );
        const cap: { calls?: number } = {};
        installMockLlm(
          svc,
          {
            status: 'verified',
            confidence: 0.9,
            supporting: [
              {
                source,
                excerpt: '300 visible originating prefixes in RIPE RIS',
                credibility: 'high',
              },
            ],
            contradicting: [],
            reasoning: `Case 55b reject ASN #${idx}`,
            caveats: [],
          },
          cap,
        );
        expect(
          (await svc.verifySingleClaim(makeClaim({ claim: `Case 55b reject ASN #${idx}` }))).status,
        ).toBe('unverified');
        expect(cap.calls).toBe(1);
      }

      for (const [idx, title] of (
        [
          'Traffic halts as 40 block highway',
          'Strike looms as 500 stop routing',
          'Rebels flee as 300 routed',
          'Google as 40 users flee',
          'Students peer as 40 protesters march',
        ] as const
      ).entries()) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [
            makeSingleAdapter(
              'GDELT: reuters.com',
              'Global outage coverage report.',
              'https://reuters.com/a',
            ),
          ],
        );
        installMockLlm(svc, {
          status: 'verified',
          confidence: 0.9,
          supporting: [
            {
              source: 'GDELT: reuters.com',
              url: `[${title}](https://reuters.com/a)`,
              excerpt: 'Global outage coverage report.',
              credibility: 'high',
            },
          ],
          contradicting: [],
          reasoning: `Case 55b accept headline #${idx}`,
          caveats: [],
        });
        expect(
          (await svc.verifySingleClaim(makeClaim({ claim: `Case 55b accept headline #${idx}` })))
            .status,
        ).toBe('verified');
      }

      // Case 56 (R43): literal bullet quotes, PHP pre-release versions, duration/relative/scaled ~ ranges,
      // routing-action qualifiers, abbreviation periods, explicit NetOps roles, and headline accepts.
      for (const [idx, [snippet, cited]] of (
        [
          ['Latency 1s ~2000ms', 'Latency 1s'],
          ['Down 1 hour~2 hours ago', 'Down 1 hour'],
          ['Latency 5ms~10ms after reboot', 'Latency 5ms'],
          ['Outage began 5 min ~ 10 min ago', 'Outage began 5 min'],
          ['Stolen 10K ~ 20K ETH', 'Stolen 10K'],
          ['Losses 5M ~ 10M tons', 'Losses 5M'],
          ['Transferred 5M ~ 10M bytes', 'Transferred 5M'],
          ['Downtime 1K ~ 2K hours', 'Downtime 1K'],
        ] as const
      ).entries()) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [makeSingleAdapter('Observer', snippet)],
        );
        const cap: { calls?: number } = {};
        installMockLlm(
          svc,
          {
            status: 'verified',
            confidence: 0.9,
            supporting: [{ source: 'Observer', excerpt: cited, credibility: 'high' }],
            contradicting: [],
            reasoning: `Case 56a reject #${idx}`,
            caveats: [],
          },
          cap,
        );
        expect(
          (await svc.verifySingleClaim(makeClaim({ claim: `Case 56a reject #${idx}` }))).status,
        ).toBe('unverified');
        expect(cap.calls).toBe(1);
      }

      for (const [idx, [snippet, cited]] of (
        [
          ['- $5 million in Q3', '- $5 million in Q3'],
          ['- USD 5 million in Q3', '- USD 5 million in Q3'],
          ['- ETH 5 staked in Q3', '- ETH 5 staked in Q3'],
          ['Highlights:\n- $5 million raised in Q3', '- $5 million raised in Q3'],
          ['Released - PHP 8.2RC1 for testing', 'PHP 8.2RC1 for testing'],
          ['Users hit 5M ~$10 each', 'Users hit 5M'],
        ] as const
      ).entries()) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [makeSingleAdapter('Observer', snippet)],
        );
        installMockLlm(svc, {
          status: 'verified',
          confidence: 0.9,
          supporting: [{ source: 'Observer', excerpt: cited, credibility: 'high' }],
          contradicting: [],
          reasoning: `Case 56a accept #${idx}`,
          caveats: [],
        });
        expect(
          (await svc.verifySingleClaim(makeClaim({ claim: `Case 56a accept #${idx}` }))).status,
        ).toBe('verified');
      }

      for (const [idx, source] of (
        [
          'RIPEstat: AS13335; BGP update as 15169 blocks 200 prefixes',
          'RIPEstat: AS13335 while as 15169 filters inbound prefixes',
          'RIPEstat: AS13335 while as 15169 blocks malicious prefixes',
          'RIPEstat: AS13335 while as 15169 filtering invalid routes',
          'RIPEstat: AS13335; peer as 15169 users by country',
          'RIPEstat: AS13335; peer as 15169 ports down',
          'RIPEstat: AS13335; origin as 15169 regions',
          'RIPEstat: AS13335; Google Inc. as 15169 users',
        ] as const
      ).entries()) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [
            makeSingleAdapter(
              'RIPEstat: AS13335',
              '300 visible originating prefixes in RIPE RIS',
              'https://stat.ripe.net/AS13335',
            ),
          ],
        );
        const cap: { calls?: number } = {};
        installMockLlm(
          svc,
          {
            status: 'verified',
            confidence: 0.9,
            supporting: [
              {
                source,
                excerpt: '300 visible originating prefixes in RIPE RIS',
                credibility: 'high',
              },
            ],
            contradicting: [],
            reasoning: `Case 56b reject ASN #${idx}`,
            caveats: [],
          },
          cap,
        );
        expect(
          (await svc.verifySingleClaim(makeClaim({ claim: `Case 56b reject ASN #${idx}` }))).status,
        ).toBe('unverified');
        expect(cap.calls).toBe(1);
      }

      for (const [idx, title] of (
        [
          'Ceasefire announced as 2025 ends',
          'Layoffs announced as 2025 begins',
          'Tycoon named new owner as 2025 begins',
        ] as const
      ).entries()) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [
            makeSingleAdapter(
              'GDELT: reuters.com',
              'Global outage coverage report.',
              'https://reuters.com/a',
            ),
          ],
        );
        installMockLlm(svc, {
          status: 'verified',
          confidence: 0.9,
          supporting: [
            {
              source: 'GDELT: reuters.com',
              url: `[${title}](https://reuters.com/a)`,
              excerpt: 'Global outage coverage report.',
              credibility: 'high',
            },
          ],
          contradicting: [],
          reasoning: `Case 56b accept headline #${idx}`,
          caveats: [],
        });
        expect(
          (await svc.verifySingleClaim(makeClaim({ claim: `Case 56b accept headline #${idx}` })))
            .status,
        ).toBe('verified');
      }

      // Linear-time guard against quadratic prefix rescanning (Codex P2-10, Claude P2-3).
      {
        const perfSvc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [],
        );
        const start = Date.now();
        (
          perfSvc as unknown as {
            extractTechnicalIdentifiers: (s: string, p: string[]) => Set<string>;
          }
        ).extractTechnicalIdentifiers(' as 12 bgp'.repeat(4000), []);
        expect(Date.now() - start).toBeLessThan(1500);
      }
    });

    it('Case 57 (R44): PHP scale suffixes, signed/scaled ~ durations, per-bullet validation, GDELT routing verbs, and LLC.', async () => {
      mockEvidenceFetch(fetchSpy, [], []);
      const makeSingleAdapter = (source: string, excerpt: string, url?: string) => ({
        name: `R44 ${source}`,
        sourceType: 'network' as const,
        claimDomains: ['r44'],
        canVerify: () => true,
        fetchEvidence: async () => [
          {
            source,
            sourceType: 'network' as const,
            credibilityScore: 0.9,
            url,
            data: {},
            excerpt,
            relevance: 0.9,
            freshness: 0.95,
            stance: 'neutral' as const,
            retrievedAt: '2026-12-28T05:00:00.000Z',
          },
        ],
      });
      // PHP monetary scale suffixes must not be exempt as software versions (Codex P1-1, Claude P1-1).
      for (const [idx, [snippet, cited]] of (
        [
          ['Net change: - PHP 5.5bn', 'Net change: + PHP 5.5bn'],
          ['Net change - PHP 5.5bn in Q3', 'Net change PHP 5.5bn in Q3'],
          ['Net income was - PHP 5.5bn in Q3', 'Net income was PHP 5.5bn in Q3'],
          ['Net change - PHP 5.5mn in Q3', 'PHP 5.5mn in Q3'],
          ['Net change - PHP 5.5mln in Q3', 'PHP 5.5mln in Q3'],
          ['Net change - PHP 5.5tn in Q3', 'PHP 5.5tn in Q3'],
          ['Net change - PHP 5.5million in Q3', 'PHP 5.5million in Q3'],
          ['Net change - PHP 5.5 bn in Q3', 'PHP 5.5 bn in Q3'],
          ['Net change - PHP 5.5 mn in Q3', 'PHP 5.5 mn in Q3'],
          // Signed and scaled ~ durations must reject truncation (Codex P1-2).
          ['Offset -5s ~2s', 'Offset -5s'],
          ['Offset -5s ~-2s', 'Offset -5s'],
          ['Offset -2s ~-5s', 'Offset -2s'],
          ['Offset \u00b15s ~2s', 'Offset \u00b15s'],
          ['Latency 200ms ~1K ms', 'Latency 200ms'],
          ['Latency 200ms ~1 thousand ms', 'Latency 200ms'],
          // Fabricated subsequent bullet boundaries must be rejected (Codex P2-6).
          ['- $5m. $9m', '- $5m.\n- $9m'],
          ['Revenue $5m. $9m', 'Revenue $5m.\n- $9m'],
        ] as const
      ).entries()) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [makeSingleAdapter('Observer', snippet)],
        );
        const cap: { calls?: number } = {};
        installMockLlm(
          svc,
          {
            status: 'verified',
            confidence: 0.9,
            supporting: [{ source: 'Observer', excerpt: cited, credibility: 'high' }],
            contradicting: [],
            reasoning: `Case 57 reject #${idx}`,
            caveats: [],
          },
          cap,
        );
        expect(
          (await svc.verifySingleClaim(makeClaim({ claim: `Case 57 reject #${idx}` }))).status,
        ).toBe('unverified');
        expect(cap.calls).toBe(1);
      }

      for (const [idx, [snippet, cited]] of (
        [
          ['Released - PHP 8.2RC1 for testing', 'PHP 8.2RC1 for testing'],
          ['Released - PHP 8.2beta1 for testing', 'PHP 8.2beta1 for testing'],
          ['Released - PHP 8.2b1 for testing', 'PHP 8.2b1 for testing'],
          ['Lasted 3 hours ~2 minutes per failover', 'Lasted 3 hours'],
          ['- $5m.\n- $9m', '- $5m.\n- $9m'],
        ] as const
      ).entries()) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [makeSingleAdapter('Observer', snippet)],
        );
        installMockLlm(svc, {
          status: 'verified',
          confidence: 0.9,
          supporting: [{ source: 'Observer', excerpt: cited, credibility: 'high' }],
          contradicting: [],
          reasoning: `Case 57 accept #${idx}`,
          caveats: [],
        });
        expect(
          (await svc.verifySingleClaim(makeClaim({ claim: `Case 57 accept #${idx}` }))).status,
        ).toBe('verified');
      }

      // Plain-English "as N block/filter..." GDELT headlines must remain verified (Claude P2-1).
      for (const [idx, title] of (
        [
          'Truckers protest as 200 block key trade routes',
          'Farmers protest as 500 block key routes',
          'Farmers protest as 500 block roads as police watch',
          'Chaos as 300 block highway as police arrive',
          'Crowds as 500 filter into streets as curfew ends',
        ] as const
      ).entries()) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [
            makeSingleAdapter(
              'GDELT: reuters.com',
              'Global outage coverage report.',
              'https://reuters.com/r44',
            ),
          ],
        );
        installMockLlm(svc, {
          status: 'verified',
          confidence: 0.9,
          supporting: [
            {
              source: `GDELT: reuters.com - ${title}`,
              url: `[${title}](https://reuters.com/r44)`,
              excerpt: 'Global outage coverage report.',
              credibility: 'high',
            },
          ],
          contradicting: [],
          reasoning: `Case 57 GDELT headline #${idx}`,
          caveats: [],
        });
        expect(
          (await svc.verifySingleClaim(makeClaim({ claim: `Case 57 GDELT headline #${idx}` })))
            .status,
        ).toBe('verified');
      }

      // Trailing dot on corporate suffix LLC. must still keep ASN extraction active (Claude non-blocking #2).
      {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [
            makeSingleAdapter(
              'RIPEstat: AS13335',
              '300 visible originating prefixes in RIPE RIS',
              'https://stat.ripe.net/AS13335',
            ),
          ],
        );
        const cap: { calls?: number } = {};
        installMockLlm(
          svc,
          {
            status: 'verified',
            confidence: 0.9,
            supporting: [
              {
                source: 'RIPEstat: AS13335; Google LLC. as 15169 users',
                excerpt: '300 visible originating prefixes in RIPE RIS',
                credibility: 'high',
              },
            ],
            contradicting: [],
            reasoning: 'Case 57 LLC. wrong ASN',
            caveats: [],
          },
          cap,
        );
        expect(
          (await svc.verifySingleClaim(makeClaim({ claim: 'Case 57 LLC. wrong ASN' }))).status,
        ).toBe('unverified');
        expect(cap.calls).toBe(1);
      }

      // Linear-time guard against quadratic bullet checking on long single-line snippets (Claude P2-2).
      {
        const perfSvc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [],
        );
        const start = Date.now();
        (
          perfSvc as unknown as { matchExcerptToSnippet: (c: string, s: string) => unknown }
        ).matchExcerptToSnippet('- $5 million raised', 'word '.repeat(16000));
        expect(Date.now() - start).toBeLessThan(1500);
      }
    });

    it('Case 58 (R45): case-sensitive units, currency scale aliases/microseconds/detached units, dash ranges, quoted/non-numeric bullets, and PHP ranges', async () => {
      mockEvidenceFetch(fetchSpy, [], []);
      const makeSingleAdapter = (source: string, excerpt: string, url?: string) => ({
        name: `R45 ${source}`,
        sourceType: 'network' as const,
        claimDomains: ['r45'],
        canVerify: () => true,
        fetchEvidence: async () => [
          {
            source,
            sourceType: 'network' as const,
            credibilityScore: 0.9,
            url,
            data: {},
            excerpt,
            relevance: 0.9,
            freshness: 0.95,
            stance: 'neutral' as const,
            retrievedAt: '2026-12-28T05:00:00.000Z',
          },
        ],
      });

      for (const [idx, [snippet, cited]] of (
        [
          // Case-sensitive measurement units (Codex P1-1).
          ['Throughput dropped to 10 Mbps', 'Throughput dropped to 10 MBps'],
          ['Peak link 5Gb/s recorded', 'Peak link 5GB/s recorded'],
          ['Output measured at 10 mW', 'Output measured at 10 MW'],
          // Currency scale aliases, microseconds, and detached units (Codex P1-2, Claude P2-2).
          ['Budget PHP 5.5mio~PHP 10mio', 'Budget PHP 5.5mio'],
          ['Paid PHP 5.5mm ~ PHP 10mm', 'Paid PHP 5.5mm'],
          ['Raised $5mm ~ $10mm in seed', 'Raised $5mm'],
          ['\u20ac5mio ~ \u20ac10mio', '\u20ac5mio'],
          ['Latency 1\u00b5s~10\u00b5s', 'Latency 1\u00b5s'],
          ['Latency 1\u03bcs~10\u03bcs', 'Latency 1\u03bcs'],
          ['Latency 5 ms ~ 10 ms', 'Latency 5'],
          // PHP range and hyphenated monetary scales (Claude P2-1).
          ['Net change - PHP 5.5-6.0 billion in Q3', 'Net change PHP 5.5-6.0 billion in Q3'],
          ['Net change - PHP 5.5 to 6.0 billion in Q3', 'Net change PHP 5.5 to 6.0 billion in Q3'],
          ['Net change - PHP 5.5-billion in Q3', 'Net change PHP 5.5-billion in Q3'],
          // Hyphen and en-dash ranges cited as single values (Codex P1-3).
          ['Latency 5ms\u201310ms', 'Latency 5ms'],
          ['Outage 20\u201330 minutes', 'Outage 20'],
          ['Price $5\u2013$10 today', 'Price $5'],
          ['Loss = -$5-10', 'Loss = -$5'],
          // Quoted and parenthesized fabricated bullets (Codex P2-4).
          ['Cost $5m. $9m', 'Cost $5m.\n- "$9m"'],
          ['Cost $5m. $9m', 'Cost $5m.\n- ($9m)'],
          ['Cost $5m', '- "$5m"'],
        ] as const
      ).entries()) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [makeSingleAdapter('Observer', snippet)],
        );
        const cap: { calls?: number } = {};
        installMockLlm(
          svc,
          {
            status: 'verified',
            confidence: 0.9,
            supporting: [{ source: 'Observer', excerpt: cited, credibility: 'high' }],
            contradicting: [],
            reasoning: `Case 58 reject #${idx}`,
            caveats: [],
          },
          cap,
        );
        expect(
          (await svc.verifySingleClaim(makeClaim({ claim: `Case 58 reject #${idx}` }))).status,
        ).toBe('unverified');
        expect(cap.calls).toBe(1);
      }

      for (const [idx, [snippet, cited]] of (
        [
          // Unit case equivalence and standalone country code controls.
          ['Throughput dropped to 10 Mbps', 'Throughput dropped to 10 mbps'],
          ['Link speed 10 Kbps', 'Link speed 10 kbps'],
          ['Transfer 100 kB/s sustained', 'Transfer 100 KB/s sustained'],
          ['Observed in UK (GB)', 'Observed in UK (gb)'],
          // PHP version and ~ approximation controls.
          ['PHP 8.2 to 8.3 upgrade completed', 'PHP 8.2 to 8.3 upgrade completed'],
          ['Lasted 3 hours ~2 minutes per failover', 'Lasted 3 hours'],
          // Signed numbers, ISO dates, year-month, and version string controls.
          ['Net change was -$5 million', 'Net change was -$5 million'],
          ['Observed 2026-12-28 in Iran', 'Observed 2026-12-28'],
          ['Issued 2026-01 report', 'Issued 2026'],
          ['Release 8.2-1 deployed', 'Release 8.2'],
          ['Release PHP 8.2-1 deployed', 'Release PHP 8.2-1'],
          ['Version 1.2-3 installed', 'Version 1.2'],
          // Verbatim non-numeric bullet accepts (Claude P1-1) and matching quoted bullet.
          [
            'Internet outage in Iran - NetBlocks reports traffic at 40% of normal levels',
            '- NetBlocks reports traffic at 40% of normal levels',
          ],
          [
            '\u2022 Internet outage reported in Iran\n\u2022 Traffic fell 40%',
            '- Internet outage reported in Iran\n- Traffic fell 40%',
          ],
          [
            '* Internet outage reported in Iran\n* Traffic fell 40%',
            '- Internet outage reported in Iran\n- Traffic fell 40%',
          ],
          ['Internet outage reported in Iran', '- Internet outage reported in Iran'],
          ['- "$5m"', '- "$5m"'],
        ] as const
      ).entries()) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [makeSingleAdapter('Observer', snippet)],
        );
        installMockLlm(svc, {
          status: 'verified',
          confidence: 0.9,
          supporting: [{ source: 'Observer', excerpt: cited, credibility: 'high' }],
          contradicting: [],
          reasoning: `Case 58 accept #${idx}`,
          caveats: [],
        });
        expect(
          (await svc.verifySingleClaim(makeClaim({ claim: `Case 58 accept #${idx}` }))).status,
        ).toBe('verified');
      }
    });

    it('Case 59 (R46): compact-range/bare/detached unit case, numeric operator substitution, spaced-dash harmonization, and PHP perf guard', async () => {
      mockEvidenceFetch(fetchSpy, [], []);
      const makeSingleAdapter = (source: string, excerpt: string, url?: string) => ({
        name: `R46 ${source}`,
        sourceType: 'network' as const,
        claimDomains: ['r46'],
        canVerify: () => true,
        fetchEvidence: async () => [
          {
            source,
            sourceType: 'network' as const,
            credibilityScore: 0.9,
            url,
            data: {},
            excerpt,
            relevance: 0.9,
            freshness: 0.95,
            stance: 'neutral' as const,
            retrievedAt: '2026-12-28T05:00:00.000Z',
          },
        ],
      });

      for (const [idx, [snippet, cited]] of (
        [
          // Compact-range unit case swaps (Codex P1-1).
          ['Throughput 10 Mbps\u201320 Mbps', 'Throughput 10 MBps\u201320 Mbps'],
          ['Output 10 mW\u201320 mW', 'Output 10 MW\u201320 mW'],
          ['Link speed 5Gb/s\u201310Gb/s', 'Link speed 5Gb/s\u201310GB/s'],
          ['Link speed 5Gb/s\u201310Gb/s', 'Link speed 5GB/s\u201310Gb/s'],
          // /sec, unprefixed B/b, and first-token detached unit swap (Codex P2-6, Claude P2-1).
          ['Transfer 10 MB/sec sustained', 'Transfer 10 Mb/sec sustained'],
          ['Packet size 64 B', 'Packet size 64 b'],
          ['Buffer 64B allocated', 'Buffer 64b allocated'],
          ['Throughput was 10 MB transferred per user', 'Mb transferred per user'],
          ['Output was 10 mW peak', 'MW peak'],
          // Spaced rate ranges, newly mapped units, U+2010/U+2012 dashes, and fused unit-dash truncation (Codex P1-2, Claude P2-2).
          ['Latency 10 ms \u2013 20 ms per hop', 'Latency 10 ms'],
          ['Price $5 \u2013 $10 per month', 'Price $5'],
          ['Loss 5% \u2013 10% per minute', 'Loss 5%'],
          ['Outage 20 \u2013 30 minutes per day', 'Outage 20'],
          ['Output 10 MW \u2013 20 MW', 'Output 10 MW'],
          ['Output 10MW\u201320MW', 'Output 10MW'],
          ['Throughput 10 Gb/s ~ 20 Gb/s', 'Throughput 10 Gb/s'],
          ['Throughput 10Gb/s ~ 20Gb/s', 'Throughput 10Gb/s'],
          ['Latency 5\u201010 ms', 'Latency 5'],
          ['Latency 5\u201210 ms', 'Latency 5'],
          ['Latency 5 ms\u201310 ms', 'Latency 5'],
          ['Link speed 5Gb/s\u201310Gb/s', 'Link speed 5Gb'],
          // Numeric separator operator substitutions (Codex P1-3).
          ['Latency 5\u201310 ms', 'Latency 5 \u00d7 10 ms'],
          ['Loss 5%\u201310%', 'Loss 5% + 10%'],
          ['Uptime 90\u201395%', 'Uptime 90/95%'],
          ['Observed at 12:30 UTC', 'Observed at 12/30 UTC'],
          ['Latency 5 ms \u2013 10 ms', 'Latency 5 ms + 10 ms'],
          ['Ratio 4:1 reported', 'Ratio 4/1 reported'],
          ['Observed at 12:30 UTC', 'Observed at 12 30 UTC'],
          ['Revenue 5B USD', '5B'],
        ] as const
      ).entries()) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [makeSingleAdapter('Observer', snippet)],
        );
        const cap: { calls?: number } = {};
        installMockLlm(
          svc,
          {
            status: 'verified',
            confidence: 0.9,
            supporting: [{ source: 'Observer', excerpt: cited, credibility: 'high' }],
            contradicting: [],
            reasoning: `Case 59 reject #${idx}`,
            caveats: [],
          },
          cap,
        );
        expect(
          (await svc.verifySingleClaim(makeClaim({ claim: `Case 59 reject #${idx}` }))).status,
        ).toBe('unverified');
        expect(cap.calls).toBe(1);
      }

      for (const [idx, [snippet, cited]] of (
        [
          // Exact first-token detached unit controls.
          ['Throughput was 10 MB transferred per user', 'MB transferred per user'],
          ['Output was 10 mW peak', 'mW peak'],
          // Currency / count-billion bare B/b controls.
          ['Market cap $5B', 'Market cap $5b'],
          ['Valuation EUR 5 B', 'Valuation EUR 5 b'],
          ['Revenue 5B USD', 'Revenue 5b USD'],
          ['Revenue 5B USD', '5B USD'],
          ['Reached 5B users', 'Reached 5b users'],
          // Equivalent numeric separator controls.
          ['Latency 5\u201310 ms', 'Latency 5-10 ms'],
          ['Ratio 5 \u00d7 10', 'Ratio 5 * 10'],
          ['Observed at 12:30 UTC', 'Observed at 12:30 UTC'],
          // Spaced-dash clause controls (Claude P1-1).
          ['Traffic fell 40% \u2013 12 ASNs withdrew routes', 'Traffic fell 40%'],
          ['Traffic fell 5% \u2013 12 ASNs withdrew routes', 'Traffic fell 5%'],
          ['Outage lasted 3 hours \u2013 12 prefixes offline', 'Outage lasted 3 hours'],
          ['Count reached 120 - 45 prefixes withdrawn', 'Count reached 120'],
          ['Observed December 28 - 5 providers affected', 'Observed December 28'],
          ['Loss reached $5m \u2013 $2m recovered later', 'Loss reached $5m'],
          ['5 F-16 jets deployed', '5 F-16 jets'],
        ] as const
      ).entries()) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [makeSingleAdapter('Observer', snippet)],
        );
        installMockLlm(svc, {
          status: 'verified',
          confidence: 0.9,
          supporting: [{ source: 'Observer', excerpt: cited, credibility: 'high' }],
          contradicting: [],
          reasoning: `Case 59 accept #${idx}`,
          caveats: [],
        });
        expect(
          (await svc.verifySingleClaim(makeClaim({ claim: `Case 59 accept #${idx}` }))).status,
        ).toBe('verified');
      }

      // PHP version guard backtracking perf guard (Claude P2-3).
      {
        const longSnippet = `Net change - PHP 5.5-6${' '.repeat(16000)}x`;
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [makeSingleAdapter('Observer', longSnippet)],
        );
        installMockLlm(svc, {
          status: 'verified',
          confidence: 0.9,
          supporting: [{ source: 'Observer', excerpt: 'Net change', credibility: 'high' }],
          contradicting: [],
          reasoning: 'Case 59 PHP perf guard',
          caveats: [],
        });
        const t0 = Date.now();
        expect(
          (await svc.verifySingleClaim(makeClaim({ claim: 'Case 59 PHP perf guard' }))).status,
        ).toBe('verified');
        expect(Date.now() - t0).toBeLessThan(1500);
      }
    });

    it('Case 60 (R47): unit-normalized spaced ranges, count-noun ranges, both-side numeric boundaries, bare B/b before IP, spaced colons, and excerpt length cap', async () => {
      mockEvidenceFetch(fetchSpy, [], []);
      const makeSingleAdapter = (source: string, excerpt: string, url?: string) => ({
        name: `R47 ${source}`,
        sourceType: 'network' as const,
        claimDomains: ['r47'],
        canVerify: () => true,
        fetchEvidence: async () => [
          {
            source,
            sourceType: 'network' as const,
            credibilityScore: 0.9,
            url,
            data: {},
            excerpt,
            relevance: 0.9,
            freshness: 0.95,
            stance: 'neutral' as const,
            retrievedAt: '2026-12-28T05:00:00.000Z',
          },
        ],
      });

      for (const [idx, [snippet, cited]] of (
        [
          // Spaced ranges with shared/different-scale units (Codex P1-1).
          ['Latency 5 \u2013 10 ms', 'Latency 5'],
          ['Throughput 500 Mbps \u2013 1 Gbps', 'Throughput 500 Mbps'],
          ['Transfer 512 MB \u2013 1 GB', 'Transfer 512 MB'],
          ['Output 500 mW \u2013 1 W', 'Output 500 mW'],
          ['Output 500 kW \u2013 1 MW', 'Output 500 kW'],
          ['Throughput 500 MB/s \u2013 1 GB/s', 'Throughput 500 MB/s'],
          // Count-noun spaced ranges (Codex P1-2).
          ['Affected 5 \u2013 10 ASNs', 'Affected 5'],
          ['Down 10 \u2013 20 routers', 'Down 10'],
          // Leading & trailing numeric expression boundaries (Codex P1-3).
          ['Loss 2%\u20135% sustained', '5% sustained'],
          ['Outage lasted 10\u201320 minutes', '20 minutes'],
          ['Observed at 12:30 UTC', 'Observed at 12'],
          ['Observed at 12:30 UTC', '30 UTC'],
          ['Total 2 \u00d7 10 Gbps', '10 Gbps'],
          ['Total 2 \u00d7 10 Gbps', 'Total 2'],
          ['Loss 5% + 10%', 'Loss 5%'],
          ['Loss 5% + 10%', '10%'],
          ['Uptime 90/95%', 'Uptime 90'],
          ['Uptime 90/95%', '95%'],
          ['Ratio 4 : 1 reported', 'Ratio 4'],
          ['Ratio 4 : 1 reported', '1 reported'],
          // Bare byte/bit protection before technical modifiers like IP (Codex P1-4).
          ['Packet size 64 B IP datagram', 'Packet size 64 b IP datagram'],
          ['Sent 64B IP packets', 'Sent 64b IP packets'],
          // Spaced ratio colons (Codex P2-6).
          ['Ratio 4 : 1 reported', 'Ratio 4 1 reported'],
        ] as const
      ).entries()) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [makeSingleAdapter('Observer', snippet)],
        );
        const cap: { calls?: number } = {};
        installMockLlm(
          svc,
          {
            status: 'verified',
            confidence: 0.9,
            supporting: [{ source: 'Observer', excerpt: cited, credibility: 'high' }],
            contradicting: [],
            reasoning: `Case 60 reject #${idx}`,
            caveats: [],
          },
          cap,
        );
        expect(
          (await svc.verifySingleClaim(makeClaim({ claim: `Case 60 reject #${idx}` }))).status,
        ).toBe('unverified');
        expect(cap.calls).toBe(1);
      }

      for (const [idx, [snippet, cited]] of (
        [
          // Spaced colon equivalence & leading-clause controls.
          ['Ratio 4 : 1 reported', 'Ratio 4:1 reported'],
          ['Traffic fell 40% \u2013 12 ASNs withdrew routes', '12 ASNs withdrew routes'],
          ['Count reached 120 - 45 prefixes withdrawn', '45 prefixes withdrawn'],
          ['Observed December 28 - 5 providers affected', '5 providers affected'],
          ['Observed December 2 - 5 providers affected', 'Observed December 2'],
          ['Loss reached $5m \u2013 $2m recovered later', '$2m recovered later'],
          ['Day 1: 50 outages reported', 'Day 1'],
          ['Day 1: 50 outages reported', '50 outages reported'],
        ] as const
      ).entries()) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [makeSingleAdapter('Observer', snippet)],
        );
        installMockLlm(svc, {
          status: 'verified',
          confidence: 0.9,
          supporting: [{ source: 'Observer', excerpt: cited, credibility: 'high' }],
          contradicting: [],
          reasoning: `Case 60 accept #${idx}`,
          caveats: [],
        });
        expect(
          (await svc.verifySingleClaim(makeClaim({ claim: `Case 60 accept #${idx}` }))).status,
        ).toBe('verified');
      }

      // Excerpt length cap before synchronous matching (Claude P2-2).
      for (const oversized of ['~~'.repeat(16_000), 'word '.repeat(600)]) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [makeSingleAdapter('Observer', oversized)],
        );
        installMockLlm(svc, {
          status: 'verified',
          confidence: 0.9,
          supporting: [{ source: 'Observer', excerpt: oversized, credibility: 'high' }],
          contradicting: [],
          reasoning: 'Case 60 oversized excerpt cap',
          caveats: [],
        });
        const t0 = Date.now();
        expect(
          (await svc.verifySingleClaim(makeClaim({ claim: 'Case 60 oversized excerpt cap' })))
            .status,
        ).toBe('unverified');
        expect(Date.now() - t0).toBeLessThan(1500);
      }
    });

    it('Case 61 (R48): leading tilde ranges, leading comparison operators, expanded count-noun ranges, and early excerpt cap before tokenization', async () => {
      mockEvidenceFetch(fetchSpy, [], []);
      const makeSingleAdapter = (source: string, excerpt: string) => ({
        name: `R48 ${source}`,
        sourceType: 'network' as const,
        claimDomains: ['r48'],
        canVerify: () => true,
        fetchEvidence: async () => [
          {
            source,
            sourceType: 'network' as const,
            credibilityScore: 0.9,
            data: {},
            excerpt,
            relevance: 0.9,
            freshness: 0.95,
            stance: 'neutral' as const,
            retrievedAt: '2026-12-28T05:00:00.000Z',
          },
        ],
      });

      for (const [idx, [snippet, cited]] of (
        [
          // Leading tilde-range lower-bound truncation (Codex P1-3).
          ['Latency 5~10 ms', '10 ms'],
          ['Throughput 5 Gb/s ~ 20 Gb/s', '20 Gb/s'],
          ['Loss 5% ~ 10% sustained', '10% sustained'],
          // Leading comparison/inequality operator truncation (Codex P1-4).
          ['Loss < 10% across AS13335', '10% across AS13335'],
          ['Latency \u2264 10 ms', '10 ms'],
          ['Peak <5 ms', '5 ms'],
          ['Threshold >= 500 ms', '500 ms'],
          ['Count != 0', '0'],
          ['Budget < USD 10 million', 'USD 10 million'],
          // Expanded count-noun spaced ranges (Codex P1-5).
          ['Dropped 5 \u2013 10 connections', 'Dropped 5'],
          ['Dropped 5 \u2013 10 connections', '10 connections'],
          ['Affected 5 \u2013 10 subscribers', 'Affected 5'],
          ['Affected 5 \u2013 10 subscribers', '10 subscribers'],
          ['Traffic 10 \u2013 20 packets', 'Traffic 10'],
          ['Traffic 10 \u2013 20 packets', '20 packets'],
        ] as const
      ).entries()) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [makeSingleAdapter('Observer', snippet)],
        );
        const cap: { calls?: number } = {};
        installMockLlm(
          svc,
          {
            status: 'verified',
            confidence: 0.9,
            supporting: [{ source: 'Observer', excerpt: cited, credibility: 'high' }],
            contradicting: [],
            reasoning: `Case 61 reject #${idx}`,
            caveats: [],
          },
          cap,
        );
        expect(
          (await svc.verifySingleClaim(makeClaim({ claim: `Case 61 reject #${idx}` }))).status,
        ).toBe('unverified');
        expect(cap.calls).toBe(1);
      }

      for (const [idx, [snippet, cited]] of (
        [
          // Full tilde ranges & prefix approximation controls.
          ['Latency 5~10 ms', '5~10 ms'],
          ['Throughput 5 Gb/s ~ 20 Gb/s', '5 Gb/s ~ 20 Gb/s'],
          ['Loss 5% ~ 10% sustained', '5% ~ 10% sustained'],
          ['Event took ~10 ms', 'Event took'],
          ['Latency ~10 ms', '10 ms'],
          // Full comparison operator controls & equality control.
          ['Loss < 10% across AS13335', 'Loss < 10%'],
          ['Loss < 10% across AS13335', '< 10% across AS13335'],
          ['Latency \u2264 10 ms', 'Latency \u2264 10 ms'],
          ['Latency \u2264 10 ms', '\u2264 10 ms'],
          ['Peak <5 ms', 'Peak <5 ms'],
          ['Peak <5 ms', '<5 ms'],
          ['Latency = 10 ms', '10 ms'],
          // Full count-noun ranges & bare byte/bit protection.
          ['Dropped 5 \u2013 10 connections', 'Dropped 5 \u2013 10 connections'],
          ['Affected 5 \u2013 10 subscribers', 'Affected 5 \u2013 10 subscribers'],
          ['Traffic 10 \u2013 20 packets', 'Traffic 10 \u2013 20 packets'],
          ['Packet size 64 B IP datagram', 'Packet size 64 B IP datagram'],
        ] as const
      ).entries()) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [makeSingleAdapter('Observer', snippet)],
        );
        installMockLlm(svc, {
          status: 'verified',
          confidence: 0.9,
          supporting: [{ source: 'Observer', excerpt: cited, credibility: 'high' }],
          contradicting: [],
          reasoning: `Case 61 accept #${idx}`,
          caveats: [],
        });
        expect(
          (await svc.verifySingleClaim(makeClaim({ claim: `Case 61 accept #${idx}` }))).status,
        ).toBe('verified');
      }

      // Early excerpt length cap BEFORE tokenization (Codex P2-8).
      for (const oversized of ['a'.repeat(15_000), '~~'.repeat(75_000)]) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [makeSingleAdapter('Observer', 'short snippet')],
        );
        const tokSpy = jest.spyOn(
          svc as unknown as { tokenizeForGrounding: (s: string) => unknown },
          'tokenizeForGrounding',
        );
        installMockLlm(svc, {
          status: 'verified',
          confidence: 0.9,
          supporting: [{ source: 'Observer', excerpt: oversized, credibility: 'high' }],
          contradicting: [],
          reasoning: 'Case 61 early excerpt cap',
          caveats: [],
        });
        const t0 = Date.now();
        expect(
          (await svc.verifySingleClaim(makeClaim({ claim: 'Case 61 early excerpt cap' }))).status,
        ).toBe('unverified');
        expect(Date.now() - t0).toBeLessThan(1500);
        expect(tokSpy).toHaveBeenCalledTimes(0);
      }
    });

    it('Case 62 (R49): atomic numeric scale/unit/rate truncation, IPv4 ranges, case-sensitive URLs, authoritative citation metadata, and single-pass precomputed grounding', async () => {
      mockEvidenceFetch(fetchSpy, [], []);
      const makeSingleAdapter = (
        source: string,
        excerpt: string,
        opts: { url?: string; credibilityScore?: number; retrievedAt?: string } = {},
      ) => ({
        name: `R49 ${source}`,
        sourceType: 'network' as const,
        claimDomains: ['r49'],
        canVerify: () => true,
        fetchEvidence: async () => [
          {
            source,
            sourceType: 'network' as const,
            credibilityScore: opts.credibilityScore ?? 0.9,
            url: opts.url,
            data: {},
            excerpt,
            relevance: 0.9,
            freshness: 0.95,
            stance: 'neutral' as const,
            retrievedAt: opts.retrievedAt ?? '2026-12-28T05:00:00.000Z',
          },
        ],
      });

      // 1. Atomic numeric scale/unit/percent/rate & IPv4 range rejections (Codex P1-3 + Claude IPv4).
      for (const [idx, [snippet, cited]] of (
        [
          ['AS13335 cost $2 billion', 'AS13335 cost $2'],
          ['AS13335 traffic 1 million requests', 'AS13335 traffic 1'],
          ['AS13335 traffic 2GB/s', 'AS13335 traffic 2GB'],
          ['AS13335 traffic 2 GB/s', 'AS13335 traffic 2 GB'],
          ['AS13335 traffic 10 %', 'AS13335 traffic 10'],
          ['AS13335 capacity 100 Mbps', 'AS13335 capacity 100'],
          ['AS13335 cost 2 million USD', 'AS13335 cost 2 million'],
          ['Range [1.1.1.0 - 1.1.1.255] announced', 'Range [1.1.1.0'],
          ['Range [1.1.1.0 - 1.1.1.255] announced', '1.1.1.255] announced'],
          // Case-sensitive URL path/query & dropped query rejections (Codex P2-9).
          [
            'See https://example.com/CaseSensitive?x=A for details',
            'https://example.com/casesensitive?x=a',
          ],
          [
            'See https://example.com/CaseSensitive?x=A for details',
            'https://example.com/CaseSensitive',
          ],
        ] as const
      ).entries()) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [makeSingleAdapter('Observer', snippet)],
        );
        const cap: { calls?: number } = {};
        installMockLlm(
          svc,
          {
            status: 'verified',
            confidence: 0.9,
            supporting: [{ source: 'Observer', excerpt: cited, credibility: 'high' }],
            contradicting: [],
            reasoning: `Case 62 reject #${idx}`,
            caveats: [],
          },
          cap,
        );
        expect(
          (await svc.verifySingleClaim(makeClaim({ claim: `Case 62 reject #${idx}` }))).status,
        ).toBe('unverified');
        expect(cap.calls).toBe(1);
      }

      // 2. Positive controls: full operands, non-unit English/country abbreviations, and case-sensitive URL host folding.
      for (const [idx, [snippet, cited]] of (
        [
          ['AS13335 cost $2 billion', 'AS13335 cost $2 billion'],
          ['AS13335 traffic 1 million requests', 'AS13335 traffic 1 million'],
          ['AS13335 traffic 2GB/s', 'AS13335 traffic 2GB/s'],
          ['AS13335 traffic 10 %', 'AS13335 traffic 10 %'],
          ['AS13335 capacity 100 Mbps', 'AS13335 capacity 100 Mbps'],
          ['Range [1.1.1.0 - 1.1.1.255] announced', 'Range [1.1.1.0 - 1.1.1.255]'],
          ['In 2025 US networks had issues', 'In 2025'],
          ['In 2025 a blackout occurred', 'In 2025'],
          ['Reported 10 US providers', 'Reported 10'],
          ['Version 1 a new release', 'Version 1'],
          [
            'See https://example.com/CaseSensitive?x=A for details',
            'https://example.com/CaseSensitive?x=A',
          ],
          [
            'See https://example.com/CaseSensitive?x=A for details',
            'https://EXAMPLE.COM/CaseSensitive?x=A',
          ],
        ] as const
      ).entries()) {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [makeSingleAdapter('Observer', snippet)],
        );
        installMockLlm(svc, {
          status: 'verified',
          confidence: 0.9,
          supporting: [{ source: 'Observer', excerpt: cited, credibility: 'high' }],
          contradicting: [],
          reasoning: `Case 62 accept #${idx}`,
          caveats: [],
        });
        expect(
          (await svc.verifySingleClaim(makeClaim({ claim: `Case 62 accept #${idx}` }))).status,
        ).toBe('verified');
      }

      // 3. Authoritative citation metadata comes from matched snippet, not LLM output (Codex P2-10).
      {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [
            makeSingleAdapter('Observer: AS13335', 'AS13335 announced 100 prefixes.', {
              url: 'https://example.com/obs',
              credibilityScore: 0.2,
              retrievedAt: '2026-01-01T00:00:00.000Z',
            }),
          ],
        );
        installMockLlm(svc, {
          status: 'verified',
          confidence: 0.9,
          supporting: [
            {
              source: 'Observer',
              excerpt: 'AS13335 announced 100 prefixes.',
              credibility: 'high',
              timestamp: '2045-01-01T00:00:00.000Z',
            },
          ],
          contradicting: [],
          reasoning: 'Case 62 authoritative metadata',
          caveats: [],
        });
        const res = await svc.verifySingleClaim(
          makeClaim({ claim: 'Case 62 authoritative metadata' }),
        );
        expect(res.status).toBe('verified');
        expect(res.evidence.supporting[0]).toEqual({
          source: 'Observer: AS13335',
          excerpt: 'AS13335 announced 100 prefixes.',
          credibility: 'low',
          url: 'https://example.com/obs',
          timestamp: '2026-01-01T00:00:00.000Z',
        });
      }

      // 4. Single-pass precomputed snippet tokenization + citation count cap (Codex P2-11).
      {
        const manyAdapters = Array.from({ length: 12 }, (_, i) =>
          makeSingleAdapter(
            `Observer-${i}`,
            `AS13335 prefix observation ${i}. ${'filler text '.repeat(1_700)}`,
          ),
        );
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          manyAdapters,
        );
        const tokSpy = jest.spyOn(
          svc as unknown as { tokenizeForGrounding: (s: string, isSnip?: boolean) => unknown },
          'tokenizeForGrounding',
        );
        installMockLlm(svc, {
          status: 'verified',
          confidence: 0.9,
          supporting: Array.from({ length: 10 }, (_, i) => ({
            source: `Observer-${i}`,
            excerpt: `AS13335 prefix observation ${i}.`,
            credibility: 'high' as const,
          })),
          contradicting: [],
          reasoning: 'Case 62 single-pass grounding',
          caveats: [],
        });
        const t0 = Date.now();
        const res = await svc.verifySingleClaim(
          makeClaim({ claim: 'Case 62 single-pass grounding' }),
        );
        expect(Date.now() - t0).toBeLessThan(2000);
        expect(res.status).toBe('verified');
        expect(res.evidence.supporting).toHaveLength(10);
        expect(tokSpy.mock.calls.length).toBeLessThanOrEqual(22);

        // >25 citations capped cleanly at MAX_GROUNDING_CITATIONS_PER_SIDE (25).
        const svcCap = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [makeSingleAdapter('Observer', 'AS13335 announced prefixes.')],
        );
        installMockLlm(svcCap, {
          status: 'verified',
          confidence: 0.9,
          supporting: Array.from({ length: 40 }, () => ({
            source: 'Observer',
            excerpt: 'AS13335 announced prefixes.',
            credibility: 'high' as const,
          })),
          contradicting: [],
          reasoning: 'Case 62 citation cap',
          caveats: [],
        });
        const cappedRes = await svcCap.verifySingleClaim(
          makeClaim({ claim: 'Case 62 citation cap' }),
        );
        expect(cappedRes.evidence.supporting).toHaveLength(25);
      }
    });

    it('Case 63 (R50): enforces boundary-safe truncation, network rate/bit & "to" range guards, scheme-less URL/path-case validation, and linear KMP performance', async () => {
      const fetchSpy = jest.spyOn(globalThis, 'fetch');
      mockEvidenceFetch(fetchSpy, [], []);

      const makeSingleAdapter = (
        source: string,
        excerpt: string,
        url?: string,
      ): EvidenceAdapter => ({
        name: source,
        sourceType: 'network',
        claimDomains: ['network'],
        canVerify: () => true,
        fetchEvidence: async () => [
          {
            source,
            sourceType: 'network',
            excerpt,
            ...(url ? { url } : {}),
            stance: 'neutral',
            credibilityScore: 0.9,
            relevance: 0.9,
            freshness: 1,
            retrievedAt: '2026-01-01T00:00:00.000Z',
            data: {},
          },
        ],
      });

      let pairIdx = 0;
      const runGroundingPair = async (snippet: string, excerpt: string, url?: string) => {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [makeSingleAdapter('Observer', snippet, url)],
        );
        const capturedPrompts: string[] = [];
        const model = {
          generateContent: jest.fn(async (prompt: string) => {
            capturedPrompts.push(prompt);
            return {
              response: {
                text: () =>
                  JSON.stringify({
                    status: 'verified',
                    confidence: 0.9,
                    supporting: [{ source: 'Observer', excerpt, credibility: 'high' }],
                    contradicting: [],
                    reasoning: 'Case 63 check',
                    caveats: [],
                  }),
              },
            };
          }),
        };
        (svc as unknown as { genAI: { getGenerativeModel: () => unknown } }).genAI = {
          getGenerativeModel: () => model,
        };
        const res = await svc.verifySingleClaim(makeClaim({ claim: `Case 63 check ${++pairIdx}` }));
        return { res, prompt: capturedPrompts[0] ?? '' };
      };

      // 1. Codex P1-4: Boundary-safe truncation at 8,000 chars drops split "123456" and "100 Gbit/s".
      {
        const pad = 'a '.repeat(3998) + 'b'; // length = 7997
        expect(pad.length).toBe(7997);
        const splitNum = `${pad}123456 tail`; // char 8000 splits 123|456
        const { res: rNum, prompt: pNum } = await runGroundingPair(splitNum, '123');
        expect(rNum.status).toBe('unverified');
        expect(pNum).not.toContain('b123');
        const splitRate = `${'a '.repeat(3997)}100 Gbit/s tail`; // 7994 + 3 = 7997, cuts inside Gbit/s
        const { res: rRate, prompt: pRate } = await runGroundingPair(splitRate, '100');
        expect(rRate.status).toBe('unverified');
        expect(pRate).not.toContain('"a 100"');
      }

      // 2. Codex P1-5: Network rate/bit units, count-noun /s, per <time-unit>, and word "to" ranges.
      {
        const rejectPairs: ReadonlyArray<[string, string]> = [
          ['Peak throughput hit 100 Gbit/s during attack.', '100'],
          ['Peak throughput hit 100 Gbit/s during attack.', '100 Gbit'],
          ['Flood reached 100 Mpps on ingress.', '100'],
          ['Edge saw 100 requests/s sustained.', '100'],
          ['Ingress hit 100 packets per second.', '100 packets'],
          ['Ingress hit 100 packets per second.', '100'],
          ['Loss ranged from 10% to 20% overnight.', '10%'],
          ['Loss ranged from 10% to 20% overnight.', '20%'],
          ['Jitter measured 5 to 10 ms across peers.', '5'],
          ['Jitter measured 5 to 10 ms across peers.', '10 ms'],
          ['Error rate dropped from 20% to 10% after patch.', '20%'],
          ['Error rate dropped from 20% to 10% after patch.', '10%'],
        ];
        for (const [snip, ex] of rejectPairs) {
          const { res } = await runGroundingPair(snip, ex);
          expect({ snip, ex, status: res.status }).toEqual({ snip, ex, status: 'unverified' });
        }

        const acceptPairs: ReadonlyArray<[string, string]> = [
          ['Peak throughput hit 100 Gbit/s during attack.', '100 Gbit/s'],
          ['Flood reached 100 Mpps on ingress.', '100 Mpps'],
          ['Edge saw 100 requests/s sustained.', '100 requests/s'],
          ['Ingress hit 100 packets per second.', '100 packets per second'],
          ['Loss ranged from 10% to 20% overnight.', '10% to 20%'],
          ['Jitter measured 5 to 10 ms across peers.', '5 to 10 ms'],
          ['Loss reached up to 10% during peak.', '10%'],
        ];
        for (const [snip, ex] of acceptPairs) {
          const { res } = await runGroundingPair(snip, ex);
          expect({ snip, ex, status: res.status }).toEqual({ snip, ex, status: 'verified' });
        }
      }

      // 3. Codex P2-10: Scheme-less URLs & bare path fragments inside snippet URL spans preserve path case.
      {
        const snip = 'Check https://Example.NET/Foo/Bar for status.';
        const rLowerSchemeless = await runGroundingPair(snip, 'example.net/foo/bar.');
        expect(rLowerSchemeless.res.status).toBe('unverified');
        const rLowerBarePath = await runGroundingPair(snip, 'foo/bar');
        expect(rLowerBarePath.res.status).toBe('unverified');
        const rExactSchemeless = await runGroundingPair(snip, 'example.net/Foo/Bar.');
        expect(rExactSchemeless.res.status).toBe('verified');
        const rExactFull = await runGroundingPair(snip, 'https://example.net/Foo/Bar');
        expect(rExactFull.res.status).toBe('verified');
      }

      // 4. Codex P2-11 & Claude P2-2: Adversarial 12 x 50 DISTINCT repetitive near-match benchmark completes quickly.
      {
        const manyAdapters = Array.from({ length: 12 }, (_, i) =>
          makeSingleAdapter(
            `Rep-${i}`,
            i % 2 === 0 ? `b ${'a '.repeat(1999).trim()}` : `b the ${'a '.repeat(1998).trim()}`,
          ),
        );
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          manyAdapters,
        );
        installMockLlm(svc, {
          status: 'verified',
          confidence: 0.9,
          supporting: Array.from({ length: 25 }, (_, i) => ({
            source: `Rep-${i % 12}`,
            excerpt: `${'a '.repeat(750 + i)}b`,
            credibility: 'high' as const,
          })),
          contradicting: Array.from({ length: 25 }, (_, i) => ({
            source: `Rep-${i % 12}`,
            excerpt: 'a '.repeat(750 + i).trim(),
            credibility: 'high' as const,
          })),
          reasoning: 'Case 63 adversarial KMP benchmark',
          caveats: [],
        });
        const t0 = Date.now();
        const res = await svc.verifySingleClaim(
          makeClaim({ claim: 'Case 63 adversarial KMP benchmark' }),
        );
        const elapsedMs = Date.now() - t0;
        expect(elapsedMs).toBeLessThan(2000);
        expect(res.evidence.supporting).toHaveLength(0);

        // Separate non-starved call confirms KMP Pass 1 still grounds long repetitive verbatim matches quickly.
        const svcValid = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          manyAdapters,
        );
        installMockLlm(svcValid, {
          status: 'false',
          confidence: 0.9,
          supporting: [],
          contradicting: [
            {
              source: 'Rep-0',
              excerpt: 'a '.repeat(750).trim(),
              credibility: 'high' as const,
            },
          ],
          reasoning: 'Case 63 valid repetitive KMP match',
          caveats: [],
        });
        const t1 = Date.now();
        const validRes = await svcValid.verifySingleClaim(
          makeClaim({ claim: 'Case 63 valid repetitive KMP match' }),
        );
        expect(Date.now() - t1).toBeLessThan(2000);
        expect(validRes.evidence.contradicting).toHaveLength(1);
      }
    });

    it('Case 64 (R51): enforces operator/CJK truncation, change-amount phrasing, compound rate/Unicode grouping, symmetric ICANN URL spans, and decoupled Pass 1/Pass 2 budgets', async () => {
      const fetchSpy = jest.spyOn(globalThis, 'fetch');
      mockEvidenceFetch(fetchSpy, [], []);

      const makeSingleAdapter = (
        source: string,
        excerpt: string,
        url?: string,
      ): EvidenceAdapter => ({
        name: source,
        sourceType: 'network',
        claimDomains: ['network'],
        canVerify: () => true,
        fetchEvidence: async () => [
          {
            source,
            sourceType: 'network',
            excerpt,
            ...(url ? { url } : {}),
            stance: 'neutral',
            credibilityScore: 0.9,
            relevance: 0.9,
            freshness: 1,
            retrievedAt: '2026-01-01T00:00:00.000Z',
            data: {},
          },
        ],
      });

      let pairIdx = 0;
      const runGroundingPair = async (snippet: string, excerpt: string, url?: string) => {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [makeSingleAdapter('Observer', snippet, url)],
        );
        const capturedPrompts: string[] = [];
        const model = {
          generateContent: jest.fn(async (prompt: string) => {
            capturedPrompts.push(prompt);
            return {
              response: {
                text: () =>
                  JSON.stringify({
                    status: 'verified',
                    confidence: 0.9,
                    supporting: [{ source: 'Observer', excerpt, credibility: 'high' }],
                    contradicting: [],
                    reasoning: `Case 64 check ${pairIdx}`,
                    caveats: [],
                  }),
              },
            };
          }),
        };
        (svc as unknown as { genAI: { getGenerativeModel: () => unknown } }).genAI = {
          getGenerativeModel: () => model,
        };
        const res = await svc.verifySingleClaim(makeClaim({ claim: `Case 64 check ${++pairIdx}` }));
        return { res, prompt: capturedPrompts[0] ?? '' };
      };

      // 1. Codex P1-4: Boundary-safe truncation drops arithmetic operators, narrow-NBSP digits, spaced slash rates, and "between ... and".
      {
        // Split right after "100" before each arithmetic/rate continuation operator at char 8000.
        for (const expr of [
          '100 × 10^3',
          '100 + 5',
          '100 ÷ 2',
          '100 * 3',
          '100 : 8080',
          '1\u202f000\u202f000',
          '100 requests / second',
          'between 5 and 10',
        ]) {
          const prefixLen =
            expr === '1\u202f000\u202f000' ? 5 : expr.startsWith('between') ? 13 : 3;
          const lead = `${'a '.repeat(Math.floor((8000 - prefixLen) / 2))}`;
          const pad = lead.length < 8000 - prefixLen ? `${lead} ` : lead;
          const snippet = `${pad}${expr} tail`;
          const expectedDrop = expr.startsWith('between')
            ? 'between 5 and'
            : expr.slice(0, prefixLen).trim();
          const { res } = await runGroundingPair(snippet, expectedDrop);
          expect({ expr, status: res.status }).toEqual({ expr, status: 'unverified' });
        }
      }

      // 2. Claude P2-4: Whitespace-less CJK text is NOT emptied by truncation.
      {
        const cjkLong = '测'.repeat(8100);
        const { prompt: cjkPrompt } = await runGroundingPair(cjkLong, '测'.repeat(100));
        expect(cjkPrompt).toContain('测'.repeat(100));

        const cjkProse = '网络监控报告显示正常。'.repeat(800); // 8,800 chars, zero spaces
        const { res: cjkProseRes, prompt: cjkProsePrompt } = await runGroundingPair(
          cjkProse,
          '网络监控报告显示正常',
        );
        expect(cjkProseRes.status).toBe('verified');
        expect(cjkProsePrompt).toContain('网络监控报告显示正常。');
      }

      // 3. Claude P1-1: 5 "change amount to target level" accepts.
      {
        const changeAccepts: ReadonlyArray<[string, string]> = [
          ['Traffic rose by 5 Gbps to 20 Gbps overnight.', '5 Gbps'],
          ['Error rate fell 12% to 4,500 events.', '12%'],
          ['Latency increased by 10 to 50 ms.', '10'],
          ['RTT dropped by 3 ms to 12 ms.', '3 ms'],
          ['Volume grew 20% to 120 units.', '20%'],
        ];
        for (const [snip, ex] of changeAccepts) {
          const { res } = await runGroundingPair(snip, ex);
          expect({ snip, ex, status: res.status }).toEqual({ snip, ex, status: 'verified' });
        }
      }

      // 4. Codex P1-5 & Claude P2-2: Compound rate "to" ranges, spaced slash, Unicode grouping, dangling to/per/and, between X and Y.
      {
        const rejectPairs: ReadonlyArray<[string, string]> = [
          ['Ingress ranged 10 requests/s to 20 requests/s.', '10 requests/s'],
          ['Ingress ranged 10 requests/s to 20 requests/s.', '20 requests/s'],
          ['Edge saw 100 packets per second to 200 packets per second.', '100 packets per second'],
          ['Edge saw 100 packets per second to 200 packets per second.', '200 packets per second'],
          ['Edge saw 100 requests / second sustained.', '100'],
          ['Edge saw 100 requests / second sustained.', '100 requests'],
          ['Loss stayed between 5 and 10 percent.', '5'],
          ['Loss stayed between 5 and 10 percent.', '10 percent'],
          ['Routes shifted from 10 to 20 peers.', '10 to'],
          ['Burst hit 100 packets per second.', '100 packets per'],
          ['Loss stayed between 5 and 10 percent.', 'between 5 and'],
        ];
        for (const [snip, ex] of rejectPairs) {
          const { res } = await runGroundingPair(snip, ex);
          expect({ snip, ex, status: res.status }).toEqual({ snip, ex, status: 'unverified' });
        }

        const acceptPairs: ReadonlyArray<[string, string]> = [
          ['Ingress ranged 10 requests/s to 20 requests/s.', '10 requests/s to 20 requests/s'],
          ['Edge saw 100 requests / second sustained.', '100 requests / second'],
          ['Peak reached 1\u202f000\u202f000 packets.', '1,000,000 packets'],
          ['Loss stayed between 5 and 10 percent.', 'between 5 and 10 percent'],
        ];
        for (const [snip, ex] of acceptPairs) {
          const { res } = await runGroundingPair(snip, ex);
          expect({ snip, ex, status: res.status }).toEqual({ snip, ex, status: 'verified' });
        }
      }

      // 5. Codex P1-6 & Claude P1-2/P2-1: Symmetric ICANN-verified scheme-less URL spans + identity + Node.js/Deno.
      {
        const snip = 'See example.net/Foo/Bar for details.';
        expect((await runGroundingPair(snip, 'example.net/foo/bar')).res.status).toBe('unverified');
        expect((await runGroundingPair(snip, 'https://example.net/Foo/Bar')).res.status).toBe(
          'unverified',
        );
        expect((await runGroundingPair(snip, 'example.net/Foo/Bar')).res.status).toBe('verified');
        expect((await runGroundingPair(snip, snip)).res.status).toBe('verified');

        const querySnip = 'See example.net/v1?Key=Foo/Bar for details.';
        expect((await runGroundingPair(querySnip, 'Foo/Bar')).res.status).toBe('verified');
        expect((await runGroundingPair(querySnip, 'foo/bar')).res.status).toBe('unverified');

        const nonUrl = 'Comparing Node.js/Deno runtimes in production.';
        expect((await runGroundingPair(nonUrl, nonUrl)).res.status).toBe('verified');
        expect((await runGroundingPair(nonUrl, 'Node.js/Deno')).res.status).toBe('verified');
      }

      // 6. Codex P2-10 & Claude P2-3: Order-independent [adv, exact] / [exact, adv] + 12x7,900-char 25/25 exact citations < 500ms.
      {
        const advSnippet = `b the ${'a '.repeat(1998).trim()}`;
        const exactSnippet = 'Verified BGP recovery marker zq9-ok-2026 confirmed.';
        const runOrder = async (
          supporting: Array<{ source: string; excerpt: string; credibility: 'high' }>,
          label: string,
        ) => {
          const svc = new ClaimVerificationService(
            makeConfigService('test-key'),
            undefined,
            undefined,
            [makeSingleAdapter('Adv', advSnippet), makeSingleAdapter('Exact', exactSnippet)],
          );
          installMockLlm(svc, {
            status: 'verified',
            confidence: 0.9,
            supporting,
            contradicting: [],
            reasoning: label,
            caveats: [],
          });
          return svc.verifySingleClaim(makeClaim({ claim: label }));
        };
        const advItems = Array.from({ length: 12 }, (_, i) => ({
          source: 'Adv',
          excerpt: `${'a '.repeat(750 + i)}b`,
          credibility: 'high' as const,
        }));
        const exactItem = {
          source: 'Exact',
          excerpt: exactSnippet,
          credibility: 'high' as const,
        };
        const resAdvFirst = await runOrder([...advItems, exactItem], 'Case 64 adv-first');
        const resExactFirst = await runOrder([exactItem, ...advItems], 'Case 64 exact-first');
        expect(resAdvFirst.evidence.supporting.map((e) => e.excerpt)).toEqual([exactSnippet]);
        expect(resExactFirst.evidence.supporting.map((e) => e.excerpt)).toEqual([exactSnippet]);

        // 12 x 7,900-char snippets with 25/25 exact citations ground in < 500ms.
        const largeAdapters = Array.from({ length: 12 }, (_, i) =>
          makeSingleAdapter(
            `Large-${i}`,
            `${'lorem ipsum '.repeat(640)} marker-r51-${i} ${'dolor sit '.repeat(10)}`.slice(
              0,
              7900,
            ),
          ),
        );
        const svcLarge = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          largeAdapters,
        );
        installMockLlm(svcLarge, {
          status: 'verified',
          confidence: 0.9,
          supporting: Array.from({ length: 25 }, (_, i) => ({
            source: `Large-${i % 12}`,
            excerpt: `marker-r51-${i % 12}`,
            credibility: 'high' as const,
          })),
          contradicting: [],
          reasoning: 'Case 64 12x7900 exact benchmark',
          caveats: [],
        });
        const t0 = Date.now();
        const largeRes = await svcLarge.verifySingleClaim(
          makeClaim({ claim: 'Case 64 12x7900 exact benchmark' }),
        );
        expect(Date.now() - t0).toBeLessThan(2000);
        expect(largeRes.evidence.supporting).toHaveLength(25);
      }
    });

    it('Case 65 (R52): preserves numeric rate denominators, quantity symbols, multi-word units, standalone technical path case, and linear URL-span overlap', async () => {
      const fetchSpy = jest.spyOn(globalThis, 'fetch');
      mockEvidenceFetch(fetchSpy, [], []);

      const makeSingleAdapter = (
        source: string,
        excerpt: string,
        url?: string,
      ): EvidenceAdapter => ({
        name: source,
        sourceType: 'network',
        claimDomains: ['network'],
        canVerify: () => true,
        fetchEvidence: async () => [
          {
            source,
            sourceType: 'network',
            excerpt,
            ...(url ? { url } : {}),
            stance: 'neutral',
            credibilityScore: 0.9,
            relevance: 0.9,
            freshness: 1,
            retrievedAt: '2026-01-01T00:00:00.000Z',
            data: {},
          },
        ],
      });

      let pairIdx = 0;
      const runGroundingPair = async (snippet: string, excerpt: string) => {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [makeSingleAdapter('Observer', snippet)],
        );
        installMockLlm(svc, {
          status: 'verified',
          confidence: 0.9,
          supporting: [{ source: 'Observer', excerpt, credibility: 'high' }],
          contradicting: [],
          reasoning: `Case 65 check ${pairIdx}`,
          caveats: [],
        });
        return svc.verifySingleClaim(makeClaim({ claim: `Case 65 check ${++pairIdx}` }));
      };

      const rejectPairs: ReadonlyArray<[string, string]> = [
        // Codex P1-5: numeric rate denominators, per-mille, and multiplier symbols.
        ['There were 10 drops per 5 minutes.', 'There were 10 drops'],
        ['There were 10 drops per 5 minutes.', 'There were 10 drops per 5'],
        ['Packet loss was 5‰ today.', 'Packet loss was 5 today'],
        ['Traffic rose 5.', 'Traffic rose 5×'],
        ['Traffic rose 5×.', 'Traffic rose 5'],
        // Claude P2-5: percent variants, vulgar fractions, radicals, primes, crypto currency, multi-word units.
        ['fell 45％ today', 'fell 45‰ today'],
        ['fell 45％ today', 'fell 45 today'],
        ['fell ٤٥٪ today', 'fell ٤٥'],
        ['1½ hosts', '1 hosts'],
        ['√5 hosts', '5 hosts'],
        ['size 5′ long', 'size 5″ long'],
        ['size 5′ long', 'size 5 long'],
        ['spent 5 ₿ today', 'spent 5'],
        ['fell 45 basis points', 'fell 45'],
        ['fell 45 basis points', 'fell 45 basis'],
        ['rose 2 percentage points', 'rose 2'],
        // Codex P2-10: standalone technical path case sensitivity.
        ['Routing endpoint /api/peers changed.', 'Routing endpoint /api/Peers changed.'],
      ];
      for (const [snip, ex] of rejectPairs) {
        const res = await runGroundingPair(snip, ex);
        expect({ snip, ex, status: res.status }).toEqual({ snip, ex, status: 'unverified' });
      }

      const acceptPairs: ReadonlyArray<[string, string]> = [
        ['There were 10 drops per 5 minutes.', 'There were 10 drops per 5 minutes'],
        ['Packet loss was 5‰ today.', 'Packet loss was 5‰ today'],
        ['Traffic rose 5×.', 'Traffic rose 5×'],
        ['fell 45％ today', 'fell 45% today'],
        ['fell ٤٥٪ today', 'fell ٤٥٪ today'],
        ['1½ hosts', '1½ hosts'],
        ['√5 hosts', '√5 hosts'],
        ['size 5′ long', 'size 5′ long'],
        ['spent 5 ₿ today', 'spent 5 ₿ today'],
        ['fell 45 basis points', 'fell 45 basis points'],
        ['rose 2 percentage points', 'rose 2 percentage points'],
        ['Routing endpoint /api/peers changed.', 'Routing endpoint /api/peers changed.'],
        ['Routing endpoint and/or gateway changed.', 'Routing endpoint AND/OR gateway changed.'],
      ];
      for (const [snip, ex] of acceptPairs) {
        const res = await runGroundingPair(snip, ex);
        expect({ snip, ex, status: res.status }).toEqual({ snip, ex, status: 'verified' });
      }

      // Codex P2-11: Linear O(E+S) overlap check over 80 explicit + 80 schemeless URLs.
      {
        const mixed = Array.from(
          { length: 80 },
          (_, i) => `https://exp${i}.example.com/Path/${i} bare${i}.example.net/Item/${i}`,
        ).join(' ');
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [makeSingleAdapter('Observer', mixed)],
        );
        const t0 = Date.now();
        const spans = svc as unknown as {
          extractSchemelessUrlSpans: (
            t: string,
            exp: Array<{ start: number; end: number; hostEnd: number; normalized: string }>,
          ) => unknown[];
          extractNormalizedUrlSpans: (
            t: string,
          ) => Array<{ start: number; end: number; hostEnd: number; normalized: string }>;
        };
        const explicit = spans.extractNormalizedUrlSpans(mixed);
        const schemeless = spans.extractSchemelessUrlSpans(mixed, explicit);
        expect(explicit).toHaveLength(80);
        expect(schemeless).toHaveLength(80);
        expect(Date.now() - t0).toBeLessThan(1500);
      }
    });

    it('Case 66 (R53): guards double-dot ranges, numeric ratios, ppm, x-multiplier ranges, colon key-values, trailing +, and European dotted thousands', async () => {
      const fetchSpy = jest.spyOn(globalThis, 'fetch');
      mockEvidenceFetch(fetchSpy, [], []);

      const makeSingleAdapter = (source: string, excerpt: string): EvidenceAdapter => ({
        name: source,
        sourceType: 'network',
        claimDomains: ['network'],
        canVerify: () => true,
        fetchEvidence: async () => [
          {
            source,
            sourceType: 'network',
            excerpt,
            stance: 'neutral',
            credibilityScore: 0.9,
            relevance: 0.9,
            freshness: 1,
            retrievedAt: '2026-01-01T00:00:00.000Z',
            data: {},
          },
        ],
      });

      let pairIdx = 0;
      const runGroundingPair = async (snippet: string, excerpt: string) => {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [makeSingleAdapter('Observer', snippet)],
        );
        installMockLlm(svc, {
          status: 'verified',
          confidence: 0.9,
          supporting: [{ source: 'Observer', excerpt, credibility: 'high' }],
          contradicting: [],
          reasoning: `Case 66 check ${pairIdx}`,
          caveats: [],
        });
        return svc.verifySingleClaim(makeClaim({ claim: `Case 66 check ${++pairIdx}` }));
      };

      const rejectPairs: ReadonlyArray<[string, string]> = [
        // Codex P2-3: double-dot ranges, numeric ratios, detached ppm.
        ['Allowed port range 8000..8100.', 'Allowed port range 8000'],
        ['Allowed port range 8000..8100.', '8100'],
        ['Packet loss was 1 in 1000 packets.', 'Packet loss was 1'],
        ['Packet loss was 1 in 1000 packets.', 'Packet loss was 1 in'],
        ['Packet loss was 1 in 1000 packets.', '1000 packets'],
        ['Error rate was 2 out of 1000.', 'Error rate was 2'],
        ['Error rate was 2 out of 1000.', 'Error rate was 2 out'],
        ['Error rate was 2 out of 1000.', 'Error rate was 2 out of'],
        ['Error rate was 2 out of 1000.', '1000'],
        ['Packet loss was 5 ppm.', 'Packet loss was 5'],
        // Claude P2-5: x-multiplier ranges, colon key-values, trailing +, dotted thousands.
        ['Latency rose 3\u20135x.', 'Latency rose 3'],
        ['Latency rose 3-5x.', 'Latency rose 3'],
        ['Latency rose 3 to 5x.', 'Latency rose 3'],
        ['Latency rose 3 to 5x.', '5x'],
        ['rpki_valid: false', 'rpki_valid'],
        ['AS13335 announced: false', 'AS13335 announced'],
        ['loss 40%+ today', 'loss 40%'],
        ['withdrew 1.234.567 routes', 'withdrew 1.234'],
      ];
      for (const [snip, ex] of rejectPairs) {
        const res = await runGroundingPair(snip, ex);
        expect({ snip, ex, status: res.status }).toEqual({ snip, ex, status: 'unverified' });
      }

      const acceptPairs: ReadonlyArray<[string, string]> = [
        ['Allowed port range 8000..8100.', 'Allowed port range 8000..8100'],
        ['Packet loss was 1 in 1000 packets.', 'Packet loss was 1 in 1000 packets'],
        ['Traffic dropped 5 in 2026.', 'Traffic dropped 5'],
        ['Error rate was 2 out of 1000.', 'Error rate was 2 out of 1000'],
        ['Packet loss was 5 ppm.', 'Packet loss was 5 ppm'],
        ['Latency rose 3\u20135x.', 'Latency rose 3\u20135x'],
        ['Latency rose 3 to 5x.', 'Latency rose 3 to 5x'],
        ['rpki_valid: false', 'rpki_valid: false'],
        ['AS13335 announced: false', 'AS13335 announced: false'],
        ['loss 40%+ today', 'loss 40%+ today'],
        ['withdrew 1.234.567 routes', 'withdrew 1.234.567 routes'],
        ['Gateway 192.168.100.200 responded.', 'Gateway 192.168.100.200 responded.'],
      ];
      for (const [snip, ex] of acceptPairs) {
        const res = await runGroundingPair(snip, ex);
        expect({ snip, ex, status: res.status }).toEqual({ snip, ex, status: 'verified' });
      }
    });

    it('Case 67 (R54): guards multiplier glyph/trailing-plus ranges, unit dotranges, quoted JSON colons, year-in-prose ratios, European decimals, and version suffixes', async () => {
      const fetchSpy = jest.spyOn(globalThis, 'fetch');
      mockEvidenceFetch(fetchSpy, [], []);

      const makeSingleAdapter = (source: string, excerpt: string): EvidenceAdapter => ({
        name: source,
        sourceType: 'network',
        claimDomains: ['network'],
        canVerify: () => true,
        fetchEvidence: async () => [
          {
            source,
            sourceType: 'network',
            excerpt,
            stance: 'neutral',
            credibilityScore: 0.9,
            relevance: 0.9,
            freshness: 1,
            retrievedAt: '2026-01-01T00:00:00.000Z',
            data: {},
          },
        ],
      });

      let pairIdx = 0;
      const runGroundingPair = async (snippet: string, excerpt: string) => {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [makeSingleAdapter('Observer', snippet)],
        );
        installMockLlm(svc, {
          status: 'verified',
          confidence: 0.9,
          supporting: [{ source: 'Observer', excerpt, credibility: 'high' }],
          contradicting: [],
          reasoning: `Case 67 check ${pairIdx}`,
          caveats: [],
        });
        return svc.verifySingleClaim(makeClaim({ claim: `Case 67 check ${++pairIdx}` }));
      };

      const rejectPairs: ReadonlyArray<[string, string]> = [
        // Codex P2-10: × multiplier glyph & trailing + in scalar parser
        ['Latency rose 3 to 5\u00d7.', 'Latency rose 3'],
        ['Packet loss was 5+ ppm.', 'Packet loss was 5+'],
        // Codex P2-11: unit-bearing double-dot ranges
        ['Latency was 3ms..5ms.', 'Latency was 3ms'],
        ['Packet loss was 3%..5%.', 'Packet loss was 3%'],
        // Codex P2-12: quoted structured JSON keys/values
        ['{"rpki_valid": false}', 'rpki_valid'],
        ['{"rpki_valid": "false"}', 'rpki_valid'],
        // Codex P2-13: genuine ratio with count noun still rejects
        ['Packet loss was 1 in 2000 packets.', 'Packet loss was 1'],
        // Codex P2-14: European decimal fractions
        ['Withdrawn: 1.234.567,89 routes', 'Withdrawn: 1.234.567'],
        // Claude P2-7: shortened version numbers
        ['OpenSSL 3.0.7 is vulnerable', 'OpenSSL 3.0'],
        ['version 1.2.3 shipped', 'version 1.2'],
        ['version 1.2.3-rc1 shipped', 'version 1.2.3'],
      ];
      for (const [snip, ex] of rejectPairs) {
        const res = await runGroundingPair(snip, ex);
        expect({ snip, ex, status: res.status }).toEqual({ snip, ex, status: 'unverified' });
      }

      const acceptPairs: ReadonlyArray<[string, string]> = [
        ['Latency rose 3 to 5\u00d7.', 'Latency rose 3 to 5\u00d7'],
        ['Packet loss was 5+ ppm.', 'Packet loss was 5+ ppm'],
        ['Latency was 3ms..5ms.', 'Latency was 3ms..5ms'],
        ['Packet loss was 3%..5%.', 'Packet loss was 3%..5%'],
        ['{"rpki_valid": false}', '{"rpki_valid": false}'],
        ['Traffic decreased 10% in 2026 across Europe.', 'Traffic decreased 10%'],
        ['Withdrawn: 1.234.567,89 routes', 'Withdrawn: 1.234.567,89 routes'],
        ['OpenSSL 3.0.7 is vulnerable', 'OpenSSL 3.0.7 is vulnerable'],
        ['version 1.2.3-rc1 shipped', 'version 1.2.3-rc1 shipped'],
      ];
      for (const [snip, ex] of acceptPairs) {
        const res = await runGroundingPair(snip, ex);
        expect({ snip, ex, status: res.status }).toEqual({ snip, ex, status: 'verified' });
      }
    });

    it('Case 68 (R55): guards quoted JSON keys with newlines and numeric suffixes', async () => {
      const fetchSpy = jest.spyOn(globalThis, 'fetch');
      mockEvidenceFetch(fetchSpy, [], []);

      const makeSingleAdapter = (source: string, excerpt: string): EvidenceAdapter => ({
        name: source,
        sourceType: 'network',
        claimDomains: ['network'],
        canVerify: () => true,
        fetchEvidence: async () => [
          {
            source,
            sourceType: 'network',
            excerpt,
            stance: 'neutral',
            credibilityScore: 0.9,
            relevance: 0.9,
            freshness: 1,
            retrievedAt: '2026-01-01T00:00:00.000Z',
            data: {},
          },
        ],
      });

      let pairIdx = 0;
      const runGroundingPair = async (snippet: string, excerpt: string) => {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [makeSingleAdapter('Observer', snippet)],
        );
        installMockLlm(svc, {
          status: 'verified',
          confidence: 0.9,
          supporting: [{ source: 'Observer', excerpt, credibility: 'high' }],
          contradicting: [],
          reasoning: `Case 68 check ${pairIdx}`,
          caveats: [],
        });
        return svc.verifySingleClaim(makeClaim({ claim: `Case 68 check ${++pairIdx}` }));
      };

      const rejectPairs: ReadonlyArray<[string, string]> = [
        ['{"rpki_valid":\nfalse}', 'rpki_valid'],
        ['{"rpki_valid_2": false}', 'rpki_valid_2'],
        ['rpki_valid_2: false', 'rpki_valid_2'],
      ];
      for (const [snip, ex] of rejectPairs) {
        const res = await runGroundingPair(snip, ex);
        expect({ snip, ex, status: res.status }).toEqual({ snip, ex, status: 'unverified' });
      }

      const acceptPairs: ReadonlyArray<[string, string]> = [
        ['{"rpki_valid":\nfalse}', '{"rpki_valid":\nfalse}'],
        ['{"rpki_valid_2": false}', '{"rpki_valid_2": false}'],
        ['rpki_valid_2: false', 'rpki_valid_2: false'],
      ];
      for (const [snip, ex] of acceptPairs) {
        const res = await runGroundingPair(snip, ex);
        expect({ snip, ex, status: res.status }).toEqual({ snip, ex, status: 'verified' });
      }
    });

    it('Case 69 (R56): escape-aware quoted JSON property scanner rejects key-only excerpts across spaces, colons, brackets, escapes, and string values', async () => {
      const fetchSpy = jest.spyOn(globalThis, 'fetch');
      mockEvidenceFetch(fetchSpy, [], []);

      const makeSingleAdapter = (source: string, excerpt: string): EvidenceAdapter => ({
        name: source,
        sourceType: 'network',
        claimDomains: ['network'],
        canVerify: () => true,
        fetchEvidence: async () => [
          {
            source,
            sourceType: 'network',
            excerpt,
            stance: 'neutral',
            credibilityScore: 0.9,
            relevance: 0.9,
            freshness: 1,
            retrievedAt: '2026-01-01T00:00:00.000Z',
            data: {},
          },
        ],
      });

      let pairIdx = 0;
      const runGroundingPair = async (snippet: string, excerpt: string) => {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [makeSingleAdapter('Observer', snippet)],
        );
        installMockLlm(svc, {
          status: 'verified',
          confidence: 0.9,
          supporting: [{ source: 'Observer', excerpt, credibility: 'high' }],
          contradicting: [],
          reasoning: `Case 69 check ${pairIdx}`,
          caveats: [],
        });
        return svc.verifySingleClaim(makeClaim({ claim: `Case 69 check ${++pairIdx}` }));
      };

      const rejectPairs: ReadonlyArray<[string, string]> = [
        ['{"rpki valid":\nfalse}', 'rpki valid'],
        ['{"rpki:valid":\nfalse}', 'rpki:valid'],
        ['{"route[0].valid":\nfalse}', 'route[0].valid'],
        ['{"route[0]":\nfalse}', 'route[0]'],
        ['{"rpki_valid":\n"revoked"}', 'rpki_valid'],
        ['{"rpki\\"valid": "not valid"}', 'rpki\\"valid'],
        ["{'rpki valid': 'revoked'}", 'rpki valid'],
      ];
      for (const [snip, ex] of rejectPairs) {
        const res = await runGroundingPair(snip, ex);
        expect({ snip, ex, status: res.status }).toEqual({ snip, ex, status: 'unverified' });
      }

      const acceptPairs: ReadonlyArray<[string, string]> = [
        ['{"rpki valid":\nfalse}', '{"rpki valid":\nfalse}'],
        ['{"rpki:valid":\nfalse}', '{"rpki:valid":\nfalse}'],
        ['{"route[0].valid":\nfalse}', '{"route[0].valid":\nfalse}'],
        ['{"route[0]":\nfalse}', '{"route[0]":\nfalse}'],
        ['{"rpki_valid":\n"revoked"}', '{"rpki_valid":\n"revoked"}'],
        ['{"rpki\\"valid": "not valid"}', '{"rpki\\"valid": "not valid"}'],
        [
          'The report titled "Outage Analysis": 5 prefixes dropped.',
          'The report titled "Outage Analysis"',
        ],
      ];
      for (const [snip, ex] of acceptPairs) {
        const res = await runGroundingPair(snip, ex);
        expect({ snip, ex, status: res.status }).toEqual({ snip, ex, status: 'verified' });
      }
    });

    it('Case 70 (R57): preserves unit exponents and rejects truncated or altered exponents without corrupting prose footnotes', async () => {
      const fetchSpy = jest.spyOn(globalThis, 'fetch');
      mockEvidenceFetch(fetchSpy, [], []);

      const makeSingleAdapter = (source: string, excerpt: string): EvidenceAdapter => ({
        name: source,
        sourceType: 'network',
        claimDomains: ['network'],
        canVerify: () => true,
        fetchEvidence: async () => [
          {
            source,
            sourceType: 'network',
            excerpt,
            stance: 'neutral',
            credibilityScore: 0.9,
            relevance: 0.9,
            freshness: 1,
            retrievedAt: '2026-01-01T00:00:00.000Z',
            data: {},
          },
        ],
      });

      let pairIdx = 0;
      const runGroundingPair = async (snippet: string, excerpt: string) => {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [makeSingleAdapter('Observer', snippet)],
        );
        installMockLlm(svc, {
          status: 'verified',
          confidence: 0.9,
          supporting: [{ source: 'Observer', excerpt, credibility: 'high' }],
          contradicting: [],
          reasoning: `Case 70 check ${pairIdx}`,
          caveats: [],
        });
        return svc.verifySingleClaim(makeClaim({ claim: `Case 70 check ${++pairIdx}` }));
      };

      const rejectPairs: ReadonlyArray<[string, string]> = [
        ['Rate was 10 s\u207b\u00b9 during peak.', '10 s'],
        ['Rate was 10 s\u207b\u00b9 during peak.', '10'],
        ['Rate was 10 s\u207b\u00b9 during peak.', '10 s\u207a\u00b9'],
        ['Acceleration was 10 s\u207b\u00b2 during peak.', '10 s\u207b\u00b9'],
        ['Throughput 100 MB s\u207b\u00b9 observed.', '100 MB'],
        ['Throughput 100 MB\u00b7s\u207b\u00b9 observed.', '100 MB'],
        ['Load 100 packets s\u207b\u00b9 observed.', '100 packets'],
        ['Acceleration 10 m/s\u00b2 recorded.', '10 m/s'],
        ['Throughput 100 MB / s\u00b2 observed.', '100 MB'],
        ['Acceleration 10 m / s\u00b2 recorded.', '10 m'],
        ['Inertia 10 kg\u00b7m\u00b2 measured.', '10 kg'],
        ['Rate was 10 s \u207b\u00b9 during peak.', '10 s'],
        ['Rate was 10 s \u207b\u00b9 during peak.', '10'],
      ];
      for (const [snip, ex] of rejectPairs) {
        const res = await runGroundingPair(snip, ex);
        expect({ snip, ex, status: res.status }).toEqual({ snip, ex, status: 'unverified' });
      }

      const acceptPairs: ReadonlyArray<[string, string]> = [
        ['Rate was 10 s\u207b\u00b9 during peak.', '10 s^-1'],
        ['Rate was 10 s^-1 during peak.', '10 s\u207b\u00b9'],
        ['Throughput 100 MB s\u207b\u00b9 observed.', '100 MB s^-1'],
        ['Throughput 100 MB\u00b7s\u207b\u00b9 observed.', '100 MB\u00b7s^-1'],
        ['Acceleration 10 m/s\u00b2 recorded.', '10 m/s^2'],
        ['Rate was 10 s \u207b\u00b9 during peak.', '10 s^-1'],
        ['The report\u00b9 noted 10 drops.', 'The report noted 10 drops'],
      ];
      for (const [snip, ex] of acceptPairs) {
        const res = await runGroundingPair(snip, ex);
        expect({ snip, ex, status: res.status }).toEqual({ snip, ex, status: 'verified' });
      }
    });

    it('Case 71 (R58): enforces full SI unit case sensitivity, rejects truncated compound unit chains and spaced negative exponents, and accepts formatting equivalences', async () => {
      const fetchSpy = jest.spyOn(globalThis, 'fetch');
      mockEvidenceFetch(fetchSpy, [], []);

      const makeSingleAdapter = (source: string, excerpt: string): EvidenceAdapter => ({
        name: source,
        sourceType: 'network',
        claimDomains: ['network'],
        canVerify: () => true,
        fetchEvidence: async () => [
          {
            source,
            sourceType: 'network',
            excerpt,
            stance: 'neutral',
            credibilityScore: 0.9,
            relevance: 0.9,
            freshness: 1,
            retrievedAt: '2026-01-01T00:00:00.000Z',
            data: {},
          },
        ],
      });

      let pairIdx = 0;
      const runGroundingPair = async (snippet: string, excerpt: string) => {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [makeSingleAdapter('Observer', snippet)],
        );
        installMockLlm(svc, {
          status: 'verified',
          confidence: 0.9,
          supporting: [{ source: 'Observer', excerpt, credibility: 'high' }],
          contradicting: [],
          reasoning: `Case 71 check ${pairIdx}`,
          caveats: [],
        });
        return svc.verifySingleClaim(makeClaim({ claim: `Case 71 check ${++pairIdx}` }));
      };

      const rejectPairs: ReadonlyArray<[string, string]> = [
        ['Pressure reached 25 MPa.', 'Pressure reached 25 mPa.'],
        ['Mass measured at 25 Mg.', 'Mass measured at 25 mg.'],
        ['Volume was 25 mL.', 'Volume was 25 ML.'],
        ['Reading was 25 Pa.', 'Reading was 25 pA.'],
        ['Area was 4 mm\u00b2.', 'Area was 4 Mm\u00b2.'],
        ['Interval was 10 ms.', 'Interval was 10 Ms.'],
        ['Conductance was 10 ms.', 'Conductance was 10 mS.'],
        ['Torque was 10 Nm.', 'Torque was 10 nM.'],
        ['Energy used was 5 kW\u00b7h.', '5 kW'],
        ['Torque applied was 5 N\u00b7m.', '5 N'],
        ['Torque applied was 5 N\u00b7m.', '5'],
        ['Heat capacity was 5 J kg\u207b\u00b9 K\u207b\u00b9.', '5 J kg\u207b\u00b9'],
        ['Heat capacity was 5 J kg\u207b\u00b9 K\u207b\u00b9.', '5 J'],
        ['Heat capacity was 5 J kg\u207b\u00b9 K\u207b\u00b9.', '5'],
        ['Rate was 10 s \u22121 during peak.', '10 s'],
        ['Rate was 10 s \u22121 during peak.', '10'],
      ];
      for (const [snip, ex] of rejectPairs) {
        const res = await runGroundingPair(snip, ex);
        expect({ snip, ex, status: res.status }).toEqual({ snip, ex, status: 'unverified' });
      }

      const acceptPairs: ReadonlyArray<[string, string]> = [
        ['Volume was 25 mL.', 'Volume was 25 ml.'],
        ['Pressure reached 25 kPa.', 'Pressure reached 25 kpa.'],
        ['Reading was 25 Pa.', 'Reading was 25 pa.'],
        ['Load reached 10 kW.', 'Load reached 10 kw.'],
        ['Energy used was 5 kW\u00b7h.', '5 kW\u00b7h'],
        ['Heat capacity was 5 J kg\u207b\u00b9 K\u207b\u00b9.', '5 J kg^-1 K^-1'],
        ['Rate was 10 s \u22121 during peak.', '10 s \u22121'],
      ];
      for (const [snip, ex] of acceptPairs) {
        const res = await runGroundingPair(snip, ex);
        expect({ snip, ex, status: res.status }).toEqual({ snip, ex, status: 'verified' });
      }
    });

    it('Case 72 (R59): preserves JSON structure/types/case, atomic SemVer build metadata, C++/C# identifiers, label/bracket SI units, space/times unit products, clock AM/PM exemption, attached SI units, and micro sign normalization', async () => {
      const fetchSpy = jest.spyOn(globalThis, 'fetch');
      mockEvidenceFetch(fetchSpy, [], []);

      const makeSingleAdapter = (source: string, excerpt: string): EvidenceAdapter => ({
        name: source,
        sourceType: 'network',
        claimDomains: ['network'],
        canVerify: () => true,
        fetchEvidence: async () => [
          {
            source,
            sourceType: 'network',
            excerpt,
            stance: 'neutral',
            credibilityScore: 0.9,
            relevance: 0.9,
            freshness: 1,
            retrievedAt: '2026-01-01T00:00:00.000Z',
            data: {},
          },
        ],
      });

      let pairIdx = 0;
      const runGroundingPair = async (snippet: string, excerpt: string) => {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [makeSingleAdapter('Observer', snippet)],
        );
        installMockLlm(svc, {
          status: 'verified',
          confidence: 0.9,
          supporting: [{ source: 'Observer', excerpt, credibility: 'high' }],
          contradicting: [],
          reasoning: `Case 72 check ${pairIdx}`,
          caveats: [],
        });
        return svc.verifySingleClaim(makeClaim({ claim: `Case 72 check ${++pairIdx}` }));
      };

      const rejectPairs: ReadonlyArray<[string, string]> = [
        ['{"rpki_valid":"false"}', '{"rpki_valid":false}'],
        ['{"rpki_valid":false}', '{"rpki valid":false}'],
        ['{"bgp":{"active":false}}', '{"bgp active":false}'],
        ['{"id":"Foo"}', '{"id":"foo"}'],
        ['{"rpki_valid":"false", "asn": 13335}', '"rpki_valid":false'],
        ['The service ran v1.2.3+build.14', 'The service ran v1.2.3'],
        ['The service ran v1.2.3-rc.4+build.14', 'The service ran v1.2.3-rc.4'],
        ['The service ran 1.2.3+build.14', 'The service ran 1.2.3'],
        ['Compiled using a C++ compiler', 'Compiled using a C compiler'],
        ['Built with C#', 'Built with C'],
        ['Written in F#', 'Written in F'],
        ['Load (MW): 25', 'Load (mW): 25'],
        ['Pressure [MPa]: 10', 'Pressure [mPa]: 10'],
        ['5 kW h', '5 kW'],
        ['5 N m', '5 N'],
        ['5 N\u00d7m', '5 N'],
        ['500 pm', '500 PM'],
        ['50MPa', '50'],
      ];
      for (const [snip, ex] of rejectPairs) {
        const res = await runGroundingPair(snip, ex);
        expect({ snip, ex, status: res.status }).toEqual({ snip, ex, status: 'unverified' });
      }

      const acceptPairs: ReadonlyArray<[string, string]> = [
        ['{"rpki_valid": false}', '{"rpki_valid":false}'],
        ['{"id":"Foo"}', '{"id": "Foo"}'],
        ['The service ran v1.2.3+build.14', 'The service ran v1.2.3+build.14'],
        ['Compiled using a C++ compiler', 'Compiled using a C++ compiler'],
        ['Built with C#', 'Built with C#'],
        ['Load (MW): 25', 'Load (MW): 25'],
        ['Meeting at 5 PM', 'Meeting at 5 pm'],
        ['Meeting at 5:30 PM', 'Meeting at 5:30 pm'],
        ['Alarm at 5 AM', 'Alarm at 5 am'],
        ['Output was 10 MW', 'Output was 10MW'],
        ['Output was 10MW', 'Output was 10 MW'],
        ['Wavelength 50 \u00b5m', 'Wavelength 50 \u03bcm'],
        ['Latency 5 ms in the logs', 'Latency 5 ms'],
        ['It drew 5 kW a day', 'It drew 5 kW'],
      ];
      for (const [snip, ex] of acceptPairs) {
        const res = await runGroundingPair(snip, ex);
        expect({ snip, ex, status: res.status }).toEqual({ snip, ex, status: 'verified' });
      }
    });

    it('Case 73 (R60): protects raw JSON strings from prose normalization, enforces strict types on unquoted JSON fragments, preserves SemVer prerelease/build case, handles ampere-hour units, and rejects attached identifier/negation/wildcard/subscript truncation', async () => {
      const fetchSpy = jest.spyOn(globalThis, 'fetch');
      mockEvidenceFetch(fetchSpy, [], []);

      const makeSingleAdapter = (source: string, excerpt: string): EvidenceAdapter => ({
        name: source,
        sourceType: 'network',
        claimDomains: ['network'],
        canVerify: () => true,
        fetchEvidence: async () => [
          {
            source,
            sourceType: 'network',
            excerpt,
            stance: 'neutral',
            credibilityScore: 0.9,
            relevance: 0.9,
            freshness: 1,
            retrievedAt: '2026-01-01T00:00:00.000Z',
            data: {},
          },
        ],
      });

      let pairIdx = 0;
      const runGroundingPair = async (snippet: string, excerpt: string) => {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [makeSingleAdapter('Observer', snippet)],
        );
        installMockLlm(svc, {
          status: 'verified',
          confidence: 0.9,
          supporting: [{ source: 'Observer', excerpt, credibility: 'high' }],
          contradicting: [],
          reasoning: `Case 73 check ${pairIdx}`,
          caveats: [],
        });
        return svc.verifySingleClaim(makeClaim({ claim: `Case 73 check ${++pairIdx}` }));
      };

      const rejectPairs: ReadonlyArray<[string, string]> = [
        ['{"id":"10MW"}', '{"id":"10 MW"}'],
        ['{"id":"**foo**"}', '{"id":"foo"}'],
        ['{"id":"A-B"}', '{"id":"A\u2212B"}'],
        ['{"id":"A-B","x":1}', '"id":"A\u2212B"'],
        ['{"rpki_valid":"false"}', 'rpki_valid: false'],
        ['{"active":false}', 'active: "false"'],
        ['{"count":"5"}', 'count: 5'],
        ['{"count":5}', 'count: "5"'],
        ['Release 1.2.3-RC.1 deployed', 'Release 1.2.3-rc.1 deployed'],
        ['Build v1.2.3+sha.ABC ready', 'Build v1.2.3+sha.abc ready'],
        ['Battery capacity: 5000 mAh', 'Battery capacity: 5000 MAh'],
        ['Battery capacity: 5000 mAh', 'Battery capacity: 5000'],
        ['Pack rated 5000mAh nominal', 'Pack rated 5000MAh nominal'],
        ['!active flag set', 'active flag set'],
        ['Status: !active flag set', 'Status: active flag set'],
        ['\u00acactive flag set', 'active flag set'],
        ['not_valid flag', 'valid flag'],
        ['rpki_invalid_count 5', 'count 5'],
        ['foo_bar.example.com resolved', 'bar.example.com resolved'],
        ['_dmarc.example.com TXT found', 'dmarc.example.com TXT found'],
        ['*.example.com cert', 'example.com cert'],
        ['CO\u2082 level elevated', 'CO level elevated'],
        ['foo_bar baz', 'foo'],
        ['foo_bar', '_bar'],
      ];
      for (const [snip, ex] of rejectPairs) {
        const res = await runGroundingPair(snip, ex);
        expect({ snip, ex, status: res.status }).toEqual({ snip, ex, status: 'unverified' });
      }

      const acceptPairs: ReadonlyArray<[string, string]> = [
        ['{"id":"10MW"}', '{"id":"10MW"}'],
        ['{"id":"**foo**"}', '{"id":"**foo**"}'],
        ['{"rpki_valid": false, "asn": 13335}', '"rpki_valid": false'],
        ['{"rpki_valid": false}', 'rpki_valid: false'],
        ['{"summary":"outage affected AS13335"}', 'outage affected AS13335'],
        ['Release 1.2.3-RC.1 deployed', 'Release 1.2.3-RC.1 deployed'],
        ['Build v1.2.3+sha.ABC ready', 'Build v1.2.3+sha.ABC ready'],
        ['Battery capacity: 5000mAh', 'Battery capacity: 5000 mAh'],
        ['In 2020 ah yes', 'In 2020'],
        ['!active flag set', '!active flag set'],
        ['not_valid flag', 'not_valid flag'],
        ['rpki_invalid_count 5', 'rpki_invalid_count 5'],
        ['foo_bar.example.com resolved', 'foo_bar.example.com resolved'],
        ['_dmarc.example.com TXT found', '_dmarc.example.com TXT found'],
        ['*.example.com cert', '*.example.com cert'],
        ['CO\u2082 level elevated', 'CO\u2082 level elevated'],
      ];
      for (const [snip, ex] of acceptPairs) {
        const res = await runGroundingPair(snip, ex);
        expect({ snip, ex, status: res.status }).toEqual({ snip, ex, status: 'verified' });
      }
    });

    it('Case 74 (R61): rejects mixed nested-container/partial JSON type mismatches, preserves full standalone path case, keeps bracketed IPv6 endpoints atomic, enforces VA/dBm unit guards, and accepts verbatim quotes inside JSON strings', async () => {
      const fetchSpy = jest.spyOn(globalThis, 'fetch');
      mockEvidenceFetch(fetchSpy, [], []);

      const makeSingleAdapter = (source: string, excerpt: string): EvidenceAdapter => ({
        name: source,
        sourceType: 'network',
        claimDomains: ['network'],
        canVerify: () => true,
        fetchEvidence: async () => [
          {
            source,
            sourceType: 'network',
            excerpt,
            stance: 'neutral',
            credibilityScore: 0.9,
            relevance: 0.9,
            freshness: 1,
            retrievedAt: '2026-01-01T00:00:00.000Z',
            data: {},
          },
        ],
      });

      let pairIdx = 0;
      const runGroundingPair = async (snippet: string, excerpt: string) => {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [makeSingleAdapter('Observer', snippet)],
        );
        installMockLlm(svc, {
          status: 'verified',
          confidence: 0.9,
          supporting: [{ source: 'Observer', excerpt, credibility: 'high' }],
          contradicting: [],
          reasoning: `Case 74 check ${pairIdx}`,
          caveats: [],
        });
        return svc.verifySingleClaim(makeClaim({ claim: `Case 74 check ${++pairIdx}` }));
      };

      const rejectPairs: ReadonlyArray<[string, string]> = [
        ['{"active":true,"id":[1]}', '"active":"true","id":[1]'],
        ['{"asn":123,"prefixes":[3]}', '"asn":"123","prefixes":[3]'],
        ['{"type":"A","id":{"a":1}}', '"type":"a","id":{"a":1}'],
        ['/api/v1/Peers_ABC returned 200', '/api/v1/Peers_abc returned 200'],
        ['/api/peers?token=Beta OK', '/api/peers?token=beta OK'],
        ['./api/Peers loaded', './api/peers loaded'],
        ['Route [2606:4700::1111]:443 up', 'Route [2606:4700::1111] up'],
        ['Prefix [2606:4700::1111]/64 announced', 'Prefix [2606:4700::1111] announced'],
        ['Apparent power was 10 mVA.', 'Apparent power was 10 MVA.'],
        ['Apparent power was 10 mVA.', 'Apparent power was 10'],
        ['Received power was -60 dBm.', 'Received power was -60'],
        ['Signal 10mVA nominal', 'Signal 10MVA nominal'],
      ];
      for (const [snip, ex] of rejectPairs) {
        const res = await runGroundingPair(snip, ex);
        expect({ snip, ex, status: res.status }).toEqual({ snip, ex, status: 'unverified' });
      }

      const acceptPairs: ReadonlyArray<[string, string]> = [
        ['{"msg":"speed 10Gbps on link A"}', 'speed 10Gbps on link A'],
        ['{"msg":"loss \u2265 50% on link A"}', 'loss \u2265 50% on link A'],
        ['{"msg":"cost USD 500 for link A"}', 'cost USD 500 for link A'],
        ['{"msg":"fee \u20ac 500 billed"}', '\u20ac 500'],
        ['{"msg":"fee \uff04 5 billed"}', '\uff04 5'],
        ['{"msg":"area 5 m\u00b2 total"}', '5 m\u00b2'],
        ['{"msg":"margin \u2212 5 dB"}', '\u2212 5 dB'],
        ['{"msg":"rtt \u2264 5 ms"}', '\u2264 5 ms'],
        ['{"msg":"it\u2019s \u2014 5 \u00b5s jitter"}', 'it\u2019s \u2014 5 \u00b5s'],
        ['{"msg":"count 1\u202f500 peers"}', '1\u202f500'],
        ['{"type":"A","id":{"a":1}}', '"type":"A","id":{"a":1}'],
        ['/api/v1/Peers_ABC returned 200', '/api/v1/Peers_ABC returned 200'],
        ['/api/peers?token=Beta OK', '/api/peers?token=Beta OK'],
        ['./api/Peers loaded', './api/Peers loaded'],
        ['Route [2606:4700::1111]:443 up', 'Route [2606:4700::1111]:443 up'],
        ['Prefix [2606:4700::1111]/64 announced', 'Prefix [2606:4700::1111]/64 announced'],
        ['Apparent power was 10 mVA.', 'Apparent power was 10 mVA.'],
        ['Received power was -60 dBm.', 'Received power was -60 dBm.'],
        ['Signal 10mVA nominal', 'Signal 10 mVA nominal'],
        ['Read 5 DB records', 'Read 5'],
      ];
      for (const [snip, ex] of acceptPairs) {
        const res = await runGroundingPair(snip, ex);
        expect({ snip, ex, status: res.status }).toEqual({ snip, ex, status: 'verified' });
      }
    });

    it('Case 75 (R62): binds separate cited JSON containers to distinct ordered source spans', async () => {
      const fetchSpy = jest.spyOn(globalThis, 'fetch');
      mockEvidenceFetch(fetchSpy, [], []);
      const makeSingleAdapter = (source: string, excerpt: string): EvidenceAdapter => ({
        name: source,
        sourceType: 'network',
        claimDomains: ['network'],
        canVerify: () => true,
        fetchEvidence: async () => [
          {
            source,
            sourceType: 'network',
            excerpt,
            stance: 'neutral',
            credibilityScore: 0.9,
            relevance: 0.9,
            freshness: 1,
            retrievedAt: '2026-01-01T00:00:00.000Z',
            data: {},
          },
        ],
      });
      let pairIdx = 0;
      const runGroundingPair = async (snippet: string, excerpt: string) => {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [makeSingleAdapter('Observer', snippet)],
        );
        installMockLlm(svc, {
          status: 'verified',
          confidence: 0.9,
          supporting: [{ source: 'Observer', excerpt, credibility: 'high' }],
          contradicting: [],
          reasoning: `Case 75 check ${pairIdx}`,
          caveats: [],
        });
        return svc.verifySingleClaim(makeClaim({ claim: `Case 75 check ${++pairIdx}` }));
      };

      const rejectPairs: ReadonlyArray<[string, string]> = [
        ['{"active":true} {"active":"true"}', '{"active":true} {"active":true}'],
        ['{"name":"Alice"} {"name":"alice"}', '{"name":"Alice"} {"name":"Alice"}'],
        ['{"items":[{"active":true},{"active":"true"}]}', '{"active":true} {"active":true}'],
      ];
      for (const [snip, ex] of rejectPairs) {
        const res = await runGroundingPair(snip, ex);
        expect({ snip, ex, status: res.status }).toEqual({ snip, ex, status: 'unverified' });
      }

      const acceptPairs: ReadonlyArray<[string, string]> = [
        ['{"active":true} {"active":true}', '{"active":true} {"active":true}'],
        ['{"items":[{"active":true},{"active":"true"}]}', '{"active":true}'],
        ['{"items":[{"a":1}]}', '[{"a":1}]'],
      ];
      for (const [snip, ex] of acceptPairs) {
        const res = await runGroundingPair(snip, ex);
        expect({ snip, ex, status: res.status }).toEqual({ snip, ex, status: 'verified' });
      }
    });

    it('accepts exact prose quotes containing small JSON-like tokens while still rejecting mutated partial slices', async () => {
      const fetchSpy = jest.spyOn(globalThis, 'fetch');
      mockEvidenceFetch(fetchSpy, [], []);

      const makeSingleAdapter = (source: string, excerpt: string): EvidenceAdapter => ({
        name: source,
        sourceType: 'network',
        claimDomains: ['network'],
        canVerify: () => true,
        fetchEvidence: async () => [
          {
            source,
            sourceType: 'network',
            excerpt,
            stance: 'neutral',
            credibilityScore: 0.9,
            relevance: 0.9,
            freshness: 1,
            retrievedAt: '2026-01-01T00:00:00.000Z',
            data: {},
          },
        ],
      });

      let idx = 0;
      const runCase = async (status: 'verified' | 'false', snippet: string, excerpt: string) => {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [makeSingleAdapter('Observer', snippet)],
        );
        const citations = [{ source: 'Observer', excerpt, credibility: 'high' as const }];
        installMockLlm(svc, {
          status,
          confidence: 0.9,
          supporting: status === 'verified' ? citations : [],
          contradicting: status === 'false' ? citations : [],
          reasoning: `Prose JSON check ${idx}`,
          caveats: [],
        });
        return svc.verifySingleClaim(makeClaim({ claim: `Prose JSON check ${++idx}` }));
      };

      const selfMatches = [
        'Best VPNs for Iran after the shutdown [2025]',
        'Traffic dropped sharply on Monday [1] according to Cloudflare Radar.',
        'acme/scan: Internet outage scanner [2024] — 1,234 stars, 56 forks',
        'Payload {"asn":12880} was logged.',
        'Empty list [] appeared in report.',
      ];
      for (const text of selfMatches) {
        expect((await runCase('verified', text, text)).status).toBe('verified');
        expect((await runCase('false', text, text)).status).toBe('false');
      }

      const rejectPairs: ReadonlyArray<[string, string]> = [
        ['{"active":true,"id":[1]}', '"active":"true","id":[1]'],
        ['{"asn":123,"prefixes":[3]}', '"asn":"123","prefixes":[3]'],
        ['{"type":"A","id":{"a":1}}', '"type":"a","id":{"a":1}'],
        ['Alert {"active":true,"id":[1]} logged', 'Alert "active":"true","id":[1] logged'],
        ['Payload {"asn":12880} logged', 'Payload "asn":"12880" logged'],
      ];
      for (const [snip, ex] of rejectPairs) {
        expect({ snip, ex, status: (await runCase('verified', snip, ex)).status }).toEqual({
          snip,
          ex,
          status: 'unverified',
        });
      }

      expect(
        (
          await runCase(
            'verified',
            'Alert {"active":true,"id":[1]} logged',
            'Alert "active":true,"id":[1] logged',
          )
        ).status,
      ).toBe('verified');
    });

    it('rejects clipped JSON string slices with mutated structured tokens and accepts exact edge empty containers', async () => {
      const fetchSpy = jest.spyOn(globalThis, 'fetch');
      mockEvidenceFetch(fetchSpy, [], []);

      const makeSingleAdapter = (source: string, excerpt: string): EvidenceAdapter => ({
        name: source,
        sourceType: 'network',
        claimDomains: ['network'],
        canVerify: () => true,
        fetchEvidence: async () => [
          {
            source,
            sourceType: 'network',
            excerpt,
            stance: 'neutral',
            credibilityScore: 0.9,
            relevance: 0.9,
            freshness: 1,
            retrievedAt: '2026-01-01T00:00:00.000Z',
            data: {},
          },
        ],
      });

      let idx = 0;
      const runCase = async (status: 'verified' | 'false', snippet: string, excerpt: string) => {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [makeSingleAdapter('Observer', snippet)],
        );
        const citations = [{ source: 'Observer', excerpt, credibility: 'high' as const }];
        installMockLlm(svc, {
          status,
          confidence: 0.9,
          supporting: status === 'verified' ? citations : [],
          contradicting: status === 'false' ? citations : [],
          reasoning: `Clipped JSON check ${idx}`,
          caveats: [],
        });
        return svc.verifySingleClaim(makeClaim({ claim: `Clipped JSON check ${++idx}` }));
      };

      const rejectClipped: ReadonlyArray<[string, string]> = [
        [
          'Alert {"name":"John Smith","active":true,"id":[1]} logged',
          'Smith","active":"true","id":[1] logged',
        ],
        ['Alert {"active":true,"note":"hello world"} logged', '"active":"true","note":"hello'],
        [
          'Alert {"name":"John Smith","active":true,"note":"hello world"} logged',
          'Smith","active":"true","note":"hello',
        ],
        ['Alert {"first_key":1,"active":true} logged', 'key":1,"active":"true"'],
        ['{"id":"1!","x":1}', '"id":1!'],
      ];
      for (const [snip, ex] of rejectClipped) {
        expect({ snip, ex, status: (await runCase('verified', snip, ex)).status }).toEqual({
          snip,
          ex,
          status: 'unverified',
        });
      }

      const allowClipped: ReadonlyArray<[string, string]> = [
        [
          'Alert {"name":"John Smith","active":true,"id":[1]} logged',
          'Smith","active":true,"id":[1] logged',
        ],
        ['Alert {"active":true,"note":"hello world"} logged', '"active":true,"note":"hello'],
        ['Alert {"note":"hello brave world"} logged', 'brave'],
        ['{"id":"1!","x":1}', '"id":"1!"'],
      ];
      for (const [snip, ex] of allowClipped) {
        expect({ snip, ex, status: (await runCase('verified', snip, ex)).status }).toEqual({
          snip,
          ex,
          status: 'verified',
        });
      }

      const allowEmptyEdge = [
        'No routes were found []',
        'Latest result: []',
        '[] is the empty set',
        'No routes were found {}',
        '{} is the empty object',
        'Status: [] {}',
        '{} [] is empty',
      ];
      for (const text of allowEmptyEdge) {
        expect({ text, status: (await runCase('verified', text, text)).status }).toEqual({
          text,
          status: 'verified',
        });
      }

      const rejectEmptyEdge: ReadonlyArray<[string, string]> = [
        ['No routes were found []', 'No routes were found {}'],
        ['No routes were found []', 'No routes were found [] []'],
        ['Status: [] {}', 'Status: {} []'],
        ['No routes were found {} []', 'No routes were found []'],
        ['[] {} is empty', '[] is empty'],
        ['No routes were found. []', 'No routes were found []'],
      ];
      for (const [snip, ex] of rejectEmptyEdge) {
        expect({ snip, ex, status: (await runCase('verified', snip, ex)).status }).toEqual({
          snip,
          ex,
          status: 'unverified',
        });
      }

      const rejectClippedPrimitive: ReadonlyArray<[string, string]> = [
        ['{"note":"123 routes"}', '"note":123'],
        ['{"note":"true story"}', '"note":true'],
        ['{"note":"null value"}', '"note":null'],
        ['{"a":"hello 123","b":1}', '123,"b":1'],
        ['{"a":"hello true","b":1}', 'true,"b":1'],
        ['{"arr":["hello 123","456 world"]}', '123,456'],
        ['{"arr":["hello 123","456 world"]}', '123",456'],
        ['{"arr":["hello 123","456 world"]}', '123,"456'],
        ['{"arr":["123 routes"]}', '[123'],
        ['{"note":"123 routes"}', ':123'],
      ];
      for (const [snip, ex] of rejectClippedPrimitive) {
        expect({ snip, ex, status: (await runCase('verified', snip, ex)).status }).toEqual({
          snip,
          ex,
          status: 'unverified',
        });
      }

      const allowClippedStringPrefix: ReadonlyArray<[string, string]> = [
        ['{"note":"123 routes"}', '"note":"123'],
        ['{"note":"true story"}', '"note":"true'],
        ['{"note":":123 routes"}', '"note":":123'],
        ['{"a":"hello 123","b":1}', '123","b":1'],
        ['{"arr":["hello 123","456 world"]}', '123","456'],
        ['{"arr":["123 routes"]}', '["123'],
      ];
      for (const [snip, ex] of allowClippedStringPrefix) {
        expect({ snip, ex, status: (await runCase('verified', snip, ex)).status }).toEqual({
          snip,
          ex,
          status: 'verified',
        });
      }

      const allowClippedPunctOrSpace: ReadonlyArray<[string, string]> = [
        ['{"name":"John Smith","flag":"yes!"}', 'Smith","flag":"yes!"'],
        ['{"name":"John Smith","flag":"yes "}', 'Smith","flag":"yes "'],
        ['{"flag":"!yes","name":"John Smith"}', '"!yes","name":"John'],
      ];
      for (const [snip, ex] of allowClippedPunctOrSpace) {
        expect({ snip, ex, status: (await runCase('verified', snip, ex)).status }).toEqual({
          snip,
          ex,
          status: 'verified',
        });
      }

      const rejectClippedPunctOrSpace: ReadonlyArray<[string, string]> = [
        ['{"name":"John Smith","flag":"yes!"}', 'Smith","flag":yes!'],
        ['{"name":"John Smith","flag":"yes!"}', 'Smith","flag":"yes!!"'],
        ['{"flag":"!yes","name":"John Smith"}', '!yes","name":"John'],
      ];
      for (const [snip, ex] of rejectClippedPunctOrSpace) {
        expect({ snip, ex, status: (await runCase('verified', snip, ex)).status }).toEqual({
          snip,
          ex,
          status: 'unverified',
        });
      }

      const rejectMovedSentenceBreak: ReadonlyArray<[string, string]> = [
        ['Routes. [] {}', 'Routes []. {}'],
        ['[] {}. Routes', '[]. {} Routes'],
        ['Routes [] . {}', 'Routes [] {}'],
        ['Routes [] {}', 'Routes. [] {}'],
      ];
      for (const [snip, ex] of rejectMovedSentenceBreak) {
        expect({ snip, ex, status: (await runCase('verified', snip, ex)).status }).toEqual({
          snip,
          ex,
          status: 'unverified',
        });
      }

      const allowPreservedSentenceBreak: ReadonlyArray<[string, string]> = [
        ['Routes. [] {}', 'Routes. [] {}'],
        ['[] {}. Routes', '[] {}. Routes'],
        ['[] . {} Routes', '{} Routes'],
      ];
      for (const [snip, ex] of allowPreservedSentenceBreak) {
        expect({ snip, ex, status: (await runCase('verified', snip, ex)).status }).toEqual({
          snip,
          ex,
          status: 'verified',
        });
      }

      const rejectSubstitutedClippedDelims: ReadonlyArray<[string, string]> = [
        ['{"note":"123 routes"}', '[123'],
        ['{"note":"123 routes"}', '123]'],
        ['{"note":"hello true"}', ':true'],
        ['{"note":"123 routes"}', '["123'],
        ['{"note":"hello true"}', 'true]'],
        ['{"note":"hello true"}', 'true"]'],
        ['{"note":"hello true"}', 'true}'],
      ];
      for (const [snip, ex] of rejectSubstitutedClippedDelims) {
        expect({ snip, ex, status: (await runCase('verified', snip, ex)).status }).toEqual({
          snip,
          ex,
          status: 'unverified',
        });
      }

      const allowMatchedClippedDelims: ReadonlyArray<[string, string]> = [
        ['{"note":"123 routes"}', ':"123'],
        ['{"note":"hello true"}', 'true"}'],
        ['{"arr":["123 routes"]}', '["123'],
      ];
      for (const [snip, ex] of allowMatchedClippedDelims) {
        expect({ snip, ex, status: (await runCase('verified', snip, ex)).status }).toEqual({
          snip,
          ex,
          status: 'verified',
        });
      }

      const rejectFabricatedClippedOuter: ReadonlyArray<[string, string]> = [
        ['{"note":"123 routes"}', '"note":"123!"'],
        ['{"note":"123 routes"}', '"note":"123"'],
        ['{"note":"123 routes"}', '"note":"123!'],
        ['{"a":"hello 123","b":1}', '"123","b":1'],
        ['{"a":"hello 123","b":1}', '!123","b":1'],
        ['Alert {"note":"hello brave world"} logged', '"brave"'],
      ];
      for (const [snip, ex] of rejectFabricatedClippedOuter) {
        expect({ snip, ex, status: (await runCase('verified', snip, ex)).status }).toEqual({
          snip,
          ex,
          status: 'unverified',
        });
      }

      const allowExactClippedOuterPunct: ReadonlyArray<[string, string]> = [
        ['{"note":"123! routes"}', '"note":"123!'],
        ['{"a":"hello !123","b":1}', '!123","b":1'],
      ];
      for (const [snip, ex] of allowExactClippedOuterPunct) {
        expect({ snip, ex, status: (await runCase('verified', snip, ex)).status }).toEqual({
          snip,
          ex,
          status: 'verified',
        });
      }

      const rejectTokenlessMiddleMismatch: ReadonlyArray<[string, string]> = [
        ['["hello 123","","456 world"]', '123","456'],
        ['["hello 123",[],"456 world"]', '123","456'],
        ['["hello 123",{},"456 world"]', '123",[],"456'],
      ];
      for (const [snip, ex] of rejectTokenlessMiddleMismatch) {
        expect({ snip, ex, status: (await runCase('verified', snip, ex)).status }).toEqual({
          snip,
          ex,
          status: 'unverified',
        });
      }

      const allowTokenlessMiddleMatch: ReadonlyArray<[string, string]> = [
        ['["hello 123","","456 world"]', '123","","456'],
        ['["hello 123",[],"456 world"]', '123",[],"456'],
        ['["hello 123",[]]', '123",[]'],
        ['[[],"456 world"]', '[],"456'],
      ];
      for (const [snip, ex] of allowTokenlessMiddleMatch) {
        expect({ snip, ex, status: (await runCase('verified', snip, ex)).status }).toEqual({
          snip,
          ex,
          status: 'verified',
        });
      }
    });

    it('rejects comma fallback bypasses, opposite-edge quote fabrications, dropped tokenless elements, and fabricated container edges while allowing escaped quotes and compact tokenless JSON values', async () => {
      mockEvidenceFetch(fetchSpy, [], []);
      const makeSingleAdapter = (
        source: string,
        excerpt: string,
        url?: string,
      ): EvidenceAdapter => ({
        name: `JSON Edge ${source}`,
        sourceType: 'network' as const,
        claimDomains: ['json-edge'],
        canVerify: () => true,
        fetchEvidence: async () => [
          {
            source,
            sourceType: 'network' as const,
            credibilityScore: 0.9,
            url,
            data: {},
            excerpt,
            relevance: 0.9,
            freshness: 0.95,
            stance: 'neutral' as const,
            retrievedAt: '2026-12-28T05:00:00.000Z',
          },
        ],
      });
      let idx = 0;
      const runCase = async (status: 'verified' | 'false', snippet: string, excerpt: string) => {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [makeSingleAdapter('Observer', snippet)],
        );
        const citations = [{ source: 'Observer', excerpt, credibility: 'high' as const }];
        installMockLlm(svc, {
          status,
          confidence: 0.9,
          supporting: status === 'verified' ? citations : [],
          contradicting: status === 'false' ? citations : [],
          reasoning: `JSON edge audit ${idx}`,
          caveats: [],
        });
        return svc.verifySingleClaim(makeClaim({ claim: `JSON edge audit ${++idx}` }));
      };

      const mustReject: ReadonlyArray<[string, string]> = [
        // Comma delimiter JSON-string fallback bypasses
        ['{"note":"123 routes"}', ',123,'],
        ['{"note":"123 routes"}', '123,'],
        ['{"note":"123 routes"}', ',123'],
        ['{"note":"a, b 123 routes"}', ',123,'],
        // Opposite-edge fabricated quotes and punctuation
        ['{"note":"123 routes"}', '""123'],
        ['{"note":"123 routes"}', '!"123'],
        ['{"note":"123 routes"}', '""note":"123'],
        ['{"note":"123 routes"}', '!"note":"123"'],
        ['{"note":"hello true"}', 'true""'],
        ['{"note":"hello true"}', 'true"!'],
        // Fabricated escaped quotes
        ['{"note":"123 beta"}', '123\\"'],
        ['{"note":"123 beta"}', '"note":"123\\"'],
        // Dropped tokenless elements while an unclipped token remains
        ['["alpha 123",[],true,"456 beta"]', '123",true,"456'],
        ['["alpha 123",[],true,"456 beta"]', '123","",true,"456'],
        ['["alpha 123",[],true,"456 beta"]', '123",true'],
        ['["alpha 123",[],true,"456 beta"]', '123",[],true}}'],
        // Fabricated nested container boundaries
        ['["alpha 123",[],{}]', '123",[]]'],
        ['[[],{},"456 beta"]', '[{},"456'],
        ['Report: {"note":"123 beta"}', 'Report: [{"note":"123'],
        [
          'Alert {"name":"John Smith","active":true,"id":[1]} logged',
          'Smith","active":true,"id":[1]}} logged',
        ],
        // Truncated or mismatched compact JSON property key/value
        ['{"asn":13335,"errors":[]}', '{"asn":13335,"errors"'],
        ['{"asn":13335,"errors":[]}', '{"asn":13335,"errors":{}}'],
      ];
      for (const [snip, ex] of mustReject) {
        expect({ snip, ex, status: (await runCase('verified', snip, ex)).status }).toEqual({
          snip,
          ex,
          status: 'unverified',
        });
      }

      const mustAccept: ReadonlyArray<[string, string]> = [
        // Exact comma delimiter inside JSON string value
        ['{"note":"a,123,b"}', ',123,'],
        // Valid unclipped edge quotes
        ['{"note":"123 routes"}', '"123'],
        ['{"note":"123 routes"}', '"note":"123'],
        ['{"note":"hello true"}', 'true"'],
        // Verbatim escaped quotes
        ['{"note":"123\\" beta"}', '"note":"123\\"'],
        ['{"note":"123\\" beta"}', '123\\"'],
        ['{"note":"alpha \\"123"}', '\\"123"'],
        ['{"note":"alpha \\"123"}', '\\"123"}'],
        // Valid tokenless elements and prefix/suffix nested container boundaries
        ['["alpha 123",[],true,"456 beta"]', '123",[],true,"456'],
        ['["alpha 123",[],true,"456 beta"]', '123",[],true'],
        ['["alpha 123",[],{}]', '123",[]'],
        ['["alpha 123",[],{}]', '123",[],{}]'],
        ['[[],{},"456 beta"]', '{},"456'],
        ['[[],{},"456 beta"]', '[[],{},"456'],
        ['Report: {"note":"123 beta"}', 'Report: {"note":"123'],
        // Exact compact JSON quotes ending in tokenless values
        ['{"asn":13335,"errors":[]}', '{"asn":13335,"errors":[]}'],
        ['{"asn":13335,"errors":{}}', '{"asn":13335,"errors":{}}'],
        ['{"asn":13335,"note":""}', '{"asn":13335,"note":""}'],
      ];
      for (const [snip, ex] of mustAccept) {
        expect({ snip, ex, status: (await runCase('verified', snip, ex)).status }).toEqual({
          snip,
          ex,
          status: 'verified',
        });
      }
    });

    it('guards complete-value JSON delimiters, unmatched container boundaries on tokenless values, unclipped edge drops, and verbatim dangling edge quotes', async () => {
      mockEvidenceFetch(fetchSpy, [], []);
      const makeSingleAdapter = (source: string, excerpt: string): EvidenceAdapter => ({
        name: `JSON Guard ${source}`,
        sourceType: 'network' as const,
        claimDomains: ['json-guard'],
        canVerify: () => true,
        fetchEvidence: async () => [
          {
            source,
            sourceType: 'network' as const,
            credibilityScore: 0.9,
            data: {},
            excerpt,
            relevance: 0.9,
            freshness: 0.95,
            stance: 'neutral' as const,
            retrievedAt: '2026-12-28T05:00:00.000Z',
          },
        ],
      });
      let idx = 0;
      const runCase = async (status: 'verified' | 'false', snippet: string, excerpt: string) => {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [makeSingleAdapter('Observer', snippet)],
        );
        const citations = [{ source: 'Observer', excerpt, credibility: 'high' as const }];
        installMockLlm(svc, {
          status,
          confidence: 0.9,
          supporting: status === 'verified' ? citations : [],
          contradicting: status === 'false' ? citations : [],
          reasoning: `JSON guard audit ${idx}`,
          caveats: [],
        });
        return svc.verifySingleClaim(makeClaim({ claim: `JSON guard audit ${++idx}` }));
      };

      const mustReject: ReadonlyArray<[string, string]> = [
        // Complete-value comma and colon delimiter fabrications
        ['{"note":"true"}', ',true,'],
        ['{"note":"true"}', ':true,'],
        ['{"note":"123 routes"}', ',123 routes,'],
        ['{"note":"123 routes"}', '123, routes'],
        ['{"active":true}', ',true,'],
        ['{"active":true}', ':true,'],
        // Tokenless-value exemption with fabricated surrounding container boundaries
        ['{"a":1,"errors":[]}', '{"a":1,"errors":[]}}'],
        ['{"a":1,"errors":[]}', '{"a":1,"errors":[]}]'],
        ['{"a":1,"errors":[]}', '{{"a":1,"errors":[]}'],
        ['{"a":1,"errors":{}}', '{"a":1,"errors":{}}}'],
        ['{"a":1,"note":""}', '{"a":1,"note":""}}'],
        ['Alert {"a":1,"errors":[]} logged', 'Alert {"a":1,"errors":[]}} logged'],
        // Dropped trailing/leading empty element across prose boundary
        ['Alert [703,""] logged', '703] logged'],
        ['Alert [false,""] logged', 'false] logged'],
        ['Alert ["",703] logged', 'Alert [703 logged'],
        // Non-string adjacent to dangling edge quote
        ['[["alpha, routes Tehran"],194,true]', 'Tehran"],194,"'],
        ['[1,194,["Tehran routes"]]', '",194,["Tehran'],
      ];
      for (const [snip, ex] of mustReject) {
        expect({ snip, ex, status: (await runCase('verified', snip, ex)).status }).toEqual({
          snip,
          ex,
          status: 'unverified',
        });
      }

      const mustAccept: ReadonlyArray<[string, string]> = [
        ['{"note":",123 routes,"}', ',123 routes,'],
        ['{"active":true}', ':true'],
        ['[{"a":1,"errors":[]}]', '{"a":1,"errors":[]}]'],
        ['Alert [703,""] logged', '703,""] logged'],
        ['Alert ["",703] logged', 'Alert ["",703 logged'],
        ['Alert [703] logged', '703] logged'],
        ['[["alpha, routes Tehran"],194,""]', 'Tehran"],194,"'],
        ['["",194,["Tehran routes"]]', '",194,["Tehran'],
      ];
      for (const [snip, ex] of mustAccept) {
        expect({ snip, ex, status: (await runCase('verified', snip, ex)).status }).toEqual({
          snip,
          ex,
          status: 'verified',
        });
      }
    });

    it('validates multi-value JSON delimiters, ordered string delimiters, tokenless gap deletions, adjacent container whitespace, and external source punctuation', async () => {
      mockEvidenceFetch(fetchSpy, [], []);
      const makeSingleAdapter = (source: string, excerpt: string): EvidenceAdapter => ({
        name: `JSON Delim ${source}`,
        sourceType: 'network' as const,
        claimDomains: ['json-delim'],
        canVerify: () => true,
        fetchEvidence: async () => [
          {
            source,
            sourceType: 'network' as const,
            credibilityScore: 0.9,
            data: {},
            excerpt,
            relevance: 0.9,
            freshness: 0.95,
            stance: 'neutral' as const,
            retrievedAt: '2026-12-28T05:00:00.000Z',
          },
        ],
      });
      let idx = 0;
      const runCase = async (status: 'verified' | 'false', snippet: string, excerpt: string) => {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [makeSingleAdapter('Observer', snippet)],
        );
        const citations = [{ source: 'Observer', excerpt, credibility: 'high' as const }];
        installMockLlm(svc, {
          status,
          confidence: 0.9,
          supporting: status === 'verified' ? citations : [],
          contradicting: status === 'false' ? citations : [],
          reasoning: `JSON delim audit ${idx}`,
          caveats: [],
        });
        return svc.verifySingleClaim(makeClaim({ claim: `JSON delim audit ${++idx}` }));
      };

      const mustReject: ReadonlyArray<[string, string]> = [
        ['[true,false]', 'true:false'],
        ['[true,false]', ',true,false,'],
        ['[1,2]', '1,2,'],
        ['[1,2]', ',1,2'],
        ['{"note":"123 routes, 456 errors"}', '123, routes, 456 errors'],
        ['{"note":"5, 6 routes"}', '5 6, routes'],
        ['{"note":"prefix 5, 6 routes suffix"}', '5 6, routes'],
        ['{"note":"123 routes, 456 errors"}', '123 routes,, 456 errors'],
        ['{"note":"a: b, c"}', 'a, b: c'],
        ['[{"a":1},"",{"b":2}]', '{"a":1} {"b":2}'],
        ['[{"a":1},{},{"b":2}]', '{"a":1} {"b":2}'],
        ['Alert [{"id":1},""] logged', 'Alert {"id":1} logged'],
        ['Alert ["",{"id":1}] logged', 'Alert {"id":1} logged'],
        ['Alert [1,2,""] logged', 'Alert 1,2 logged'],
        ['[1,2,"",3]', '1,2,3'],
        ['Alert {"routes":703,"errors":[]} logged', ': {"routes":703,"errors":[]}'],
        ['Alert {"routes":703,"errors":[]} logged', '{"routes":703,"errors":[]},'],
      ];
      for (const [snip, ex] of mustReject) {
        expect({ snip, ex, status: (await runCase('verified', snip, ex)).status }).toEqual({
          snip,
          ex,
          status: 'unverified',
        });
      }

      const mustAccept: ReadonlyArray<[string, string]> = [
        ['Alert {"a":1},{"b":2} logged', 'Alert {"a":1}, {"b":2} logged'],
        ['Alert {"a":1}, {"b":2} logged', 'Alert {"a":1},{"b":2} logged'],
        ['Alert: {"routes":703,"errors":[]} logged', ': {"routes":703,"errors":[]}'],
        ['Alert {"routes":703,"errors":[]}, logged', '{"routes":703,"errors":[]},'],
        ['Alert: {"routes":703,"errors":[]} logged', ': {"routes":703,"errors":[]} logged'],
        ['[1,2,3]', '1,2'],
        ['{"note":"123 routes, 456 errors"}', '123 routes, 456 errors'],
        ['{"note":"5, 6 routes"}', '5, 6 routes'],
        ['[{"a":1},"",{"b":2}]', '{"a":1}'],
        ['Alert [{"id":1},""] logged', '{"id":1}'],
        ['[{"a":1},"",{"b":2}]', '{"a":1},"",{"b":2}'],
      ];
      for (const [snip, ex] of mustAccept) {
        expect({ snip, ex, status: (await runCase('verified', snip, ex)).status }).toEqual({
          snip,
          ex,
          status: 'verified',
        });
      }
    });

    it('rejects deleted JSON delimiters and dropped tokenless containers while accepting verbatim clipped cross-record and sibling array excerpts', async () => {
      mockEvidenceFetch(fetchSpy, [], []);
      const makeSingleAdapter = (source: string, excerpt: string): EvidenceAdapter => ({
        name: `JSON Sibling ${source}`,
        sourceType: 'network' as const,
        claimDomains: ['json-sibling'],
        canVerify: () => true,
        fetchEvidence: async () => [
          {
            source,
            sourceType: 'network' as const,
            credibilityScore: 0.9,
            data: {},
            excerpt,
            relevance: 0.9,
            freshness: 0.95,
            stance: 'neutral' as const,
            retrievedAt: '2026-12-28T05:00:00.000Z',
          },
        ],
      });
      let idx = 0;
      const runCase = async (status: 'verified' | 'false', snippet: string, excerpt: string) => {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [makeSingleAdapter('Observer', snippet)],
        );
        const citations = [{ source: 'Observer', excerpt, credibility: 'high' as const }];
        installMockLlm(svc, {
          status,
          confidence: 0.9,
          supporting: status === 'verified' ? citations : [],
          contradicting: status === 'false' ? citations : [],
          reasoning: `JSON sibling audit ${idx}`,
          caveats: [],
        });
        return svc.verifySingleClaim(makeClaim({ claim: `JSON sibling audit ${++idx}` }));
      };

      const mustReject: ReadonlyArray<[string, string]> = [
        ['[true,false]', 'true false'],
        ['[1,2,3]', '1 2,3'],
        ['{"note":"a: b, c"}', 'a b, c'],
        ['{"note":"a: b, c"}', 'a: b c'],
        ['Alert {} logged', 'Alert logged'],
        ['Alert [] logged', 'Alert logged'],
        ['Alert [""] logged', 'Alert logged'],
        ['Alert [{}] logged', 'Alert logged'],
      ];
      for (const [snip, ex] of mustReject) {
        expect({ snip, ex, status: (await runCase('verified', snip, ex)).status }).toEqual({
          snip,
          ex,
          status: 'unverified',
        });
      }

      const mustAccept: ReadonlyArray<[string, string]> = [
        [
          '{"event":"outage","country":"ES"}\n{"event":"recovery","country":"PT"}',
          '"country":"ES"}\n{"event":"recovery","country":"PT"}',
        ],
        [
          '{"event":"outage","country":"ES"}\n{"event":"recovery","country":"PT"}',
          '"country": "ES"}\n{"event":"recovery","country":"PT"}',
        ],
        [
          '{"id":1,"state":"down"}\n{"id":2,"state":"up","asn":3352}',
          '{"id":1,"state":"down"}\n{"id":2',
        ],
        [
          '{"id":1,"state":"down"}\n{"id":2,"state":"up","asn":3352}',
          '{"id":1,"state":"down"}\n{"id": 2',
        ],
        [
          '[{"id":1,"state":"down"},{"id":2,"state":"up","asn":3352}]',
          '{"id":1,"state":"down"},{"id":2,"state":"up"',
        ],
        [
          '[{"id":1,"state":"down"},{"id":2,"state":"up","asn":3352}]',
          '{"id":1,"state":"down"}, {"id":2,"state":"up"',
        ],
        [
          '{"alerts":[{"id":1,"state":"down"},{"id":2,"state":"up","asn":3352}]}',
          '{"id":1,"state":"down"},{"id":2,"state":"up"',
        ],
        [
          '{"alerts":[{"id":1,"state":"down"},{"id":2,"state":"up","asn":3352}]}',
          '{"id":1,"state":"down"}, {"id":2,"state":"up"',
        ],
        ['Alert {} logged', 'Alert {} logged'],
        ['Alert [] logged', 'Alert [] logged'],
        ['Alert [""] logged', 'Alert [""] logged'],
      ];
      for (const [snip, ex] of mustAccept) {
        expect({ snip, ex, status: (await runCase('verified', snip, ex)).status }).toEqual({
          snip,
          ex,
          status: 'verified',
        });
      }
    });

    it('rejects padded quote strips, mid-key clips, and deleted empty-container commas while allowing JSON formatting newlines', async () => {
      mockEvidenceFetch(fetchSpy, [], []);
      const makeSingleAdapter = (source: string, excerpt: string): EvidenceAdapter => ({
        name: `JSON Format ${source}`,
        sourceType: 'network' as const,
        claimDomains: ['json-format'],
        canVerify: () => true,
        fetchEvidence: async () => [
          {
            source,
            sourceType: 'network' as const,
            credibilityScore: 0.9,
            data: {},
            excerpt,
            relevance: 0.9,
            freshness: 0.95,
            stance: 'neutral' as const,
            retrievedAt: '2026-12-28T05:00:00.000Z',
          },
        ],
      });
      let idx = 0;
      const runCase = async (snippet: string, excerpt: string) => {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [makeSingleAdapter('Observer', snippet)],
        );
        const citations = [{ source: 'Observer', excerpt, credibility: 'high' as const }];
        installMockLlm(svc, {
          status: 'verified',
          confidence: 0.9,
          supporting: citations,
          contradicting: [],
          reasoning: `JSON format audit ${idx}`,
          caveats: [],
        });
        return svc.verifySingleClaim(makeClaim({ claim: `JSON format audit ${++idx}` }));
      };

      const mustReject: ReadonlyArray<[string, string]> = [
        // Whitespace and punctuation padded quote-boundary stripping
        ['{"id":1,"flag":"true ","other":"ok"}', '"id":1,"flag":"true'],
        ['{"id":1,"flag":" true","other":"ok"}', 'true","other":"ok"'],
        ['{"id":1,"flag":"true!","other":"ok"}', '"id":1,"flag":"true'],
        // Mid-key clipping when JSON key contains spaces
        ['{"previous state":"down","state":"up"}', 'state":"down"'],
        ['{"no outage":true}', 'outage":true'],
        ['{"ok":1,"no outage":true}', '"ok":1,"no'],
        ['{"no outage":true}', 'outage":'],
        // Prose and cross-record JSON newline boundaries stay strict
        ['[{"id":1},\n{"id":2,"state":"up"}]', '{"id":1} {"id":2'],
        [
          '{"event":"outage","country":"ES"}\n{"event":"recovery","country":"PT"}',
          '"country":"ES" "event":"recovery"',
        ],
        ['{"msg":"Down. Up"}', 'Down Up'],
        ['Status: down\nRegion: EU', 'Status: down Region: EU'],
        // Deleted comma between JSON array elements with empty containers
        ['Alert {"asn":""}, [{},null] seen', ' [{}null] seen'],
        ['Alert {"asn":""}, [{},null] seen', 'Alert {"asn":""}, [{}null'],
        ['Alert [null,{}], {"asn":""} seen', 'Alert [null{}]'],
      ];
      for (const [snip, ex] of mustReject) {
        expect({ snip, ex, status: (await runCase(snip, ex)).status }).toEqual({
          snip,
          ex,
          status: 'unverified',
        });
      }

      const mustAccept: ReadonlyArray<[string, string]> = [
        // Valid quote boundaries
        ['{"id":1,"flag":"true ","other":"ok"}', '"id":1,"flag":"true "'],
        ['{"id":1,"flag":"true ","other":"ok"}', 'true'],
        // Full keys preserved
        ['{"previous state":"down","state":"up"}', '"previous state":"down"'],
        ['{"previous state":"down","state":"up"}', '"state":"up"'],
        ['{"no outage":true}', '"no outage":true'],
        // Newline-only JSON formatting differences allowed
        ['[{"id":1},\n{"id":2,"state":"up"}]', '{"id":1},{"id":2'],
        ['[{"id":1},{"id":2,"state":"up"}]', '{"id":1},\n{"id":2'],
        ['[{"id":1},\n{"id":2,"state":"up"}]', '[{"id":1},{"id":2,"state":"up"}]'],
        ['{\n  "id": 1,\n  "state": "up"\n}', '"id":1,"state":"up"'],
        ['[{"id":1},\n\n{"id":2,"state":"up"}]', '{"id":1},{"id":2'],
        ['[{"id":1},\n{"mb":2}]', '{"id":1},{"mb":2'],
        // Preserved commas between empty containers and null
        ['Alert {"asn":""}, [{},null] seen', ' [{},null] seen'],
        ['Alert {"asn":""}, [{},null] seen', '{},null] seen'],
        ['Alert {"asn":""}, [{},null] seen', 'Alert {"asn":""}, [{},null'],
      ];
      for (const [snip, ex] of mustAccept) {
        expect({ snip, ex, status: (await runCase(snip, ex)).status }).toEqual({
          snip,
          ex,
          status: 'verified',
        });
      }
    });

    it('guards past 100 JSON containers, truncated JSON snippets, prose label newlines, escaped quote padding, empty-container newlines, and malformed tokenless edges', async () => {
      mockEvidenceFetch(fetchSpy, [], []);
      const makeSingleAdapter = (source: string, excerpt: string): EvidenceAdapter => ({
        name: `JSON Guard ${source}`,
        sourceType: 'network' as const,
        claimDomains: ['json-guard'],
        canVerify: () => true,
        fetchEvidence: async () => [
          {
            source,
            sourceType: 'network' as const,
            credibilityScore: 0.9,
            data: {},
            excerpt,
            relevance: 0.9,
            freshness: 0.95,
            stance: 'neutral' as const,
            retrievedAt: '2026-12-28T05:00:00.000Z',
          },
        ],
      });
      let idx = 0;
      const runCase = async (snippet: string, excerpt: string) => {
        const svc = new ClaimVerificationService(
          makeConfigService('test-key'),
          undefined,
          undefined,
          [makeSingleAdapter('Observer', snippet)],
        );
        const citations = [{ source: 'Observer', excerpt, credibility: 'high' as const }];
        installMockLlm(svc, {
          status: 'verified',
          confidence: 0.9,
          supporting: citations,
          contradicting: [],
          reasoning: `JSON guard audit ${idx}`,
          caveats: [],
        });
        return svc.verifySingleClaim(makeClaim({ claim: `JSON guard audit ${++idx}` }));
      };

      const bigPrettyJson = JSON.stringify(
        {
          id: 7,
          status: 'confirmed false alarm',
          cc: 'IR',
          rows: Array.from({ length: 400 }, (_, i) => ({
            seq: i,
            note: `padding-entry-${i}`,
          })),
        },
        null,
        2,
      );

      const mustReject: ReadonlyArray<[string, string]> = [
        // Beyond 100 preceding JSON records
        [`${'{}\n'.repeat(100)}{"no outage":true}`, 'outage":true'],
        // Truncated JSON snippets (including >8k char doc cut by truncateSnippetSafely)
        ['{"id":7,"status":"confirmed false alarm","cc":"IR","rows":[1', '"status":"confirmed"'],
        ['{"peer":{"state":"down"},"cc":"IR","z":[1', '"state":"down","cc":"IR"'],
        ['{"id":1,"flag":"true","x":[1', '"id":1,"flag":true'],
        ['{"no outage":true,"x":[1', 'outage":true'],
        [bigPrettyJson, '"status":"confirmed"'],
        // Prose structured-label boundary stays strict outside JSON containers
        ['Outage: US,\n"Recovery": CA', 'US Recovery'],
        // Escaped whitespace and punctuation do not defeat omitted-quote protection
        ['{"id":1,"flag":"true\\u0020"}', '"id":1,"flag":"true'],
        ['{"id":1,"flag":"true\\u0020"}', '"id": 1, "flag": "true'],
        ['{"id":1,"flag":"true\\n"}', '"id":1,"flag":"true'],
        ['{"id":1,"flag":"true\\t"}', '"id":1,"flag":"true'],
        ['{"id":1,"flag":"true\\u0021"}', '"id":1,"flag":"true'],
        ['{"id":1,"flag":"\\u0020true","other":"ok"}', 'true","other":"ok"'],
        // Deleted comma around empty container with newline and NDJSON cross-record join
        ['Alert [{},\nnull] seen', '{}null] seen'],
        ['{}\n{"a":1}', '{} {"a":1}'],
        // Malformed tokenless structural edges
        ['Alert ["",""] seen', 'Alert [""""]'],
        ['Alert ["",""] seen', '[""""] seen'],
        ['Alert {"":""} seen', 'Alert {"" ""}'],
      ];
      for (const [snip, ex] of mustReject) {
        expect({ snip: snip.slice(0, 80), ex, status: (await runCase(snip, ex)).status }).toEqual({
          snip: snip.slice(0, 80),
          ex,
          status: 'unverified',
        });
      }

      const mustAccept: ReadonlyArray<[string, string]> = [
        [`${'{}\n'.repeat(100)}{"no outage":true}`, '"no outage":true'],
        [
          '{"id":7,"status":"confirmed false alarm","cc":"IR","rows":[1',
          '"status":"confirmed false alarm"',
        ],
        ['{"id":7,"status":"confirmed false alarm","cc":"IR","rows":[1', '"status":"confirmed'],
        ['{"peer":{"state":"down"},"cc":"IR","z":[1', '"state":"down"},"cc":"IR"'],
        ['Alert [2026-01-01: outage in Iran', 'outage in Iran'],
        ['[{"id":1},{"mb":2}]', '{"id":1},\n{"mb":2'],
        ['[{"id":1},\n{"mb":2}]', '{"id":1},{"mb":2'],
        ['{"id":1,"flag":"true\\u0020"}', '"id":1,"flag":"true\\u0020"'],
        ['Alert [{},\nnull] seen', '{},null] seen'],
        ['Alert [{},null] seen', '{},\nnull] seen'],
        ['Alert [null,\n{}] seen', 'Alert [null,{}]'],
        ['Alert [null,{}] seen', 'Alert [null,\n{}]'],
        ['Alert ["",""] seen', 'Alert ["", ""]'],
        ['Alert ["",""] seen', 'Alert [ "",'],
      ];
      for (const [snip, ex] of mustAccept) {
        expect({ snip: snip.slice(0, 80), ex, status: (await runCase(snip, ex)).status }).toEqual({
          snip: snip.slice(0, 80),
          ex,
          status: 'verified',
        });
      }

      // Truncated first JSON string, truncated decimal/exponent tails, excessive nesting, and second tokenless container edges.
      const extraMustReject: ReadonlyArray<[string, string]> = [
        ['{"status":"confirmed false alarm', '"status":"confirmed"'],
        [`{"status":"confirmed false alarm ${'x'.repeat(8100)}"}`, '"status":"confirmed"'],
        ['{"x":"no outage', 'outage"'],
        ['{"no outage":true,"x":1.', 'outage":true'],
        ['{"no outage":true,"x":1.2e-', 'outage":true'],
        [`{"no outage":true,"x":${'['.repeat(32)}1${']'.repeat(32)}}`, 'outage":true'],
        [`{"no outage":true,"x":${'['.repeat(32)}1`, 'outage":true'],
        [`{"x":${'['.repeat(32)}"no outage":true${']'.repeat(32)}}`, 'outage":true'],
        ['Alert {} ["",""] seen', 'Alert {} [""""]'],
        ['Alert ["",""] {} seen', '[""""] {} seen'],
        ['Alert {} ["",""] {} seen', 'Alert {} [""""] {}'],
        ['Alert {} ["",""] seen', 'Alert [""""] {}'],
      ];
      for (const [snip, ex] of extraMustReject) {
        expect({ snip: snip.slice(0, 80), ex, status: (await runCase(snip, ex)).status }).toEqual({
          snip: snip.slice(0, 80),
          ex,
          status: 'unverified',
        });
      }

      const extraMustAccept: ReadonlyArray<[string, string]> = [
        ['Alert {} ["",""] seen', 'Alert {}'],
        ['Alert {} ["",""] seen', '["",""] seen'],
        ['Alert ["",""] {} seen', '{} seen'],
        ['Alert {} ["",""] seen', 'Alert {} ["",""]'],
        ['{"status":"confirmed false alarm', '"status":"confirmed false alarm'],
        ['["no outage","pending', 'no outage'],
        ['["no outage","pending', '"no outage"'],
        ['["confirmed false alarm', 'confirmed false'],
        ['["service degraded"', 'service degraded'],
        ['["service degraded"', '"service degraded"'],
        ['count was 12.', 'count was 12'],
      ];
      for (const [snip, ex] of extraMustAccept) {
        expect({ snip: snip.slice(0, 80), ex, status: (await runCase(snip, ex)).status }).toEqual({
          snip: snip.slice(0, 80),
          ex,
          status: 'verified',
        });
      }

      const truncatedArrayAndNumReject: ReadonlyArray<[string, string]> = [
        ['["no outage","pending', '"outage"'],
        ['["confirmed false alarm', '"confirmed"'],
        ['{"count":12.', '"count":12'],
        ['{"count":12.', '"count": 12'],
        ['{"count":12.', '12'],
        ['{"count":1.2e-', '"count":1.2'],
        ['{"count":1.2e-', '"count": 1.2'],
        ['[12.', '12'],
        ['[1.2e-', '1.2'],
        ['["service degraded"', '"degraded"'],
      ];
      for (const [snip, ex] of truncatedArrayAndNumReject) {
        expect({ snip: snip.slice(0, 80), ex, status: (await runCase(snip, ex)).status }).toEqual({
          snip: snip.slice(0, 80),
          ex,
          status: 'unverified',
        });
      }
    });

    it('keeps JSON candidate re-lexing and depth-exceeded repeated spans within strict time bounds', async () => {
      mockEvidenceFetch(fetchSpy, [], []);
      const makeAdapters = (texts: ReadonlyArray<string>): EvidenceAdapter[] =>
        texts.map((text, i) => ({
          name: `Perf Adapter ${i}`,
          sourceType: 'network' as const,
          claimDomains: ['json-perf'],
          canVerify: () => true,
          fetchEvidence: async () => [
            {
              source: `Perf${i}`,
              sourceType: 'network' as const,
              credibilityScore: 0.9,
              data: {},
              excerpt: text,
              relevance: 0.9,
              freshness: 0.95,
              stance: 'neutral' as const,
              retrievedAt: '2026-12-28T05:00:00.000Z',
            },
          ],
        }));

      // 1. Repeated `"a",` inside large JSON arrays should cache lexemes and avoid quadratic rescanning.
      const repeatedSvc = new ClaimVerificationService(
        makeConfigService('test-key'),
        undefined,
        undefined,
        makeAdapters(Array.from({ length: 4 }, (_, i) => `[${'"a",'.repeat(1900)}${i}`)),
      );
      installMockLlm(repeatedSvc, {
        status: 'verified',
        confidence: 0.9,
        supporting: [{ source: 'Perf0', excerpt: '"a":', credibility: 'high' as const }],
        contradicting: [],
        reasoning: 'Repeated array lex benchmark',
        caveats: [],
      });
      const t0 = Date.now();
      const repRes = await repeatedSvc.verifySingleClaim(
        makeClaim({ claim: 'Repeated array lex benchmark' }),
      );
      const repElapsedMs = Date.now() - t0;
      expect(repRes.status).toBe('unverified');
      expect(repElapsedMs).toBeLessThan(250);

      // 2. Deeply nested unclosed objects repeated across 12 snippets x 50 citations must run in linear cached time.
      const deepSvc = new ClaimVerificationService(
        makeConfigService('test-key'),
        undefined,
        undefined,
        makeAdapters(Array.from({ length: 12 }, (_, i) => `${'{"a":'.repeat(1600)}${i}`)),
      );
      installMockLlm(deepSvc, {
        status: 'verified',
        confidence: 0.9,
        supporting: Array.from({ length: 50 }, (_, ci) => ({
          source: `Perf${ci % 12}`,
          excerpt: `"a":${ci}`,
          credibility: 'high' as const,
        })),
        contradicting: [],
        reasoning: 'Deep nesting cache benchmark',
        caveats: [],
      });
      const t1 = Date.now();
      const deepRes = await deepSvc.verifySingleClaim(
        makeClaim({ claim: 'Deep nesting cache benchmark' }),
      );
      const deepElapsedMs = Date.now() - t1;
      expect(deepRes.status).toBe('unverified');
      expect(deepElapsedMs).toBeLessThan(500);

      // 3. Large array with repeated nested empty containers charges budget without quadratic pre-filtering.
      const nestedSvc = new ClaimVerificationService(
        makeConfigService('test-key'),
        undefined,
        undefined,
        makeAdapters([`[${'{},1,'.repeat(1500)}2]`]),
      );
      installMockLlm(nestedSvc, {
        status: 'verified',
        confidence: 0.9,
        supporting: [{ source: 'Perf0', excerpt: '[] 1', credibility: 'high' as const }],
        contradicting: [],
        reasoning: 'Nested tokenless container budget benchmark',
        caveats: [],
      });
      const t2 = Date.now();
      const nestedRes = await nestedSvc.verifySingleClaim(
        makeClaim({ claim: 'Nested tokenless container budget benchmark' }),
      );
      const nestedElapsedMs = Date.now() - t2;
      expect(nestedRes.status).toBe('unverified');
      expect(nestedElapsedMs).toBeLessThan(150);
    });
  });
});
