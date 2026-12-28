import {
  CanActivate,
  ExecutionContext,
  Injectable,
  Optional,
  SetMetadata,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';

export const SIDECAR_NODE_AUTH_KEY = 'veritas:sidecarNodeAuth';
export const SidecarNodeAuth = () => SetMetadata(SIDECAR_NODE_AUTH_KEY, true);

/**
 * Global API-key guard.
 *
 * When VERITAS_API_KEY is set, every request must present it via the
 * `x-api-key` header (or `Authorization: Bearer <key>`). When unset, the
 * guard allows everything — dev mode; `validateEnv()` refuses to start
 * production without a key.
 *
 * /health stays open so orchestrators can probe liveness without secrets.
 * Routes marked `@SidecarNodeAuth()` delegate auth to `SidecarNodeAuthGuard`.
 */
@Injectable()
export class ApiKeyGuard implements CanActivate {
  constructor(@Optional() private readonly reflector?: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    if (
      this.reflector?.getAllAndOverride<boolean>(SIDECAR_NODE_AUTH_KEY, [
        context.getHandler(),
        context.getClass(),
      ])
    ) {
      return true;
    }

    const expected = process.env['VERITAS_API_KEY'];
    if (!expected) {
      return true;
    }

    const request = context.switchToHttp().getRequest<Request>();
    if (request.path === '/health') {
      return true;
    }

    const headerKey = request.headers['x-api-key'];
    const bearer = request.headers.authorization?.replace(/^Bearer\s+/i, '');
    // EventSource (SSE) cannot set request headers — allow ?apiKey= for streams
    const queryKey = request.query['apiKey'];
    const provided =
      typeof headerKey === 'string'
        ? headerKey
        : (bearer ?? (typeof queryKey === 'string' ? queryKey : undefined));

    if (provided !== expected) {
      throw new UnauthorizedException('Missing or invalid API key');
    }
    return true;
  }
}
