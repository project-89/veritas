import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Delete,
  Get,
  Logger,
  NotFoundException,
  Param,
  Patch,
  PayloadTooLargeException,
  Post,
  Put,
  Query,
} from '@nestjs/common';
import {
  isValidEvidenceSeedKind,
  validateTelemetryProvenance,
  type TelemetryProvenance,
} from '@veritas/shared/types';
import { randomUUID } from 'crypto';
import { AlertRepository } from '../repositories/alert.repository';
import { AnalysisJobRepository } from '../repositories/analysis-job.repository';
import {
  InvestigationConcurrentModificationError,
  InvestigationNotFoundError,
  InvestigationPayloadTooLargeError,
  InvestigationRepository,
} from '../repositories/investigation.repository';
import { MentalModelRepository } from '../repositories/mental-model.repository';
import { ProjectDossierRepository } from '../repositories/project-dossier.repository';
import { ScanJobRepository } from '../repositories/scan-job.repository';
import { EvidenceSeed, Investigation, Snapshot } from '../schemas/investigation.schema';
import { MentalModel } from '../schemas/mental-model.schema';
import { ProjectDossier, ProjectDossierOverlap } from '../schemas/project-dossier.schema';
import {
  InvestigationEvidenceDossier,
  InvestigationEvidenceService,
} from '../services/investigation-evidence.service';
import { MentalModelService } from '../services/mental-model.service';
import { OnChainCorrelationService } from '../services/onchain-correlation.service';
import { ProjectDossierService } from '../services/project-dossier.service';

type InvestigationWithDossier = Investigation & {
  evidenceDossier: InvestigationEvidenceDossier;
};

/**
 * REST controller for managing investigations and their snapshots.
 */
@Controller('investigations')
export class InvestigationController {
  private readonly logger = new Logger(InvestigationController.name);

  constructor(
    private readonly investigationRepository: InvestigationRepository,
    private readonly investigationEvidenceService: InvestigationEvidenceService,
    private readonly projectDossierRepository: ProjectDossierRepository,
    private readonly mentalModelRepository: MentalModelRepository,
    private readonly scanJobRepository: ScanJobRepository,
    private readonly alertRepository: AlertRepository,
    private readonly analysisJobRepository: AnalysisJobRepository,
    private readonly projectDossierService: ProjectDossierService,
    private readonly onChainCorrelationService: OnChainCorrelationService,
    private readonly mentalModelService: MentalModelService,
  ) {}

  /**
   * GET /investigations — list all investigations, sorted by updatedAt desc.
   * Optionally filter by status and paginate.
   */
  @Get()
  async listInvestigations(
    @Query('status') status?: string,
    @Query('limit') limit?: string,
    @Query('skip') skip?: string,
  ): Promise<Investigation[]> {
    this.logger.log('Listing investigations');
    return this.investigationRepository.findAll({
      status,
      limit: limit ? Number(limit) : undefined,
      skip: skip ? Number(skip) : undefined,
    });
  }

  /**
   * GET /investigations/atlas-lenses — list saved mental models with their backing investigations.
   */
  @Get('atlas-lenses')
  async listAtlasLenses(
    @Query('limit') limit?: string,
    @Query('skip') skip?: string,
  ): Promise<Array<{ investigation: InvestigationWithDossier; mentalModel: MentalModel }>> {
    const mentalModels = await this.mentalModelRepository.findAll({
      limit: limit ? Number(limit) : undefined,
      skip: skip ? Number(skip) : undefined,
    });

    // Batch-load backing investigations and dossiers (2 queries, not 2N)
    const investigationIds = [...new Set(mentalModels.map((m) => m.investigationId))];
    const [investigations, dossiers] = await Promise.all([
      this.investigationRepository.findByIds(investigationIds),
      this.projectDossierRepository.findByInvestigationIds(investigationIds),
    ]);
    const investigationById = new Map(
      investigations.map((inv) => [inv._id?.toString() ?? inv.id, inv]),
    );
    const dossierByInvestigationId = new Map(dossiers.map((d) => [d.investigationId, d]));

    const records: Array<{ investigation: InvestigationWithDossier; mentalModel: MentalModel }> =
      [];
    for (const mentalModel of mentalModels) {
      const investigation = investigationById.get(mentalModel.investigationId);
      if (!investigation) continue;
      const projectDossier = dossierByInvestigationId.get(mentalModel.investigationId) ?? null;
      records.push({
        investigation: this.withEvidenceDossier(investigation, projectDossier),
        mentalModel,
      });
    }

    return records;
  }

  /**
   * PUT /investigations — create or find an investigation for a query.
   */
  @Put()
  async createOrGet(
    @Body() body: {
      query: string;
      name?: string;
      platforms?: string[];
      timeRange?: string;
      limit?: number;
      searchMode?: 'topic' | 'claim' | 'person';
    },
  ): Promise<Investigation> {
    const { query, name, platforms, timeRange, limit, searchMode } = body;
    if (!query?.trim()) {
      throw new NotFoundException('Query is required');
    }
    if (name?.trim()) {
      return this.investigationRepository.createInvestigation({
        query: query.trim(),
        name: name.trim(),
        settings: {
          platforms: platforms ?? [],
          timeRange: timeRange ?? '7d',
          limit: limit ?? 100,
          searchMode: searchMode ?? 'topic',
        },
      });
    }
    return this.investigationRepository.findOrCreateByQuery(query.trim(), {
      platforms: platforms ?? [],
      timeRange: timeRange ?? '7d',
      limit: limit ?? 100,
      searchMode: searchMode ?? 'topic',
    });
  }

  /**
   * GET /investigations/:id — get a single investigation with its latest snapshot.
   */
  @Get(':id')
  async getInvestigation(@Param('id') id: string): Promise<{
    investigation: InvestigationWithDossier;
    latestSnapshot: Snapshot | null;
    projectDossier: ProjectDossier | null;
    mentalModel: MentalModel | null;
    dossierOverlaps: ProjectDossierOverlap[];
  }> {
    this.logger.log(`Getting investigation: ${id}`);

    const investigation = await this.investigationRepository.findById(id);
    if (!investigation) {
      throw new NotFoundException(`Investigation not found: ${id}`);
    }

    const latestSnapshot = await this.investigationRepository.getLatestSnapshot(id);

    const projectDossier = await this.projectDossierRepository.findByInvestigationId(id);
    const mentalModel = await this.mentalModelRepository.findByInvestigationId(id);
    const dossierOverlaps = projectDossier ? await this.getDossierOverlaps(projectDossier) : [];

    return {
      investigation: this.withEvidenceDossier(investigation, projectDossier),
      latestSnapshot,
      projectDossier,
      mentalModel,
      dossierOverlaps,
    };
  }

  /**
   * PUT /investigations/:id — update name, status, or settings.
   */
  @Put(':id')
  async updateInvestigation(
    @Param('id') id: string,
    @Body() body: Partial<Pick<Investigation, 'name' | 'status' | 'settings'>>,
  ): Promise<InvestigationWithDossier> {
    this.logger.log(`Updating investigation: ${id}`);

    const existing = await this.investigationRepository.findById(id);
    if (!existing) {
      throw new NotFoundException(`Investigation not found: ${id}`);
    }

    const patch: Partial<Pick<Investigation, 'name' | 'status' | 'settings'>> = {};
    if (body && typeof body === 'object') {
      if (body.name !== undefined) patch.name = body.name;
      if (body.status !== undefined) patch.status = body.status;
      if (body.settings !== undefined) patch.settings = body.settings;
    }

    let updated: Investigation;
    try {
      updated = await this.investigationRepository.update(id, patch);
    } catch (err) {
      this.rethrowRepositoryError(err);
    }
    const projectDossier = await this.projectDossierRepository.findByInvestigationId(id);
    return this.withEvidenceDossier(updated, projectDossier);
  }

  /**
   * PATCH /investigations/:id/archive — archive (soft delete) an investigation.
   */
  @Patch(':id/archive')
  async archiveInvestigation(@Param('id') id: string): Promise<{ success: boolean }> {
    this.logger.log(`Archiving investigation: ${id}`);

    const existing = await this.investigationRepository.findById(id);
    if (!existing) {
      throw new NotFoundException(`Investigation not found: ${id}`);
    }

    try {
      await this.investigationRepository.archive(id);
    } catch (err) {
      this.rethrowRepositoryError(err);
    }
    return { success: true };
  }

  /**
   * DELETE /investigations/:id/permanent — permanently delete an investigation and related records.
   */
  @Delete(':id/permanent')
  async deleteInvestigationPermanent(@Param('id') id: string): Promise<{ success: boolean }> {
    this.logger.log(`Deleting investigation permanently: ${id}`);

    const existing = await this.investigationRepository.findById(id);
    if (!existing) {
      throw new NotFoundException(`Investigation not found: ${id}`);
    }

    const relatedScans = await this.scanJobRepository.getJobsByInvestigation(id, 200);
    for (const scan of relatedScans) {
      const scanId = scan._id?.toString() ?? scan.id;
      if (!scanId) continue;
      if (scan.status === 'pending' || scan.status === 'running') {
        await this.scanJobRepository.cancelJob(scanId);
      }
      await this.analysisJobRepository.cancelJobsByScan(scanId);
    }

    await this.projectDossierRepository.deleteByInvestigationId(id);
    await this.mentalModelRepository.deleteByInvestigationId(id);
    await this.scanJobRepository.deleteByInvestigationId(id);
    await this.alertRepository.deleteByInvestigationId(id);
    await this.investigationRepository.deletePermanent(id);
    return { success: true };
  }

  /**
   * PATCH /investigations/:id/session — save UI session state.
   */
  @Patch(':id/session')
  async saveSessionState(
    @Param('id') id: string,
    @Body() body: { sessionState: Record<string, unknown> },
  ): Promise<{ success: boolean }> {
    const existing = await this.investigationRepository.findById(id);
    if (!existing) {
      throw new NotFoundException(`Investigation not found: ${id}`);
    }
    try {
      await this.investigationRepository.saveSessionState(id, body.sessionState);
    } catch (err) {
      this.rethrowRepositoryError(err);
    }
    return { success: true };
  }

  /**
   * PATCH /investigations/:id/rename — rename an investigation.
   */
  @Patch(':id/rename')
  async renameInvestigation(
    @Param('id') id: string,
    @Body() body: { name: string },
  ): Promise<{ success: boolean }> {
    const existing = await this.investigationRepository.findById(id);
    if (!existing) {
      throw new NotFoundException(`Investigation not found: ${id}`);
    }
    try {
      await this.investigationRepository.update(id, { name: body.name });
    } catch (err) {
      this.rethrowRepositoryError(err);
    }
    return { success: true };
  }

  /**
   * PATCH /investigations/:id/evidence-seeds — append an evidence seed.
   */
  @Patch(':id/evidence-seeds')
  async addEvidenceSeed(
    @Param('id') id: string,
    @Body()
    body: {
      kind: EvidenceSeed['kind'];
      value: string;
      label?: string;
      notes?: string | null;
      metadata?: Record<string, unknown>;
      extractedEntities?: EvidenceSeed['extractedEntities'];
      provenance?: TelemetryProvenance;
    },
  ): Promise<{ success: boolean; investigation: InvestigationWithDossier }> {
    const existing = await this.investigationRepository.findById(id);
    if (!existing) {
      throw new NotFoundException(`Investigation not found: ${id}`);
    }
    if (!body?.kind || typeof body.value !== 'string' || !body.value.trim()) {
      throw new BadRequestException('Evidence seed kind and value are required');
    }
    if (!isValidEvidenceSeedKind(body.kind)) {
      throw new BadRequestException(`Invalid evidence seed kind: ${String(body.kind)}`);
    }

    let validatedProvenance: TelemetryProvenance | undefined;
    if (body.provenance !== undefined) {
      const provResult = validateTelemetryProvenance(body.provenance);
      if (!provResult.ok) {
        throw new BadRequestException(`Invalid evidence seed provenance: ${provResult.error}`);
      }
      validatedProvenance = provResult.value;
    }

    const now = new Date();
    const seed = await this.investigationEvidenceService.prepareSeed({
      id: randomUUID(),
      kind: body.kind,
      value: body.value.trim(),
      label: body.label?.trim() ?? '',
      status: 'pending',
      notes: body.notes ?? null,
      metadata: body.metadata ?? {},
      extractedEntities: body.extractedEntities ?? [],
      ...(validatedProvenance ? { provenance: validatedProvenance } : {}),
      createdAt: now,
      updatedAt: now,
    } satisfies EvidenceSeed);

    let investigation: Investigation;
    try {
      investigation = await this.investigationRepository.addEvidenceSeed(id, seed);
    } catch (err) {
      this.rethrowRepositoryError(err);
    }
    const projectDossier = await this.projectDossierRepository.findByInvestigationId(id);
    return {
      success: true,
      investigation: this.withEvidenceDossier(investigation, projectDossier),
    };
  }

  /**
   * POST /investigations/:id/project-dossier — create or refresh a durable project dossier.
   */
  @Post(':id/project-dossier')
  async buildProjectDossier(@Param('id') id: string): Promise<{
    success: boolean;
    investigation: InvestigationWithDossier;
    projectDossier: ProjectDossier;
    dossierOverlaps: ProjectDossierOverlap[];
  }> {
    const investigation = await this.investigationRepository.findById(id);
    if (!investigation) {
      throw new NotFoundException(`Investigation not found: ${id}`);
    }

    const evidenceDossier = this.investigationEvidenceService.buildDossier(
      investigation.evidenceSeeds ?? [],
    );
    const onChainSummary = await this.onChainCorrelationService.buildSummary(
      this.projectDossierService.extractAddressCandidates(evidenceDossier),
    );
    const dossierData = this.projectDossierService.buildFromInvestigation(
      investigation,
      evidenceDossier,
      onChainSummary,
    );
    const projectDossier = await this.projectDossierRepository.save(dossierData);
    const projectDossierId = projectDossier._id?.toString() ?? projectDossier.id;

    let updatedInvestigation = investigation;
    if (investigation.linkedProjectDossierId !== projectDossierId) {
      try {
        updatedInvestigation = await this.investigationRepository.update(id, {
          linkedProjectDossierId: projectDossierId,
        } as Partial<Investigation>);
      } catch (err) {
        this.rethrowRepositoryError(err);
      }
    }

    const dossierOverlaps = await this.getDossierOverlaps(projectDossier);

    return {
      success: true,
      investigation: this.withEvidenceDossier(updatedInvestigation, projectDossier),
      projectDossier,
      dossierOverlaps,
    };
  }

  /**
   * GET /investigations/:id/project-dossier — fetch the current linked dossier and overlaps.
   */
  @Get(':id/project-dossier')
  async getProjectDossier(
    @Param('id') id: string,
  ): Promise<{ projectDossier: ProjectDossier | null; dossierOverlaps: ProjectDossierOverlap[] }> {
    const investigation = await this.investigationRepository.findById(id);
    if (!investigation) {
      throw new NotFoundException(`Investigation not found: ${id}`);
    }

    const projectDossier = await this.projectDossierRepository.findByInvestigationId(id);
    if (!projectDossier) {
      return { projectDossier: null, dossierOverlaps: [] };
    }

    return {
      projectDossier,
      dossierOverlaps: await this.getDossierOverlaps(projectDossier),
    };
  }

  /**
   * POST /investigations/:id/mental-model — create or refresh a mental model dossier.
   */
  @Post(':id/mental-model')
  async buildMentalModel(@Param('id') id: string): Promise<{
    success: boolean;
    investigation: InvestigationWithDossier;
    mentalModel: MentalModel;
  }> {
    const investigation = await this.investigationRepository.findById(id);
    if (!investigation) {
      throw new NotFoundException(`Investigation not found: ${id}`);
    }

    const projectDossier = await this.projectDossierRepository.findByInvestigationId(id);
    const evidenceDossier = this.investigationEvidenceService.buildDossier(
      investigation.evidenceSeeds ?? [],
    );
    const mentalModelData = await this.mentalModelService.buildFromInvestigation({
      investigation,
      evidenceDossier,
      projectDossier,
    });
    const mentalModel = await this.mentalModelRepository.save(mentalModelData);

    return {
      success: true,
      investigation: this.withEvidenceDossier(investigation, projectDossier),
      mentalModel,
    };
  }

  /**
   * GET /investigations/:id/mental-model — fetch the current mental model dossier.
   */
  @Get(':id/mental-model')
  async getMentalModel(@Param('id') id: string): Promise<{ mentalModel: MentalModel | null }> {
    const investigation = await this.investigationRepository.findById(id);
    if (!investigation) {
      throw new NotFoundException(`Investigation not found: ${id}`);
    }

    return {
      mentalModel: await this.mentalModelRepository.findByInvestigationId(id),
    };
  }

  /**
   * GET /investigations/:id/snapshots — list snapshots for an investigation.
   */
  @Get(':id/snapshots')
  async listSnapshots(
    @Param('id') id: string,
    @Query('limit') limit?: string,
  ): Promise<Snapshot[]> {
    this.logger.log(`Listing snapshots for investigation: ${id}`);

    const existing = await this.investigationRepository.findById(id);
    if (!existing) {
      throw new NotFoundException(`Investigation not found: ${id}`);
    }

    return this.investigationRepository.getSnapshots(id, {
      limit: limit ? Number(limit) : undefined,
    });
  }

  /**
   * GET /investigations/:id/snapshots/:snapshotId — get a specific snapshot.
   */
  @Get(':id/snapshots/:snapshotId')
  async getSnapshot(
    @Param('id') id: string,
    @Param('snapshotId') snapshotId: string,
  ): Promise<Snapshot> {
    this.logger.log(`Getting snapshot ${snapshotId} for investigation: ${id}`);

    const snapshot = await this.investigationRepository.getSnapshotById(snapshotId);
    if (!snapshot || snapshot.investigationId !== id) {
      throw new NotFoundException(`Snapshot not found: ${snapshotId} for investigation ${id}`);
    }

    return snapshot;
  }

  private rethrowRepositoryError(error: unknown): never {
    if (error instanceof InvestigationPayloadTooLargeError) {
      throw new PayloadTooLargeException(error.message);
    }
    if (error instanceof InvestigationConcurrentModificationError) {
      throw new ConflictException(error.message);
    }
    if (error instanceof InvestigationNotFoundError) {
      throw new NotFoundException(error.message);
    }
    throw error;
  }

  private withEvidenceDossier(
    investigation: Investigation,
    projectDossier?: ProjectDossier | null,
  ): InvestigationWithDossier {
    // `investigation` may be a hydrated Mongoose document. Spreading one copies
    // internal props ($__/_doc) while dropping the real fields (which live on
    // the document, not as own-enumerable keys), so the client sees no _id or
    // query. Normalize to a plain object first.
    const maybeDoc = investigation as unknown as { toObject?: () => Investigation };
    const plain = typeof maybeDoc.toObject === 'function' ? maybeDoc.toObject() : investigation;
    return {
      ...plain,
      linkedProjectDossierId:
        plain.linkedProjectDossierId ??
        projectDossier?._id?.toString() ??
        projectDossier?.id ??
        null,
      evidenceDossier: this.investigationEvidenceService.buildDossier(
        plain.evidenceSeeds ?? [],
      ),
    };
  }

  private async getDossierOverlaps(
    projectDossier: ProjectDossier,
  ): Promise<ProjectDossierOverlap[]> {
    const allDossiers = await this.projectDossierRepository.findAll(100);
    return this.projectDossierService.compareAgainstMany(projectDossier, allDossiers).slice(0, 10);
  }
}
