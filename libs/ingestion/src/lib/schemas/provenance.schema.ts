import { Prop, Schema } from '@nestjs/mongoose';
import {
  OBSERVATION_TYPES,
  PRIVACY_SCOPES,
  SOURCE_TIERS,
  normalizeIsoTimestamp,
  type ObservationType,
  type PrivacyScope,
  type SourceTier,
} from '@veritas/shared/types';

const INVALID_TIMESTAMP_SENTINEL = '__INVALID_TIMESTAMP__';
const PRIVACY_SCOPE_SET = new Set<string>(PRIVACY_SCOPES);

function coerceProvenanceTimestamp(value: unknown): unknown {
  if (value === undefined || value === null) return value;
  if (typeof value === 'string' || value instanceof Date) {
    return normalizeIsoTimestamp(value) ?? INVALID_TIMESTAMP_SENTINEL;
  }
  return INVALID_TIMESTAMP_SENTINEL;
}

function isCanonicalIsoTimestamp(value: unknown): boolean {
  return typeof value === 'string' && value !== INVALID_TIMESTAMP_SENTINEL && normalizeIsoTimestamp(value) !== null;
}

function coerceStrictBoolean(value: unknown): unknown {
  if (value === undefined || value === null || typeof value === 'boolean') return value;
  // Return an object so Mongoose always raises a CastError instead of coercing 'true'/1.
  return {};
}

function coerceOptionalNonEmptyString(value: unknown): unknown {
  if (value === undefined) return undefined;
  if (typeof value === 'string') return value.trim();
  // Return an object so Mongoose rejects null/numbers/objects instead of coercing.
  return {};
}

function isOptionalNonEmptyString(value: unknown): boolean {
  return value === undefined || (typeof value === 'string' && value.length > 0);
}

function coerceOptionalEnumString(value: unknown): unknown {
  if (value === undefined) return undefined;
  if (typeof value === 'string') return value;
  // Return an object so Mongoose rejects null/numbers/objects instead of ignoring/coercing.
  return {};
}

function isOptionalPrivacyScope(value: unknown): boolean {
  return value === undefined || (typeof value === 'string' && PRIVACY_SCOPE_SET.has(value));
}

export function rejectNullSubdocument(value: unknown): boolean {
  return value !== null;
}

@Schema({ _id: false })
export class TelemetryProvenanceEmbed {
  @Prop({ type: String, required: true, enum: [...SOURCE_TIERS] })
  sourceTier!: SourceTier;

  @Prop({ type: String, required: true, enum: [...OBSERVATION_TYPES] })
  observationType!: ObservationType;

  @Prop({
    type: String,
    required: true,
    set: coerceProvenanceTimestamp,
    validate: {
      validator: isCanonicalIsoTimestamp,
      message: 'observedAt must be a valid ISO-8601 UTC timestamp',
    },
  })
  observedAt!: string;

  @Prop({
    type: String,
    required: true,
    set: coerceProvenanceTimestamp,
    validate: {
      validator: isCanonicalIsoTimestamp,
      message: 'ingestedAt must be a valid ISO-8601 UTC timestamp',
    },
  })
  ingestedAt!: string;

  @Prop({
    type: String,
    required: false,
    set: coerceOptionalNonEmptyString,
    validate: {
      validator: isOptionalNonEmptyString,
      message: 'rawRef must be a non-empty string when provided',
    },
  })
  rawRef?: string;

  @Prop({
    type: Boolean,
    required: true,
    set: coerceStrictBoolean,
  })
  degradedMode!: boolean;

  @Prop({
    type: String,
    required: false,
    set: coerceOptionalEnumString,
    enum: [...PRIVACY_SCOPES],
    validate: {
      validator: isOptionalPrivacyScope,
      message: 'privacyScope must be local-only or shareable when provided',
    },
  })
  privacyScope?: PrivacyScope;
}
