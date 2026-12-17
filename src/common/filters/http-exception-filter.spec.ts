import {
  ArgumentsHost,
  BadRequestException,
  HttpException,
  HttpStatus,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { HttpExceptionFilter } from './http-exception-filter';

interface CapturedResponse {
  body: unknown;
  statusCode: number;
}

function hostFor(url: string): {
  host: ArgumentsHost;
  response: CapturedResponse;
} {
  const response: CapturedResponse = {
    body: undefined,
    statusCode: 0,
  };
  const httpResponse = {
    set: jest.fn().mockReturnThis(),
    status(statusCode: number) {
      response.statusCode = statusCode;
      return {
        json(body: unknown) {
          response.body = body;
        },
      };
    },
  };
  const host = {
    switchToHttp: () => ({
      getRequest: () => ({ url, path: url.split('?')[0] }),
      getResponse: () => httpResponse,
    }),
  } as unknown as ArgumentsHost;

  return { host, response };
}

function asErrorResponse(body: unknown): Record<string, unknown> {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new Error('Expected an object error response');
  }

  return body as Record<string, unknown>;
}

it('includes the error field for a default unauthorized exception', () => {
  const { host, response } = hostFor('/api/v1/me/learning-paths');
  new HttpExceptionFilter().catch(new UnauthorizedException(), host);
  expect(response.statusCode).toBe(401);
  expect(response.body).toEqual(
    expect.objectContaining({
      statusCode: 401,
      error: 'Unauthorized',
      message: 'Unauthorized',
      path: '/api/v1/me/learning-paths',
    }),
  );
});

it.each([
  [new BadRequestException('private validation detail'), 400],
  [{ type: 'entity.parse.failed' }, 400],
  [{ type: 'request.size.invalid' }, 400],
  [{ type: 'entity.too.large' }, 413],
  [{ type: 'encoding.unsupported' }, 415],
  [{ type: 'charset.unsupported' }, 415],
  [new Error('private database detail'), 500],
  [null, 500],
])('does not echo rejected report or URL details', (error, status) => {
  const { host, response } = hostFor('/api/v1/BUG-REPORTS/?value=private');
  new HttpExceptionFilter().catch(error, host);
  expect(response.statusCode).toBe(status);
  expect(response.body).toEqual({
    statusCode: status,
    message: 'Report could not be accepted',
  });
});

describe('HttpExceptionFilter', () => {
  const filter = new HttpExceptionFilter();

  it('does not echo a CILogon callback query on an error', () => {
    const { host, response } = hostFor(
      '/api/v1/auth/cilogon/callback?code=redacted&state=redacted',
    );
    filter.catch(new NotFoundException(), host);
    expect(asErrorResponse(response.body).path).toBe(
      '/api/v1/auth/cilogon/callback',
    );
    expect(JSON.stringify(response.body)).not.toContain('redacted');
  });

  it('formats a not-found exception', () => {
    const { host, response } = hostFor('/api/v1/event-editions/missing');

    filter.catch(new NotFoundException('Event "missing" was not found'), host);

    expect(response.statusCode).toBe(404);
    expect(response.body).toEqual(
      expect.objectContaining({
        statusCode: 404,
        error: 'Not Found',
        message: 'Event "missing" was not found',
        path: '/api/v1/event-editions/missing',
      }),
    );
    expect(asErrorResponse(response.body).timestamp).toEqual(
      expect.any(String),
    );
  });

  it('formats a string-based HTTP exception response', () => {
    const { host, response } = hostFor('/api/v1/materials');

    filter.catch(
      new HttpException('A deliberate client error', HttpStatus.I_AM_A_TEAPOT),
      host,
    );

    expect(response.statusCode).toBe(HttpStatus.I_AM_A_TEAPOT);
    expect(response.body).toEqual(
      expect.objectContaining({
        statusCode: HttpStatus.I_AM_A_TEAPOT,
        error: 'Error',
        message: 'A deliberate client error',
        path: '/api/v1/materials',
      }),
    );
  });

  it('preserves validation messages from a bad-request exception', () => {
    const { host, response } = hostFor('/api/v1/materials?page=invalid');

    filter.catch(
      new BadRequestException(['page must be an integer number']),
      host,
    );

    expect(response.statusCode).toBe(400);
    expect(response.body).toEqual(
      expect.objectContaining({
        statusCode: 400,
        error: 'Bad Request',
        message: ['page must be an integer number'],
      }),
    );
  });

  it('hides unexpected error details behind a generic 500 response', () => {
    const { host, response } = hostFor('/api/v1/materials');

    filter.catch(new Error('database password leaked'), host);

    expect(response.statusCode).toBe(500);
    expect(response.body).toEqual(
      expect.objectContaining({
        statusCode: 500,
        error: 'Internal Server Error',
        message: 'Internal server error',
      }),
    );
    expect(JSON.stringify(response.body)).not.toContain(
      'database password leaked',
    );
    expect(asErrorResponse(response.body).timestamp).toEqual(
      expect.any(String),
    );
  });
});

it('formats parser body-limit errors without exposing parser details', () => {
  const { host, response } = hostFor('/api/v1/feedback');

  new HttpExceptionFilter().catch(
    { type: 'entity.too.large', message: 'internal detail' },
    host,
  );

  expect(response.statusCode).toBe(HttpStatus.PAYLOAD_TOO_LARGE);
  expect(response.body).toEqual(
    expect.objectContaining({
      statusCode: HttpStatus.PAYLOAD_TOO_LARGE,
      error: 'Payload Too Large',
      message: 'Request body is too large',
    }),
  );
  expect(JSON.stringify(response.body)).not.toContain('internal detail');
});
