'use strict';

const jwt = require('jsonwebtoken');

// ─── Mock jwks-rsa ────────────────────────────────────────────────────────────
const mockGetSigningKey = jest.fn();
jest.mock('jwks-rsa', () => {
    return jest.fn().mockImplementation(() => ({
        getSigningKey: mockGetSigningKey,
    }));
});

const serviceAuthMiddleware = require('../src/serviceAuthMiddleware');

// ─── Helpers ──────────────────────────────────────────────────────────────────

/**
 * Create a real signed JWT for testing.
 * We use HS256 for test simplicity, but the middleware is configured for RS256.
 * We'll mock the key retrieval to return our test secret.
 */
const TEST_SECRET = 'test-signing-secret-for-unit-tests';

function createTestToken(payload, options = {}) {
    return jwt.sign(payload, TEST_SECRET, {
        algorithm: 'HS256',
        expiresIn: options.expiresIn || '5m',
        issuer: options.issuer || 'http://keycloak:8080/realms/my-projects',
        ...options,
    });
}

function mockRequest(headers = {}) {
    return { headers };
}

function mockResponse() {
    const res = {
        status: jest.fn().mockReturnThis(),
        json: jest.fn().mockReturnThis(),
    };
    return res;
}

const mockNext = jest.fn();
const mockLogger = { warn: jest.fn() };

const validConfig = {
    keycloakUrl: 'http://keycloak:8080',
    realm: 'my-projects',
    logger: mockLogger,
};

describe('serviceAuthMiddleware', () => {
    beforeEach(() => {
        jest.clearAllMocks();

        // Default: JWKS returns our test secret for any kid
        mockGetSigningKey.mockImplementation((kid, callback) => {
            callback(null, { publicKey: TEST_SECRET });
        });
    });

    // Override jwt.verify to accept HS256 (since we can't easily generate RS256 in tests)
    // We'll spy on jwt.verify and pass through with relaxed algorithm
    let originalVerify;
    beforeAll(() => {
        originalVerify = jwt.verify;
        // Patch verify to accept HS256 in tests
        jwt.verify = function (token, getKeyFn, options, callback) {
            // Call getKey to get the signing secret
            const decoded = jwt.decode(token, { complete: true });
            if (!decoded) {
                return callback(new Error('Invalid token'));
            }
            getKeyFn(decoded.header, (err, key) => {
                if (err) return callback(err);
                try {
                    // Verify with relaxed options (accept HS256)
                    const payload = originalVerify.call(jwt, token, key, {
                        ...options,
                        algorithms: ['HS256', 'RS256'],
                    });
                    callback(null, payload);
                } catch (verifyErr) {
                    callback(verifyErr);
                }
            });
        };
    });

    afterAll(() => {
        jwt.verify = originalVerify;
    });

    // ─── Constructor ──────────────────────────────────────────────────────

    describe('constructor', () => {
        it('should throw on missing keycloakUrl', () => {
            expect(() => serviceAuthMiddleware({ realm: 'test' }))
                .toThrow('keycloakUrl is required');
        });

        it('should throw on missing realm', () => {
            expect(() => serviceAuthMiddleware({ keycloakUrl: 'http://kc:8080' }))
                .toThrow('realm is required');
        });

        it('should return a function with valid config', () => {
            const mw = serviceAuthMiddleware(validConfig);
            expect(typeof mw).toBe('function');
        });
    });

    // ─── JWT Validation ───────────────────────────────────────────────────

    describe('JWT validation', () => {
        it('should accept valid service token and set req.service', async () => {
            const token = createTestToken({
                sub: 'service-account-uuid',
                azp: 'pms-service',
                preferred_username: 'service-account-pms-service',
                realm_access: { roles: ['uma_authorization'] },
            });

            const req = mockRequest({ authorization: `Bearer ${token}` });
            const res = mockResponse();

            const mw = serviceAuthMiddleware(validConfig);
            await new Promise(resolve => {
                mw(req, res, () => {
                    resolve();
                });
            });

            expect(req.service).toBeDefined();
            expect(req.service.clientId).toBe('pms-service');
            expect(req.service.isService).toBe(true);
            expect(req.service.isLegacy).toBe(false);
            expect(req.service.sub).toBe('service-account-uuid');
        });

        it('should reject expired tokens with 401', async () => {
            const token = createTestToken(
                { sub: 'test', azp: 'pms-service' },
                { expiresIn: '-10s' } // Already expired
            );

            const req = mockRequest({ authorization: `Bearer ${token}` });
            const res = mockResponse();

            const mw = serviceAuthMiddleware(validConfig);
            await new Promise(resolve => {
                mw(req, res, () => resolve());
                // Give jwt.verify time to complete
                setTimeout(resolve, 50);
            });

            expect(res.status).toHaveBeenCalledWith(401);
            expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
                code: 'TOKEN_EXPIRED',
            }));
        });

        it('should reject tokens from disallowed clients with 403', async () => {
            const token = createTestToken({
                sub: 'test',
                azp: 'unauthorized-service',
            });

            const req = mockRequest({ authorization: `Bearer ${token}` });
            const res = mockResponse();

            const mw = serviceAuthMiddleware({
                ...validConfig,
                allowedClients: ['pms-service', 'auth-service'],
            });

            await new Promise(resolve => {
                mw(req, res, () => resolve());
                setTimeout(resolve, 50);
            });

            expect(res.status).toHaveBeenCalledWith(403);
            expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
                code: 'CLIENT_NOT_ALLOWED',
            }));
        });

        it('should set req.user for backward compatibility', async () => {
            const token = createTestToken({
                sub: 'service-uuid',
                azp: 'pms-service',
                email: null,
                realm_access: { roles: ['service-role'] },
            });

            const req = mockRequest({ authorization: `Bearer ${token}` });
            const res = mockResponse();

            const mw = serviceAuthMiddleware(validConfig);
            await new Promise(resolve => {
                mw(req, res, () => resolve());
            });

            expect(req.user).toBeDefined();
            expect(req.user.client_id).toBe('pms-service');
            expect(req.user.is_service).toBe(true);
            expect(req.user.roles).toContain('service-role');
        });
    });

    // ─── JWKS Failure ─────────────────────────────────────────────────────

    describe('JWKS failure', () => {
        it('should return 401 when JWKS key retrieval fails', async () => {
            mockGetSigningKey.mockImplementation((kid, callback) => {
                callback(new Error('JWKS unreachable'));
            });

            const token = createTestToken({ sub: 'test', azp: 'pms' });
            const req = mockRequest({ authorization: `Bearer ${token}` });
            const res = mockResponse();

            const mw = serviceAuthMiddleware(validConfig);
            await new Promise(resolve => {
                mw(req, res, () => resolve());
                setTimeout(resolve, 50);
            });

            expect(res.status).toHaveBeenCalledWith(401);
        });
    });

    // ─── Legacy Mode ──────────────────────────────────────────────────────

    describe('legacy x-service-secret', () => {
        it('should accept valid x-service-secret when dual mode enabled', () => {
            const req = mockRequest({ 'x-service-secret': 'my-secret' });
            const res = mockResponse();

            const mw = serviceAuthMiddleware({
                ...validConfig,
                legacySecret: 'my-secret',
            });

            mw(req, res, mockNext);

            expect(mockNext).toHaveBeenCalled();
            expect(req.service.isLegacy).toBe(true);
            expect(req.service.clientId).toBe('legacy');
            expect(mockLogger.warn).toHaveBeenCalledWith(
                expect.stringContaining('DEPRECATED')
            );
        });

        it('should reject invalid x-service-secret', () => {
            const req = mockRequest({ 'x-service-secret': 'wrong-secret' });
            const res = mockResponse();

            const mw = serviceAuthMiddleware({
                ...validConfig,
                legacySecret: 'my-secret',
            });

            mw(req, res, mockNext);

            expect(mockNext).not.toHaveBeenCalled();
            expect(res.status).toHaveBeenCalledWith(401);
        });

        it('should not accept x-service-secret when dual mode disabled', () => {
            const req = mockRequest({ 'x-service-secret': 'my-secret' });
            const res = mockResponse();

            const mw = serviceAuthMiddleware(validConfig); // No legacySecret

            mw(req, res, mockNext);

            expect(mockNext).not.toHaveBeenCalled();
            expect(res.status).toHaveBeenCalledWith(401);
        });
    });

    // ─── Missing Auth ─────────────────────────────────────────────────────

    describe('missing auth', () => {
        it('should return 401 when no auth header provided', () => {
            const req = mockRequest({});
            const res = mockResponse();

            const mw = serviceAuthMiddleware(validConfig);
            mw(req, res, mockNext);

            expect(mockNext).not.toHaveBeenCalled();
            expect(res.status).toHaveBeenCalledWith(401);
            expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
                code: 'MISSING_AUTH',
            }));
        });
    });
});
