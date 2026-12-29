// Vercel serverless function — POST /api/lead
// Trois entrées :
//   - kind "prospect" (assets/booking.js) : coordonnées envoyées, avant le
//     choix du créneau. Fiche, réponses, offre conseillée et provenance dans
//     GHL, puis « Lead » à Meta. 502 si GHL ne répond pas : la page refait
//     l'enregistrement au moment de la réservation.
//   - kind "booking" (assets/booking-lead.js) : l'appel vient d'être réservé
//     dans le widget GHL (booking.html, ou secours de la page VSL). « Schedule »
//     à Meta, et « Lead » si la page ne l'a pas déjà envoyé. Toujours 200 : le
//     rendez-vous existe déjà dans GHL, ce suivi ne doit rien faire échouer.
//   - par défaut (anciens formulaires d'optin) : contact, opportunité, « Lead ».
// Env vars (set in Vercel dashboard):
//   GHL_API_KEY          — Private Integration Token (pit-...)
//   GHL_LOCATION_ID      — sub-account location id
//   GHL_PIPELINE_ID      — pipeline id (défaut: CRM LEADX)
//   GHL_PIPELINE_STAGE_ID — stage d'entrée (défaut: 🆕 Nouveau Lead)
//   META_CAPI_TOKEN      — Conversions API access token (server-only)
//   META_PIXEL_ID        — pixel id (défaut: 3530904023724600)

import {
  EMAIL_REGEX,
  SIMULATED,
  addGhlTags,
  createGhlOpportunity,
  removeGhlTags,
  sendCapiEvent,
  text,
  upsertGhlContact,
} from './_lib.js';
import { INDEPENDENT, crmPost } from './_agenda.js';
import { crmContact, sendToCrm } from './_crm.js';
import { TAG_NO_CALL, qualifyProspect, readAttribution, readProspect, recommendOffer, upsertProspect } from './_qualification.js';

async function handleProspect(req, res) {
  const body = req.body;
  // Champ piège invisible : un robot le remplit, un humain non.
  if (text(body.website, 200)) return res.status(200).json({ ok: true });

  const { contact, answers, status, error } = readProspect(body);
  if (error) return res.status(status).json({ error });
  const attribution = readAttribution(body.attribution);

  if (INDEPENDENT()) {
    if (!SIMULATED) {
      const saved = await crmPost('/api/crm/prospects', { type: 'prospect', contact: crmContact(contact), answers, offer: recommendOffer(answers), attribution }).catch((err) => {
        console.error('CRM LEADX exception', err);
        return { status: 502 };
      });
      if (saved.status !== 200) return res.status(502).json({ error: 'crm_unavailable' });
    }
    await sendCapiEvent('Lead', { ...contact, externalId: contact.email, consent: body.consent, fbclid: attribution.fbclid, eventId: text(body.leadEventId, 80), eventSourceUrl: text(body.eventSourceUrl, 500), req });
    return res.status(200).json({ ok: true });
  }

  let contactId = null;
  try {
    contactId = await upsertProspect({ contact, answers });
  } catch (err) {
    console.error('prospect upsert exception', err);
  }
  const toCrm = sendToCrm({
    type: 'prospect',
    contact: crmContact(contact),
    answers,
    offer: recommendOffer(answers),
    attribution,
    ghlContactId: contactId,
  });
  if (!contactId) {
    await toCrm;
    return res.status(502).json({ error: 'crm_unavailable' });
  }

  await Promise.all([
    toCrm,
    qualifyProspect({ contactId, contact, answers, attribution }),
    sendCapiEvent('Lead', {
      ...contact,
      externalId: contactId,
      consent: body.consent,
      fbclid: attribution.fbclid,
      eventId: text(body.leadEventId, 80),
      eventSourceUrl: text(body.eventSourceUrl, 500),
      req,
    }),
  ]);
  return res.status(200).json({ ok: true });
}

// Appel réservé : le contact et le rendez-vous existent déjà dans GHL (c'est le
// calendrier qui les crée). On le range dans la pipeline comme le faisait
// l'optin, puis on prévient Meta. Chaque étape est best-effort.
async function handleBooking({ apiKey, locationId, firstName, lastName, email, phone, ghlContactId, eventId, leadEventId, consent, attribution, eventSourceUrl, req }) {
  const contact = {
    firstName: text(firstName, 80),
    lastName: text(lastName, 80),
    email: text(email, 120) && EMAIL_REGEX.test(email.trim()) ? email.trim().toLowerCase() : undefined,
    phone: text(phone, 40),
  };
  let contactId = text(ghlContactId, 64);
  const ghlReady = Boolean(apiKey && locationId);

  if (ghlReady && (contact.email || contact.phone)) {
    try {
      contactId = (await upsertGhlContact({ ...contact, source: 'vsl-rdv' })) || contactId;
    } catch (err) {
      console.error('GHL booking upsert exception', err);
    }
  }

  const name = [contact.firstName, contact.lastName].filter(Boolean).join(' ');
  if (ghlReady && contactId) {
    await Promise.all([
      addGhlTags(contactId, ['Nouveau Lead']),
      removeGhlTags(contactId, [TAG_NO_CALL]),
      createGhlOpportunity({ locationId, contactId, name: name || undefined }),
    ]);
  }

  const event = { ...contact, externalId: contactId, consent, fbclid: readAttribution(attribution).fbclid, eventSourceUrl, req };
  await Promise.all([
    // Le widget GHL ne donne pas l'heure : la recopie de GHL la complète.
    contact.email || contactId ? sendToCrm({ type: 'booking', contact: crmContact(contact), attribution: readAttribution(attribution), ghlContactId: contactId }) : null,
    sendCapiEvent('Lead', { ...event, eventId: text(leadEventId, 80) }),
    sendCapiEvent('Schedule', { ...event, eventId: text(eventId, 80) }),
  ]);
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  const apiKey = process.env.GHL_API_KEY;
  const locationId = process.env.GHL_LOCATION_ID;

  if ((!apiKey || !locationId) && req.body?.kind !== 'booking' && !INDEPENDENT()) {
    return res.status(500).json({ error: 'Server not configured' });
  }

  const { firstName, lastName, email, phone, source, tags, eventId, leadEventId, consent, attribution, eventSourceUrl, kind, ghlContactId } = req.body || {};

  if (kind === 'prospect') return handleProspect(req, res);

  if (kind === 'booking') {
    await handleBooking({
      apiKey,
      locationId,
      firstName,
      lastName,
      email,
      phone,
      ghlContactId,
      eventId,
      leadEventId,
      consent,
      attribution,
      eventSourceUrl,
      req,
    });
    return res.status(200).json({ ok: true });
  }

  if (!firstName || !lastName || !email) {
    return res.status(400).json({ error: 'firstName, lastName and email required' });
  }

  if (!EMAIL_REGEX.test(email)) {
    return res.status(400).json({ error: 'Invalid email' });
  }

  try {
    const contactId = await upsertGhlContact({
      firstName: String(firstName).slice(0, 80),
      lastName: String(lastName).slice(0, 80),
      email: String(email).toLowerCase().slice(0, 120),
      phone: phone ? String(phone).slice(0, 40) : undefined,
      source: source || 'optin-landing',
    });
    if (!contactId) return res.status(502).json({ error: 'Upstream error' });

    await addGhlTags(contactId, Array.isArray(tags) && tags.length ? tags : ['Nouveau Lead']);

    await createGhlOpportunity({ locationId, contactId, name: `${firstName} ${lastName}`.trim() });

    await sendCapiEvent('Lead', { firstName, lastName, email, phone, consent, eventId, eventSourceUrl, req });

    return res.status(200).json({ ok: true });
  } catch (err) {
    console.error('lead.js exception', err);
    return res.status(500).json({ error: 'Internal error' });
  }
}
