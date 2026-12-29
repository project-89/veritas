import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import {
  InvestigationConcurrentModificationError,
  InvestigationNotFoundError,
  InvestigationPayloadTooLargeError,
} from '@veritas/ingestion';
import { Request, Response } from 'express';
import {
  redactSensitiveQueryParams,
  redactSensitiveText,
  redactSensitiveValue,
} from '../app/utils/redact-url';

@Catch()
export class GlobalExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(GlobalExceptionFilter.name);

  catch(exception: unknown, host: ArgumentsHost) {
    const ctx = host.switchToHttp();
    const response = ctx.getResponse<Response>();
    const request = ctx.getRequest<Request>();

    const status =
      exception instanceof HttpException
        ? exception.getStatus()
        : exception instanceof InvestigationPayloadTooLargeError
          ? HttpStatus.PAYLOAD_TOO_LARGE
          : exception instanceof InvestigationConcurrentModificationError
            ? HttpStatus.CONFLICT
            : exception instanceof InvestigationNotFoundError
              ? HttpStatus.NOT_FOUND
              : HttpStatus.INTERNAL_SERVER_ERROR;

    const rawMessage =
      exception instanceof HttpException
        ? exception.getResponse()
        : exception instanceof Error
          ? exception.message
          : 'Internal server error';

    const safeUrl = redactSensitiveQueryParams(request.url ?? '');
    const safeMessage = redactSensitiveValue(rawMessage);
    const safeStack =
      exception instanceof Error && exception.stack
        ? redactSensitiveText(exception.stack)
        : undefined;

    this.logger.error(
      `${request.method} ${safeUrl} - ${status}: ${
        typeof safeMessage === 'string' ? safeMessage : JSON.stringify(safeMessage)
      }`,
      safeStack,
    );

    const safeObj =
      safeMessage && typeof safeMessage === 'object' && !Array.isArray(safeMessage)
        ? (safeMessage as Record<string, unknown>)
        : null;
    const failedEventIds = Array.isArray(safeObj?.['failedEventIds'])
      ? safeObj['failedEventIds'].filter((id): id is string => typeof id === 'string')
      : undefined;
    const permanentFailedEventIds = Array.isArray(safeObj?.['permanentFailedEventIds'])
      ? safeObj['permanentFailedEventIds'].filter((id): id is string => typeof id === 'string')
      : undefined;

    response.status(status).json({
      statusCode: status,
      timestamp: new Date().toISOString(),
      path: safeUrl,
      message:
        typeof safeMessage === 'string' ? safeMessage : (safeObj?.['message'] ?? safeMessage),
      ...(failedEventIds !== undefined ? { failedEventIds } : {}),
      ...(permanentFailedEventIds !== undefined ? { permanentFailedEventIds } : {}),
    });
  }
}
