'use strict';

const ServiceTokenManager = require('../src/ServiceTokenManager');

// ─── Mock global fetch ────────────────────────────────────────────────────────
const mockFetch = jest.fn();
global.fetch = mockFetch;

describe('ServiceTokenManager', () => {
    const validConfig = {
        keycloakUrl: 'http://keycloak:8080',
        realm: 'my-projects',
        clientId: 'pms-service',
        clientSecret: 'super-secret',
    };

    const mockTokenResponse = {
        access_token: 'mock-jwt-token-123',
        expires_in: 300,
        token_type: 'Bearer',
    };

    beforeEach(() => {
        jest.clearAllMocks();
    });

    // ─── Constructor Validation ───────────────────────────────────────────────

    describe('constructor', () => {
        it('should throw on missing keycloakUrl', () => {
            expect(() => new ServiceTokenManager({ ...validConfig, keycloakUrl: undefined }))
                .toThrow('keycloakUrl is required');
        });

        it('should throw on missing realm', () => {
            expect(() => new ServiceTokenManager({ ...validConfig, realm: undefined }))
                .toThrow('realm is required');
        });

        it('should throw on missing clientId', () => {
            expect(() => new ServiceTokenManager({ ...validConfig, clientId: undefined }))
                .toThrow('clientId is required');
        });

        it('should throw on missing clientSecret', () => {
            expect(() => new ServiceTokenManager({ ...validConfig, clientSecret: undefined }))
                .toThrow('clientSecret is required');
        });

        it('should create instance with valid config', () => {
            expect(() => new ServiceTokenManager(validConfig)).not.toThrow();
        });

        it('should accept custom tokenRefreshBuffer', () => {
            const manager = new ServiceTokenManager({ ...validConfig, tokenRefreshBuffer: 60 });
            expect(manager).toBeDefined();
        });
    });

    // ─── getToken() ───────────────────────────────────────────────────────────

    describe('getToken()', () => {
        it('should fetch a token from Keycloak on first call', async () => {
            mockFetch.mockResolvedValueOnce({
                ok: true,
                json: async () => mockTokenResponse,
            });

            const manager = new ServiceTokenManager(validConfig);
            const token = await manager.getToken();

            expect(token).toBe('mock-jwt-token-123');
            expect(mockFetch).toHaveBeenCalledTimes(1);

            const [url, options] = mockFetch.mock.calls[0];
            expect(url).toBe('http://keycloak:8080/realms/my-projects/protocol/openid-connect/token');
            expect(options.method).toBe('POST');
            expect(options.headers['Content-Type']).toBe('application/x-www-form-urlencoded');

            const body = new URLSearchParams(options.body);
            expect(body.get('grant_type')).toBe('client_credentials');
            expect(body.get('client_id')).toBe('pms-service');
            expect(body.get('client_secret')).toBe('super-secret');
        });

        it('should return cached token on second call within TTL', async () => {
            mockFetch.mockResolvedValueOnce({
                ok: true,
                json: async () => mockTokenResponse,
            });

            const manager = new ServiceTokenManager(validConfig);
            const token1 = await manager.getToken();
            const token2 = await manager.getToken();

            expect(token1).toBe('mock-jwt-token-123');
            expect(token2).toBe('mock-jwt-token-123');
            expect(mockFetch).toHaveBeenCalledTimes(1); // Only one fetch
        });

        it('should fetch new token after cached token expires', async () => {
            mockFetch
                .mockResolvedValueOnce({
                    ok: true,
                    json: async () => ({ access_token: 'token-1', expires_in: 1 }),
                })
                .mockResolvedValueOnce({
                    ok: true,
                    json: async () => ({ access_token: 'token-2', expires_in: 300 }),
                });

            const manager = new ServiceTokenManager({
                ...validConfig,
                tokenRefreshBuffer: 0, // No buffer so we can test expiry precisely
            });

            const token1 = await manager.getToken();
            expect(token1).toBe('token-1');

            // Wait for token to expire (1 second + small buffer)
            await new Promise(resolve => setTimeout(resolve, 1100));

            const token2 = await manager.getToken();
            expect(token2).toBe('token-2');
            expect(mockFetch).toHaveBeenCalledTimes(2);
        });

        it('should deduplicate concurrent calls (single in-flight request)', async () => {
            let resolvePromise;
            mockFetch.mockReturnValueOnce(new Promise(resolve => {
                resolvePromise = resolve;
            }));

            const manager = new ServiceTokenManager(validConfig);

            const promise1 = manager.getToken();
            const promise2 = manager.getToken();
            const promise3 = manager.getToken();

            resolvePromise({
                ok: true,
                json: async () => mockTokenResponse,
            });

            const [token1, token2, token3] = await Promise.all([promise1, promise2, promise3]);

            expect(token1).toBe('mock-jwt-token-123');
            expect(token2).toBe('mock-jwt-token-123');
            expect(token3).toBe('mock-jwt-token-123');
            expect(mockFetch).toHaveBeenCalledTimes(1); // Only ONE fetch despite 3 calls
        });

        it('should default expires_in to 300 when not in response', async () => {
            mockFetch.mockResolvedValueOnce({
                ok: true,
                json: async () => ({ access_token: 'no-expiry-token' }), // No expires_in
            });

            const manager = new ServiceTokenManager(validConfig);
            const token = await manager.getToken();

            expect(token).toBe('no-expiry-token');
        });

        it('should throw TokenFetchError on Keycloak HTTP error', async () => {
            mockFetch.mockResolvedValueOnce({
                ok: false,
                status: 401,
                statusText: 'Unauthorized',
                text: async () => 'Invalid client credentials',
            });

            const manager = new ServiceTokenManager(validConfig);

            const error = await manager.getToken().catch(e => e);
            expect(error.name).toBe('TokenFetchError');
            expect(error.message).toContain('Failed to fetch service token');
            expect(error.details.status).toBe(401);
        });

        it('should throw TokenFetchError on network error', async () => {
            mockFetch.mockRejectedValueOnce(new Error('ECONNREFUSED'));

            const manager = new ServiceTokenManager(validConfig);

            await expect(manager.getToken()).rejects.toThrow('Failed to connect to Keycloak');
        });

        it('should throw TokenFetchError when response has no access_token', async () => {
            mockFetch.mockResolvedValueOnce({
                ok: true,
                json: async () => ({ token_type: 'Bearer' }), // Missing access_token
            });

            const manager = new ServiceTokenManager(validConfig);

            await expect(manager.getToken()).rejects.toThrow('No access_token in Keycloak response');
        });

        it('should allow retry after a failed fetch', async () => {
            mockFetch
                .mockRejectedValueOnce(new Error('ECONNREFUSED'))
                .mockResolvedValueOnce({
                    ok: true,
                    json: async () => mockTokenResponse,
                });

            const manager = new ServiceTokenManager(validConfig);

            await expect(manager.getToken()).rejects.toThrow();

            // Second attempt should succeed
            const token = await manager.getToken();
            expect(token).toBe('mock-jwt-token-123');
        });
    });

    // ─── invalidate() ─────────────────────────────────────────────────────────

    describe('invalidate()', () => {
        it('should force a new fetch on next getToken() call', async () => {
            mockFetch
                .mockResolvedValueOnce({
                    ok: true,
                    json: async () => ({ access_token: 'token-1', expires_in: 300 }),
                })
                .mockResolvedValueOnce({
                    ok: true,
                    json: async () => ({ access_token: 'token-2', expires_in: 300 }),
                });

            const manager = new ServiceTokenManager(validConfig);

            const token1 = await manager.getToken();
            expect(token1).toBe('token-1');

            manager.invalidate();

            const token2 = await manager.getToken();
            expect(token2).toBe('token-2');
            expect(mockFetch).toHaveBeenCalledTimes(2);
        });
    });
});
