'use strict';

/**
 * Create the custom Deal and Company properties this app writes to.
 *
 * The app never creates properties at runtime -- a webhook arriving against a
 * portal that is missing them fails with a HubSpot 400 naming the property.
 * Run this once per portal before go-live.
 *
 *   HUBSPOT_ACCESS_TOKEN=... node scripts/create-hubspot-properties.js [--dry-run]
 *
 * Existing properties are left untouched: HubSpot returns 409 for a duplicate
 * name, which is reported as "exists" rather than treated as a failure, so the
 * script is safe to re-run.
 */

const fs = require('fs');
const path = require('path');

const BASE_URL = 'https://api.hubapi.com';
const definitions = JSON.parse(
  fs.readFileSync(path.join(__dirname, 'hubspot-properties.json'), 'utf8'),
);

const token = process.env.HUBSPOT_ACCESS_TOKEN;
const dryRun = process.argv.includes('--dry-run');

async function createProperty(objectType, property) {
  const response = await fetch(`${BASE_URL}/crm/v3/properties/${objectType}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(property),
  });

  if (response.ok) return { state: 'created' };
  if (response.status === 409) return { state: 'exists' };

  const body = await response.text();
  return { state: 'failed', status: response.status, body: body.slice(0, 300) };
}

async function main() {
  if (!token && !dryRun) {
    console.error('HUBSPOT_ACCESS_TOKEN is required (or pass --dry-run)');
    process.exit(1);
  }

  const summary = { created: 0, exists: 0, failed: 0 };

  for (const [objectType, properties] of [
    ['deals', definitions.deals],
    ['companies', definitions.companies],
  ]) {
    console.log(`\n${objectType} (${properties.length} properties)`);
    for (const property of properties) {
      if (dryRun) {
        console.log(`  would create ${property.name} (${property.type}/${property.fieldType})`);
        continue;
      }
      const result = await createProperty(objectType, property);
      summary[result.state] += 1;
      const detail = result.state === 'failed' ? ` -- ${result.status} ${result.body}` : '';
      console.log(`  ${result.state.padEnd(8)} ${property.name}${detail}`);
    }
  }

  if (!dryRun) {
    console.log(`\ncreated=${summary.created} exists=${summary.exists} failed=${summary.failed}`);
    if (summary.failed > 0) process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
