'use strict';

const http = require('./http');
const logger = require('./logger');
const { COMPANY_PROPERTIES } = require('./mappings');

/**
 * Thin HubSpot CRM v3 client.
 *
 * Only the three calls this app needs are implemented: patch a deal, patch a
 * company, and find a company by its Salesbricks customer id.
 */

const BASE_URL = 'https://api.hubapi.com';

/**
 * The private app access token is injected as a secret. `PRIVATE_APP_ACCESS_TOKEN`
 * is the reserved name HubSpot populates automatically for app functions; the
 * explicit `HUBSPOT_PRIVATE_APP_TOKEN` secret takes precedence so a portal can
 * override it without waiting on the reserved value.
 */
function accessToken() {
  return process.env.HUBSPOT_PRIVATE_APP_TOKEN || process.env.PRIVATE_APP_ACCESS_TOKEN || null;
}

function authHeaders() {
  return {
    Authorization: `Bearer ${accessToken()}`,
    'Content-Type': 'application/json',
  };
}

async function patchObject(objectType, objectId, properties, config = {}) {
  if (!accessToken()) {
    return { ok: false, status: null, body: null, error: 'missing_hubspot_access_token' };
  }
  if (!objectId) {
    return { ok: false, status: null, body: null, error: 'missing_object_id' };
  }
  if (!properties || Object.keys(properties).length === 0) {
    return { ok: true, status: 204, body: null, skipped: 'no_properties_to_write' };
  }

  const url = `${BASE_URL}/crm/v3/objects/${objectType}/${encodeURIComponent(objectId)}`;
  const result = await http.request(
    url,
    { method: 'PATCH', headers: authHeaders(), body: JSON.stringify({ properties }) },
    config,
  );

  if (!result.ok) {
    logger.error('hubspot_write_failed', {
      objectType,
      objectId,
      status: result.status,
      attempts: result.attempts,
      error: result.error,
      response: result.body,
      properties: Object.keys(properties),
    });
  } else {
    logger.info('hubspot_write_succeeded', {
      objectType,
      objectId,
      properties: Object.keys(properties),
      attempts: result.attempts,
    });
  }
  return result;
}

function updateDeal(dealId, properties, config = {}) {
  return patchObject('deals', dealId, properties, config);
}

function updateCompany(companyId, properties, config = {}) {
  return patchObject('companies', companyId, properties, config);
}

/**
 * Locate the HubSpot company carrying a given Salesbricks customer id.
 *
 * The Salesbricks native integration stamps `salesbricks_customer_id` on the
 * company; this app never creates companies, so a miss is a legitimate
 * "nothing to sync" outcome rather than an error.
 */
async function findCompanyByCustomerId(customerId, config = {}) {
  if (!accessToken()) {
    return { ok: false, companyId: null, error: 'missing_hubspot_access_token' };
  }
  if (!customerId) {
    return { ok: false, companyId: null, error: 'missing_customer_id' };
  }

  const payload = {
    filterGroups: [
      {
        filters: [
          {
            propertyName: COMPANY_PROPERTIES.CUSTOMER_ID,
            operator: 'EQ',
            value: String(customerId),
          },
        ],
      },
    ],
    properties: [COMPANY_PROPERTIES.CUSTOMER_ID],
    limit: 1,
  };

  const result = await http.request(
    `${BASE_URL}/crm/v3/objects/companies/search`,
    { method: 'POST', headers: authHeaders(), body: JSON.stringify(payload) },
    config,
  );

  if (!result.ok) {
    logger.error('hubspot_company_search_failed', {
      customerId,
      status: result.status,
      error: result.error,
      response: result.body,
    });
    return { ok: false, companyId: null, error: result.error || `status_${result.status}` };
  }

  const results = (result.body && result.body.results) || [];
  if (results.length === 0) {
    logger.warn('hubspot_company_not_found', { customerId });
    return { ok: true, companyId: null };
  }
  return { ok: true, companyId: results[0].id };
}

module.exports = {
  BASE_URL,
  accessToken,
  updateDeal,
  updateCompany,
  findCompanyByCustomerId,
};
