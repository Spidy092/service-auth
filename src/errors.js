'use strict';

/**
 * Base error for all service-auth errors.
 */
class ServiceAuthError extends Error {
    constructor(message, code, statusCode = 500, details = {}) {
        super(message);
        this.name = 'ServiceAuthError';
        this.code = code;
        this.statusCode = statusCode;
        this.details = details;
    }
}

/**
 * Thrown when fetching a token from Keycloak fails.
 */
class TokenFetchError extends ServiceAuthError {
    constructor(message, details = {}) {
        super(message, 'TOKEN_FETCH_ERROR', 502, details);
        this.name = 'TokenFetchError';
    }
}

/**
 * Thrown when validating an incoming JWT fails.
 */
class TokenValidationError extends ServiceAuthError {
    constructor(message, statusCode = 401, details = {}) {
        super(message, 'TOKEN_VALIDATION_ERROR', statusCode, details);
        this.name = 'TokenValidationError';
    }
}

module.exports = {
    ServiceAuthError,
    TokenFetchError,
    TokenValidationError,
};
