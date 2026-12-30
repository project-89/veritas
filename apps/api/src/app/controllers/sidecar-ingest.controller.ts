import { Body, Controller, Get, Post, Req, UseGuards } from '@nestjs/common';
import { GlobalEventAggregationService } from '@veritas/analysis';
import { SidecarIngestService } from '@veritas/ingestion';
import { SidecarNodeAuth } from '../guards/api-key.guard';
import {
  type SidecarAuthenticatedRequest,
  SidecarNodeAuthGuard,
  SidecarScope,
} from '../guards/sidecar-node-auth.guard';

@Controller('plugins/ingest')
export class SidecarIngestController {
  constructor(
    private readonly sidecarIngestService: SidecarIngestService,
    private readonly globalEvents: GlobalEventAggregationService,
  ) {}

  @Post('events')
  @SidecarNodeAuth()
  @SidecarScope('events')
  @UseGuards(SidecarNodeAuthGuard)
  async ingestEvents(@Req() req: SidecarAuthenticatedRequest, @Body() body: unknown) {
    return this.sidecarIngestService.ingestEvents(req.sidecarNodeId ?? '', body, (events) =>
      typeof this.globalEvents.ingestExternalEventsDetailed === 'function'
        ? this.globalEvents.ingestExternalEventsDetailed(events)
        : this.globalEvents.ingestExternalEvents(events),
    );
  }

  @Post('evidence-seeds')
  @SidecarNodeAuth()
  @SidecarScope('evidence-seeds')
  @UseGuards(SidecarNodeAuthGuard)
  async ingestEvidenceSeeds(@Req() req: SidecarAuthenticatedRequest, @Body() body: unknown) {
    return this.sidecarIngestService.ingestEvidenceSeeds(req.sidecarNodeId ?? '', body);
  }

  @Post('heartbeat')
  @SidecarNodeAuth()
  @SidecarScope('heartbeat')
  @UseGuards(SidecarNodeAuthGuard)
  heartbeat(@Req() req: SidecarAuthenticatedRequest, @Body() body: unknown) {
    return this.sidecarIngestService.recordHeartbeat(req.sidecarNodeId ?? '', body);
  }

  @Get('nodes')
  listNodes() {
    return {
      nodes: this.sidecarIngestService.getNodeStatuses(),
      generatedAt: new Date().toISOString(),
    };
  }
}
