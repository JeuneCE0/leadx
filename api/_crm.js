// Dépôt direct dans le CRM de LEADX (data.lead-x.fr), en parallèle de GHL.
// Best-effort et borné dans le temps : le visiteur n'attend jamais le CRM, et
// un prospect n'est pas perdu si GHL ne répond pas.
import { SIMULATED } from './_lib.js';

const URL = process.env.CRM_URL || 'https://data.lead-x.fr/api/crm/prospects';
const TIMEOUT_MS = 4000;

export async function sendToCrm(payload) {
  const secret = process.env.CRM_INGEST_SECRET;
  if (SIMULATED || !secret) return;
  try {
    const r = await fetch(URL, {
      method: 'POST',
      headers: { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!r.ok) console.error('CRM LEADX error', r.status);
  } catch (err) {
    console.error('CRM LEADX exception', err);
  }
}

export const crmContact = (contact) => ({
  firstName: contact.firstName,
  lastName: contact.lastName,
  email: contact.email,
  phone: contact.phone,
  company: contact.companyName,
});
