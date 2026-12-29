/**
 * LEADX — mesure du trafic, lue dans data.lead-x.fr (« Site et provenance »).
 *
 * Première partie, sans cookie ni identifiant : rien n'est écrit chez le
 * visiteur et rien ne part vers Meta. Le serveur compte les visiteurs avec une
 * empreinte qui change chaque jour et n'enregistre pas l'adresse IP. Elle ne
 * dépend donc pas du bandeau de consentement, qui ne régit que Meta.
 *
 * Les étapes du questionnaire arrivent par leadxTrack (assets/consent.js).
 */
(function () {
  'use strict';

  // Rien depuis les prévisualisations ou un poste de développement.
  if (!/^(www\.)?lead-x\.fr$/.test(location.hostname)) return;
  var ENDPOINT = 'https://data.lead-x.fr/api/mesure';

  var attribution = window.leadxAttribution || {};
  var referrer = document.referrer;
  var started = Date.now();
  var deepest = 0;
  var left = false;

  function send(type, label, extra) {
    var event = {
      type: type,
      page: location.pathname,
      label: label || null,
      source: attribution.utm_source || null,
      medium: attribution.utm_medium || null,
      campaign: attribution.utm_campaign || null,
      content: attribution.utm_content || null,
      term: attribution.utm_term || null,
      fbclid: !!attribution.fbclid,
      referrer: referrer || null,
    };
    for (var key in extra) event[key] = extra[key];
    var body = JSON.stringify(event);
    try {
      // En texte brut : pas de requête CORS préalable, et l'envoi survit au
      // départ de la page.
      if (navigator.sendBeacon && navigator.sendBeacon(ENDPOINT, body)) return;
      fetch(ENDPOINT, { method: 'POST', body: body, keepalive: true, mode: 'no-cors', credentials: 'omit' }).catch(function () {});
    } catch (e) { /* une mesure ratée ne regarde pas le visiteur */ }
  }

  // Appelé par leadxTrack : mêmes moments que les événements Meta.
  window.leadxMesure = function (name, params) {
    if (name === 'Lead') send('lead');
    else if (name === 'Schedule') send('schedule');
    else if (name === 'PremiereReponse') send('step', 'premiere_reponse');
    else if (name === 'EtapeAtteinte') send('step', params && params.etape);
    else if (name === 'HorsCible') send('refused', params && params.raison);
  };

  var PLACES = [
    ['.sticky', 'barre du bas'], ['.hero', 'haut de page'], ['.budget', 'calculateur'],
    ['.final', 'bas de page'], ['.booking', 'formulaire'], ['.footer', 'pied de page'],
  ];
  function place(el) {
    for (var i = 0; i < PLACES.length; i++) if (el.closest(PLACES[i][0])) return PLACES[i][1];
    return 'page';
  }
  function clickLabel(target) {
    if (target.closest('vturb-smartplayer')) return 'Vidéo';
    var summary = target.closest('summary');
    if (summary) return 'Question : ' + summary.textContent.trim().replace(/\s+/g, ' ');
    var link = target.closest('a, button');
    // Les réponses du questionnaire sont déjà comptées comme étapes.
    if (!link || link.closest('.consent') || (link.closest('#booking-app') && link.tagName === 'BUTTON')) return null;
    var href = link.getAttribute('href') || '';
    if (href === '#reserver') return 'Bouton, ' + place(link);
    if (/whatsapp/.test(href)) return 'WhatsApp, ' + place(link);
    if (/^mailto:/.test(href)) return 'E-mail, ' + place(link);
    var text = (link.textContent || '').trim().replace(/\s+/g, ' ') || link.getAttribute('aria-label') || '';
    return text ? text.slice(0, 80) + ', ' + place(link) : null;
  }
  document.addEventListener('click', function (event) {
    var label = event.target.closest && clickLabel(event.target);
    if (label) send('click', label.slice(0, 160));
  }, true);
  var range = document.getElementById('calc-gain');
  if (range) range.addEventListener('change', function once() {
    range.removeEventListener('change', once);
    send('click', 'Calculateur de budget');
  });

  function depth() {
    var height = document.documentElement.scrollHeight;
    var seen = height > 0 ? Math.round((window.scrollY + window.innerHeight) / height * 100) : 0;
    deepest = Math.max(deepest, Math.min(100, seen));
  }
  window.addEventListener('scroll', depth, { passive: true });

  // Un seul départ par page : au premier passage en arrière-plan.
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState !== 'hidden' || left) return;
    left = true;
    depth();
    send('leave', null, { seconds: Math.min(86400, Math.round((Date.now() - started) / 1000)), scroll: deepest });
  });

  send('view');
})();
