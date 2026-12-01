import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { operatorAuthHook, __resetOperatorTokenCache } from '../../src/auth';

// Dependency smoke test: a real Fastify instance with the production operator-token
// gate (operatorAuthHook, the same onRequest hook createApiServer installs), exercised
// through real requests. Catches a Fastify bump that changes hook or reply semantics.
// createApiServer() itself cannot be used here: it binds fixed port 3000 and talks to
// the Docker API. The live boundary suite (test/e2e/boundary.e2e.ts, "zonder
// operator-token krijgt 401") covers the gate end to end.

const TOKEN = 'smoke-test-operator-token';
let app: FastifyInstance;
let previousToken: string | undefined;

beforeAll(async () => {
  previousToken = process.env.HUDDLE_OPERATOR_TOKEN;
  process.env.HUDDLE_OPERATOR_TOKEN = TOKEN;
  __resetOperatorTokenCache();

  app = Fastify({ logger: false });
  app.addHook('onRequest', operatorAuthHook);
  app.get('/api/ping', async () => ({ pong: true }));
  app.get('/api/auth/status', async () => ({ ok: true })); // on the public allowlist
  app.get('/ui/app.js', async () => 'static'); // outside /api/: no token needed
  await app.ready();
});

afterAll(async () => {
  await app.close();
  if (previousToken === undefined) delete process.env.HUDDLE_OPERATOR_TOKEN;
  else process.env.HUDDLE_OPERATOR_TOKEN = previousToken;
  __resetOperatorTokenCache();
});

describe('smoke: fastify authenticated API route', () => {
  it('rejects a request without a token (401)', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/ping' });
    expect(res.statusCode).toBe(401);
  });

  it('rejects a request with a wrong token (401)', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/ping',
      headers: { authorization: 'Bearer nope' },
    });
    expect(res.statusCode).toBe(401);
  });

  it('serves the route with the operator token (200)', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/api/ping',
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ pong: true });
  });

  it('lets an allowlisted route through without a token (200)', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/auth/status' });
    expect(res.statusCode).toBe(200);
  });

  // The router decodes the path before it picks a handler, so a percent-encoded
  // "/api/" prefix still lands on the API route. The gate must decide on that
  // same route, not on the raw URL (auth bypass via /%61pi/...).
  it.each(['/%61pi/ping', '/%61%70%69/ping', '/a%70i/ping', '/ap%69/ping', '/api/p%69ng'])(
    'rejects an encoded API path without a token: %s (401)',
    async (url) => {
      const res = await app.inject({ method: 'GET', url });
      expect(res.statusCode).toBe(401);
    },
  );

  it('serves an encoded API path with the operator token (200)', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/%61pi/ping',
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(res.statusCode).toBe(200);
  });

  it('leaves non-API routes free (200)', async () => {
    const res = await app.inject({ method: 'GET', url: '/ui/app.js' });
    expect(res.statusCode).toBe(200);
  });
});
