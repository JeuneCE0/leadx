// Agenda de LEADX (data.lead-x.fr), à la place de GoHighLevel.
// AGENDA_LEADX=1 fait basculer créneaux, prospects et réservations : plus rien
// n'est alors lu ni écrit dans GHL. Sans la variable, rien ne change.
export const INDEPENDENT = () => process.env.AGENDA_LEADX === '1';

const BASE = process.env.CRM_BASE_URL || 'https://data.lead-x.fr';
const TIMEOUT_MS = 12_000;

export async function fetchSlots({ from, to, tz }) {
  const r = await fetch(`${BASE}/api/agenda/creneaux?${new URLSearchParams({ from, to, tz })}`, { signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!r.ok) throw new Error(`agenda ${r.status}`);
  return r.json();
}

// Rend { status, data }. Ne lève que sur une panne réseau.
export async function crmPost(path, payload) {
  const r = await fetch(`${BASE}${path}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${process.env.CRM_INGEST_SECRET}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  return { status: r.status, data: await r.json().catch(() => ({})) };
}
