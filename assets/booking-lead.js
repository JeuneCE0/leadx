/**
 * LEADX — suivi du widget de réservation GHL (booking.html, et secours de la
 * page VSL). Le widget (iframe api.leadconnectorhq.com) prévient la page par
 * postMessage :
 *   1. ["set-sticky-contacts", clé, JSON du contact, locationId, contactId]
 *      quand le formulaire de réservation est envoyé ;
 *   2. ["msgsndr-booking-complete", { fingerprint, calendarId }]
 *      quand le rendez-vous est confirmé.
 *
 * Au second message : « Schedule », et « Lead » si la page ne l'a pas déjà
 * envoyé avec les coordonnées. Chacun part du navigateur et du serveur
 * (/api/lead) avec le même event_id, et seulement si le visiteur a accepté
 * (assets/consent.js). L'envoi serveur part en `keepalive` : il survit à la
 * redirection du widget même quand le pixel n'a pas le temps de partir.
 */
(function () {
  'use strict';

  var GHL_HOSTS = /(^|\.)(leadconnectorhq\.com|msgsndr\.com)$/;
  var contact = {};
  var ghlContactId = null;
  var sent = false;

  function fromGhl(origin) {
    try {
      return GHL_HOSTS.test(new URL(origin).hostname);
    } catch (e) {
      return false;
    }
  }

  function pick(source, keys) {
    for (var i = 0; i < keys.length; i++) {
      var value = source[keys[i]];
      if (typeof value === 'string' && value.trim()) return value.trim();
    }
    return undefined;
  }

  // Les clés varient selon le formulaire du calendrier : on prend ce qui existe.
  function readContact(raw) {
    var data;
    try {
      data = JSON.parse(raw);
    } catch (e) {
      return;
    }
    if (!data || typeof data !== 'object') return;
    var full = pick(data, ['full_name', 'fullName', 'name']) || '';
    var parts = full.split(/\s+/).filter(Boolean);
    contact = {
      firstName: pick(data, ['first_name', 'firstName']) || parts[0],
      lastName: pick(data, ['last_name', 'lastName']) || parts.slice(1).join(' ') || undefined,
      email: pick(data, ['email']),
      phone: pick(data, ['phone', 'phone_number', 'phoneNumber']),
    };
  }

  function newId() {
    return (window.crypto && crypto.randomUUID)
      ? crypto.randomUUID()
      : 'rdv-' + Date.now() + '-' + Math.round(Math.random() * 1e9);
  }

  function sendBooking() {
    var eventId = newId();
    var leadEventId = window.leadxLeadDone ? undefined : newId();
    window.leadxLeadDone = true;

    if (window.leadxTrack) {
      if (leadEventId) window.leadxTrack('Lead', { content_name: 'Coordonnées envoyées' }, leadEventId);
      window.leadxTrack('Schedule', { content_name: 'Appel réservé' }, eventId);
    }

    try {
      fetch('/api/lead', {
        method: 'POST',
        keepalive: true,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          kind: 'booking',
          firstName: contact.firstName,
          lastName: contact.lastName,
          email: contact.email,
          phone: contact.phone,
          ghlContactId: ghlContactId,
          eventId: eventId,
          leadEventId: leadEventId,
          consent: !!(window.leadxConsent && window.leadxConsent.granted()),
          attribution: window.leadxAttribution || {},
          eventSourceUrl: location.origin + location.pathname,
        }),
      }).catch(function () {});
    } catch (e) {
      // L'envoi du navigateur est parti ; celui du serveur est un complément.
    }
  }

  window.addEventListener('message', function (event) {
    if (!fromGhl(event.origin)) return;
    var data = event.data;
    if (!Array.isArray(data)) return;

    if (data[0] === 'set-sticky-contacts' && typeof data[2] === 'string' && data[2].charAt(0) === '{') {
      readContact(data[2]);
      if (typeof data[4] === 'string' && data[4]) ghlContactId = data[4];
      return;
    }

    if (data[0] === 'msgsndr-booking-complete' && !sent) {
      sent = true;
      sendBooking();
    }
  });
})();
