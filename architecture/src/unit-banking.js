import { createHmac, timingSafeEqual } from 'node:crypto';

const ROUTING_NUMBER = /^\d{9}$/;
const ACCOUNT_NUMBER = /^\d{5,17}$/;

function headerValue(headers, name) {
  if (headers && typeof headers.get === 'function') return headers.get(name);
  const key = Object.keys(headers ?? {}).find(k => k.toLowerCase() === name.toLowerCase());
  return key ? String(headers[key]) : undefined;
}

function sanitizeUnitEvent(value) {
  if (Array.isArray(value)) return value.map(sanitizeUnitEvent);
  if (!value || typeof value !== 'object') return value;
  const safe = {};
  for (const [key, item] of Object.entries(value)) {
    if (key.toLowerCase() === 'accountnumber') {
      const accountNumber = String(item ?? '');
      safe.accountNumberLast4 = ACCOUNT_NUMBER.test(accountNumber) ? accountNumber.slice(-4) : null;
      continue;
    }
    safe[key] = sanitizeUnitEvent(item);
  }
  return safe;
}

function resourceData(document) {
  const data = document?.data;
  if (!data || Array.isArray(data) || typeof data !== 'object') {
    throw new Error('UNIT_API_RESOURCE_INVALID');
  }
  return data;
}

function mapAccount(resource) {
  const attributes = resource?.attributes ?? {};
  const routingNumber = String(attributes.routingNumber ?? '');
  const accountNumber = String(attributes.accountNumber ?? '');
  if (!ROUTING_NUMBER.test(routingNumber) || !ACCOUNT_NUMBER.test(accountNumber)) {
    throw new Error('UNIT_BANK_ACCOUNT_CREDENTIALS_MISSING_OR_INVALID');
  }
  return Object.freeze({
    provider: 'unit',
    unitAccountId: String(resource.id),
    status: String(attributes.status ?? 'Unknown').toLowerCase(),
    depositProduct: attributes.depositProduct ?? null,
    currency: attributes.currency ?? 'USD',
    routingNumber,
    accountNumber,
    accountLast4: accountNumber.slice(-4),
    createdAt: attributes.createdAt ?? null
  });
}

/**
 * Unit's documented Platform API client.
 * The API base URL is deliberately required: operators must select the exact
 * Unit sandbox or production endpoint issued for their organization.
 */
export class UnitApiClient {
  constructor({ token, baseUrl, fetchImpl = globalThis.fetch }) {
    if (typeof token !== 'string' || !token.trim()) throw new Error('UNIT_API_TOKEN_REQUIRED');
    if (typeof baseUrl !== 'string' || !baseUrl.trim()) throw new Error('UNIT_API_BASE_URL_REQUIRED');
    const parsed = new URL(baseUrl);
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.search || parsed.hash) {
      throw new Error('UNIT_API_BASE_URL_INVALID');
    }
    if (typeof fetchImpl !== 'function') throw new Error('UNIT_FETCH_REQUIRED');
    this.token = token;
    this.baseUrl = parsed.toString().replace(/\/$/, '');
    this.fetch = fetchImpl;
  }

  async request(path, { method = 'GET', body } = {}) {
    const url = new URL(path.replace(/^\//, ''), this.baseUrl + '/');
    const response = await this.fetch(url, {
      method,
      headers: {
        Authorization: `Bearer ${this.token}`,
        Accept: 'application/vnd.api+json',
        ...(body ? { 'Content-Type': 'application/vnd.api+json' } : {})
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(5000)
    });
    let document;
    try { document = await response.json(); } catch { document = null; }
    if (!response.ok) {
      // Never echo provider response bodies: they may contain customer data.
      throw new Error(`UNIT_API_REQUEST_FAILED_${response.status}`);
    }
    return document;
  }

  async createDepositAccount({ customerId, customerType = 'customer', depositProduct = 'checking', idempotencyKey }) {
    if (typeof customerId !== 'string' || !customerId.trim()) throw new Error('UNIT_CUSTOMER_ID_REQUIRED');
    if (!['customer','individualCustomer','businessCustomer'].includes(customerType)) throw new Error('UNIT_CUSTOMER_TYPE_INVALID');
    if (typeof idempotencyKey !== 'string' || idempotencyKey.length < 16 || idempotencyKey.length > 128) {
      throw new Error('UNIT_IDEMPOTENCY_KEY_INVALID');
    }
    if (typeof depositProduct !== 'string' || !/^[a-zA-Z0-9_-]{2,64}$/.test(depositProduct)) {
      throw new Error('UNIT_DEPOSIT_PRODUCT_INVALID');
    }
    const document = await this.request('/accounts', {
      method: 'POST',
      body: {
        data: {
          type: 'depositAccount',
          attributes: { depositProduct, idempotencyKey },
          relationships: {
            customer: { data: { type: customerType, id: customerId } }
          }
        }
      }
    });
    const resource = resourceData(document);
    try {
      return mapAccount(resource);
    } catch (error) {
      // The create may have succeeded even if the response omitted sensitive
      // attributes. Fetch the authoritative resource once by its returned ID.
      if (!resource.id) throw error;
      return this.getDepositAccount(String(resource.id));
    }
  }

  async getDepositAccount(unitAccountId) {
    if (typeof unitAccountId !== 'string' || !unitAccountId.trim()) throw new Error('UNIT_ACCOUNT_ID_REQUIRED');
    const document = await this.request(`/accounts/${encodeURIComponent(unitAccountId)}`);
    return mapAccount(resourceData(document));
  }
}

/** Unit's documented legacy webhook signature: HMAC-SHA1, Base64, raw body. */
export function verifyUnitWebhookSignature({ rawBody, signature, secret }) {
  if (!(typeof rawBody === 'string' || Buffer.isBuffer(rawBody))) throw new Error('UNIT_WEBHOOK_RAW_BODY_REQUIRED');
  if (typeof secret !== 'string' || !secret.length) throw new Error('UNIT_WEBHOOK_SECRET_REQUIRED');
  if (typeof signature !== 'string' || !signature.length) return false;
  const body = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(rawBody, 'utf8');
  const expected = createHmac('sha1', Buffer.from(secret, 'utf8')).update(body).digest('base64');
  const expectedBytes = Buffer.from(expected, 'utf8');
  const suppliedBytes = Buffer.from(signature, 'utf8');
  return suppliedBytes.length === expectedBytes.length && timingSafeEqual(suppliedBytes, expectedBytes);
}

/**
 * Durable, idempotent Unit webhook inbox. Unit AtLeastOnce delivery batches
 * up to 64 events; event IDs are the idempotency keys.
 */
export class UnitWebhookInbox {
  constructor({ repository, secretProvider }) {
    if (!repository || typeof repository.insertIfAbsent !== 'function') throw new Error('UNIT_WEBHOOK_REPOSITORY_REQUIRED');
    if (typeof secretProvider !== 'function') throw new Error('UNIT_WEBHOOK_SECRET_PROVIDER_REQUIRED');
    this.repository = repository;
    this.secretProvider = secretProvider;
  }

  async accept({ headers, rawBody }) {
    const secret = await this.secretProvider();
    if (!secret) throw new Error('UNIT_WEBHOOK_SECRET_NOT_CONFIGURED');
    const signature = headerValue(headers, 'x-unit-signature');
    if (!verifyUnitWebhookSignature({ rawBody, signature, secret })) {
      throw new Error('UNIT_WEBHOOK_SIGNATURE_INVALID');
    }

    let payload;
    try { payload = JSON.parse(Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : rawBody); }
    catch { throw new Error('UNIT_WEBHOOK_BODY_INVALID'); }

    const events = Array.isArray(payload?.data)
      ? payload.data
      : payload?.data && typeof payload.data === 'object' ? [payload.data] : [];
    if (!events.length || events.length > 64) throw new Error('UNIT_WEBHOOK_EVENTS_INVALID');

    const results = [];
    for (const event of events) {
      if (!event || typeof event.id !== 'string' || !event.id ||
          typeof event.type !== 'string' || !event.type ||
          !event.attributes || typeof event.attributes !== 'object') {
        throw new Error('UNIT_WEBHOOK_EVENT_INVALID');
      }
      const relationships = event.relationships ?? {};
      const objectId = relationships.account?.data?.id ??
        relationships.customer?.data?.id ??
        relationships.application?.data?.id ?? null;
      const stored = await this.repository.insertIfAbsent({
        provider: 'unit',
        eventId: event.id,
        eventType: event.type,
        providerObjectId: objectId == null ? null : String(objectId),
        rawPayload: sanitizeUnitEvent(event),
        signatureVerifiedAt: new Date().toISOString()
      });
      results.push(stored);
    }
    return Object.freeze({
      accepted: true,
      received: events.length,
      inserted: results.filter(x => x.inserted).length,
      duplicates: results.filter(x => !x.inserted).length,
      eventIds: results.map(x => x.eventId)
    });
  }
}

/**
 * Unit deposit-account orchestration. It requires a separately recorded,
 * active sponsor-bank approval for deposit_account_issuance; GMM's own
 * internal sponsorship record is not accepted as bank sponsorship.
 */
export class UnitBankingService {
  constructor({ api, repository, sponsorship, sponsorId, programId, approvalReference, ownerId }) {
    if (!api || typeof api.createDepositAccount !== 'function' || typeof api.getDepositAccount !== 'function') {
      throw new Error('UNIT_API_CLIENT_REQUIRED');
    }
    if (!repository || typeof repository.findUnitCustomer !== 'function' ||
        typeof repository.insertUnitAccountLink !== 'function' ||
        typeof repository.findUnitAccountLink !== 'function' ||
        typeof repository.updateUnitAccountStatus !== 'function' ||
        typeof repository.insertUnitCustomer !== 'function') {
      throw new Error('UNIT_BANKING_REPOSITORY_REQUIRED');
    }
    if (!sponsorship || typeof sponsorship.requireActive !== 'function') throw new Error('UNIT_SPONSORSHIP_REGISTRY_REQUIRED');
    if (![sponsorId, programId, approvalReference, ownerId].every(v => typeof v === 'string' && v.trim())) {
      throw new Error('UNIT_PROGRAM_APPROVAL_CONFIGURATION_REQUIRED');
    }
    this.api = api;
    this.repository = repository;
    this.sponsorship = sponsorship;
    this.sponsorId = sponsorId;
    this.programId = programId;
    this.approvalReference = approvalReference;
    this.ownerId = ownerId;
  }

  async requireIssuanceApproval() {
    const approval = await this.sponsorship.requireActive({
      sponsorId: this.sponsorId,
      programId: this.programId,
      capability: 'deposit_account_issuance'
    });
    if (approval.approvalReference !== this.approvalReference) {
      throw new Error('UNIT_SPONSOR_APPROVAL_REFERENCE_MISMATCH');
    }
    return approval;
  }

  async createDepositAccount({ ownerId, customerId, depositProduct = 'checking', idempotencyKey }) {
    if (ownerId !== this.ownerId) throw new Error('UNIT_ACCOUNT_OWNER_MISMATCH');
    await this.requireIssuanceApproval();
    const customer = await this.repository.findUnitCustomer(ownerId, customerId);
    if (!customer || customer.status !== 'active') throw new Error('UNIT_CUSTOMER_NOT_VERIFIED');
    const account = await this.api.createDepositAccount({ customerId, customerType:customer.customerType, depositProduct, idempotencyKey });
    await this.repository.insertUnitAccountLink({
      ownerId,
      customerId,
      unitAccountId: account.unitAccountId,
      routingNumber: account.routingNumber,
      accountLast4: account.accountLast4,
      status: normalizeUnitAccountStatus(account.status)
    });
    return account;
  }

  async getDepositAccount({ ownerId, unitAccountId }) {
    if (ownerId !== this.ownerId) throw new Error('UNIT_ACCOUNT_OWNER_MISMATCH');
    const link = await this.repository.findUnitAccountLink(ownerId, unitAccountId);
    if (!link) throw new Error('UNIT_ACCOUNT_NOT_FOUND');
    const account = await this.api.getDepositAccount(unitAccountId);
    if (account.unitAccountId !== unitAccountId) throw new Error('UNIT_ACCOUNT_IDENTITY_MISMATCH');
    return account;
  }

  async processWebhookEvent(item) {
    if (item?.provider !== 'unit' || !item.rawPayload) throw new Error('UNIT_WEBHOOK_EVENT_REQUIRED');
    const event = item.rawPayload;
    const relationships = event.relationships ?? {};
    const customerId = relationships.customer?.data?.id == null ? null : String(relationships.customer.data.id);
    const accountId = relationships.account?.data?.id == null ? null : String(relationships.account.data.id);
    const attributes = event.attributes ?? {};

    if (event.type === 'customer.created') {
      const ids = Array.isArray(attributes.userIds) ? attributes.userIds.map(String) : [];
      if (!ids.includes(this.ownerId)) {
        return { ignored: true, reason: 'UNIT_CUSTOMER_NOT_OWNED_BY_CONFIGURED_OWNER' };
      }
      if (!customerId) throw new Error('UNIT_CUSTOMER_RESOURCE_ID_MISSING');
      const customerType = String(relationships.customer?.data?.type ?? '');
      if (!['individualCustomer','businessCustomer','customer'].includes(customerType)) throw new Error('UNIT_CUSTOMER_TYPE_INVALID');
      await this.repository.insertUnitCustomer({
        ownerId: this.ownerId,
        unitCustomerId: customerId,
        customerType,
        status: 'active'
      });
      return { customerId, mapped: true };
    }

    if (event.type === 'account.created') {
      if (!customerId || !accountId) throw new Error('UNIT_ACCOUNT_RELATIONSHIPS_MISSING');
      const customer = await this.repository.findUnitCustomer(this.ownerId, customerId);
      if (!customer || customer.status !== 'active') throw new Error('UNIT_CUSTOMER_MAPPING_MISSING');
      const routingNumber = String(attributes.routingNumber ?? '');
      const accountLast4 = String(attributes.accountNumberLast4 ?? '');
      if (!ROUTING_NUMBER.test(routingNumber) || !/^\d{4}$/.test(accountLast4)) {
        throw new Error('UNIT_ACCOUNT_EVENT_CREDENTIALS_INVALID');
      }
      await this.repository.insertUnitAccountLink({
        ownerId: this.ownerId,
        customerId,
        unitAccountId: accountId,
        routingNumber,
        accountLast4,
        status: normalizeUnitAccountStatus(attributes.status ?? 'open')
      });
      return { unitAccountId: accountId, mapped: true };
    }

    const statusEvents = {
      'account.frozen': 'frozen',
      'account.unfrozen': 'open',
      'account.closed': 'closed',
      'account.reopened': 'open'
    };
    if (statusEvents[event.type]) {
      if (!accountId) throw new Error('UNIT_ACCOUNT_RELATIONSHIP_MISSING');
      await this.repository.updateUnitAccountStatus(accountId, statusEvents[event.type]);
      return { unitAccountId: accountId, status: statusEvents[event.type] };
    }

    // Transaction/payment events are retained in the durable inbox but are
    // not ledger postings. Money is never credited from a webhook alone.
    return { ignored: true, reason: 'UNIT_EVENT_RETAINED_FOR_RECONCILIATION', eventType: event.type };
  }

  async readiness() {
    try {
      await this.requireIssuanceApproval();
      return { configured:true, apiConfigured:true, sponsorApprovalActive:true, issuanceAuthorizationGateOpen:true, apiConnectivity:'not_checked' };
    } catch (error) {
      return {
        configured:true,
        apiConfigured:true,
        sponsorApprovalActive:false,
        issuanceAuthorizationGateOpen:false,
        apiConnectivity:'not_checked',
        reason: String(error?.message ?? 'UNIT_SPONSOR_APPROVAL_UNAVAILABLE')
      };
    }
  }
}

function normalizeUnitAccountStatus(status) {
  const value = String(status ?? '').toLowerCase();
  if (value === 'open') return 'open';
  if (value === 'frozen') return 'frozen';
  if (value === 'closed') return 'closed';
  return 'unknown';
}
