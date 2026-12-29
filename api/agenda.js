// GET /api/agenda?start=<ISO> — fichier d'agenda de l'appel (iPhone, Outlook).
// Servi par une adresse et non fabriqué dans la page : les navigateurs intégrés
// de Facebook et d'Instagram bloquent les téléchargements créés sur place.
const DURATION_MS = 45 * 60_000;
const stamp = (ms) => new Date(ms).toISOString().replace(/[-:]|\.\d{3}/g, '');

export default function handler(req, res) {
  if (req.method !== 'GET') return res.status(405).json({ error: 'method_not_allowed' });
  const start = Date.parse(typeof req.query.start === 'string' ? req.query.start : '');
  if (!Number.isFinite(start)) return res.status(400).json({ error: 'invalid_start' });

  res.setHeader('Content-Type', 'text/calendar; charset=utf-8');
  res.setHeader('Content-Disposition', 'inline; filename="appel-leadx.ics"');
  return res.status(200).send([
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//LEADX//Appel//FR',
    'BEGIN:VEVENT',
    `UID:appel-${stamp(start)}@lead-x.fr`,
    `DTSTAMP:${stamp(Date.now())}`,
    `DTSTART:${stamp(start)}`,
    `DTEND:${stamp(start + DURATION_MS)}`,
    'SUMMARY:Appel avec Dayyaan (LEADX)',
    'DESCRIPTION:Le lien de la visio Google Meet est dans votre e-mail de confirmation.',
    'END:VEVENT',
    'END:VCALENDAR',
    '',
  ].join('\r\n'));
}
