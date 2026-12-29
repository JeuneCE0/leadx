// npm test — vraies fonctions /api, GHL et Meta simulés (aucun appel réseau).
import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';

process.env.GHL_API_KEY = 'test';
process.env.GHL_LOCATION_ID = 'loc';
process.env.META_CAPI_TOKEN = 'test';
process.env.CRM_INGEST_SECRET = 'x'.repeat(32);

const { recommendOffer, QUESTIONS } = await import('../api/_qualification.js');
const { default: lead } = await import('../api/lead.js');
const { default: reservation } = await import('../api/reservation.js');

let calls;
let reply;
globalThis.fetch = async (url, init) => {
  const u = new URL(url);
  const call = { host: u.hostname, method: init.method, path: u.pathname, body: JSON.parse(init.body) };
  calls.push(call);
  const [status, data] = reply(call) || [200, { id: 'x', contact: { id: 'c1' }, address: 'https://meet.google.com/x' }];
  return new Response(JSON.stringify(data), { status });
};
beforeEach(() => { calls = []; reply = () => null; });

async function run(handler, body) {
  const res = {
    statusCode: 200,
    setHeader() {},
    status(s) { this.statusCode = s; return this; },
    json(d) { this.data = d; return this; },
    end() { return this; },
  };
  await handler({ method: 'POST', headers: { cookie: '_fbp=fb.1.1.1' }, body }, res);
  return res;
}
const meta = () => calls.filter((c) => c.host === 'graph.facebook.com').map((c) => [c.body.data[0].event_name, c.body.data[0].event_id]);
const ghl = (method, end) => calls.filter((c) => c.method === method && c.path.endsWith(end));

const [LOW, FORGET, FEW, ALL] = QUESTIONS.blocker.options;
const base = {
  kind: 'prospect', firstName: 'Test', lastName: 'Essai', email: 'Test@Exemple.fr', phone: '0692000000', company: 'Essai BTP',
  activity: 'Je vends un service', revenue: '5 000 à 10 000 €', blocker: LOW, budget: '2 000 € et plus',
  consent: true, leadEventId: 'L1', attribution: { utm_campaign: 'reunion', fbclid: 'abc', pirate: 'x' },
};
const slot = () => new Date(Date.now() + 3 * 864e5).toISOString();

test('offre conseillée : toutes les combinaisons blocage × budget', () => {
  const [, small, mid, big] = QUESTIONS.budget.options;
  const expected = { [LOW]: [697, 697, 697], [FORGET]: [997, 997, 997], [FEW]: [997, 1497, 1497], [ALL]: [997, 1497, 1497] };
  for (const [blocker, offers] of Object.entries(expected)) {
    assert.deepEqual([small, mid, big].map((budget) => recommendOffer({ blocker, budget })), offers, blocker);
  }
});

test('coordonnées : fiche, tags ajoutés, note, un seul Lead, offre absente de la réponse', async () => {
  const res = await run(lead, base);
  assert.deepEqual([res.statusCode, res.data], [200, { ok: true }]);
  assert.equal(ghl('POST', '/upsert')[0].body.tags, undefined);
  assert.deepEqual(ghl('POST', '/tags')[0].body.tags, ['Nouveau Lead', 'offre-697', 'prospect-sans-rdv']);
  const note = ghl('POST', '/notes')[0].body.body;
  for (const part of [LOW, '5 000 à 10 000 €', '2 000 € et plus', '697 €', 'utm_campaign : reunion', 'fbclid : abc']) assert.ok(note.includes(part), part);
  assert.ok(!note.includes('pirate'));
  assert.deepEqual(meta(), [['Lead', 'L1']]);
});

test('sans accord, rien ne part vers Meta', async () => {
  await run(lead, { ...base, consent: false });
  await run(reservation, { ...base, consent: false, eventId: 'S1', start: slot() });
  await run(lead, { kind: 'booking', email: 'a@b.fr', eventId: 'S1', leadEventId: 'L1' });
  assert.deepEqual(meta(), []);
});

test('hors cible : refusé par le serveur, rien dans GHL', async () => {
  for (const [key, question] of Object.entries(QUESTIONS)) {
    for (const value of question.out) {
      for (const handler of [lead, reservation]) assert.equal((await run(handler, { ...base, start: slot(), [key]: value })).statusCode, 403, value);
    }
  }
  assert.equal(calls.length, 0);
});

test('réservation : tag retiré, un seul Schedule, pas de second Lead', async () => {
  const res = await run(reservation, { ...base, contactSaved: true, eventId: 'S1', start: slot() });
  assert.equal(res.data.ok, true);
  assert.deepEqual(ghl('DELETE', '/tags').map((c) => c.body.tags), [['prospect-sans-rdv']]);
  assert.equal(ghl('POST', '/notes').length, 0);
  assert.deepEqual(meta(), [['Schedule', 'S1']]);
});

test('réservation après un enregistrement manqué : tout est rattrapé', async () => {
  await run(reservation, { ...base, eventId: 'S1', start: slot() });
  assert.equal(ghl('POST', '/notes').length, 1);
  assert.deepEqual(meta(), [['Lead', 'L1'], ['Schedule', 'S1']]);
});

test('créneau déjà pris : 409, contact gardé, pas de Schedule', async () => {
  reply = (c) => (c.path.endsWith('/appointments') ? [400, { message: 'Slot no longer available' }] : null);
  const res = await run(reservation, { ...base, contactSaved: true, eventId: 'S1', start: slot() });
  assert.deepEqual([res.statusCode, res.data.contactSaved], [409, true]);
  assert.equal(ghl('DELETE', '/tags').length, 0);
  assert.deepEqual(meta(), []);
});

test('GHL en panne : 502 et aucun Lead compté', async () => {
  reply = (c) => (c.host.includes('leadconnector') ? [500, {}] : null);
  assert.equal((await run(lead, base)).statusCode, 502);
  assert.deepEqual(meta(), []);
});

const crm = () => calls.filter((c) => c.host === 'data.lead-x.fr').map((c) => c.body);

test('CRM LEADX : prospect puis rendez-vous, avec réponses, offre et heure', async () => {
  await run(lead, base);
  const start = slot();
  await run(reservation, { ...base, contactSaved: true, eventId: 'S1', start });
  const [prospect, booking] = crm();
  assert.deepEqual([prospect.type, prospect.offer, prospect.answers.blocker, prospect.contact.email, prospect.ghlContactId], ['prospect', 697, LOW, 'test@exemple.fr', 'c1']);
  assert.deepEqual([booking.type, booking.appointment.start], ['booking', new Date(start).toISOString()]);
});

test('GHL en panne : le prospect arrive quand même dans le CRM LEADX', async () => {
  reply = (c) => (c.host.includes('leadconnector') ? [500, {}] : null);
  await run(lead, base);
  assert.deepEqual([crm().length, crm()[0].ghlContactId], [1, null]);
});

test('CRM LEADX en panne : la réservation aboutit', async () => {
  reply = (c) => (c.host === 'data.lead-x.fr' ? [500, {}] : null);
  assert.equal((await run(reservation, { ...base, contactSaved: true, eventId: 'S1', start: slot() })).data.ok, true);
});

test('agenda LEADX : plus aucun appel à GHL, un Lead et un Schedule', async () => {
  process.env.AGENDA_LEADX = '1';
  try {
    assert.equal((await run(lead, base)).data.ok, true);
    assert.equal((await run(reservation, { ...base, contactSaved: true, eventId: 'S1', start: slot() })).data.ok, true);
    assert.equal(calls.filter((c) => c.host.includes('leadconnector')).length, 0);
    assert.deepEqual(calls.filter((c) => c.host === 'data.lead-x.fr').map((c) => c.path), ['/api/crm/prospects', '/api/agenda/reservation']);
    assert.deepEqual(meta(), [['Lead', 'L1'], ['Schedule', 'S1']]);

    calls = [];
    reply = (c) => (c.path === '/api/agenda/reservation' ? [409, { error: 'slot_taken' }] : null);
    const taken = await run(reservation, { ...base, contactSaved: true, eventId: 'S2', start: slot() });
    assert.deepEqual([taken.statusCode, taken.data.contactSaved, meta().length], [409, true, 0]);

    reply = (c) => (c.host === 'data.lead-x.fr' ? [500, {}] : null);
    assert.equal((await run(lead, base)).statusCode, 502);
  } finally {
    delete process.env.AGENDA_LEADX;
  }
});
