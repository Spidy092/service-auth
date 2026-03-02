'use strict';

const ServiceHttpClient = require('../src/ServiceHttpClient');

// ─── Mock global fetch ────────────────────────────────────────────────────────
const mockFetch = jest.fn();
global.fetch = mockFetch;

// Helper: standard token endpoint response
const tokenResponse = () => ({
    ok: true,
    json: async () => ({ access_token: 'service-jwt-token', expires_in: 300 }),
});

// Helper: successful JSON API response
const jsonResponse = (data, status = 200) => ({
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => name === 'content-type' ? 'application/json' : null },
    json: async () => data,
    text: async () => JSON.stringify(data),
});

// Helper: successful text API response
const textResponse = (text, status = 200) => ({
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => name === 'content-type' ? 'text/plain' : null },
    text: async () => text,
});

describe('ServiceHttpClient', () => {
    const validConfig = {
        keycloakUrl: 'http://keycloak:8080',
        realm: 'my-projects',
        clientId: 'pms-service',
        clientSecret: 'super-secret',
    };

    beforeEach(() => {
        jest.clearAllMocks();
    });

    // ─── Basic Requests ───────────────────────────────────────────────────────

    describe('post()', () => {
        it('should inject Bearer token and send JSON body', async () => {
            // Call 1: token fetch → Call 2: actual POST
            mockFetch
                .mockResolvedValueOnce(tokenResponse())
                .mockResolvedValueOnce(jsonResponse({ success: true, message: 'Email queued' }, 202));

            const client = new ServiceHttpClient(validConfig);
            const result = await client.post('http://email-service:4011/api/v1/email/send', {
                type: 'SECURITY_ALERT',
                to: 'user@test.com',
                data: { alertTitle: 'Test' },
            });

            expect(result.status).toBe(202);
            expect(result.data.success).toBe(true);

            // Verify the actual POST call (second fetch call)
            const [url, options] = mockFetch.mock.calls[1];
            expect(url).toBe('http://email-service:4011/api/v1/email/send');
            expect(options.method).toBe('POST');
            expect(options.headers['Authorization']).toBe('Bearer service-jwt-token');
            expect(options.headers['Content-Type']).toBe('application/json');
        });
    });

    describe('get()', () => {
        it('should inject Bearer token without Content-Type', async () => {
            mockFetch
                .mockResolvedValueOnce(tokenResponse())
                .mockResolvedValueOnce(jsonResponse({ data: [1, 2, 3] }));

            const client = new ServiceHttpClient(validConfig);
            const result = await client.get('http://auth-service:4000/api/health');

            expect(result.status).toBe(200);

            const [, options] = mockFetch.mock.calls[1];
            expect(options.headers['Authorization']).toBe('Bearer service-jwt-token');
            expect(options.headers['Content-Type']).toBeUndefined();
        });
    });

    // ─── Base URL ─────────────────────────────────────────────────────────────

    describe('baseUrl', () => {
        it('should resolve relative URLs with baseUrl', async () => {
            mockFetch
                .mockResolvedValueOnce(tokenResponse())
                .mockResolvedValueOnce(jsonResponse({}));

            const client = new ServiceHttpClient({
                ...validConfig,
                baseUrl: 'http://email-service:4011',
            });

            await client.get('/api/v1/email/types');

            const [url] = mockFetch.mock.calls[1];
            expect(url).toBe('http://email-service:4011/api/v1/email/types');
        });

        it('should throw on relative URL without baseUrl', async () => {
            const client = new ServiceHttpClient(validConfig);

            await expect(client.get('/api/health'))
                .rejects.toThrow('Relative URL');
        });
    });

    // ─── Error Handling ───────────────────────────────────────────────────────

    describe('error handling', () => {
        it('should throw ServiceAuthError on non-2xx response', async () => {
            mockFetch
                .mockResolvedValueOnce(tokenResponse())
                .mockResolvedValueOnce(jsonResponse({ error: 'Not found' }, 404));

            const client = new ServiceHttpClient(validConfig);

            await expect(client.get('http://auth-service:4000/api/missing'))
                .rejects.toMatchObject({
                    name: 'ServiceAuthError',
                    code: 'SERVICE_CALL_FAILED',
                    statusCode: 404,
                });
        });

        it('should throw on network error to target service', async () => {
            // Token fetch succeeds, then network error on actual call
            mockFetch
                .mockResolvedValueOnce(tokenResponse())
                .mockRejectedValueOnce(new Error('ECONNREFUSED'));

            const client = new ServiceHttpClient(validConfig);

            await expect(client.post('http://down-service:9999/api', {}))
                .rejects.toMatchObject({
                    code: 'NETWORK_ERROR',
                    statusCode: 502,
                });
        });

        it('should throw on token fetch failure', async () => {
            // Token fetch itself fails (Keycloak down)
            mockFetch.mockRejectedValueOnce(new Error('Keycloak down'));

            const client = new ServiceHttpClient(validConfig);

            await expect(client.get('http://any-service/api'))
                .rejects.toMatchObject({
                    code: 'AUTH_FAILED',
                    statusCode: 502,
                });
        });
    });

    // ─── Token Caching ────────────────────────────────────────────────────────

    describe('token caching', () => {
        it('should reuse cached token across multiple requests', async () => {
            mockFetch
                .mockResolvedValueOnce(tokenResponse()) // Token fetch (once)
                .mockResolvedValueOnce(jsonResponse({ id: 1 }))  // Request 1
                .mockResolvedValueOnce(jsonResponse({ id: 2 })); // Request 2

            const client = new ServiceHttpClient(validConfig);
            await client.get('http://service/api/1');
            await client.get('http://service/api/2');

            // 1 token fetch + 2 actual requests = 3 total fetch calls
            expect(mockFetch).toHaveBeenCalledTimes(3);

            // Both requests should have the same token
            expect(mockFetch.mock.calls[1][1].headers['Authorization']).toBe('Bearer service-jwt-token');
            expect(mockFetch.mock.calls[2][1].headers['Authorization']).toBe('Bearer service-jwt-token');
        });
    });

    // ─── Non-JSON Responses ───────────────────────────────────────────────────

    describe('non-JSON response', () => {
        it('should return text for non-JSON content type', async () => {
            mockFetch
                .mockResolvedValueOnce(tokenResponse())
                .mockResolvedValueOnce(textResponse('OK'));

            const client = new ServiceHttpClient(validConfig);
            const result = await client.get('http://service/health');

            expect(result.data).toBe('OK');
        });
    });
});
