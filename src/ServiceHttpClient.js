'use strict';

const { ServiceAuthError, TokenFetchError } = require('./errors');
const ServiceTokenManager = require('./ServiceTokenManager');

/**
 * ServiceHttpClient
 *
 * Pre-authenticated HTTP client that automatically injects a Keycloak
 * Client Credentials Bearer token into every request.
 *
 * @example
 * const client = new ServiceHttpClient({
 *   keycloakUrl: 'http://keycloak:8080',
 *   realm: 'my-projects',
 *   clientId: 'pms-service',
 *   clientSecret: 'secret',
 * });
 *
 * const result = await client.post('http://email-service:4011/api/v1/email/send', {
 *   type: 'SECURITY_ALERT', to: 'user@example.com', data: { ... }
 * });
 */
class ServiceHttpClient {
    /**
     * @param {Object} config - Same config as ServiceTokenManager
     * @param {string} [config.baseUrl] - Optional base URL to prepend to relative paths
     */
    constructor(config) {
        this._tokenManager = new ServiceTokenManager(config);
        this._baseUrl = config.baseUrl ? config.baseUrl.replace(/\/+$/, '') : '';
    }

    /**
     * Make an authenticated GET request.
     * @param {string} url - Full URL or path (if baseUrl configured)
     * @param {Object} [options] - Additional fetch options
     * @returns {Promise<{ status: number, data: any }>}
     */
    async get(url, options = {}) {
        return this._request('GET', url, undefined, options);
    }

    /**
     * Make an authenticated POST request with JSON body.
     * @param {string} url - Full URL or path
     * @param {Object} body - JSON-serializable body
     * @param {Object} [options] - Additional fetch options
     * @returns {Promise<{ status: number, data: any }>}
     */
    async post(url, body, options = {}) {
        return this._request('POST', url, body, options);
    }

    /**
     * Make an authenticated PUT request with JSON body.
     * @param {string} url - Full URL or path
     * @param {Object} body - JSON-serializable body
     * @param {Object} [options] - Additional fetch options
     * @returns {Promise<{ status: number, data: any }>}
     */
    async put(url, body, options = {}) {
        return this._request('PUT', url, body, options);
    }

    /**
     * Make an authenticated DELETE request.
     * @param {string} url - Full URL or path
     * @param {Object} [options] - Additional fetch options
     * @returns {Promise<{ status: number, data: any }>}
     */
    async delete(url, options = {}) {
        return this._request('DELETE', url, undefined, options);
    }

    /**
     * Invalidate the cached token and force a new fetch on next request.
     */
    invalidateToken() {
        this._tokenManager.invalidate();
    }

    /**
     * Internal request method.
     *
     * @private
     * @param {string} method - HTTP method
     * @param {string} url - URL or path
     * @param {Object} [body] - Request body (for POST/PUT)
     * @param {Object} [options] - Additional fetch options
     * @returns {Promise<{ status: number, data: any }>}
     */
    async _request(method, url, body, options = {}) {
        const fullUrl = this._resolveUrl(url);

        // ── Get authenticated token ─────────────────────────────────────
        let token;
        try {
            token = await this._tokenManager.getToken();
        } catch (err) {
            throw new ServiceAuthError(
                `Failed to authenticate as service: ${err.message}`,
                'AUTH_FAILED',
                502,
                { cause: err, url: fullUrl }
            );
        }

        // ── Build request ───────────────────────────────────────────────
        const headers = {
            'Authorization': `Bearer ${token}`,
            ...options.headers,
        };

        if (body !== undefined) {
            headers['Content-Type'] = 'application/json';
        }

        let response;
        try {
            response = await fetch(fullUrl, {
                method,
                headers,
                body: body !== undefined ? JSON.stringify(body) : undefined,
                ...options,
                // Ensure our headers aren't overwritten by spread
                headers,
            });
        } catch (err) {
            throw new ServiceAuthError(
                `Network error calling ${method} ${fullUrl}: ${err.message}`,
                'NETWORK_ERROR',
                502,
                { cause: err, url: fullUrl, method }
            );
        }

        // ── Parse response ──────────────────────────────────────────────
        let data;
        const contentType = response.headers?.get?.('content-type') || '';
        try {
            if (contentType.includes('application/json')) {
                data = await response.json();
            } else {
                data = await response.text();
            }
        } catch {
            data = null;
        }

        if (!response.ok) {
            throw new ServiceAuthError(
                `Service call failed: ${method} ${fullUrl} returned ${response.status}`,
                'SERVICE_CALL_FAILED',
                response.status,
                { url: fullUrl, method, status: response.status, body: data }
            );
        }

        return { status: response.status, data };
    }

    /**
     * Resolve URL with optional base URL.
     * @private
     */
    _resolveUrl(url) {
        if (url.startsWith('http://') || url.startsWith('https://')) {
            return url;
        }
        if (!this._baseUrl) {
            throw new ServiceAuthError(
                `Relative URL "${url}" used without baseUrl configured`,
                'INVALID_URL',
                400
            );
        }
        return `${this._baseUrl}/${url.replace(/^\/+/, '')}`;
    }
}

module.exports = ServiceHttpClient;
