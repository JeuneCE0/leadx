/**
 * LEADX — qualification puis réservation, reliées au calendrier GHL.
 *
 * Ordre : 4 questions (une par écran) → coordonnées → créneau → confirmation.
 *   - /api/lead (kind « prospect ») enregistre le contact dans GHL dès les
 *     coordonnées, avant le créneau : on peut relancer ceux qui s'arrêtent là.
 *     C'est l'événement Meta « Lead ».
 *   - /api/reservation crée le rendez-vous : événement « Schedule ».
 * Chaque événement part du navigateur et du serveur avec le même event_id, et
 * seulement si le visiteur a accepté (assets/consent.js).
 *
 * Si les créneaux ne répondent pas, le widget GHL d'origine prend la place :
 * une réservation ne doit jamais se perdre parce que notre couche a un souci.
 */
(function () {
  'use strict';

  var root = document.getElementById('booking-app');
  if (!root) return;

  var GHL_WIDGET = 'https://api.leadconnectorhq.com/widget/booking/tGNGhXDjtFX9Fee4nMGD';
  var RANGE_DAYS = 56;
  var DURATION_MIN = 45;

  var WHATSAPP = 'https://api.whatsapp.com/message/SUSLPZJFY2P7G1?autoload=1&app_absent=0';

  // Mêmes libellés que api/_qualification.js, qui les revérifie : une réponse
  // inconnue du serveur est refusée. « out » : hors cible, avec la raison
  // envoyée à Meta.
  var QUESTIONS = [
    { key: 'activity', title: 'Quelle est votre activité ?', options: [
      { value: 'Je vends un service' },
      { value: 'Je vends des produits', out: 'produits' },
      { value: "Je n'ai pas encore d'entreprise", out: 'sans_entreprise' },
    ] },
    { key: 'revenue', title: 'Combien encaissez-vous par mois ?', options: [
      { value: 'Moins de 5 000 €', out: 'encaissement_moins_5000' },
      { value: '5 000 à 10 000 €' },
      { value: '10 000 à 25 000 €' },
      { value: '25 000 € et plus' },
    ] },
    { key: 'blocker', title: "Qu'est-ce qui vous bloque le plus ?", options: [
      { value: "Je n'ai pas assez de demandes" },
      { value: "J'ai des demandes, mais j'oublie de rappeler" },
      { value: 'On me contacte, mais peu de gens signent' },
      { value: 'Un peu tout ça' },
    ] },
    { key: 'budget', title: 'Combien pouvez-vous investir par mois ?', hint: 'Notre travail et la publicité compris.', options: [
      { value: 'Moins de 1 000 €', out: 'budget_moins_1000' },
      { value: '1 000 à 1 500 €' },
      { value: '1 500 à 2 000 €' },
      { value: '2 000 € et plus' },
    ] },
  ];
  var STEPS = QUESTIONS.map(function (q) { return q.key; }).concat(['contact', 'slot']);
  var REFUSALS = {
    produits: "Nous travaillons seulement avec des entreprises de services. Pour vendre des produits, nous ne serions pas les bonnes personnes.",
    sans_entreprise: "Nous aidons des entreprises qui ont déjà des clients. Revenez nous voir quand la vôtre sera lancée.",
    encaissement_moins_5000: "Notre travail s'adresse aux entreprises qui encaissent au moins 5 000 € par mois. En dessous, la dépense serait trop lourde pour vous.",
    budget_moins_1000: "En dessous de 1 000 € par mois, publicité comprise, nous ne pourrions pas faire du bon travail pour vous.",
  };

  var ZONES = [
    { tz: 'Indian/Reunion', label: 'La Réunion' },
    { tz: 'Europe/Paris', label: 'France métropolitaine' },
    { tz: 'Europe/Brussels', label: 'Belgique' },
    { tz: 'Indian/Mauritius', label: 'Maurice' },
  ];

  var state = {
    tz: detectZone(),
    days: {},
    month: null,
    day: null,
    slot: null,
    step: null,
    loading: false,
    error: null,
    submitting: false,
    formError: null,
    form: {},
    refusal: null,
    booked: null,
    // Enregistrement du contact : promesse en cours, et dernier envoi réussi.
    saving: null,
    saved: null,
  };

  // Réponses gardées le temps de la visite, même après un rechargement. Les
  // coordonnées, elles, ne sont jamais écrites dans le navigateur.
  function restore() {
    try {
      var kept = JSON.parse(sessionStorage.getItem('leadx_reponses') || '{}');
      QUESTIONS.forEach(function (q) {
        q.options.forEach(function (o) { if (!o.out && kept[q.key] === o.value) state.form[q.key] = o.value; });
      });
    } catch (e) { /* stockage indisponible */ }
    var open = QUESTIONS.filter(function (q) { return !state.form[q.key]; })[0];
    state.step = open ? open.key : 'contact';
  }
  function keepAnswers() {
    var kept = {};
    QUESTIONS.forEach(function (q) { kept[q.key] = state.form[q.key]; });
    try { sessionStorage.setItem('leadx_reponses', JSON.stringify(kept)); } catch (e) { /* idem */ }
  }

  // ── Suivi (assets/consent.js ; sans lui ou sans accord, rien ne part) ──
  function track(name, params, eventId, custom) {
    if (window.leadxTrack) window.leadxTrack(name, params, eventId, custom);
  }
  function granted() { return !!(window.leadxConsent && window.leadxConsent.granted()); }
  function newId(prefix) {
    return (window.crypto && crypto.randomUUID) ? crypto.randomUUID() : prefix + '-' + Date.now() + '-' + Math.round(Math.random() * 1e9);
  }
  var leadEventId = newId('lead');
  function leadDone() { return !!window.leadxLeadDone; }
  function markLead() {
    if (leadDone()) return;
    window.leadxLeadDone = true;
    try { sessionStorage.setItem('leadx_lead', '1'); } catch (e) { /* idem */ }
    track('Lead', { content_name: 'Coordonnées envoyées' }, leadEventId);
  }
  try { if (sessionStorage.getItem('leadx_lead')) window.leadxLeadDone = true; } catch (e) { /* idem */ }

  var seen = {};
  function trackStep(step) {
    if (seen[step]) return;
    seen[step] = true;
    track('EtapeAtteinte', { etape: step }, null, true);
  }

  // ── Dates (chaînes AAAA-MM-JJ, calculées en UTC pour éviter l'heure d'été) ──
  function detectZone() {
    try {
      var tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
      if (tz) {
        new Intl.DateTimeFormat('fr-FR', { timeZone: tz });
        return tz;
      }
    } catch (e) { /* fuseau inconnu */ }
    return 'Indian/Reunion';
  }
  function todayIn(tz) {
    return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  }
  function addDays(date, n) {
    var d = new Date(date + 'T12:00:00Z');
    d.setUTCDate(d.getUTCDate() + n);
    return d.toISOString().slice(0, 10);
  }
  function monthOf(date) { return date.slice(0, 7); }
  function shiftMonth(month, n) {
    var d = new Date(month + '-01T12:00:00Z');
    d.setUTCMonth(d.getUTCMonth() + n);
    return d.toISOString().slice(0, 7);
  }
  function monthLabel(month) {
    var s = new Date(month + '-01T12:00:00Z').toLocaleDateString('fr-FR', { month: 'long', year: 'numeric', timeZone: 'UTC' });
    return s.charAt(0).toUpperCase() + s.slice(1);
  }
  function dayLabel(date) {
    var s = new Date(date + 'T12:00:00Z').toLocaleDateString('fr-FR', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' });
    return s.charAt(0).toUpperCase() + s.slice(1);
  }
  function timeLabel(iso, tz) {
    return new Date(iso).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit', timeZone: tz });
  }
  function zoneLabel(tz) {
    for (var i = 0; i < ZONES.length; i++) if (ZONES[i].tz === tz) return ZONES[i].label;
    return tz.replace(/_/g, ' ').split('/').pop();
  }

  function esc(value) {
    return String(value).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  // Un prix ou un nombre ne se coupe pas en fin de ligne.
  function label(value) {
    return esc(value).replace(/(\d) (?=\d{3})/g, '$1&nbsp;').replace(/ (€|\?)/g, '&nbsp;$1').replace(/-vous/g, '&#8209;vous');
  }

  // ── Données ──
  function load() {
    state.loading = true;
    state.error = null;
    if (state.step === 'slot') render();
    var from = todayIn(state.tz);
    var to = addDays(from, RANGE_DAYS);
    fetch('/api/creneaux?from=' + from + '&to=' + to + '&tz=' + encodeURIComponent(state.tz))
      .then(function (r) { if (r.ok) return r.json(); return r.json().catch(function () { return {}; }).then(function (body) { if (body.independent) state.independent = true; throw new Error('slots ' + r.status); }); })
      .then(function (data) {
        state.days = data.days || {};
        state.loading = false;
        var first = Object.keys(state.days).sort()[0] || null;
        // On garde le jour choisi s'il est toujours ouvert, sinon le premier jour libre.
        if (!state.day || !state.days[state.day]) state.day = first;
        if (state.slot && (!state.days[state.day] || state.days[state.day].indexOf(state.slot) === -1)) state.slot = null;
        state.month = monthOf(state.day || from);
        if (state.step === 'slot') render();
      })
      .catch(function () {
        state.loading = false;
        state.error = 'slots';
        if (state.step === 'slot') fallback();
      });
  }

  function contactPayload() {
    var payload = {
      kind: 'prospect',
      consent: granted(),
      attribution: window.leadxAttribution || {},
      eventSourceUrl: location.origin + location.pathname,
    };
    ['firstName', 'lastName', 'email', 'phone', 'company', 'website'].forEach(function (k) { payload[k] = state.form[k] || ''; });
    QUESTIONS.forEach(function (q) { payload[q.key] = state.form[q.key]; });
    return payload;
  }
  function fingerprint(payload) {
    return JSON.stringify([payload.firstName, payload.lastName, payload.email, payload.phone, payload.company].concat(QUESTIONS.map(function (q) { return payload[q.key]; })));
  }
  function post(url, payload) {
    return fetch(url, { method: 'POST', keepalive: true, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) })
      .then(function (r) { return r.json().catch(function () { return {}; }).then(function (body) { return { status: r.status, body: body }; }); });
  }

  // Le contact part vers GHL pendant que les créneaux s'affichent : le visiteur
  // n'attend pas. En cas d'échec, la réservation refait l'enregistrement.
  function saveContact() {
    var payload = contactPayload();
    var print = fingerprint(payload);
    if (state.saved === print) return;
    // Un renvoi corrige la fiche sans recompter de « Lead ».
    if (!leadDone()) payload.leadEventId = leadEventId;
    state.saving = post('/api/lead', payload).then(function (res) {
      if (res.status === 200 && res.body.ok) {
        state.saved = print;
        markLead();
      }
    }).catch(function () { /* repris à la réservation */ });
  }

  function checkContact() {
    var f = state.form;
    if (!f.firstName || !f.lastName || !f.phone || !f.email || !f.company) return 'Merci de remplir les cinq champs.';
    if (f.phone.replace(/\D/g, '').length < 6) return 'Ce numéro de téléphone ne semble pas valide.';
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(f.email)) return 'Cette adresse e-mail ne semble pas valide.';
    return null;
  }

  function reserve() {
    if (state.submitting || !state.slot) return;
    state.submitting = true;
    state.formError = null;
    state.notice = null;
    render();
    Promise.resolve(state.saving).then(function () {
      var payload = contactPayload();
      payload.contactSaved = state.saved === fingerprint(payload);
      payload.start = state.slot;
      payload.eventId = state.scheduleId = state.scheduleId || newId('rdv');
      if (!leadDone()) payload.leadEventId = leadEventId;
      return post('/api/reservation', payload).then(function (res) {
        state.submitting = false;
        if (res.body.contactSaved) {
          state.saved = fingerprint(payload);
          markLead();
        }
        if (res.status === 200 && res.body.ok) {
          track('Schedule', { content_name: 'Appel réservé' }, payload.eventId);
          state.booked = { start: state.slot, name: payload.firstName };
          go('done');
          return;
        }
        if (res.status === 409) {
          state.slot = null;
          state.notice = "Ce créneau vient d'être pris. Choisissez-en un autre, vos réponses sont gardées.";
          load();
          return;
        }
        if (res.body.error === 'invalid_email' || res.body.error === 'invalid_phone' || res.body.error === 'missing_identity') {
          state.formError = res.body.error === 'invalid_email' ? 'Cette adresse e-mail ne semble pas valide.' : res.body.error === 'invalid_phone' ? 'Ce numéro de téléphone ne semble pas valide.' : 'Merci de remplir les cinq champs.';
          go('contact');
          return;
        }
        state.formError = "La réservation n'a pas abouti. Réessayez, ou passez par l'autre calendrier.";
        render();
      });
    }).catch(function () {
      state.submitting = false;
      state.formError = 'Connexion interrompue. Vérifiez votre réseau, puis réessayez.';
      render();
    });
  }

  function go(step) {
    state.step = step;
    render();
    if (step === 'slot' && state.error === 'slots') fallback();
    trackStep(step === 'done' ? 'confirmation' : step === 'refused' ? 'hors_cible' : step);
    // Le nouvel écran se lit depuis son début, et le lecteur d'écran l'annonce.
    var title = root.querySelector('[data-focus]');
    if (title) title.focus({ preventScroll: true });
    var top = root.getBoundingClientRect().top;
    if (top < 64 || top > window.innerHeight * 0.6) root.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  var answering = false;
  function answer(key, value) {
    if (answering) return;
    var index = STEPS.indexOf(key);
    var option = QUESTIONS[index].options.filter(function (o) { return o.value === value; })[0];
    state.form[key] = value;
    if (!seen.first) {
      seen.first = true;
      track('PremiereReponse', { question: key }, null, true);
    }
    // Le choix se voit en noir un instant avant de passer à la suite.
    root.querySelectorAll('.bk__choice').forEach(function (b) {
      var on = b.dataset.answer === value;
      b.classList.toggle('is-selected', on);
      b.setAttribute('aria-pressed', String(on));
    });
    answering = true;
    setTimeout(function () {
      answering = false;
      if (option.out) {
        state.refusal = { key: key, reason: option.out };
        track('HorsCible', { raison: option.out }, null, true);
        go('refused');
        return;
      }
      keepAnswers();
      go(STEPS[index + 1]);
    }, 180);
  }

  // ── Rendu ──
  function header() {
    return '<div class="bk__head">' +
      '<img class="bk__avatar" src="assets/dayyaan.webp" alt="" width="40" height="40">' +
      '<div><p class="bk__title">Appel avec Dayyaan</p>' +
      '<p class="bk__meta">45 min · Visio Google Meet · Offert</p></div>' +
      '</div>';
  }

  function progress() {
    var n = STEPS.indexOf(state.step) + 1;
    return '<div class="bk__progress">' +
      (n > 1 ? '<button type="button" class="bk__back" data-action="back"' + (state.submitting ? ' disabled' : '') + '><svg viewBox="0 0 16 16" width="16" height="16" fill="none" aria-hidden="true"><path d="M10 3.5 5.5 8l4.5 4.5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>Retour</button>' : '') +
      '<span class="bk__count">Étape ' + n + ' sur ' + STEPS.length + '</span>' +
      '<div class="bk__bar" role="progressbar" aria-label="Progression" aria-valuemin="1" aria-valuemax="' + STEPS.length + '" aria-valuenow="' + n + '"><span style="width:' + (n / STEPS.length * 100) + '%"></span></div></div>';
  }

  function heading(title, hint) {
    return '<h3 class="bk__heading" tabindex="-1" data-focus>' + label(title) + '</h3>' + (hint ? '<p class="bk__hint">' + label(hint) + '</p>' : '');
  }

  function renderQuestion(q) {
    return heading(q.title, q.hint) + '<div class="bk__choices">' + q.options.map(function (o) {
      var on = state.form[q.key] === o.value;
      return '<button type="button" class="bk__choice' + (on ? ' is-selected' : '') + '" data-answer="' + esc(o.value) + '" aria-pressed="' + on + '">' + label(o.value) + '</button>';
    }).join('') + '</div>';
  }

  function renderSlot() {
    var title = heading('Choisissez votre créneau');
    if (state.loading) return title + '<div class="bk__status">Chargement des créneaux…</div>';
    var available = Object.keys(state.days).sort();
    if (!available.length) {
      return title + '<div class="bk__status">Aucun créneau n\'est ouvert pour le moment. Écrivez-nous à ' +
        '<a href="mailto:contact@lead-x.fr">contact@lead-x.fr</a>, nous vous proposons un horaire.</div>';
    }

    var today = todayIn(state.tz);
    var month = state.month;
    var firstMonth = monthOf(today);
    var lastMonth = monthOf(available[available.length - 1]);
    var first = new Date(month + '-01T12:00:00Z');
    var offset = (first.getUTCDay() + 6) % 7; // lundi = 0
    var daysInMonth = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();

    var cells = '';
    for (var i = 0; i < offset; i++) cells += '<span class="bk__cell"></span>';
    for (var d = 1; d <= daysInMonth; d++) {
      var date = month + '-' + (d < 10 ? '0' + d : d);
      var open = !!state.days[date];
      var cls = 'bk__day' + (open ? ' is-open' : '') + (date === state.day ? ' is-selected' : '') + (date === today ? ' is-today' : '');
      cells += open
        ? '<button type="button" class="' + cls + '" data-day="' + date + '" aria-pressed="' + (date === state.day) + '" aria-label="' + esc(dayLabel(date)) + '">' + d + '</button>'
        : '<span class="' + cls + '" aria-hidden="true">' + d + '</span>';
    }

    var slots = state.day ? state.days[state.day] || [] : [];
    var times = slots.map(function (iso) {
      var selected = iso === state.slot;
      return '<button type="button" class="bk__time' + (selected ? ' is-selected' : '') + '" data-slot="' + esc(iso) + '" aria-pressed="' + selected + '">' + timeLabel(iso, state.tz) + '</button>';
    }).join('');

    var zones = ZONES.slice();
    if (!zones.some(function (z) { return z.tz === state.tz; })) zones.unshift({ tz: state.tz, label: zoneLabel(state.tz) });

    return title + (state.notice ? '<p class="bk__notice" role="alert">' + esc(state.notice) + '</p>' : '') +
      '<div class="bk__picker">' +
        '<div class="bk__month">' +
          '<div class="bk__month-head">' +
            '<button type="button" class="bk__nav" data-month="-1" aria-label="Mois précédent"' + (month <= firstMonth ? ' disabled' : '') + '><svg viewBox="0 0 16 16" width="16" height="16" fill="none" aria-hidden="true"><path d="M10 3.5 5.5 8l4.5 4.5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg></button>' +
            '<p>' + monthLabel(month) + '</p>' +
            '<button type="button" class="bk__nav" data-month="1" aria-label="Mois suivant"' + (month >= lastMonth ? ' disabled' : '') + '><svg viewBox="0 0 16 16" width="16" height="16" fill="none" aria-hidden="true"><path d="M6 3.5 10.5 8 6 12.5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg></button>' +
          '</div>' +
          '<div class="bk__weekdays"><span>L</span><span>M</span><span>M</span><span>J</span><span>V</span><span>S</span><span>D</span></div>' +
          '<div class="bk__grid">' + cells + '</div>' +
        '</div>' +
        '<div class="bk__times">' +
          '<p class="bk__times-title">' + (state.day ? esc(dayLabel(state.day)) : 'Choisissez un jour') + '</p>' +
          '<div class="bk__time-list">' + (times || '<p class="bk__empty">Aucun horaire ce jour-là.</p>') + '</div>' +
        '</div>' +
      '</div>' +
      '<div class="bk__foot">' +
        '<label class="bk__zone">Fuseau horaire ' +
          '<select data-action="zone">' + zones.map(function (z) {
            return '<option value="' + esc(z.tz) + '"' + (z.tz === state.tz ? ' selected' : '') + '>' + esc(z.label) + '</option>';
          }).join('') + '</select>' +
        '</label>' +
        '<button type="button" class="bk__cta" data-action="reserve"' + (state.slot && !state.submitting ? '' : ' disabled') + '>' + (state.submitting ? 'Réservation en cours…' : 'Confirmer mon appel') + '</button>' +
      '</div>' +
      (state.formError ? '<p class="bk__error" role="alert">' + esc(state.formError) + ' <button type="button" class="bk__link" data-action="fallback">Ouvrir l\'autre calendrier</button></p>' : '');
  }

  function field(name, text, type, autocomplete) {
    var value = state.form[name] || '';
    return '<label class="bk__field"><span>' + text + '</span>' +
      '<input name="' + name + '" type="' + type + '" autocomplete="' + autocomplete + '" required value="' + esc(value) + '"></label>';
  }

  function renderContact() {
    return heading('Bonne nouvelle, nous pouvons en parler.', 'Où pouvons-nous vous joindre ? Vous choisirez votre créneau juste après.') +
      '<form class="bk__form" novalidate>' +
        '<div class="bk__row">' + field('firstName', 'Prénom', 'text', 'given-name') + field('lastName', 'Nom', 'text', 'family-name') + '</div>' +
        field('phone', 'Téléphone', 'tel', 'tel') +
        field('email', 'E-mail', 'email', 'email') +
        field('company', 'Entreprise', 'text', 'organization') +
        '<input class="bk__trap" type="text" name="website" tabindex="-1" autocomplete="off" aria-hidden="true">' +
        (state.formError ? '<p class="bk__error" role="alert">' + esc(state.formError) + '</p>' : '') +
        '<button type="submit" class="bk__cta bk__cta--full">Choisir mon créneau</button>' +
        '<p class="bk__legal">Vos coordonnées sont enregistrées dès cette étape, pour vous rappeler et préparer l\'appel. <a href="politique-de-confidentialite.html">Confidentialité</a></p>' +
      '</form>';
  }

  function agendaLinks(start) {
    var ms = Date.parse(start);
    var stamp = function (t) { return new Date(t).toISOString().replace(/[-:]|\.\d{3}/g, ''); };
    var google = 'https://calendar.google.com/calendar/render?action=TEMPLATE&text=' + encodeURIComponent('Appel avec Dayyaan (LEADX)') +
      '&dates=' + stamp(ms) + '/' + stamp(ms + DURATION_MIN * 60000) + '&details=' + encodeURIComponent('Le lien de la visio Google Meet est dans votre e-mail de confirmation.');
    return '<a href="' + esc(google) + '" target="_blank" rel="noopener">Google</a> ou <a href="/api/agenda?start=' + encodeURIComponent(new Date(ms).toISOString()) + '">iPhone et Outlook</a>';
  }

  function renderDone() {
    var day = new Intl.DateTimeFormat('en-CA', { timeZone: state.tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(state.booked.start));
    return '<div class="bk__done">' +
      '<span class="bk__check" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none"><path d="M5 12.5l4.5 4.5L19 7.5" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg></span>' +
      '<h3 class="bk__done-title" tabindex="-1" data-focus>C\'est réservé, ' + esc(state.booked.name) + '.</h3>' +
      '<p class="bk__done-text"><strong>' + esc(dayLabel(day)) + ' à ' + timeLabel(state.booked.start, state.tz) + '</strong> (' + esc(zoneLabel(state.tz)) + '), avec Dayyaan. Le lien de la visio Google Meet vous est envoyé par e-mail.</p>' +
      '<ol class="bk__tips">' +
        '<li><strong>Ajoutez l\'appel à votre agenda.</strong> ' + agendaLinks(state.booked.start) + '</li>' +
        '<li><strong>Notez vos chiffres.</strong> Ce que vous encaissez par mois et ce que vous gagnez sur un client.</li>' +
        '<li><strong>Invitez la personne qui décide avec vous.</strong> Vous aurez les mêmes réponses au même moment.</li>' +
      '</ol>' +
      '<a class="bk__cta bk__cta--dark" href="' + WHATSAPP + '" target="_blank" rel="noopener">Une question ? WhatsApp</a>' +
      '</div>';
  }

  function renderRefused() {
    return '<div class="bk__done">' +
      '<h3 class="bk__done-title" tabindex="-1" data-focus>Merci pour votre franchise.</h3>' +
      '<p class="bk__done-text">' + label(REFUSALS[state.refusal.reason]) + ' Nous préférons vous le dire maintenant plutôt que de vous faire perdre 45 minutes.</p>' +
      '<p class="bk__done-text">Vous avez une question ? Écrivez-nous, nous vous répondrons.</p>' +
      '<a class="bk__cta bk__cta--dark" href="' + WHATSAPP + '" target="_blank" rel="noopener">Écrire sur WhatsApp</a>' +
      '<p class="bk__done-text"><button type="button" class="bk__link" data-action="back">Modifier ma réponse</button></p>' +
      '</div>';
  }

  function render() {
    var index = STEPS.indexOf(state.step);
    var body = state.step === 'done' ? renderDone() : state.step === 'refused' ? renderRefused()
      : state.step === 'contact' ? renderContact() : state.step === 'slot' ? renderSlot() : renderQuestion(QUESTIONS[index]);
    root.innerHTML = header() + (index === -1 ? '' : progress()) + '<div class="bk__body">' + body + '</div>';
  }

  // GHL d'origine, en secours.
  function fallback() {
    // GHL débranché : pas de second calendrier, on passe par WhatsApp.
    if (state.independent) {
      root.innerHTML = header() + '<div class="bk__done"><h3 class="bk__done-title">Le calendrier ne répond pas.</h3><p class="bk__done-text">Vos réponses sont enregistrées. Écrivez-nous sur WhatsApp, nous trouvons un créneau avec vous.</p><a class="bk__cta bk__cta--dark" href="' + WHATSAPP + '" target="_blank" rel="noopener">Écrire sur WhatsApp</a></div>';
      return;
    }
    // Coordonnées et provenance déjà connues : le visiteur ne les retape pas.
    var query = new URLSearchParams();
    [['first_name', 'firstName'], ['last_name', 'lastName'], ['email', 'email'], ['phone', 'phone']].forEach(function (f) {
      if (state.form[f[1]]) query.set(f[0], state.form[f[1]]);
    });
    var attribution = window.leadxAttribution || {};
    Object.keys(attribution).forEach(function (k) { query.set(k, attribution[k]); });
    root.innerHTML = header() +
      '<p class="bk__swap">Choisissez votre créneau dans ce calendrier.</p>' +
      '<iframe src="' + esc(GHL_WIDGET + '?' + query.toString()) + '" style="width:100%;border:none;overflow:hidden;min-height:680px;display:block" scrolling="no" id="hjefRqxorRuPkcPAZEx4_vsl" title="Réserver un appel avec LEADX"></iframe>';
    var s = document.createElement('script');
    s.src = 'https://link.msgsndr.com/js/form_embed.js';
    document.body.appendChild(s);
  }

  // ── Interactions ──
  root.addEventListener('click', function (event) {
    var target = event.target.closest('button');
    if (!target || target.disabled) return;
    if (target.dataset.answer) {
      answer(state.step, target.dataset.answer);
    } else if (target.dataset.day) {
      state.day = target.dataset.day;
      state.slot = null;
      state.notice = null;
      refresh('[data-day="' + state.day + '"]');
    } else if (target.dataset.slot) {
      state.slot = target.dataset.slot;
      state.formError = null;
      refresh('[data-slot="' + state.slot + '"]');
    } else if (target.dataset.month) {
      state.month = shiftMonth(state.month, Number(target.dataset.month));
      var inMonth = Object.keys(state.days).sort().filter(function (d) { return monthOf(d) === state.month; });
      if (inMonth.length) { state.day = inMonth[0]; state.slot = null; }
      refresh('[data-month="' + target.dataset.month + '"]');
    } else if (target.dataset.action === 'reserve') {
      reserve();
    } else if (target.dataset.action === 'back') {
      readContact();
      state.formError = null;
      if (state.step === 'refused') { delete state.form[state.refusal.key]; go(state.refusal.key); }
      else go(STEPS[STEPS.indexOf(state.step) - 1]);
    } else if (target.dataset.action === 'fallback') {
      fallback();
    }
  });

  // Le rendu remplace le HTML : on rend le focus clavier au bouton utilisé.
  function refresh(selector) {
    render();
    var el = root.querySelector(selector);
    if (el) el.focus({ preventScroll: true });
  }

  root.addEventListener('change', function (event) {
    if (event.target.dataset && event.target.dataset.action === 'zone') {
      state.tz = event.target.value;
      state.day = null;
      state.slot = null;
      load();
    }
  });

  root.addEventListener('submit', function (event) {
    event.preventDefault();
    readContact();
    state.formError = checkContact();
    if (state.formError) { render(); return; }
    saveContact();
    if (!Object.keys(state.days).length && !state.loading) load();
    go('slot');
  });

  function readContact() {
    var form = root.querySelector('form');
    if (!form) return;
    var data = new FormData(form);
    ['firstName', 'lastName', 'email', 'phone', 'company', 'website'].forEach(function (k) { state.form[k] = String(data.get(k) || '').trim(); });
  }

  // Les créneaux se chargent dès que le visiteur touche au formulaire : ils
  // sont prêts quand il y arrive, sans peser sur l'affichage de la page.
  root.addEventListener('pointerdown', function preload() {
    root.removeEventListener('pointerdown', preload);
    if (!state.loading && !Object.keys(state.days).length) load();
  });

  restore();
  render();
})();
