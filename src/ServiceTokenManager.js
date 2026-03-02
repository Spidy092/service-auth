'use strict';

const { TokenFetchError } = require('./errors');

/**
 * ServiceTokenManager
 *
 * Fetches and caches Keycloak Client Credentials tokens with:
 * - In-memory caching with configurable refresh buffer
 * - Promise deduplication to prevent thundering herd
 * - Automatic retry after failures
 *
 * @example
 * const manager = new ServiceTokenManager({
 *   keycloakUrl: 'http://keycloak:8080',
 *   realm: 'my-projects',
 *   clientId: 'pms-service',
 *   clientSecret: 'secret',
 * });
 * const token = await manager.getToken();
 */
class ServiceTokenManager {
    /**
     * @param {Object} config
     * @param {string} config.keycloakUrl       - Keycloak base URL (e.g., http://keycloak:8080)
     * @param {string} config.realm             - Keycloak realm name
     * @param {string} config.clientId          - Client ID for this service
     * @param {string} config.clientSecret      - Client secret for this service
     * @param {number} [config.tokenRefreshBuffer=30] - Seconds before expiry to trigger refresh
     */
    constructor(config) {
        // ── Strict config validation ────────────────────────────────────────
        const required = ['keycloakUrl', 'realm', 'clientId', 'clientSecret'];
        for (const key of required) {
            if (!config[key]) {
                throw new Error(`${key} is required for ServiceTokenManager`);
            }
        }

        this._keycloakUrl = config.keycloakUrl.replace(/\/+$/, ''); // strip trailing slash
        this._realm = config.realm;
        this._clientId = config.clientId;
        this._clientSecret = config.clientSecret;
        this._tokenRefreshBuffer = (config.tokenRefreshBuffer ?? 30) * 1000; // convert to ms

        // ── Cache state ─────────────────────────────────────────────────────
        this._cachedToken = null;
        this._expiresAt = 0; // timestamp ms

        // ── In-flight promise for deduplication ─────────────────────────────
        this._pendingPromise = null;
    }

    /**
     * Get a valid access token. Returns cached token if still valid,
     * otherwise fetches a new one from Keycloak.
     *
     * Concurrent calls during a refresh share a single in-flight request.
     *
     * @returns {Promise<string>} JWT access token
     * @throws {TokenFetchError} If Keycloak is unreachable or returns an error
     */
    async getToken() {
        // Return cached token if it's still valid (with buffer)
        if (this._cachedToken && Date.now() < (this._expiresAt - this._tokenRefreshBuffer)) {
            return this._cachedToken;
        }

        // If there's already an in-flight fetch, wait for it (deduplication)
        if (this._pendingPromise) {
            return this._pendingPromise;
        }

        // Start a new fetch, store the promise for deduplication
        this._pendingPromise = this._fetchToken();

        try {
            const token = await this._pendingPromise;
            return token;
        } finally {
            // Always clear the in-flight promise so retries can happen
            this._pendingPromise = null;
        }
    }

    /**
     * Invalidate the cached token, forcing a fresh fetch on next getToken() call.
     */
    invalidate() {
        this._cachedToken = null;
        this._expiresAt = 0;
    }

    /**
     * Fetch a new token from Keycloak via Client Credentials grant.
     *
     * @private
     * @returns {Promise<string>} JWT access token
     */
    async _fetchToken() {
        const tokenUrl = `${this._keycloakUrl}/realms/${this._realm}/protocol/openid-connect/token`;

        const params = new URLSearchParams({
            grant_type: 'client_credentials',
            client_id: this._clientId,
            client_secret: this._clientSecret,
        });

        let response;
        try {
            response = await fetch(tokenUrl, {
                method: 'POST',
                headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                body: params.toString(),
            });
        } catch (err) {
            throw new TokenFetchError(
                `Failed to connect to Keycloak at ${tokenUrl}: ${err.message}`,
                { cause: err, url: tokenUrl }
            );
        }

        if (!response.ok) {
            const errorBody = await response.text().catch(() => 'Unknown error');
            throw new TokenFetchError(
                `Failed to fetch service token: ${response.status} ${response.statusText}`,
                {
                    status: response.status,
                    statusText: response.statusText,
                    body: errorBody,
                    url: tokenUrl,
                }
            );
        }

        const data = await response.json();

        if (!data.access_token) {
            throw new TokenFetchError(
                'No access_token in Keycloak response',
                { response: data, url: tokenUrl }
            );
        }

        // Cache the token. Default TTL = 300s (5 min) if Keycloak doesn't provide expires_in
        const expiresInMs = (data.expires_in || 300) * 1000;
        this._cachedToken = data.access_token;
        this._expiresAt = Date.now() + expiresInMs;

        return this._cachedToken;
    }
}

module.exports = ServiceTokenManager;
