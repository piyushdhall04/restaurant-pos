// Payment adapters. The POS never sees or stores raw card numbers: card entry happens on a
// certified payment terminal (or provider SDK) and only a reference + last 4 digits come back.
const crypto = require('crypto');

// DEMO ONLY – approves every card payment except amounts ending in .13 (to demo a decline).
const mock = {
  name: 'mock',
  async charge({ amount_cents }) {
    await new Promise((r) => setTimeout(r, 300));
    if (amount_cents % 100 === 13) return { approved: false, ref: 'MOCK-DECLINE-' + crypto.randomBytes(3).toString('hex'), message: 'Declined (demo: amounts ending .13 decline)' };
    return { approved: true, ref: 'MOCK-' + crypto.randomBytes(4).toString('hex').toUpperCase(), last4: '4242', message: 'Approved (DEMO)' };
  },
  async refund() { return { approved: true, ref: 'MOCK-RF-' + crypto.randomBytes(4).toString('hex').toUpperCase() }; },
};

// Template for a live integration (e.g. Tyro, Square Terminal, Stripe Terminal, Windcave).
// Implement charge() to push the amount to the paired terminal and wait for the result.
const live = {
  name: 'live',
  async charge() { throw new Error('Live card provider not configured. See README → Live payments.'); },
  async refund() { throw new Error('Live card provider not configured.'); },
};

function createPaymentAdapter(name) { return name === 'mock' ? mock : live; }
module.exports = { createPaymentAdapter };
