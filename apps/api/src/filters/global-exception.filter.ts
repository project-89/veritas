import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import { InvestigationPayloadTooLargeError } from '@veritas/ingestion';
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

    response.status(status).json({
      statusCode: status,
      timestamp: new Date().toISOString(),
      path: safeUrl,
      message:
        typeof safeMessage === 'string'
          ? safeMessage
          : ((safeMessage as Record<string, unknown>).message ?? safeMessage),
    });
  }
}
