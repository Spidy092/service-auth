'use strict';

const jwt = require('jsonwebtoken');
const jwksClient = require('jwks-rsa');
const { TokenValidationError } = require('./errors');

/**
 * serviceAuthMiddleware
 *
 * Express middleware factory for services that RECEIVE authenticated
 * requests from other services (or legacy callers with x-service-secret).
 *
 * Supports dual mode:
 * - Primary: Validates Keycloak JWT (Client Credentials or user tokens)
 * - Legacy:  Validates x-service-secret header (with deprecation logging)
 *
 * @param {Object} config
 * @param {string} config.keycloakUrl     - Keycloak base URL
 * @param {string} config.realm           - Keycloak realm name
 * @param {string} [config.issuerUrl]     - Override issuer URL if external URL differs from internal
 * @param {string[]} [config.allowedClients] - Optional whitelist of allowed client IDs
 * @param {string}   [config.legacySecret]   - If set, enables dual mode (x-service-secret fallback)
 * @param {Function} [config.logger]         - Optional logger (defaults to console)
 * @returns {Function} Express middleware
 *
 * @example
 * const { serviceAuthMiddleware } = require('service-auth');
 *
 * app.use('/api/internal', serviceAuthMiddleware({
 *   keycloakUrl: process.env.KEYCLOAK_URL,
 *   realm: process.env.KEYCLOAK_REALM,
 *   allowedClients: ['pms-service', 'auth-service'],
 *   legacySecret: process.env.SERVICE_SECRET, // dual mode
 * }));
 */
function serviceAuthMiddleware(config) {
    if (!config.keycloakUrl) throw new Error('keycloakUrl is required for serviceAuthMiddleware');
    if (!config.realm) throw new Error('realm is required for serviceAuthMiddleware');

    const keycloakUrl = config.keycloakUrl.replace(/\/+$/, '');
    const realm = config.realm;
    const issuerUrl = (config.issuerUrl || keycloakUrl).replace(/\/+$/, '');
    const allowedClients = config.allowedClients || null;
    const legacySecret = config.legacySecret || null;
    const log = config.logger || console;

    // ── JWKS Client (cached, rate-limited) ──────────────────────────────────
    const client = jwksClient({
        jwksUri: `${keycloakUrl}/realms/${realm}/protocol/openid-connect/certs`,
        cache: true,
        cacheMaxEntries: 5,
        cacheMaxAge: 600000, // 10 minutes
        rateLimit: true,
        jwksRequestsPerMinute: 10,
    });

    /**
     * Fetch signing key from Keycloak JWKS endpoint.
     * @private
     */
    function getKey(header, callback) {
        client.getSigningKey(header.kid, (err, key) => {
            if (err) {
                return callback(err, null);
            }
            const signingKey = key.publicKey || key.rsaPublicKey;
            callback(null, signingKey);
        });
    }

    // ── Middleware ───────────────────────────────────────────────────────────
    return (req, res, next) => {
        const authHeader = req.headers.authorization;

        // ── Try JWT auth first ──────────────────────────────────────────
        if (authHeader && authHeader.startsWith('Bearer ')) {
            const token = authHeader.split(' ')[1];

            const verifyOptions = {
                algorithms: ['RS256'],
                issuer: [
                    `${issuerUrl}/realms/${realm}`,
                    `${keycloakUrl}/realms/${realm}`,
                ],
            };

            jwt.verify(token, getKey, verifyOptions, (err, decoded) => {
                if (err) {
                    if (err.name === 'TokenExpiredError') {
                        return res.status(401).json({
                            error: 'Token expired',
                            code: 'TOKEN_EXPIRED',
                        });
                    }
                    return res.status(401).json({
                        error: 'Invalid token signature',
                        code: 'INVALID_TOKEN',
                    });
                }

                // ── Check client whitelist ──────────────────────────────
                const clientId = decoded.azp || decoded.clientId;
                if (allowedClients && !allowedClients.includes(clientId)) {
                    log.warn?.('[service-auth] Rejected token from disallowed client:', clientId);
                    return res.status(403).json({
                        error: `Client "${clientId}" is not authorized to access this service`,
                        code: 'CLIENT_NOT_ALLOWED',
                    });
                }

                // ── Set req.service for service tokens ──────────────────
                req.service = {
                    sub: decoded.sub,
                    clientId: clientId,
                    roles: decoded.realm_access?.roles || [],
                    isService: true,
                    isLegacy: false,
                };

                // Also set req.user for backward compatibility
                req.user = {
                    sub: decoded.sub,
                    email: decoded.email || null,
                    client_id: clientId,
                    is_service: !decoded.email,
                    roles: decoded.realm_access?.roles || [],
                    org_id: decoded.org_id || decoded.tenant_id || null,
                };

                next();
            });

            return; // jwt.verify is async via callback
        }

        // ── Try legacy x-service-secret ─────────────────────────────────
        if (legacySecret) {
            const serviceSecret = req.headers['x-service-secret'];
            if (serviceSecret && serviceSecret === legacySecret) {
                log.warn?.('[service-auth] ⚠️ DEPRECATED: Request authenticated via x-service-secret. Migrate to JWT.');

                req.service = {
                    sub: 'legacy-service',
                    clientId: 'legacy',
                    roles: [],
                    isService: true,
                    isLegacy: true,
                };

                req.user = {
                    sub: 'legacy-service',
                    is_service: true,
                    roles: ['legacy-admin'],
                };

                return next();
            }
        }

        // ── No valid auth found ─────────────────────────────────────────
        return res.status(401).json({
            error: 'Missing or invalid Authorization header',
            code: 'MISSING_AUTH',
        });
    };
}

module.exports = serviceAuthMiddleware;
