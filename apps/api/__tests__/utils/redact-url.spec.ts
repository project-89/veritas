import type { ArgumentsHost } from '@nestjs/common';
import { HttpException, HttpStatus, Logger, NotFoundException } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';
import { LoggingMiddleware } from '../../src/app/middleware/logging.middleware';
import { redactSensitiveQueryParams } from '../../src/app/utils/redact-url';
import { GlobalExceptionFilter } from '../../src/filters/global-exception.filter';

describe('redactSensitiveQueryParams', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('redacts apiKey, token, access_token, secret, and key query params while preserving others', () => {
    const raw =
      '/events/stream?categories=media&apiKey=super-secret-123&token=abc&access_token=def&secret=ghi&key=jkl&regions=eu';
    const redacted = redactSensitiveQueryParams(raw);
    expect(redacted).toContain('/events/stream?');
    expect(redacted).toContain('categories=media');
    expect(redacted).toContain('regions=eu');
    expect(redacted).not.toContain('super-secret-123');
    expect(redacted).not.toContain('token=abc');
    expect(redacted).not.toContain('access_token=def');
    expect(redacted).not.toContain('secret=ghi');
    expect(redacted).not.toContain('key=jkl');
    expect(redacted).toContain('apiKey=[REDACTED]');
  });

  it('leaves URLs without sensitive params untouched', () => {
    expect(redactSensitiveQueryParams('/health')).toBe('/health');
    expect(redactSensitiveQueryParams('/events/recent?limit=500')).toBe('/events/recent?limit=500');
  });

  it('redacts apiKey in LoggingMiddleware', () => {
    const logSpy = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    const middleware = new LoggingMiddleware();
    let finishCb: (() => void) | undefined;
    const req = {
      method: 'GET',
      originalUrl: '/events/stream?categories=media&apiKey=super-secret-123',
    } as Request;
    const res = {
      statusCode: 200,
      on: (event: string, cb: () => void) => {
        if (event === 'finish') finishCb = cb;
      },
    } as unknown as Response;
    const next = jest.fn() as NextFunction;

    middleware.use(req, res, next);
    expect(next).toHaveBeenCalledTimes(1);
    finishCb?.();

    expect(logSpy).toHaveBeenCalledTimes(1);
    const logged = logSpy.mock.calls[0]?.[0] as string;
    expect(logged).toContain('apiKey=[REDACTED]');
    expect(logged).not.toContain('super-secret-123');
  });

  it('redacts apiKey in GlobalExceptionFilter log and JSON response path', () => {
    const errSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const filter = new GlobalExceptionFilter();
    const jsonMock = jest.fn();
    const statusMock = jest.fn().mockReturnValue({ json: jsonMock });
    const req = {
      method: 'GET',
      url: '/events/stream?categories=media&apiKey=super-secret-123',
    } as Request;
    const res = { status: statusMock } as unknown as Response;
    const host = {
      switchToHttp: () => ({
        getRequest: () => req,
        getResponse: () => res,
      }),
    } as unknown as ArgumentsHost;

    filter.catch(new HttpException('Unauthorized', HttpStatus.UNAUTHORIZED), host);

    expect(errSpy).toHaveBeenCalledTimes(1);
    const logged = errSpy.mock.calls[0]?.[0] as string;
    expect(logged).toContain('apiKey=[REDACTED]');
    expect(logged).not.toContain('super-secret-123');

    const payload = jsonMock.mock.calls[0]?.[0] as { path: string };
    expect(payload.path).toContain('apiKey=[REDACTED]');
    expect(payload.path).not.toContain('super-secret-123');
  });

  it('redacts sensitive params in NotFoundException messages, stacks, and JSON response payloads', () => {
    const errSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const filter = new GlobalExceptionFilter();
    const jsonMock = jest.fn();
    const statusMock = jest.fn().mockReturnValue({ json: jsonMock });
    const req = {
      method: 'GET',
      url: '/events/missing/stream?apiKey=EXAMPLE',
    } as Request;
    const res = { status: statusMock } as unknown as Response;
    const host = {
      switchToHttp: () => ({
        getRequest: () => req,
        getResponse: () => res,
      }),
    } as unknown as ArgumentsHost;

    filter.catch(new NotFoundException('Cannot GET /events/missing/stream?apiKey=EXAMPLE'), host);

    expect(errSpy).toHaveBeenCalledTimes(1);
    const loggedMessage = errSpy.mock.calls[0]?.[0] as string;
    const loggedStack = errSpy.mock.calls[0]?.[1] as string;
    expect(loggedMessage).toContain('apiKey=[REDACTED]');
    expect(loggedMessage).not.toContain('EXAMPLE');
    expect(loggedStack).toContain('apiKey=[REDACTED]');
    expect(loggedStack).not.toContain('EXAMPLE');

    const payload = jsonMock.mock.calls[0]?.[0] as { path: string; message: string };
    expect(payload.path).toContain('apiKey=[REDACTED]');
    expect(payload.path).not.toContain('EXAMPLE');
    expect(payload.message).toContain('apiKey=[REDACTED]');
    expect(payload.message).not.toContain('EXAMPLE');
  });

  it('redacts percent-encoded param names and values containing punctuation in NotFoundException', () => {
    const errSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const filter = new GlobalExceptionFilter();
    const jsonMock = jest.fn();
    const statusMock = jest.fn().mockReturnValue({ json: jsonMock });

    const cases = [
      {
        url: '/events/missing/stream?api%4Bey=EXAMPLE',
        forbidden: ['EXAMPLE'],
        required: ['[REDACTED]'],
      },
      {
        url: '/events/missing/stream?apiKey=EXA,MPLE&other=ok',
        forbidden: ['EXA', 'MPLE'],
        required: ['apiKey=[REDACTED]', 'other=ok'],
      },
      {
        url: '/events/AT&T/stream?apiKey=EXAMPLE&other=ok',
        forbidden: ['EXAMPLE'],
        required: ['apiKey=[REDACTED]', 'other=ok'],
      },
      {
        url: '/events/AT&T=1/stream?apiKey=EXAMPLE&other=ok',
        forbidden: ['EXAMPLE'],
        required: ['apiKey=[REDACTED]', 'other=ok'],
      },
      {
        url: `/${'?a='.repeat(2500)}?apiKey=DEEP_SECRET&other=ok`,
        forbidden: ['DEEP_SECRET'],
        required: ['apiKey=[REDACTED]', 'other=ok'],
      },
      {
        url: '/events?next=/stream?apiKey=INNER&token=OUTER',
        forbidden: ['INNER', 'OUTER'],
        required: ['[REDACTED]'],
      },
      {
        url: '/events?next=%2Fstream%3FapiKey%3DINNER&token=OUTER',
        forbidden: ['INNER', 'OUTER'],
        required: ['[REDACTED]'],
      },
      {
        url: '/events?next=%252Fstream%253FapiKey%253DINNER&token=OUTER',
        forbidden: ['INNER', 'OUTER'],
        required: ['[REDACTED]'],
      },
      {
        url: '/events?next=/stream?apiKey%3DINNER&token=OUTER',
        forbidden: ['INNER', 'OUTER'],
        required: ['[REDACTED]'],
      },
      {
        url: '/events?next=/stream%3FapiKey=INNER&token=OUTER',
        forbidden: ['INNER', 'OUTER'],
        required: ['[REDACTED]'],
      },
      {
        url: '/events?next=%2Fstream%3Fbad=%E0%A4%A%26apiKey%3DINNER&token=OUTER',
        forbidden: ['INNER', 'OUTER'],
        required: ['[REDACTED]'],
      },
      {
        url: '/events?next=%252Fstream%253Fbad%253D%FF%2526apiKey%253DINNER&token=OUTER',
        forbidden: ['INNER', 'OUTER'],
        required: ['[REDACTED]'],
      },
      {
        url: '/events?next=%2Fstream%3Fapi%254Bey%3DINNER&token=OUTER',
        forbidden: ['INNER', 'OUTER'],
        required: ['[REDACTED]'],
      },
      {
        url: '/events?next=%2Fstream%3Fapi%254Bey%253DINNER&token=OUTER',
        forbidden: ['INNER', 'OUTER'],
        required: ['[REDACTED]'],
      },
      {
        url: '/events?next=%2Fstream%3Fapi%254Bey%253DINNER%3D&token=OUTER',
        forbidden: ['INNER', 'OUTER'],
        required: ['[REDACTED]'],
      },
      {
        url: '/events?next=%2Fstream%3Fapi%254Bey%253DBearer%20INNER&token=OUTER',
        forbidden: ['Bearer', 'INNER', 'OUTER'],
        required: ['[REDACTED]'],
      },
      {
        url: '/events?next=%2Fstream%3FapiKey%3DBearer+INNER&token=OUTER',
        forbidden: ['Bearer', 'INNER', 'OUTER'],
        required: ['[REDACTED]'],
      },
      {
        url: '/events?next=%2Fstream%3FapiKey%25253Dfoo%3FINNER&token=OUTER',
        forbidden: ['foo', 'INNER', 'OUTER'],
        required: ['[REDACTED]'],
      },
      {
        url: '/events?next=%2Fstream%3FapiKey%253Dfoo%3FINNER&token=OUTER',
        forbidden: ['foo', 'INNER', 'OUTER'],
        required: ['[REDACTED]'],
      },
      {
        url: '/events?next=%252Fstream%253FapiKey%253Dfoo%3FINNER&token=OUTER',
        forbidden: ['foo', 'INNER', 'OUTER'],
        required: ['[REDACTED]'],
      },
      {
        url: '/events?next=%25252Fstream%25253FapiKey%25253Dfoo%253FINNER&token=OUTER',
        forbidden: ['foo', 'INNER', 'OUTER'],
        required: ['[REDACTED]'],
      },
      {
        url: `/${'?a=%FF'.repeat(2500)}?apiKey=DEEP_SECRET&other=ok`,
        forbidden: ['DEEP_SECRET'],
        required: ['apiKey=[REDACTED]', 'other=ok'],
      },
      {
        url: '/events?next=%252Fstream%253FapiKey%253Dfoo%3Ftoken%3DINNER&token=OUTER',
        forbidden: ['foo', 'INNER', 'OUTER'],
        required: ['[REDACTED]'],
      },
      {
        url: '/events?next=/stream?apiKey=foo%26INNER&token=OUTER',
        forbidden: ['foo', 'INNER', 'OUTER'],
        required: ['[REDACTED]'],
      },
      {
        url: '/events?next=/stream?apiKey=foo%23INNER&token=OUTER',
        forbidden: ['foo', 'INNER', 'OUTER'],
        required: ['[REDACTED]'],
      },
      {
        url: '/events?next=/stream?flag?apiKey=INNER&token=OUTER',
        forbidden: ['INNER', 'OUTER'],
        required: ['[REDACTED]'],
      },
      {
        url: `/${'#a'.repeat(8000)}?apiKey=FRAG_SECRET`,
        forbidden: ['FRAG_SECRET'],
        required: ['apiKey=[REDACTED]'],
      },
      {
        url: '/events?next=apiKey%253DMARKER%26return%3D%252Fstream%253Ftoken%253DOTHER&token=OUTER',
        forbidden: ['MARKER', 'OTHER', 'OUTER'],
        required: ['[REDACTED]'],
      },
      {
        url: '/events?next=%2Fstream%3FapiKey%3DINNER%26q%3Drock%2526roll&token=OUTER',
        forbidden: ['INNER', 'OUTER'],
        required: ['[REDACTED]'],
      },
      {
        url: `/${'?a'.repeat(32000)}?apiKey=LINEAR_SECRET&other=ok`,
        forbidden: ['LINEAR_SECRET'],
        required: ['apiKey=[REDACTED]', 'other=ok'],
      },
      {
        url: '/events?%6Eext=apiKey%3DMARKER%26token%3DOTHER&token=OUTER',
        forbidden: ['MARKER', 'OTHER', 'OUTER'],
        required: ['[REDACTED]'],
      },
      {
        url: '/events?next=apiKey%3DMARKER%26token%3DOTHER?flag&token=OUTER',
        forbidden: ['MARKER', 'OTHER', 'OUTER'],
        required: ['[REDACTED]'],
      },
      {
        url: '/events?%6Eext=apiKey%3DMARKER%26token%3DOTHER?flag&token=OUTER',
        forbidden: ['MARKER', 'OTHER', 'OUTER'],
        required: ['[REDACTED]'],
      },
      {
        url: '/events?apiKey%3DMARKER=%26token%3DOTHER',
        forbidden: ['MARKER', 'OTHER'],
        required: ['[REDACTED]'],
      },
      {
        url: '/events?apiKey%3DMARKER=%26token%3DOTHER?flag',
        forbidden: ['MARKER', 'OTHER'],
        required: ['[REDACTED]'],
      },
      {
        url: '/events?apiKey%253DMARKER=%26token%3DOTHER',
        forbidden: ['MARKER', 'OTHER'],
        required: ['[REDACTED]'],
      },
      {
        url: '/events?apiKey%3DMARKER=PLAIN_SECRET',
        forbidden: ['MARKER', 'PLAIN_SECRET'],
        required: ['[REDACTED]'],
      },
      {
        url: '/events?apiKey%3DMARKER%26token=OTHER',
        forbidden: ['MARKER', 'OTHER'],
        required: ['[REDACTED]'],
      },
      {
        url: '/ev%65nts?next=apiKey%3DMARKER%26token%3DOTHER?flag',
        forbidden: ['MARKER', 'OTHER'],
        required: ['[REDACTED]'],
      },
      {
        url: '/events?%6Eext=/s?next=apiKey%3DMARKER%26token%3DOTHER?flag',
        forbidden: ['MARKER', 'OTHER'],
        required: ['[REDACTED]'],
      },
      {
        url: '/events?%6Eext=apiKey=MARKER',
        forbidden: ['MARKER'],
        required: ['[REDACTED]'],
      },
      {
        url: '/events?next=apiKey%3D[REDACTED]?INNER&token=OUTER',
        forbidden: ['INNER', 'OUTER'],
        required: ['[REDACTED]'],
      },
      {
        url: '/events?next=apiKey%253D[REDACTED]?INNER&token=OUTER',
        forbidden: ['INNER', 'OUTER'],
        required: ['[REDACTED]'],
      },
      {
        url: '/events?next=next%3D%2Fstream%253FapiKey%3D[REDACTED]?INNER&token=OUTER',
        forbidden: ['INNER', 'OUTER'],
        required: ['[REDACTED]'],
      },
      {
        url: `/events?next=${'a%3D'.repeat(16000)}apiKey%3DSECRET?flag`,
        forbidden: ['SECRET'],
        required: ['[REDACTED]'],
      },
      {
        url: `/events?${Array.from({ length: 4000 }, (_, i) => `k${i}=1`).join('&')}&apiKey=SECRET`,
        forbidden: ['SECRET'],
        required: ['apiKey=[REDACTED]', 'k0=1', 'k3999=1'],
      },
      {
        url: '/events?next=/s%3FapiKey=INNER%26q%3D1',
        forbidden: ['INNER'],
        required: ['[REDACTED]', 'q%3D1'],
      },
      {
        url: '/events?next=/s%3FapiKey=INNER%26q%3Drock%2526roll',
        forbidden: ['INNER'],
        required: ['[REDACTED]', 'q%3Drock%2526roll'],
      },
      {
        url: '/events?next=/s%3FapiKey=INNER%26token%3DOTHER%26q%3D1',
        forbidden: ['INNER', 'OTHER'],
        required: ['[REDACTED]', 'q%3D1'],
      },
      {
        url: '/events?next=/s%3FapiKey=[REDACTED]%26q%3D1',
        forbidden: [],
        required: ['[REDACTED]', 'q%3D1'],
      },
      {
        url: '/events?next=/s%3FapiKey=%5BREDACTED%5D%26q%3D1',
        forbidden: [],
        required: ['%5BREDACTED%5D', 'q%3D1'],
      },
      {
        url: '/events?next=/s%3FapiKey=%5BREDACTED%5D%26q%3Drock%2526roll',
        forbidden: [],
        required: ['%5BREDACTED%5D', 'q%3Drock%2526roll'],
      },
      {
        url: '/events?next=/s%253FapiKey=%255BREDACTED%255D%2526q%253D1',
        forbidden: [],
        required: ['%255BREDACTED%255D', 'q%253D1'],
      },
      {
        url: '/events?next=/s%3FapiKey=%5BREDACTED%5DLEAK%26q%3D1',
        forbidden: ['LEAK'],
        required: ['[REDACTED]', 'q%3D1'],
      },
    ];

    for (const c of cases) {
      errSpy.mockClear();
      jsonMock.mockClear();
      const req = { method: 'GET', url: c.url } as Request;
      const res = { status: statusMock } as unknown as Response;
      const host = {
        switchToHttp: () => ({
          getRequest: () => req,
          getResponse: () => res,
        }),
      } as unknown as ArgumentsHost;

      filter.catch(new NotFoundException(`Cannot GET ${c.url}`), host);

      const loggedMessage = errSpy.mock.calls[0]?.[0] as string;
      const loggedStack = errSpy.mock.calls[0]?.[1] as string;
      const payload = jsonMock.mock.calls[0]?.[0] as { path: string; message: string };

      for (const field of [loggedMessage, loggedStack, payload.path, payload.message]) {
        for (const secret of c.forbidden) {
          expect(field).not.toContain(secret);
        }
        for (const token of c.required) {
          expect(field).toContain(token);
        }
      }
    }

    // Verify LoggingMiddleware redacts both raw and percent-encoded nested credentials.
    const logSpy = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    const mw = new LoggingMiddleware();
    for (const url of [
      '/events?next=/stream?apiKey=INNER&token=OUTER',
      '/events?next=%2Fstream%3FapiKey%3DINNER&token=OUTER',
      '/events?next=%252Fstream%253FapiKey%253DINNER&token=OUTER',
      '/events?next=/stream?apiKey%3DINNER&token=OUTER',
      '/events?next=/stream%3FapiKey=INNER&token=OUTER',
      '/events?next=%2Fstream%3Fbad=%E0%A4%A%26apiKey%3DINNER&token=OUTER',
      '/events?next=%252Fstream%253Fbad%253D%FF%2526apiKey%253DINNER&token=OUTER',
      '/events?next=%2Fstream%3Fapi%254Bey%3DINNER&token=OUTER',
      '/events?next=%2Fstream%3Fapi%254Bey%253DINNER&token=OUTER',
      '/events?next=%2Fstream%3Fapi%254Bey%253DINNER%3D&token=OUTER',
      '/events?next=%2Fstream%3Fapi%254Bey%253DBearer%20INNER&token=OUTER',
      '/events?next=%2Fstream%3FapiKey%3DBearer+INNER&token=OUTER',
      '/events?next=%2Fstream%3FapiKey%25253Dfoo%3FINNER&token=OUTER',
      '/events?next=%2Fstream%3FapiKey%253Dfoo%3FINNER&token=OUTER',
      '/events?next=%252Fstream%253FapiKey%253Dfoo%3FINNER&token=OUTER',
      '/events?next=%25252Fstream%25253FapiKey%25253Dfoo%253FINNER&token=OUTER',
      '/events?next=%252Fstream%253FapiKey%253Dfoo%3Ftoken%3DINNER&token=OUTER',
      '/events?next=/stream?apiKey=foo%26INNER&token=OUTER',
      '/events?next=/stream?apiKey=foo%23INNER&token=OUTER',
      '/events?next=/stream?flag?apiKey=INNER&token=OUTER',
      '/events?next=apiKey%253DMARKER%26return%3D%252Fstream%253Ftoken%253DOTHER&token=OUTER',
      '/events?next=%2Fstream%3FapiKey%3DINNER%26q%3Drock%2526roll&token=OUTER',
      '/events?%6Eext=apiKey%3DMARKER%26token%3DOTHER&token=OUTER',
      '/events?next=apiKey%3DMARKER%26token%3DOTHER?flag&token=OUTER',
      '/events?%6Eext=apiKey%3DMARKER%26token%3DOTHER?flag&token=OUTER',
      '/events?apiKey%3DMARKER=%26token%3DOTHER',
      '/events?apiKey%3DMARKER=%26token%3DOTHER?flag',
      '/events?apiKey%253DMARKER=%26token%3DOTHER',
      '/events?apiKey%3DMARKER=PLAIN_SECRET',
      '/events?apiKey%3DMARKER%26token=OTHER',
      '/ev%65nts?next=apiKey%3DMARKER%26token%3DOTHER?flag',
      '/events?%6Eext=/s?next=apiKey%3DMARKER%26token%3DOTHER?flag',
      '/events?%6Eext=apiKey=MARKER',
      '/events?next=apiKey%3D[REDACTED]?INNER&token=OUTER',
      '/events?next=apiKey%253D[REDACTED]?INNER&token=OUTER',
      '/events?next=next%3D%2Fstream%253FapiKey%3D[REDACTED]?INNER&token=OUTER',
      '/events?next=/s%3FapiKey=INNER%26q%3D1',
      '/events?next=/s%3FapiKey=INNER%26q%3Drock%2526roll',
      '/events?next=/s%3FapiKey=INNER%26token%3DOTHER%26q%3D1',
      '/events?next=/s%3FapiKey=[REDACTED]%26q%3D1',
      '/events?next=/s%3FapiKey=%5BREDACTED%5DLEAK%26q%3D1',
    ]) {
      logSpy.mockClear();
      let finishCb: (() => void) | undefined;
      mw.use(
        { method: 'GET', originalUrl: url } as Request,
        {
          statusCode: 404,
          on: (ev: string, cb: () => void) => {
            if (ev === 'finish') finishCb = cb;
          },
        } as unknown as Response,
        jest.fn() as NextFunction,
      );
      finishCb?.();
      const mwLogged = logSpy.mock.calls[0]?.[0] as string;
      expect(mwLogged).not.toContain('INNER');
      expect(mwLogged).not.toContain('OUTER');
      for (const secret of ['Bearer', 'foo', 'MARKER', 'OTHER', 'PLAIN_SECRET', 'LEAK']) {
        if (url.includes(secret)) {
          expect(mwLogged).not.toContain(secret);
        }
      }
      expect(mwLogged).toContain('[REDACTED]');
    }

    // Preserve unaffected nested query value encoding (q=rock&roll must not split into roll param).
    const preserved = redactSensitiveQueryParams(
      '/events?next=%2Fstream%3FapiKey%3DINNER%26q%3Drock%2526roll&token=OUTER',
    );
    const outerParsed = new URL(preserved, 'http://localhost');
    const innerNext = outerParsed.searchParams.get('next');
    expect(innerNext).not.toBeNull();
    const innerParsed = new URL(innerNext!, 'http://localhost');
    expect(innerParsed.searchParams.get('q')).toBe('rock&roll');
    expect(innerParsed.searchParams.has('roll')).toBe(false);

    // Preserve outer delimiters when decoding nested values with encoded keys or trailing `?`.
    const encodedKeyPreserved = redactSensitiveQueryParams(
      '/events?%6Eext=apiKey%3DMARKER%26token%3DOTHER&token=OUTER',
    );
    expect(encodedKeyPreserved.startsWith('/events?%6Eext=')).toBe(true);
    expect(encodedKeyPreserved).not.toContain('MARKER');
    expect(encodedKeyPreserved).not.toContain('OTHER');
    expect(encodedKeyPreserved).not.toContain('OUTER');
    expect(encodedKeyPreserved).toContain('token=[REDACTED]');

    const trailingQPreserved = redactSensitiveQueryParams(
      '/events?next=apiKey%3DMARKER%26token%3DOTHER?flag&token=OUTER',
    );
    expect(trailingQPreserved.startsWith('/events?next=')).toBe(true);
    expect(trailingQPreserved).not.toContain('MARKER');
    expect(trailingQPreserved).not.toContain('OTHER');
    expect(trailingQPreserved).not.toContain('OUTER');
    expect(trailingQPreserved).toContain('token=[REDACTED]');

    const combinedPreserved = redactSensitiveQueryParams(
      '/events?%6Eext=apiKey%3DMARKER%26token%3DOTHER?flag&token=OUTER',
    );
    expect(combinedPreserved.startsWith('/events?%6Eext=')).toBe(true);
    expect(combinedPreserved).not.toContain('MARKER');
    expect(combinedPreserved).not.toContain('OTHER');
    expect(combinedPreserved).not.toContain('OUTER');
    expect(combinedPreserved).toContain('token=[REDACTED]');

    // Per-atom boundary preservation for encoded paths, nested keys, and literal assignments.
    const encodedPathPreserved = redactSensitiveQueryParams(
      '/ev%65nts?next=apiKey%3DMARKER%26token%3DOTHER?flag',
    );
    expect(encodedPathPreserved.startsWith('/ev%65nts?next=')).toBe(true);
    expect(encodedPathPreserved).not.toContain('MARKER');
    expect(encodedPathPreserved).not.toContain('OTHER');

    const encodedOuterNestedPreserved = redactSensitiveQueryParams(
      '/events?%6Eext=/s?next=apiKey%3DMARKER%26token%3DOTHER?flag',
    );
    expect(encodedOuterNestedPreserved.startsWith('/events?%6Eext=/s?next=')).toBe(true);
    expect(encodedOuterNestedPreserved).not.toContain('MARKER');
    expect(encodedOuterNestedPreserved).not.toContain('OTHER');

    expect(redactSensitiveQueryParams('/events?%6Eext=apiKey=MARKER')).toBe(
      '/events?%6Eext=apiKey=[REDACTED]',
    );

    const encodedKeyAssignmentPreserved = redactSensitiveQueryParams(
      '/events?apiKey%3DMARKER=%26token%3DOTHER',
    );
    expect(encodedKeyAssignmentPreserved.startsWith('/events?')).toBe(true);
    expect(encodedKeyAssignmentPreserved).not.toContain('MARKER');
    expect(encodedKeyAssignmentPreserved).not.toContain('OTHER');

    const encodedChainPreserved = redactSensitiveQueryParams(
      `/events?next=${'a%3D'.repeat(16000)}apiKey%3DSECRET?flag`,
    );
    expect(encodedChainPreserved.startsWith('/events?next=')).toBe(true);
    expect(encodedChainPreserved).not.toContain('SECRET');
    expect(encodedChainPreserved).toContain('[REDACTED]');

    const manyKeysPreserved = redactSensitiveQueryParams(
      `/events?${Array.from({ length: 4000 }, (_, i) => `k${i}=1`).join('&')}&apiKey=SECRET`,
    );
    expect(manyKeysPreserved.startsWith('/events?k0=1&')).toBe(true);
    expect(manyKeysPreserved).toContain('k3999=1&apiKey=[REDACTED]');
    expect(manyKeysPreserved).not.toContain('SECRET');

    // Preserve unrelated nested sibling params on mixed encoded delimiter + literal '='.
    expect(redactSensitiveQueryParams('/events?next=/s%3FapiKey=INNER%26q%3D1')).toBe(
      '/events?next=%2Fs%3FapiKey%3D[REDACTED]%26q%3D1',
    );
    const mixedRockRoll = redactSensitiveQueryParams(
      '/events?next=/s%3FapiKey=INNER%26q%3Drock%2526roll',
    );
    const mixedOuterParsed = new URL(mixedRockRoll, 'http://localhost');
    const mixedInnerNext = mixedOuterParsed.searchParams.get('next');
    expect(mixedInnerNext).not.toBeNull();
    const mixedInnerParsed = new URL(mixedInnerNext!, 'http://localhost');
    expect(mixedInnerParsed.searchParams.get('apiKey')).toBe('[REDACTED]');
    expect(mixedInnerParsed.searchParams.get('q')).toBe('rock&roll');
    expect(mixedInnerParsed.searchParams.has('roll')).toBe(false);

    const mixedIdempotent = redactSensitiveQueryParams('/events?next=/s%3FapiKey=[REDACTED]%26q%3D1');
    expect(mixedIdempotent).toContain('[REDACTED]');
    expect(mixedIdempotent).toContain('q%3D1');

    // Encoded redaction markers must also preserve sibling nested params across all 5 outputs.
    for (const { url, required, forbidden } of [
      {
        url: '/events?next=/s%3FapiKey=%5BREDACTED%5D%26q%3D1',
        required: ['%5BREDACTED%5D', 'q%3D1'],
        forbidden: [] as string[],
      },
      {
        url: '/events?next=/s%3FapiKey=%5BREDACTED%5D%26q%3Drock%2526roll',
        required: ['%5BREDACTED%5D', 'q%3Drock%2526roll'],
        forbidden: [] as string[],
      },
      {
        url: '/events?next=/s%253FapiKey=%255BREDACTED%255D%2526q%253D1',
        required: ['%255BREDACTED%255D', 'q%253D1'],
        forbidden: [] as string[],
      },
    ]) {
      logSpy.mockClear();
      let finishCb: (() => void) | undefined;
      mw.use(
        { method: 'GET', originalUrl: url } as Request,
        {
          statusCode: 404,
          on: (ev: string, cb: () => void) => {
            if (ev === 'finish') finishCb = cb;
          },
        } as unknown as Response,
        jest.fn() as NextFunction,
      );
      finishCb?.();
      const mwLogged = logSpy.mock.calls[0]?.[0] as string;
      for (const tok of required) expect(mwLogged).toContain(tok);
      for (const secret of forbidden) expect(mwLogged).not.toContain(secret);
    }

    const encRedacted = redactSensitiveQueryParams('/events?next=/s%3FapiKey=%5BREDACTED%5D%26q%3D1');
    const encRedactedNext = new URL(encRedacted, 'http://localhost').searchParams.get('next');
    expect(encRedactedNext).not.toBeNull();
    const encRedactedInner = new URL(encRedactedNext!, 'http://localhost');
    expect(encRedactedInner.searchParams.get('apiKey')).toBe('[REDACTED]');
    expect(encRedactedInner.searchParams.get('q')).toBe('1');

    const encRedactedRockRoll = redactSensitiveQueryParams(
      '/events?next=/s%3FapiKey=%5BREDACTED%5D%26q%3Drock%2526roll',
    );
    const encRockRollNext = new URL(encRedactedRockRoll, 'http://localhost').searchParams.get('next');
    expect(encRockRollNext).not.toBeNull();
    const encRockRollInner = new URL(encRockRollNext!, 'http://localhost');
    expect(encRockRollInner.searchParams.get('q')).toBe('rock&roll');
    expect(encRockRollInner.searchParams.has('roll')).toBe(false);

    const encRedactedLeak = redactSensitiveQueryParams(
      '/events?next=/s%3FapiKey=%5BREDACTED%5DLEAK%26q%3D1',
    );
    expect(encRedactedLeak).not.toContain('LEAK');
    expect(encRedactedLeak).toContain('[REDACTED]');
    expect(encRedactedLeak).toContain('q%3D1');
  });

  it('redacts sensitive params in nested exception arrays/objects and generic Error messages', () => {
    const errSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const filter = new GlobalExceptionFilter();
    const jsonMock = jest.fn();
    const statusMock = jest.fn().mockReturnValue({ json: jsonMock });
    const req = {
      method: 'GET',
      url: '/events/stream?token=req-tok',
    } as Request;
    const res = { status: statusMock } as unknown as Response;
    const host = {
      switchToHttp: () => ({
        getRequest: () => req,
        getResponse: () => res,
      }),
    } as unknown as ArgumentsHost;

    filter.catch(
      new HttpException(
        {
          error: 'Bad Request',
          message: [
            'Rejected /stream?token=arr-tok&secret=arr-sec',
            { detail: 'Upstream /x?access_token=nested-tok' },
          ],
        },
        HttpStatus.BAD_REQUEST,
      ),
      host,
    );

    const logged = errSpy.mock.calls[0]?.[0] as string;
    expect(logged).not.toContain('arr-tok');
    expect(logged).not.toContain('arr-sec');
    expect(logged).not.toContain('nested-tok');
    expect(logged).toContain('token=[REDACTED]');
    expect(logged).toContain('secret=[REDACTED]');
    expect(logged).toContain('access_token=[REDACTED]');

    const payload = jsonMock.mock.calls[0]?.[0] as { message: unknown[] };
    expect(JSON.stringify(payload.message)).not.toContain('arr-tok');
    expect(JSON.stringify(payload.message)).not.toContain('arr-sec');
    expect(JSON.stringify(payload.message)).not.toContain('nested-tok');

    errSpy.mockClear();
    jsonMock.mockClear();
    filter.catch(new Error('Fetch failed for /stream?token=err-tok&secret=err-sec'), host);
    const errLogged = errSpy.mock.calls[0]?.[0] as string;
    const errStack = errSpy.mock.calls[0]?.[1] as string;
    const errPayload = jsonMock.mock.calls[0]?.[0] as { message: string };
    for (const field of [errLogged, errStack, errPayload.message]) {
      expect(field).not.toContain('err-tok');
      expect(field).not.toContain('err-sec');
      expect(field).toContain('token=[REDACTED]');
      expect(field).toContain('secret=[REDACTED]');
    }
  });
});
