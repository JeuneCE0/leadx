// Qualification des prospects : réponses admises, hors cible, offre conseillée
// et note GHL. Reste côté serveur : l'offre conseillée ne part jamais au
// navigateur. Les libellés sont ceux de assets/booking.js, au caractère près.
import { EMAIL_REGEX, addGhlNote, addGhlTags, createGhlOpportunity, removeGhlTags, text, upsertGhlContact } from './_lib.js';

export const TAG_NO_CALL = 'prospect-sans-rdv';
const OFFER_TAGS = ['offre-697', 'offre-997', 'offre-1497'];

export const QUESTIONS = {
  activity: {
    title: 'Activité',
    options: ['Je vends un service', 'Je vends des produits', "Je n'ai pas encore d'entreprise"],
    out: ['Je vends des produits', "Je n'ai pas encore d'entreprise"],
  },
  revenue: {
    title: 'Encaissement par mois',
    options: ['Moins de 5 000 €', '5 000 à 10 000 €', '10 000 à 25 000 €', '25 000 € et plus'],
    out: ['Moins de 5 000 €'],
  },
  blocker: {
    title: 'Ce qui bloque le plus',
    options: [
      "Je n'ai pas assez de demandes",
      "J'ai des demandes, mais j'oublie de rappeler",
      'On me contacte, mais peu de gens signent',
      'Un peu tout ça',
    ],
    out: [],
  },
  budget: {
    title: 'Budget par mois (accompagnement et publicité)',
    options: ['Moins de 1 000 €', '1 000 à 1 500 €', '1 500 à 2 000 €', '2 000 € et plus'],
    out: ['Moins de 1 000 €'],
  },
};

// Champs personnalisés GHL existants. GHL n'accepte que ses propres libellés :
// on ne remplit que ce qui y correspond sans ambiguïté, la note garde tout.
// « 5 000 à 10 000 € par mois » (60 à 120 k€ par an) et « 25 000 € et plus »
// (300 k€ et plus) chevauchent deux choix de GHL : champ laissé tel quel.
const GHL_FIELDS = {
  activity: { id: 'PxhTe1fp7yQar2ckYmX6', map: { 'Je vends un service': 'Entreprise de services (artisan, BTP, esthétique, coaching, habitat, conseil, nettoyage, sport…)' } },
  revenue: { id: 'JDJjQUq1HBzlRjKtkEwC', map: { '10 000 à 25 000 €': ['100k à 500k€'] } },
  budget: {
    id: '8huU9Qeo8aYai91W84OB',
    map: {
      '1 000 à 1 500 €': '1 000€ à 2000€ / mois',
      '1 500 à 2 000 €': '1 000€ à 2000€ / mois',
      '2 000 € et plus': 'Plus de 2 000€ / mois',
    },
  },
};

const ATTRIBUTION_KEYS = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term', 'fbclid'];

export function recommendOffer({ blocker, budget }) {
  const wanted = blocker === "Je n'ai pas assez de demandes" ? 697
    : blocker === "J'ai des demandes, mais j'oublie de rappeler" ? 997
      : 1497;
  return budget === '1 000 à 1 500 €' ? Math.min(wanted, 997) : wanted;
}

export function readAttribution(raw) {
  const out = {};
  for (const key of ATTRIBUTION_KEYS) {
    const value = text(raw?.[key], key === 'fbclid' ? 500 : 200);
    if (value) out[key] = value.replace(/[\r\n]+/g, ' ');
  }
  return out;
}

// Coordonnées + réponses vérifiées, ou { status, error }.
export function readProspect(body) {
  const contact = {
    firstName: text(body.firstName, 80),
    lastName: text(body.lastName, 80),
    email: text(body.email, 120)?.toLowerCase(),
    phone: text(body.phone, 40),
    companyName: text(body.company, 120),
  };
  if (!contact.firstName || !contact.lastName || !contact.companyName) return { status: 400, error: 'missing_identity' };
  if (!contact.email || !EMAIL_REGEX.test(contact.email)) return { status: 400, error: 'invalid_email' };
  if (!contact.phone || contact.phone.replace(/\D/g, '').length < 6) return { status: 400, error: 'invalid_phone' };

  const answers = {};
  for (const [key, question] of Object.entries(QUESTIONS)) {
    if (!question.options.includes(body[key])) return { status: 400, error: `missing_${key}` };
    if (question.out.includes(body[key])) return { status: 403, error: 'not_eligible' };
    answers[key] = body[key];
  }
  return { contact, answers };
}

export function buildNote({ answers, offer, attribution }) {
  const origin = Object.entries(attribution).map(([k, v]) => `${k} : ${v}`);
  return [
    'Questionnaire du site',
    ...Object.entries(QUESTIONS).map(([key, q]) => `${q.title} : ${answers[key]}`),
    '',
    `Offre conseillée : ${offer} €`,
    '',
    ...(origin.length ? ['Provenance', ...origin] : ['Provenance : non renseignée']),
  ].join('\n');
}

// Crée ou met à jour la fiche, sans toucher aux tags. Rend l'id, ou null.
export function upsertProspect({ contact, answers }) {
  const customFields = Object.entries(GHL_FIELDS)
    .map(([key, field]) => ({ id: field.id, field_value: field.map[answers[key]] }))
    .filter((f) => f.field_value);
  return upsertGhlContact({ ...contact, source: 'vsl-rdv', customFields });
}

// Tags, note et pipeline : best-effort, la fiche existe déjà.
export async function qualifyProspect({ contactId, contact, answers, attribution }) {
  const offer = recommendOffer({ blocker: answers.blocker, budget: answers.budget });
  const offerTag = `offre-${offer}`;
  // Une seule offre à la fois : un prospect qui corrige ses réponses change de
  // tag. Retrait avant ajout, l'ordre compte.
  await removeGhlTags(contactId, OFFER_TAGS.filter((t) => t !== offerTag));
  await Promise.all([
    addGhlTags(contactId, ['Nouveau Lead', offerTag, TAG_NO_CALL]),
    addGhlNote(contactId, buildNote({ answers, offer, attribution })),
    createGhlOpportunity({
      locationId: process.env.GHL_LOCATION_ID,
      contactId,
      name: `${contact.firstName} ${contact.lastName}`,
    }),
  ]);
}
