import { createHmac, timingSafeEqual } from 'node:crypto';

const UNIT_SANDBOX = 'https://api.s.unit.sh';
const UNIT_LIVE = 'https://api.unit.co';

function safeEqualBase64(expected, received) {
  if (typeof received !== 'string' || !received) return false;
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(received.trim(), 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Unit's documented webhook signature: HMAC-SHA1(raw request body), base64, X-Unit-Signature. */
export function verifyUnitWebhook({ rawBody, signature, secret }) {
  if (!(typeof rawBody === 'string' || Buffer.isBuffer(rawBody))) throw new Error('UNIT_WEBHOOK_RAW_BODY_REQUIRED');
  if (!secret) throw new Error('UNIT_WEBHOOK_SECRET_NOT_CONFIGURED');
  if (!signature) throw new Error('UNIT_WEBHOOK_SIGNATURE_MISSING');
  const expected = createHmac('sha1', Buffer.from(secret, 'utf8'))
    .update(Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(rawBody, 'utf8'))
    .digest('base64');
  if (!safeEqualBase64(expected, signature)) throw new Error('UNIT_WEBHOOK_SIGNATURE_INVALID');
  let payload;
  try { payload = JSON.parse(Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : rawBody); }
  catch { throw new Error('UNIT_WEBHOOK_BODY_INVALID'); }
  const events = Array.isArray(payload?.data) ? payload.data : payload?.data ? [payload.data] : [];
  if (!events.length || events.some(e => !e || typeof e.id !== 'string' || typeof e.type !== 'string')) {
    throw new Error('UNIT_WEBHOOK_EVENT_SHAPE_INVALID');
  }
  return events;
}

export function createUnitExternalBankHandler({ pool, env = process.env, authenticateOwner, fetchImpl = fetch }) {
  if (!pool?.query || typeof authenticateOwner !== 'function') throw new Error('UNIT_EXTERNAL_BANK_DEPENDENCIES_REQUIRED');

  const configuredEnvironment = env.UNIT_ENVIRONMENT === 'production' ? 'production' : 'sandbox';
  const apiToken = env.UNIT_API_TOKEN;
  const webhookSecret = env.UNIT_WEBHOOK_SECRET;

  async function providerAccount(providerAccountId, environment) {
    if (environment !== configuredEnvironment) throw new Error('UNIT_ENVIRONMENT_MISMATCH');
    if (!apiToken) throw new Error('UNIT_API_TOKEN_NOT_CONFIGURED');
    const expectedBase = environment === 'production' ? UNIT_LIVE : UNIT_SANDBOX;
    const response = await fetchImpl(`${expectedBase}/accounts/${encodeURIComponent(providerAccountId)}`, {
      headers: { Authorization: `Bearer ${apiToken}`, Accept: 'application/vnd.api+json' },
      signal: AbortSignal.timeout(10000)
    });
    if (!response.ok) throw new Error(`UNIT_ACCOUNT_LOOKUP_FAILED_${response.status}`);
    const document = await response.json();
    if (document?.data?.type !== 'depositAccount' || !document.data.id) {
      throw new Error('UNIT_PROVIDER_RESOURCE_NOT_DEPOSIT_ACCOUNT');
    }
    return document.data;
  }

  return async function handleUnitExternalBank({ method, path, headers = {}, rawBody = '', body = {} }) {
    if (path === '/v1/unit/webhooks' && method === 'POST') {
      try {
        const events = verifyUnitWebhook({
          rawBody,
          signature: headers['x-unit-signature'] ?? headers['X-Unit-Signature'],
          secret: webhookSecret
        });
        let inserted = 0;
        for (const event of events) {
          const client = await pool.connect();
          try {
            await client.query('BEGIN');
            const result = await client.query(
              `INSERT INTO external_bank_webhook_inbox
                (provider, provider_event_id, event_type, raw_payload, signature_verified_at)
               VALUES ('unit',$1,$2,$3::jsonb,now())
               ON CONFLICT (provider, provider_event_id) DO NOTHING
               RETURNING provider_event_id`,
              [event.id, event.type, JSON.stringify(event)]
            );
            if (result.rowCount) {
              inserted += 1;
              if (event.type === 'customer.created') {
                const providerCustomerId = event.relationships?.customer?.data?.id;
                const userIds = event.attributes?.userIds;
                if (providerCustomerId && Array.isArray(userIds) && userIds.length === 1 && typeof userIds[0] === 'string') {
                  await client.query(
                    `INSERT INTO external_bank_customers
                      (owner_user_id, provider, provider_customer_id, provider_customer_type, environment, onboarding_state, compliance_state)
                     VALUES ($1,'unit',$2,$4,$3,'approved','approved')
                     ON CONFLICT (provider_customer_id) DO NOTHING`,
                    [userIds[0], providerCustomerId, configuredEnvironment, event.relationships?.customer?.data?.type ?? 'customer']
                  );
                }
              }
              const accountId = event.relationships?.account?.data?.id;
              const customerId = event.relationships?.customer?.data?.id;
              const accountStatus = ({
                'account.frozen': 'Frozen',
                'account.unfrozen': 'Open',
                'account.closed': 'Closed',
                'account.reopened': 'Open'
              })[event.type];
              if (accountId && customerId && accountStatus) {
                await client.query(
                  `UPDATE external_bank_accounts
                      SET provider_status=$3, updated_at=now()
                    WHERE provider='unit' AND provider_account_id=$1 AND provider_customer_id=$2`,
                  [accountId, customerId, accountStatus]
                );
              }
            }
            await client.query('COMMIT');
          } catch (error) {
            await client.query('ROLLBACK');
            throw error;
          } finally {
            client.release();
          }
        }
        return { status: 202, body: { accepted: true, received: events.length, inserted, duplicate: inserted !== events.length } };
      } catch (error) {
        const code = String(error?.message ?? 'UNIT_WEBHOOK_REJECTED');
        const status = code.includes('SIGNATURE') ? 401 : code.includes('NOT_CONFIGURED') ? 503 : 400;
        return { status, body: { error: code } };
      }
    }

    if (path === '/v1/external-bank/accounts' && method === 'POST') {
      const owner = await authenticateOwner({ headers, route: path, method });
      if (!owner?.authenticated || !owner.ownerId) return { status: 401, body: { error: 'OWNER_AUTHENTICATION_REQUIRED' } };
      const providerCustomerId = typeof body.provider_customer_id === 'string' ? body.provider_customer_id.trim() : '';
      const programReference = typeof body.program_reference === 'string' ? body.program_reference.trim() : '';
      const depositProduct = typeof body.deposit_product === 'string' ? body.deposit_product.trim() : '';
      const idempotencyKey = typeof body.idempotency_key === 'string' ? body.idempotency_key.trim() : '';
      if (!providerCustomerId || !programReference || !depositProduct || idempotencyKey.length < 16 || idempotencyKey.length > 255) {
        return { status: 400, body: { error: 'UNIT_ACCOUNT_PROVISION_FIELDS_INVALID' } };
      }
      try {
        if (!apiToken) throw new Error('UNIT_API_TOKEN_NOT_CONFIGURED');
        const programResult = await pool.query(
          `SELECT id, environment, enabled_products FROM external_bank_programs
            WHERE provider='unit' AND program_reference=$1
              AND approval_state IN ('provider_approved','production_verified')`,
          [programReference]
        );
        const program = programResult.rows[0];
        if (!program) return { status: 403, body: { error: 'UNIT_PROGRAM_APPROVAL_NOT_VERIFIED' } };
        if (program.environment !== configuredEnvironment) return { status: 409, body: { error: 'UNIT_ENVIRONMENT_MISMATCH' } };
        const products = Array.isArray(program.enabled_products) ? program.enabled_products : [];
        if (!products.includes(depositProduct)) return { status: 403, body: { error: 'UNIT_DEPOSIT_PRODUCT_NOT_APPROVED_FOR_PROGRAM' } };
        const customerResult = await pool.query(
          `SELECT id, provider_customer_type FROM external_bank_customers
            WHERE owner_user_id=$1 AND provider='unit' AND provider_customer_id=$2
              AND environment=$3 AND onboarding_state='approved' AND compliance_state='approved'`,
          [owner.ownerId, providerCustomerId, program.environment]
        );
        const customer = customerResult.rows[0];
        if (!customer) return { status: 403, body: { error: 'UNIT_CUSTOMER_APPROVAL_OR_OWNERSHIP_NOT_VERIFIED' } };
        const response = await fetchImpl(`${program.environment === 'production' ? UNIT_LIVE : UNIT_SANDBOX}/accounts`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${apiToken}`,
            Accept: 'application/vnd.api+json',
            'Content-Type': 'application/vnd.api+json'
          },
          body: JSON.stringify({
            data: {
              type: 'depositAccount',
              attributes: { depositProduct, idempotencyKey },
              relationships: { customer: { data: { type: customer.provider_customer_type, id: providerCustomerId } } }
            }
          }),
          signal: AbortSignal.timeout(10000)
        });
        if (!response.ok) throw new Error(`UNIT_ACCOUNT_CREATE_FAILED_${response.status}`);
        const document = await response.json();
        const resource = document?.data;
        if (resource?.type !== 'depositAccount' || !resource?.id) throw new Error('UNIT_PROVIDER_RESOURCE_NOT_DEPOSIT_ACCOUNT');
        const customerId = resource.relationships?.customer?.data?.id;
        if (customerId !== providerCustomerId) throw new Error('UNIT_ACCOUNT_CUSTOMER_OWNERSHIP_MISMATCH');
        const status = resource.attributes?.status ?? 'unknown';
        const saved = await pool.query(
          `INSERT INTO external_bank_accounts
            (owner_user_id, customer_id, program_id, provider, provider_account_id,
             provider_customer_id, account_type, provider_status, environment)
           VALUES ($1,$2,$3,'unit',$4,$5,'depositAccount',$6,$7)
           ON CONFLICT (provider_account_id) DO UPDATE
             SET updated_at=now()
           WHERE external_bank_accounts.owner_user_id=EXCLUDED.owner_user_id
             AND external_bank_accounts.provider_customer_id=EXCLUDED.provider_customer_id
           RETURNING external_account_id, provider_status`,
          [owner.ownerId, customer.id, program.id, resource.id, providerCustomerId, status, program.environment]
        );
        if (!saved.rows[0]) return { status: 409, body: { error: 'UNIT_ACCOUNT_ALREADY_LINKED_TO_DIFFERENT_OWNER' } };
        return { status: status === 'Open' ? 201 : 202, body: {
          external_account_id: saved.rows[0].external_account_id,
          provider: 'unit', provider_account_id: resource.id,
          account_type: 'depositAccount', status: saved.rows[0].provider_status,
          credentials_available: Boolean(resource.attributes?.routingNumber && resource.attributes?.accountNumber)
        } };
      } catch (error) {
        const code = String(error?.message ?? 'UNIT_ACCOUNT_PROVISION_FAILED');
        const status = code.includes('NOT_CONFIGURED') ? 503 : 502;
        return { status, body: { error: code } };
      }
    }

    if (path === '/v1/external-bank/accounts/link' && method === 'POST') {
      const owner = await authenticateOwner({ headers, route: path, method });
      if (!owner?.authenticated || !owner.ownerId) return { status: 401, body: { error: 'OWNER_AUTHENTICATION_REQUIRED' } };
      const providerAccountId = typeof body.provider_account_id === 'string' ? body.provider_account_id.trim() : '';
      const providerCustomerId = typeof body.provider_customer_id === 'string' ? body.provider_customer_id.trim() : '';
      const programReference = typeof body.program_reference === 'string' ? body.program_reference.trim() : '';
      if (!providerAccountId || !providerCustomerId || !programReference) {
        return { status: 400, body: { error: 'UNIT_ACCOUNT_LINK_FIELDS_REQUIRED' } };
      }
      try {
        if (!apiToken) throw new Error('UNIT_API_TOKEN_NOT_CONFIGURED');
        const programResult = await pool.query(
          `SELECT id, environment FROM external_bank_programs
            WHERE provider='unit' AND program_reference=$1
              AND approval_state IN ('provider_approved','production_verified')`,
          [programReference]
        );
        const program = programResult.rows[0];
        if (!program) return { status: 403, body: { error: 'UNIT_PROGRAM_APPROVAL_NOT_VERIFIED' } };
        if (program.environment !== configuredEnvironment) return { status: 409, body: { error: 'UNIT_ENVIRONMENT_MISMATCH' } };
        const customerResult = await pool.query(
          `SELECT id FROM external_bank_customers
            WHERE owner_user_id=$1 AND provider='unit' AND provider_customer_id=$2
              AND environment=$3 AND onboarding_state='approved' AND compliance_state='approved'`,
          [owner.ownerId, providerCustomerId, program.environment]
        );
        const customer = customerResult.rows[0];
        if (!customer) return { status: 403, body: { error: 'UNIT_CUSTOMER_APPROVAL_OR_OWNERSHIP_NOT_VERIFIED' } };
        const resource = await providerAccount(providerAccountId, program.environment);
        const customerIds = [
          resource.relationships?.customer?.data?.id,
          ...(resource.relationships?.customers?.data ?? []).map(x => x?.id)
        ].filter(Boolean);
        if (!customerIds.includes(providerCustomerId)) return { status: 409, body: { error: 'UNIT_ACCOUNT_CUSTOMER_OWNERSHIP_MISMATCH' } };
        if (resource.attributes?.status !== 'Open') return { status: 409, body: { error: 'UNIT_ACCOUNT_NOT_OPEN' } };
        const saved = await pool.query(
          `INSERT INTO external_bank_accounts
            (owner_user_id, customer_id, program_id, provider, provider_account_id,
             provider_customer_id, account_type, provider_status, environment)
           VALUES ($1,$2,$3,'unit',$4,$5,'depositAccount',$6,$7)
           ON CONFLICT (provider_account_id) DO UPDATE
             SET updated_at=now()
           WHERE external_bank_accounts.owner_user_id=EXCLUDED.owner_user_id
             AND external_bank_accounts.provider_customer_id=EXCLUDED.provider_customer_id
           RETURNING external_account_id, provider_status`,
          [owner.ownerId, customer.id, program.id, resource.id, providerCustomerId, resource.attributes.status, program.environment]
        );
        if (!saved.rows[0]) return { status: 409, body: { error: 'UNIT_ACCOUNT_ALREADY_LINKED_TO_DIFFERENT_OWNER' } };
        return { status: 201, body: {
          external_account_id: saved.rows[0].external_account_id,
          provider: 'unit', provider_account_id: resource.id,
          account_type: 'depositAccount', status: saved.rows[0].provider_status
        } };
      } catch (error) {
        const code = String(error?.message ?? 'UNIT_ACCOUNT_LINK_FAILED');
        const status = code.includes('NOT_CONFIGURED') ? 503 : 502;
        return { status, body: { error: code } };
      }
    }

    const match = path.match(/^\/v1\/external-bank\/accounts\/([A-Za-z0-9_-]+)\/credentials$/);
    if (!match || method !== 'GET') return null;

    const owner = await authenticateOwner({ headers, route: path, method });
    if (!owner?.authenticated || !owner.ownerId) return { status: 401, body: { error: 'OWNER_AUTHENTICATION_REQUIRED' } };

    const externalAccountId = match[1];
    const localResult = await pool.query(
      `SELECT external_account_id, owner_user_id, provider_account_id,
              provider_customer_id, environment, provider_status
         FROM external_bank_accounts
        WHERE external_account_id=$1 AND owner_user_id=$2 AND provider='unit'`,
      [externalAccountId, owner.ownerId]
    );
    const local = localResult.rows[0];
    if (!local?.provider_account_id) return { status: 404, body: { error: 'EXTERNAL_ACCOUNT_NOT_FOUND_OR_NOT_OWNED' } };

    try {
      const resource = await providerAccount(local.provider_account_id, local.environment);
      const attrs = resource.attributes ?? {};
      const customerIds = [
        resource.relationships?.customer?.data?.id,
        ...(resource.relationships?.customers?.data ?? []).map(x => x?.id)
      ].filter(Boolean);
      if (!customerIds.includes(local.provider_customer_id)) {
        return { status: 409, body: { error: 'UNIT_ACCOUNT_CUSTOMER_OWNERSHIP_MISMATCH' } };
      }
      if (attrs.status !== 'Open') return { status: 409, body: { error: 'UNIT_ACCOUNT_NOT_OPEN_CREDENTIALS_WITHHELD' } };
      if (!/^\d{9}$/.test(attrs.routingNumber ?? '') || !/^\d{5,17}$/.test(attrs.accountNumber ?? '')) {
        return { status: 409, body: { error: 'UNIT_PROVIDER_CREDENTIALS_MISSING_OR_INVALID' } };
      }
      await pool.query(
        `UPDATE external_bank_accounts SET provider_status=$2, last_provider_check_at=now(), updated_at=now()
          WHERE external_account_id=$1`,
        [externalAccountId, attrs.status]
      );
      return { status: 200, body: {
        provider: 'unit', provider_account_id: resource.id, account_type: 'depositAccount',
        status: attrs.status, routing_number: attrs.routingNumber, account_number: attrs.accountNumber,
        currency: attrs.currency ?? 'USD', source: 'unit_provider_api'
      } };
    } catch (error) {
      const code = String(error?.message ?? 'UNIT_ACCOUNT_VERIFICATION_FAILED');
      const status = code.includes('NOT_CONFIGURED') ? 503 : 502;
      return { status, body: { error: code } };
    }
  };
}
