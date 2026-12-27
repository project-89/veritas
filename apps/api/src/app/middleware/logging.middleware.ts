import { Injectable, Logger, NestMiddleware } from '@nestjs/common';
import { NextFunction, Request, Response } from 'express';
import { redactSensitiveQueryParams } from '../utils/redact-url';

@Injectable()
export class LoggingMiddleware implements NestMiddleware {
  private readonly logger = new Logger('HTTP');

  use(req: Request, res: Response, next: NextFunction): void {
    const { method, originalUrl } = req;
    const safeUrl = redactSensitiveQueryParams(originalUrl);
    const startTime = Date.now();

    res.on('finish', () => {
      const elapsed = Date.now() - startTime;
      const { statusCode } = res;
      this.logger.log(`${method} ${safeUrl} ${statusCode} - ${elapsed}ms`);
    });

    next();
  }
}
