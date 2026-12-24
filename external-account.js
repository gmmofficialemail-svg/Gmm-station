'use strict';

const PROFILE = Object.freeze({
  id: 'welcome-any-and-everything-banking-account',
  display_name: 'Welcome to Any and Everything Banking Account',
  account_type: 'external_banking_account',
  status: 'configured',
  account_identity: Object.freeze({
    independent: true,
    institution_name: null,
    routing_number: null,
    account_number: null,
    credentials_status: 'awaiting_institution_issuance',
  }),
  balance: Object.freeze({
    amount_minor: null,
    currency: 'USD',
    source: 'verified_account_activity',
    status: 'not_yet_available',
  }),
  capabilities: Object.freeze({
    incoming_funding_enabled: false,
    outgoing_transfers_enabled: false,
    account_verified: false,
  }),
});

function getExternalAccountProfile() {
  return {
    ...PROFILE,
    account_identity: { ...PROFILE.account_identity },
    balance: { ...PROFILE.balance },
    capabilities: { ...PROFILE.capabilities },
  };
}

module.exports = { getExternalAccountProfile };
