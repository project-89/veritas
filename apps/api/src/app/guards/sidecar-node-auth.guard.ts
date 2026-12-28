import {
  CanActivate,
  ExecutionContext,
  Injectable,
  SetMetadata,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { SidecarIngestService } from '@veritas/ingestion';
import type { SidecarIngestScope } from '@veritas/shared/types';
import type { Request } from 'express';

export const SIDECAR_SCOPE_KEY = 'veritas:sidecarScope';
export const SidecarScope = (scope: SidecarIngestScope) => SetMetadata(SIDECAR_SCOPE_KEY, scope);

export interface SidecarAuthenticatedRequest extends Request {
  sidecarNodeId?: string;
}

@Injectable()
export class SidecarNodeAuthGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly sidecarIngestService: SidecarIngestService,
  ) {}

  canActivate(context: ExecutionContext): boolean {
    const scope = this.reflector.getAllAndOverride<SidecarIngestScope>(SIDECAR_SCOPE_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (!scope) {
      throw new UnauthorizedException('Sidecar ingest scope is not configured');
    }

    const request = context.switchToHttp().getRequest<SidecarAuthenticatedRequest>();
    const result = this.sidecarIngestService.authenticateAndCheckRateLimit(
      request.headers.authorization,
      request.headers['x-veritas-node-id'],
      scope,
    );
    request.sidecarNodeId = result.nodeId;
    return true;
  }
}
