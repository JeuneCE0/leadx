/**
 * LEADX — consentement, pixel Meta et provenance des visites.
 *
 * Avant l'accord du visiteur, rien ne part vers Meta : le pixel n'est même pas
 * chargé, et les API n'envoient d'événement que si la page transmet l'accord.
 * Refus : aucun envoi, et les cookies Meta déjà posés sont effacés.
 *
 * Expose :
 *   leadxConsent.granted() / leadxConsent.open()
 *   leadxTrack(nom, paramètres, eventId, personnalisé)
 *   leadxAttribution : UTM et fbclid de l'arrivée, transmis à GHL
 */
(function () {
  'use strict';

  var PIXEL_ID = '3530904023724600';
  var KEY = 'leadx_consentement';
  var MAX_AGE = 180 * 864e5; // on redemande au bout de six mois
  // Les prévisualisations Vercel ne doivent pas fausser les chiffres de Meta.
  var PREVIEW = /\.vercel\.app$/.test(location.hostname);
  var choice = read();
  var loaded = false;

  function read() {
    try {
      var saved = JSON.parse(localStorage.getItem(KEY));
      if (saved && Date.now() - saved.at < MAX_AGE) return saved.value;
    } catch (e) { /* stockage indisponible : on redemandera */ }
    return null;
  }

  // ── Provenance : lue à l'arrivée, gardée le temps de la visite ──
  window.leadxAttribution = (function () {
    var found = {};
    try {
      var params = new URLSearchParams(location.search);
      ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term', 'fbclid'].forEach(function (k) {
        if (params.get(k)) found[k] = params.get(k).slice(0, 500);
      });
      if (Object.keys(found).length) sessionStorage.setItem('leadx_provenance', JSON.stringify(found));
      else found = JSON.parse(sessionStorage.getItem('leadx_provenance') || '{}');
    } catch (e) { /* stockage indisponible : on garde ce que l'adresse donne */ }
    return found;
  })();

  // ── Pixel ──
  function loadPixel() {
    if (loaded || PREVIEW) return;
    loaded = true;
    /* eslint-disable */
    !function(f,b,e,v,n,t,s)
    {if(f.fbq)return;n=f.fbq=function(){n.callMethod?
    n.callMethod.apply(n,arguments):n.queue.push(arguments)};
    if(!f._fbq)f._fbq=n;n.push=n;n.loaded=!0;n.version='2.0';
    n.queue=[];t=b.createElement(e);t.async=!0;
    t.src=v;s=b.getElementsByTagName(e)[0];
    s.parentNode.insertBefore(t,s)}(window, document,'script',
    'https://connect.facebook.net/en_US/fbevents.js');
    /* eslint-enable */
    window.fbq('init', PIXEL_ID);
    window.fbq('track', 'PageView');
  }

  window.leadxTrack = function (name, params, eventId, custom) {
    // Mesure interne, sans cookie : indépendante de l'accord donné à Meta.
    if (window.leadxMesure) window.leadxMesure(name, params);
    if (choice !== 'granted' || !window.fbq) return;
    if (eventId) window.fbq(custom ? 'trackCustom' : 'track', name, params || {}, { eventID: eventId });
    else window.fbq(custom ? 'trackCustom' : 'track', name, params || {});
  };

  function clearCookies() {
    var parts = location.hostname.split('.');
    ['_fbp', '_fbc'].forEach(function (name) {
      document.cookie = name + '=; Max-Age=0; path=/';
      for (var i = 0; i < parts.length - 1; i++) {
        document.cookie = name + '=; Max-Age=0; path=/; domain=.' + parts.slice(i).join('.');
      }
    });
  }

  function decide(value) {
    choice = value;
    try { localStorage.setItem(KEY, JSON.stringify({ value: value, at: Date.now() })); } catch (e) { /* redemandé à la prochaine visite */ }
    close();
    if (value === 'granted') {
      if (loaded) window.fbq('consent', 'grant');
      loadPixel();
    } else {
      if (loaded) window.fbq('consent', 'revoke');
      clearCookies();
    }
  }

  // ── Bandeau ──
  var CSS = '.consent{position:fixed;left:0;right:0;bottom:0;z-index:60;padding:14px 24px calc(14px + env(safe-area-inset-bottom));background:#fff;border-top:1px solid #E3E3E3;color:#000;font-family:"Inter","Helvetica Neue",Helvetica,Arial,sans-serif;font-size:14px;line-height:1.45}' +
    '.consent::after{content:"";position:absolute;left:0;right:0;top:100%;height:160px;background:#fff}' +
    '.consent__in{display:flex;align-items:center;justify-content:space-between;gap:12px 32px;max-width:1112px;margin:0 auto}' +
    '.consent p{margin:0;color:#000}.consent a{color:#000;text-decoration:underline;text-underline-offset:2px}' +
    '.consent__btns{display:flex;gap:10px;flex-shrink:0}' +
    '.consent button{flex:1;min-width:130px;min-height:44px;padding:0 18px;border:1px solid #000;border-radius:6px;background:#fff;color:#000;font:inherit;font-size:16px;font-weight:600;cursor:pointer}' +
    '.consent button:focus-visible{outline:3px solid #000;outline-offset:2px}' +
    '@media(max-width:640px){.consent{padding-left:16px;padding-right:16px;padding-top:12px}.consent__in{flex-direction:column;align-items:stretch}}';
  var bar = null;

  function open() {
    if (bar) return;
    var style = document.getElementById('consent-css');
    if (!style) {
      style = document.createElement('style');
      style.id = 'consent-css';
      style.textContent = CSS;
      document.head.appendChild(style);
    }
    bar = document.createElement('div');
    bar.className = 'consent';
    bar.setAttribute('role', 'region');
    bar.setAttribute('aria-label', 'Choix des cookies');
    bar.innerHTML = '<div class="consent__in"><p>Acceptez-vous les cookies de Facebook et Instagram ? Ils mesurent nos publicités. <a href="politique-de-confidentialite.html">En savoir plus</a></p>' +
      '<div class="consent__btns"><button type="button" data-consent="denied">Refuser</button><button type="button" data-consent="granted">Accepter</button></div></div>';
    bar.addEventListener('click', function (event) {
      var value = event.target.getAttribute && event.target.getAttribute('data-consent');
      if (value) decide(value);
    });
    document.body.appendChild(bar);
    document.documentElement.classList.add('consent-open');
  }
  function close() {
    if (bar) bar.remove();
    bar = null;
    document.documentElement.classList.remove('consent-open');
  }

  window.leadxConsent = { granted: function () { return choice === 'granted'; }, open: open };

  document.addEventListener('click', function (event) {
    var link = event.target.closest && event.target.closest('[data-consent-open]');
    if (!link) return;
    event.preventDefault();
    open();
    bar.querySelector('button').focus();
  });

  if (choice === 'granted') loadPixel();
  else if (!choice) open();
})();
