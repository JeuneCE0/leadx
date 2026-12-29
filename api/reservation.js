// POST /api/reservation — réserve un appel dans le calendrier GHL depuis le
// calendrier maison de la page VSL.
//
// 1. Contact créé ou mis à jour dans GHL. Il l'a déjà été par /api/lead ; si
//    cet envoi avait échoué (contactSaved absent), tout est refait ici, « Lead »
//    compris.
// 2. Rendez-vous créé dans le calendrier, au nom de Dayyaan, avec la visio
//    Google Meet du calendrier ; GHL revérifie que le créneau est libre.
// 3. Tag « prospect-sans-rdv » retiré, puis « Schedule » à Meta (CAPI), avec
//    l'event_id du pixel : Meta ne le compte qu'une fois.
import { INDEPENDENT, crmPost } from './_agenda.js';
import { CALENDAR_ID, GHL_CALENDAR_VERSION, SIMULATED, ghlWrite, removeGhlTags, sendCapiEvent, text } from './_lib.js';
import { crmContact, sendToCrm } from './_crm.js';
import { TAG_NO_CALL, qualifyProspect, readAttribution, readProspect, recommendOffer, upsertProspect } from './_qualification.js';

// Dayyaan, seul membre du calendrier (round robin à une personne).
const ASSIGNED_USER_ID = process.env.GHL_CALENDAR_USER_ID || 'AOHBmll46CCgylNrdfTz';
const DURATION_MIN = 45;

const ISO_WITH_OFFSET = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

const createAppointment = (payload) => ghlWrite('POST', '/calendars/events/appointments', payload, GHL_CALENDAR_VERSION);

function isSlotTaken(r) {
  const message = String(r.data?.message || '').toLowerCase();
  return r.status === 409 || /slot|no longer available|not available|already booked/.test(message);
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'method_not_allowed' });
  if (!INDEPENDENT() && (!process.env.GHL_API_KEY || !process.env.GHL_LOCATION_ID)) {
    return res.status(500).json({ error: 'not_configured' });
  }

  const body = req.body || {};

  // Champ piège invisible : un robot le remplit, un humain non.
  if (text(body.website, 200)) return res.status(200).json({ ok: true });

  const { contact, answers, status, error } = readProspect(body);
  if (error) return res.status(status).json({ error });

  const start = text(body.start, 40);
  const startMs = start && ISO_WITH_OFFSET.test(start) ? Date.parse(start) : NaN;
  if (!Number.isFinite(startMs) || startMs < Date.now()) return res.status(400).json({ error: 'invalid_slot' });

  const attribution = readAttribution(body.attribution);

  if (INDEPENDENT()) {
    let booked;
    try {
      booked = SIMULATED
        ? { status: 200, data: { id: 'apercu' } }
        : await crmPost('/api/agenda/reservation', { contact: crmContact(contact), answers, offer: recommendOffer(answers), attribution, start });
    } catch (err) {
      console.error('agenda LEADX exception', err);
      return res.status(502).json({ error: 'calendar_unavailable' });
    }
    const event = { ...contact, externalId: contact.email, consent: body.consent, fbclid: attribution.fbclid, eventSourceUrl: text(body.eventSourceUrl, 500), req };
    // 200 ou créneau pris : dans les deux cas la fiche est enregistrée.
    const saved = booked.status === 200 || booked.status === 409;
    if (saved && body.contactSaved !== true) await sendCapiEvent('Lead', { ...event, eventId: text(body.leadEventId, 80) });
    if (booked.status === 409) return res.status(409).json({ error: 'slot_taken', contactSaved: true });
    if (booked.status !== 200) return res.status(502).json({ error: 'calendar_unavailable' });
    await sendCapiEvent('Schedule', { ...event, eventId: text(body.eventId, 80) });
    return res.status(200).json({ ok: true, contactSaved: true, appointmentId: booked.data.id || null, start: new Date(startMs).toISOString(), end: new Date(startMs + DURATION_MIN * 60_000).toISOString() });
  }

  let contactId;
  try {
    contactId = await upsertProspect({ contact, answers });
  } catch (err) {
    console.error('reservation upsert exception', err);
  }
  if (!contactId) return res.status(502).json({ error: 'crm_unavailable' });

  const event = {
    ...contact,
    externalId: contactId,
    consent: body.consent,
    fbclid: attribution.fbclid,
    eventSourceUrl: text(body.eventSourceUrl, 500),
    req,
  };
  if (body.contactSaved !== true) {
    await Promise.all([
      qualifyProspect({ contactId, contact, answers, attribution }),
      sendCapiEvent('Lead', { ...event, eventId: text(body.leadEventId, 80) }),
    ]);
  }

  const name = `${contact.firstName} ${contact.lastName}`;
  const base = {
    calendarId: CALENDAR_ID,
    locationId: process.env.GHL_LOCATION_ID,
    contactId,
    assignedUserId: ASSIGNED_USER_ID,
    startTime: new Date(startMs).toISOString(),
    endTime: new Date(startMs + DURATION_MIN * 60_000).toISOString(),
    title: `${name} - ${contact.companyName}`,
    appointmentStatus: 'confirmed',
    toNotify: true,
  };
  // GHL ne crée la visio que si on la demande : « meetingLocationId: default »
  // vise le lieu du calendrier, qui n'en a pas (le Meet est réglé sur Dayyaan),
  // et tous les RDV pris sur la page partaient sans lien jusqu'au 23/11.
  // Si GHL refusait ce réglage, on réserve quand même sans lien plutôt que
  // de perdre le rendez-vous.
  const withMeet = { ...base, meetingLocationType: 'gmeet', overrideLocationConfig: true };
  const withoutMeet = { ...base, meetingLocationId: 'default' };

  let appointment;
  try {
    let r = await createAppointment(withMeet);
    if (!r.ok && !isSlotTaken(r)) {
      console.error('GHL appointment error with Meet, retrying without', r.status, r.data);
      r = await createAppointment(withoutMeet);
    }
    if (!r.ok) {
      console.error('GHL appointment error', r.status, r.data);
      // GHL refuse un créneau qui vient d'être pris ou qui n'est plus ouvert ;
      // toute autre erreur est la nôtre ou la sienne, pas celle du visiteur.
      if (isSlotTaken(r)) return res.status(409).json({ error: 'slot_taken', contactSaved: true });
      return res.status(502).json({ error: 'calendar_unavailable', contactSaved: true });
    }
    appointment = r.data;
    if (!String(appointment?.address || '').includes('meet.google.com')) {
      console.error('GHL appointment created without a Meet link', appointment?.id);
    }
  } catch (err) {
    console.error('GHL appointment exception', err);
    return res.status(502).json({ error: 'calendar_unavailable', contactSaved: true });
  }

  const address = String(appointment?.address || '');
  await Promise.all([
    sendToCrm({
      type: 'booking',
      contact: crmContact(contact),
      answers,
      offer: recommendOffer(answers),
      attribution,
      ghlContactId: contactId,
      appointment: {
        id: appointment?.id || null,
        start: new Date(startMs).toISOString(),
        end: new Date(startMs + DURATION_MIN * 60_000).toISOString(),
        meetUrl: address.startsWith('https://') ? address : null,
      },
    }),
    removeGhlTags(contactId, [TAG_NO_CALL]),
    sendCapiEvent('Schedule', { ...event, eventId: text(body.eventId, 80) }),
  ]);

  return res.status(200).json({
    ok: true,
    contactSaved: true,
    appointmentId: appointment?.id || null,
    start: new Date(startMs).toISOString(),
    end: new Date(startMs + DURATION_MIN * 60_000).toISOString(),
  });
}
