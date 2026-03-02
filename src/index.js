'use strict';

const ServiceTokenManager = require('./ServiceTokenManager');
const ServiceHttpClient = require('./ServiceHttpClient');
const serviceAuthMiddleware = require('./serviceAuthMiddleware');
const {
    ServiceAuthError,
    TokenFetchError,
    TokenValidationError,
} = require('./errors');

module.exports = {
    // ── Core Classes ────────────────────────────────────────────────────────
    ServiceTokenManager,
    ServiceHttpClient,

    // ── Middleware ───────────────────────────────────────────────────────────
    serviceAuthMiddleware,

    // ── Errors ──────────────────────────────────────────────────────────────
    ServiceAuthError,
    TokenFetchError,
    TokenValidationError,
};
