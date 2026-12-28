import { ConfigService } from '@nestjs/config';
import {
  CLAIM_VERIFICATION_PROMPT_VERSION,
  ClaimVerificationService,
  GROUNDING_DOWNGRADE_CAVEAT,
} from './claim-verification.service';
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
  capture?: { prompt?: string },
): void {
  const mockGenAI = {
    getGenerativeModel: () => ({
      generateContent: (prompt: string) => {
        if (capture) capture.prompt = prompt;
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
      const secExcerpt = 'Acme Corp filed 8-K on 2026-01-15: Item 1.01 Material Definitive Agreement';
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
            excerpt: 'Iran is not experiencing an internet outage affecting nationwide connectivity.',
            relevance: 0.9,
            freshness: 0.95,
            stance: 'neutral' as const,
            retrievedAt: '2026-12-28T05:00:00.000Z',
          },
        ],
      };

      const case1 = new ClaimVerificationService(makeConfigService('test-key'), undefined, undefined, [mixedAdapter]);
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

      const case2 = new ClaimVerificationService(makeConfigService('test-key'), undefined, undefined, [siblingAdapter]);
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
          claim: 'Iran is experiencing a nationwide internet shutdown while neighbouring Iraq stays online',
        }),
      );
      expect(res2.status).toBe('unverified');
      expect(res2.evidence.contradicting).toHaveLength(0);
      expect(res2.droppedUngroundedCitations).toBe(1);

      // Case 3: Misattributed fuzzy quote attributed to neutral IQ when stronger match (100% overlap) is supporting IR.
      // Fresh service + distinct claim prevents hitting Case 2's LlmGateway cache.
      const case3 = new ClaimVerificationService(makeConfigService('test-key'), undefined, undefined, [siblingAdapter]);
      const case3Sentinel = 'Misattributed fuzzy quote (case 3 sentinel).';
      installMockLlm(case3, {
        status: 'false',
        confidence: 0.9,
        supporting: [],
        contradicting: [
          {
            source: 'RIPEstat Country Routing: IQ',
            excerpt: 'Iran RIS routing health as of 2026-12-28T05:00:00.000Z: 4000 IPv4 prefixes (baseline 8000, 50% drop)',
            credibility: 'high',
          },
        ],
        reasoning: case3Sentinel,
        caveats: [],
      });
      const res3 = await case3.verifySingleClaim(
        makeClaim({
          claim: 'Distinct Case 3 claim: Iran BGP prefix drop occurred while Iraq routing stayed steady',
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
      const case4 = new ClaimVerificationService(makeConfigService('test-key'), undefined, undefined, [genericAdapter]);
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
        contradicting: [{ source: 'RIPEstat Country Routing: IQ', excerpt: irExcerpt, credibility: 'high' }],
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
            excerpt: 'Iran RIS routing health as of 2026-12-28T05:00:00.000Z: 4000 IPv4 prefixes (baseline 8000, 50% drop)',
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
        contradicting: [{ source: 'RIPEstat Country Routing: IR', excerpt: irExcerpt, credibility: 'high' }],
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
      const case6 = new ClaimVerificationService(makeConfigService('test-key'), undefined, undefined, [exactPrecAdapter]);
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
      const case7Domain = new ClaimVerificationService(makeConfigService('test-key'), undefined, undefined, [domainCollisionAdapter]);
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
      const case7Ipv6 = new ClaimVerificationService(makeConfigService('test-key'), undefined, undefined, [ipv6CollisionAdapter]);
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
      const case7Asn = new ClaimVerificationService(makeConfigService('test-key'), undefined, undefined, [asnPrefixAdapter]);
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
      const case8 = new ClaimVerificationService(makeConfigService('test-key'), undefined, undefined, [verbatimOwnerAdapter]);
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
      const case9 = new ClaimVerificationService(makeConfigService('test-key'), undefined, undefined, [shortSourceAdapter]);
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
        const svc = new ClaimVerificationService(makeConfigService('test-key'), undefined, undefined, [asnPrefixAdapter]);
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
        const svc = new ClaimVerificationService(makeConfigService('test-key'), undefined, undefined, [oppositeReformatAdapter]);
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
        const svc = new ClaimVerificationService(makeConfigService('test-key'), undefined, undefined, [singleAdapter]);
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
      const case12d = new ClaimVerificationService(makeConfigService('test-key'), undefined, undefined, [delimiterAdapter]);
      const case12dSentinel = 'Delimiter prevents Source matching SourceAlpha.';
      installMockLlm(case12d, {
        status: 'verified',
        confidence: 0.9,
        supporting: [{ source: 'Source', excerpt: 'Alpha telemetry observed.', credibility: 'high' }],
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
      const case12s = new ClaimVerificationService(makeConfigService('test-key'), undefined, undefined, [suffixAdapter]);
      const case12sSentinel = 'Suffix equality binds reuters.com to GDELT: reuters.com.';
      installMockLlm(case12s, {
        status: 'verified',
        confidence: 0.9,
        supporting: [{ source: 'reuters.com', excerpt: 'Network disruption reported globally.', credibility: 'high' }],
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
        const svc = new ClaimVerificationService(makeConfigService('test-key'), undefined, undefined, [adapter]);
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
        const svc = new ClaimVerificationService(makeConfigService('test-key'), undefined, undefined, [adapter]);
        const sentinel = `Wrong variant rejected: ${wrongVariant}`;
        installMockLlm(svc, {
          status: 'verified',
          confidence: 0.9,
          supporting: [
            { source: wrongVariant, excerpt: 'RDAP foo-bar.com: registrar/org=Beta Registrar', credibility: 'high' },
          ],
          contradicting: [],
          reasoning: sentinel,
          caveats: [],
        });
        const r = await svc.verifySingleClaim(makeClaim({ claim: `Case 13b wrong variant ${wrongVariant}` }));
        expect(r.reasoning).toBe(sentinel);
        expect(r.status).toBe('unverified');
        expect(r.droppedUngroundedCitations).toBe(1);
      }

      // Case 14 (Claude P1-2): Descriptive display names and prompt headers stay accepted.
      const displayCases: Array<{ label: string; sent: string; cited: string; excerpt: string }> = [
        { label: 'gdelt-global', sent: 'GDELT: reuters.com', cited: 'GDELT Global News', excerpt: 'Global fiber cut reported.' },
        { label: 'wiki-article', sent: 'Wikipedia: Cloudflare', cited: 'Wikipedia article', excerpt: 'Cloudflare operates a global CDN.' },
        { label: 'ripestat-ncc', sent: 'RIPEstat: AS13335', cited: 'RIPEstat (RIPE NCC)', excerpt: 'AS13335 announced=true.' },
        { label: 'ripestat-health', sent: 'RIPEstat: AS13335', cited: 'RIPEstat BGP Health', excerpt: 'AS13335 announced=true.' },
        {
          label: 'ripestat-header',
          sent: 'RIPEstat: AS13335',
          cited: 'RIPEstat: AS13335 | credibility: high, stance: neutral',
          excerpt: 'AS13335 announced=true.',
        },
        { label: 'sec-filing', sent: 'SEC EDGAR: Apple Inc. (10-K)', cited: 'SEC EDGAR filing', excerpt: 'Annual report filed.' },
        { label: 'sec-truncated', sent: 'SEC EDGAR: Apple Inc. (10-K)', cited: 'SEC EDGAR: Apple Inc.', excerpt: 'Annual report filed.' },
        { label: 'github-api', sent: 'GitHub: org/repo', cited: 'GitHub API', excerpt: 'Repository created in 2025.' },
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
        const svc = new ClaimVerificationService(makeConfigService('test-key'), undefined, undefined, [adapter]);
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
        const svc = new ClaimVerificationService(makeConfigService('test-key'), undefined, undefined, [singleAs13335Adapter]);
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
        const svc = new ClaimVerificationService(makeConfigService('test-key'), undefined, undefined, [ipv6ReformatAdapter]);
        const sentinel = `IPv6 reformat accepted: ${v6Label}`;
        installMockLlm(svc, {
          status: 'verified',
          confidence: 0.9,
          supporting: [{ source: v6Label, excerpt: 'IP 2606:4700::1111 routed by AS13335.', credibility: 'high' }],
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
        const svc = new ClaimVerificationService(makeConfigService('test-key'), undefined, undefined, [oppositeAsnPairAdapter]);
        const sentinel = `Positive wrapped/separated accepted: ${wrappedValid}`;
        installMockLlm(svc, {
          status: 'verified',
          confidence: 0.9,
          supporting: [{ source: wrappedValid, excerpt: 'Shared BGP observation text.', credibility: 'high' }],
          contradicting: [],
          reasoning: sentinel,
          caveats: [],
        });
        const r = await svc.verifySingleClaim(makeClaim({ claim: `Case 16b wrapped ${wrappedValid}` }));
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
      const case16m = new ClaimVerificationService(makeConfigService('test-key'), undefined, undefined, [mixedProviderAdapter]);
      const case16mSentinel = 'Multiword provider remains generic despite shorter sibling provider.';
      installMockLlm(case16m, {
        status: 'verified',
        confidence: 0.9,
        supporting: [{ source: 'RIPEstat Country Routing', excerpt: 'Iran RIS routing health observed.', credibility: 'high' }],
        contradicting: [],
        reasoning: case16mSentinel,
        caveats: [],
      });
      const res16m = await case16m.verifySingleClaim(makeClaim({ claim: 'Case 16c mixed provider label' }));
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
      const case16h = new ClaimVerificationService(makeConfigService('test-key'), undefined, undefined, [bareIpv6SourceAdapter]);
      const case16hSentinel = 'Hex prefix 2606 must not split bare IPv6 source.';
      installMockLlm(case16h, {
        status: 'verified',
        confidence: 0.9,
        supporting: [{ source: '2606', excerpt: 'Anycast response observed.', credibility: 'high' }],
        contradicting: [],
        reasoning: case16hSentinel,
        caveats: [],
      });
      const res16h = await case16h.verifySingleClaim(makeClaim({ claim: 'Case 16d bare ipv6 hex guard' }));
      expect(res16h.reasoning).toBe(case16hSentinel);
      expect(res16h.status).toBe('verified');
      expect(res16h.droppedUngroundedCitations).toBe(0);
    });
  });
});
