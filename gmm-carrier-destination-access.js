'use strict';
/*
 * GMM Carrier destination access (v61), from Lilith's
 * GMM_Carrier_Destination_Access_Architecture PDF.
 * Route: GMM -> Superwoman -> Welcome (external bank) ->
 * GMM Carrier -> Receiving Institution.
 *
 * Creates Carrier-owned assets inside (connection ID, endpoint
 * namespace, webhook path, idempotency namespace, audit trail)
 * and a formal institution-ready connection request + letter.
 * Boundary from the PDF itself, enforced fail-closed: the
 * receiving institution must still approve the relationship and
 * provide its connection method, credentials/certificates,
 * specs and network permissions. This code does not create
 * access inside another institution, fabricate credentials,
 * permissions, accounts, network access, or settlement
 * evidence, and never settles money by itself.
 */
const crypto = require('node:crypto');

const STATUS = Object.freeze({
  DRAFT: 'draft',
  READY: 'ready_for_institution',
  REQUESTED: 'connection_requested',
  INFORMATION_REQUIRED: 'institution_information_required',
  APPROVED: 'institution_approved',
  PROVISIONING: 'connection_provisioning',
  CONNECTED: 'connected',
  VERIFIED: 'connection_verified',
  REJECTED: 'rejected',
});

const REQUESTED_CAPABILITIES = Object.freeze([
  'institution_identity_verification',
  'authorized_api_or_network_connection',
  'destination_account_validation',
  'transfer_instruction_submission',
  'transfer_status_notifications',
  'delivery_acknowledgments',
  'settlement_confirmation',
  'reconciliation',
]);

const INSTITUTION_MUST_PROVIDE = Object.freeze([
  'approved_connection_method',
  'technical_integration_documentation',
  'institution_issued_credentials_or_certificates',
  'authorized_network_permissions',
  'supported_transfer_types',
  'test_environment_or_certification_process',
  'production_activation_approval',
  'webhook_or_status_notification_specification',
]);

function cleanText(v, max = 160) {
  const s = String(v == null ? '' : v).trim().slice(0, max);
  return s || null;
}
function cleanRef(v) {
  const s = String(v || '').trim();
  return /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(s) ? s : null;
}

class GMMCarrierDestinationAccess {
  constructor({ carrierName = 'GMM Carrier',
    organizationName = 'Growth Mastery Minds',
    externalBankName = 'Welcome to Any and Everything Banking',
    storage, institutionConnector } = {}) {
    if (!storage) throw new Error('Persistent storage required');
    this.carrierName = carrierName;
    this.organizationName = organizationName;
    this.externalBankName = externalBankName;
    this.storage = storage;
    this.institutionConnector = institutionConnector || null;
  }

  createConnectionPackage(destination = {}) {
    const institutionName = cleanText(
      destination.institutionName || destination.institution_name);
    if (!institutionName) {
      const e = new Error('Receiving institution name required');
      e.code = 'RECEIVING_INSTITUTION_NAME_REQUIRED'; e.http = 422;
      throw e;
    }
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    return {
      id,
      carrier: this.carrierName,
      organization: this.organizationName,
      external_bank: this.externalBankName,
      route: 'gmm_to_superwoman_to_welcome_external_bank_' +
        'to_gmm_carrier_to_receiving_institution',
      destination: {
        institutionName,
        country: cleanText(destination.country, 2) || 'US',
        institutionContact: cleanText(
          destination.contact || destination.institution_contact),
        destination_kind: cleanText(
          destination.destination_kind || destination.kind, 60),
      },
      requestedCapabilities: [...REQUESTED_CAPABILITIES],
      institutionMustProvide: [...INSTITUTION_MUST_PROVIDE],
      carrierAssets: {
        connectionId: id,
        endpointNamespace: 'gmm-carrier/' + id,
        webhookPath: '/carrier/v1/destinations/' + id + '/events',
        idempotencyNamespace: 'gmm:' + id,
        auditTrailEnabled: true,
        credentialStorage: 'encrypted_secret_manager_required',
        transportSecurity: 'TLS_required',
      },
      status: STATUS.READY,
      createdAt: now,
      updatedAt: now,
      institutionApproval: null,
      connectionEvidence: null,
      audit: [{ at: now, event: 'connection_package_created',
        status: STATUS.READY }],
      events: [],
      institution_access_claimed: false,
      money_moved: false,
      settled_claimed: false,
    };
  }

  async submitConnectionRequest(destination) {
    const request = this.createConnectionPackage(destination);
    await this.storage.createConnectionRequest(request);
    return { request,
      institutionLetter: this.generateInstitutionLetter(request) };
  }

  generateInstitutionLetter(request) {
    return {
      subject: 'Technical Connectivity and Integration Request — ' +
        this.carrierName,
      body: [
        'To: ' + request.destination.institutionName,
        'From: ' + this.organizationName + ' / ' +
          this.externalBankName + ' / ' + this.carrierName,
        '',
        'Subject: ' + this.carrierName +
          ' Destination Connectivity Request',
        '',
        'We are establishing an authorized destination ' +
          'connectivity relationship between ' + this.carrierName +
          ' and your institution. ' + this.externalBankName +
          ' is the external bank in the pathway out; ' +
          this.carrierName + ' carries from Welcome to your ' +
          'institution as the receiving institution.',
        '',
        'Our carrier infrastructure provides destination ' +
          'registration, secure routing, transfer instruction ' +
          'management, transaction tracking, delivery ' +
          'acknowledgments, and reconciliation.',
        '',
        'We request your institution\'s approved technical ' +
          'integration method and authorization requirements.',
        '',
        'Please provide:',
        '1. Your approved API, network, or other supported ' +
          'connection method.',
        '2. Technical integration documentation.',
        '3. Credential and certificate issuance procedures.',
        '4. Required authorization and compliance documentation.',
        '5. Supported transfer types and transaction limits.',
        '6. Testing, certification, and production activation ' +
          'procedures.',
        '7. Destination account validation and transaction ' +
          'status methods.',
        '',
        this.carrierName + ' will not initiate production ' +
          'transfers until your institution has approved the ' +
          'connection and all required security and ' +
          'authorization checks have passed.',
        'Connection Request ID: ' + request.id,
        'Webhook path: ' + request.carrierAssets.webhookPath,
        '',
        'We look forward to completing the authorized integration.',
        this.organizationName,
        this.externalBankName,
        this.carrierName,
      ].join('\n'),
    };
  }

  async recordInstitutionApproval(id, approval = {}) {
    const request = await this.storage.getConnectionRequest(id);
    if (!request) return null;
    if (!approval.institutionVerified ||
        !cleanText(approval.authorizedRepresentative) ||
        !cleanText(approval.approvedConnectionMethod) ||
        !cleanRef(approval.evidenceReference)) {
      const e = new Error(
        'Verified institutional approval is required');
      e.code = 'INSTITUTION_APPROVAL_NOT_VERIFIED'; e.http = 422;
      throw e;
    }
    if (![STATUS.READY, STATUS.REQUESTED,
        STATUS.INFORMATION_REQUIRED].includes(request.status)) {
      const e = new Error('Approval not recordable from status ' +
        request.status);
      e.code = 'DESTINATION_ACCESS_STATUS_CONFLICT'; e.http = 409;
      throw e;
    }
    const now = new Date().toISOString();
    return this.storage.updateConnectionRequest(id, {
      status: STATUS.APPROVED,
      updatedAt: now,
      institutionApproval: {
        institutionVerified: true,
        authorizedRepresentative:
          cleanText(approval.authorizedRepresentative),
        approvedConnectionMethod:
          cleanText(approval.approvedConnectionMethod),
        evidenceReference: cleanRef(approval.evidenceReference),
        approvedAt: now,
      },
      audit: [...(request.audit || []),
        { at: now, event: 'institution_approval_recorded',
          status: STATUS.APPROVED,
          evidence_reference: cleanRef(approval.evidenceReference) }],
    });
  }

  async provisionConnection(id, institutionConfiguration = {}) {
    const request = await this.storage.getConnectionRequest(id);
    if (!request) return null;
    if (request.status !== STATUS.APPROVED) {
      const e = new Error(
        'Institution approval is required before provisioning');
      e.code = 'INSTITUTION_APPROVAL_REQUIRED'; e.http = 409;
      throw e;
    }
    if (!this.institutionConnector) {
      const e = new Error(
        'No authorized institution connector configured');
      e.code = 'NO_AUTHORIZED_INSTITUTION_CONNECTOR'; e.http = 409;
      throw e;
    }
    const result = await this.institutionConnector.provision({
      request, institutionConfiguration });
    if (!result || !cleanRef(result.connectionReference)) {
      const e = new Error(
        'Institution did not confirm connection provisioning');
      e.code = 'INSTITUTION_PROVISIONING_NOT_CONFIRMED';
      e.http = 502;
      throw e;
    }
    const now = new Date().toISOString();
    return this.storage.updateConnectionRequest(id, {
      status: STATUS.CONNECTED,
      updatedAt: now,
      connectionEvidence: {
        connectionReference: cleanRef(result.connectionReference),
        provisionedAt: now,
        verifiedAt: null,
      },
      audit: [...(request.audit || []),
        { at: now, event: 'connection_provisioned',
          status: STATUS.CONNECTED,
          connection_reference:
            cleanRef(result.connectionReference) }],
    });
  }

  async verifyConnection(id) {
    const request = await this.storage.getConnectionRequest(id);
    if (!request) return null;
    if (request.status !== STATUS.CONNECTED) {
      const e = new Error('Provisioned connection required');
      e.code = 'PROVISIONED_CONNECTION_REQUIRED'; e.http = 409;
      throw e;
    }
    if (!this.institutionConnector) {
      const e = new Error(
        'No authorized institution connector configured');
      e.code = 'NO_AUTHORIZED_INSTITUTION_CONNECTOR'; e.http = 409;
      throw e;
    }
    const result = await this.institutionConnector.verify({
      connectionReference:
        request.connectionEvidence.connectionReference,
      request });
    if (!result || result.authenticated !== true ||
        result.institutionIdentityVerified !== true) {
      const e = new Error(
        'Institution connection verification failed');
      e.code = 'INSTITUTION_CONNECTION_VERIFICATION_FAILED';
      e.http = 502;
      throw e;
    }
    const now = new Date().toISOString();
    return this.storage.updateConnectionRequest(id, {
      status: STATUS.VERIFIED,
      updatedAt: now,
      connectionEvidence: {
        ...request.connectionEvidence, verifiedAt: now },
      audit: [...(request.audit || []),
        { at: now, event: 'connection_verified',
          status: STATUS.VERIFIED }],
    });
  }
}

/* Storage adapter over the station collections array. */
function arrayStorage(entries) {
  return {
    async createConnectionRequest(request) {
      entries.push(request); return request;
    },
    async getConnectionRequest(id) {
      return entries.find((r) => r && r.id === id) || null;
    },
    async updateConnectionRequest(id, patch) {
      const r = entries.find((x) => x && x.id === id);
      if (!r) return null;
      Object.assign(r, patch);
      return r;
    },
  };
}

/* Masked public view: no secrets exist on the record by design;
 * institution configuration credentials are never stored here. */
function destinationAccessView(request) {
  if (!request) return null;
  return {
    id: request.id,
    carrier: request.carrier,
    organization: request.organization,
    external_bank: request.external_bank,
    route: request.route,
    destination: request.destination,
    requested_capabilities: request.requestedCapabilities,
    institution_must_provide: request.institutionMustProvide,
    carrier_assets: request.carrierAssets,
    status: request.status,
    created_at: request.createdAt,
    updated_at: request.updatedAt,
    institution_approval: request.institutionApproval,
    connection_evidence: request.connectionEvidence,
    audit: request.audit || [],
    events: (request.events || []).map((e) => ({
      event_id: e.event_id, type: e.type, at: e.at,
      evidence_reference: e.evidence_reference || null,
      settled_claimed: false })),
    institution_access_claimed:
      request.status === STATUS.VERIFIED,
    verified: request.status === STATUS.VERIFIED,
    money_moved: false,
    settled_claimed: false,
    secrets_returned: false,
  };
}

function destinationAccessReadiness(entries = []) {
  const list = Array.isArray(entries) ? entries : [];
  const verified = list.filter(
    (r) => r && r.status === STATUS.VERIFIED);
  const latest = [...list].sort((a, b) =>
    String(b.updatedAt || b.createdAt || '')
      .localeCompare(String(a.updatedAt || a.createdAt || '')))[0] ||
    null;
  return {
    carrier: 'gmm_carrier',
    external_bank: 'welcome_to_any_and_everything_banking',
    route: 'gmm_to_superwoman_to_welcome_external_bank_' +
      'to_gmm_carrier_to_receiving_institution',
    requests_total: list.length,
    verified_connections: verified.length,
    verified: verified.length > 0,
    latest_status: latest ? latest.status : 'no_request_created',
    latest_request_id: latest ? latest.id : null,
    institution_approval_claimed: list.some(
      (r) => r && r.institutionApproval),
    institution_access_claimed: verified.length > 0,
    money_moved: false,
    settled_claimed: false,
    request_endpoint:
      'POST /v1/superwoman/carrier-destination/requests',
    exact_next_step: verified.length
      ? 'Destination connection verified. A controlled send ' +
        'still lands only on destination credit plus ' +
        'Welcome-signed bound evidence.'
      : latest
        ? 'Send the generated institution letter through the ' +
          'channel the receiving institution directs; record ' +
          'its verified approval, provision through its ' +
          'approved connector, then verify. No production ' +
          'transfer before connection_verified.'
        : 'Create a destination connection package inside the ' +
          'station (POST /v1/superwoman/carrier-destination/' +
          'requests with the receiving institution name); the ' +
          'station generates the connection assets and letter. ' +
          'No work-email or domain signup is needed to ' +
          'generate or store the package.',
    truth_rule: 'carrier_assets_created_inside_institution_' +
      'approval_provisioning_verification_external_evidence_' +
      'only_no_fabricated_access_no_fake_settled',
  };
}

/*
 * Signed webhook intake at the PDF path. Bound to the
 * connectionId in the path; records status/ack evidence only.
 * A webhook never verifies the connection and never settles.
 */
function applyDestinationEvent(request, body = {}) {
  const bad = (error, http = 422) => ({ ok: false, error, http });
  if (!request) return bad('DESTINATION_REQUEST_NOT_FOUND', 404);
  const eventId = cleanRef(body.event_id || body.id);
  if (!eventId) return bad('DESTINATION_EVENT_ID_REQUIRED');
  if (body.connection_id && body.connection_id !== request.id)
    return bad('DESTINATION_EVENT_CONNECTION_MISMATCH');
  const type = cleanText(body.type || body.event_type, 80);
  if (!type) return bad('DESTINATION_EVENT_TYPE_REQUIRED');
  request.events = Array.isArray(request.events)
    ? request.events : [];
  if (request.events.some((e) => e.event_id === eventId))
    return { ok: true, applied: false, duplicate: true, request };
  const now = new Date().toISOString();
  const evidenceReference = cleanRef(
    body.evidence_reference || body.reference);
  request.events.push({ event_id: eventId, type, at: now,
    evidence_reference: evidenceReference });
  if (type === 'institution_information_required' &&
      [STATUS.READY, STATUS.REQUESTED].includes(request.status))
    request.status = STATUS.INFORMATION_REQUIRED;
  else if (type === 'connection_requested' &&
      request.status === STATUS.READY)
    request.status = STATUS.REQUESTED;
  else if (type === 'institution_rejected' &&
      request.status !== STATUS.VERIFIED)
    request.status = STATUS.REJECTED;
  request.updatedAt = now;
  request.audit = [...(request.audit || []),
    { at: now, event: 'destination_webhook_' + type,
      status: request.status,
      evidence_reference: evidenceReference }];
  return { ok: true, applied: true, duplicate: false, request };
}

module.exports = { GMMCarrierDestinationAccess, STATUS,
  REQUESTED_CAPABILITIES, INSTITUTION_MUST_PROVIDE,
  arrayStorage, destinationAccessView,
  destinationAccessReadiness, applyDestinationEvent };
