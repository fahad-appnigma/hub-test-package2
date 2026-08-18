'use strict';

const http = require('./http');
const logger = require('./logger');

/**
 * Salesbricks GraphQL client.
 *
 * Customer-level fields are not carried on the order or subscription webhook
 * payloads, so the company sync reads them back from the public GraphQL API.
 * Auth reuses the same API token that keys the webhook HMAC.
 */

const GRAPHQL_URL = 'https://api.salesbricks.com/api/v1/graphql';

/**
 * Field selection mirrors the Company mapping table. The Salesbricks schema is
 * introspectable; if a field name differs the API returns a
 * `Cannot query field ...` error, which is surfaced verbatim in the logs rather
 * than swallowed. See README "Known platform gaps".
 */
const CUSTOMER_QUERY = `query SalesbricksCustomer($id: ID!) {
  customer(id: $id) {
    id
    status
    customer_since_date
    next_renewal_date
    total_arr
    total_committed_current_spend
    total_expected_renewal_spend
    billing_frequency
    termination_date
  }
}`;

function apiToken() {
  return process.env.SALESBRICKS_API_TOKEN || null;
}

/**
 * Fetch a customer by its Salesbricks id (the `buyer.id` on an order).
 *
 * @returns {{ok: boolean, customer: object|null, error?: string}}
 */
async function fetchCustomer(customerId, config = {}) {
  if (!apiToken()) {
    return { ok: false, customer: null, error: 'missing_salesbricks_api_token' };
  }
  if (!customerId) {
    return { ok: false, customer: null, error: 'missing_customer_id' };
  }

  const result = await http.request(
    GRAPHQL_URL,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-SALESBRICKS-KEY': apiToken(),
      },
      body: JSON.stringify({ query: CUSTOMER_QUERY, variables: { id: String(customerId) } }),
    },
    config,
  );

  if (!result.ok) {
    logger.error('salesbricks_graphql_request_failed', {
      customerId,
      status: result.status,
      error: result.error,
      response: result.body,
    });
    return { ok: false, customer: null, error: result.error || `status_${result.status}` };
  }

  // GraphQL reports schema and resolver problems in a 200 response body.
  const errors = result.body && result.body.errors;
  if (Array.isArray(errors) && errors.length > 0) {
    logger.error('salesbricks_graphql_returned_errors', {
      customerId,
      errors: errors.map((e) => e && e.message),
    });
    return { ok: false, customer: null, error: 'graphql_errors' };
  }

  const customer = result.body && result.body.data && result.body.data.customer;
  if (!customer) {
    logger.warn('salesbricks_customer_not_found', { customerId });
    return { ok: true, customer: null };
  }
  return { ok: true, customer };
}

module.exports = { GRAPHQL_URL, CUSTOMER_QUERY, apiToken, fetchCustomer };
