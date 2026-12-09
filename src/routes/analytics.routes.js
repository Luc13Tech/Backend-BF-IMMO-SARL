const express = require('express');
const mongoose = require('mongoose');
const Visit = require('../models/Visit');
const Lead = require('../models/Lead');
const User = require('../models/User');
const Property = require('../models/Property');
const Service = require('../models/Service');
const { requireAuth } = require('../middleware/auth');
const { rateLimit } = require('../middleware/security');

const router = express.Router();

// ---------------------------------------------------------------------------
// Collecte (publique) — n'écrit que dans la collection "visits"
// ---------------------------------------------------------------------------

// Robots connus uniquement (évite d'écarter par erreur de vrais téléphones dont le nom contient « bot »)
const BOT_RE =
  /googlebot|bingbot|yandexbot|baiduspider|duckduckbot|applebot|ahrefsbot|semrushbot|mj12bot|petalbot|slurp|crawler|spider|headlesschrome|lighthouse|pingdom|uptimerobot|facebookexternalhit|whatsapp\/|python-requests|curl\/|wget\//i;

const VISITOR_RE = /^[A-Za-z0-9_-]{8,64}$/;

// Limite par visiteur (et non par IP : derrière le proxy de l'hébergeur, l'IP est commune).
const HIT_LIMIT = rateLimit({
  windowMs: 60 * 1000,
  max: 90,
  keyGenerator: (req) => `analytics:${String(req.body?.visitorId || req.ip || 'unknown').slice(0, 64)}`,
  message: 'Trop de requêtes.',
});

function detectDevice(ua = '') {
  if (/ipad|tablet|playbook|silk|(android(?!.*mobile))/i.test(ua)) return 'tablet';
  if (/mobi|iphone|ipod|android|windows phone/i.test(ua)) return 'mobile';
  return 'desktop';
}

const SOURCE_RULES = [
  [/whatsapp|wa\.me/i, 'WhatsApp'],
  [/facebook|fb\.com|fb\.me|fb\.watch|l\.messenger/i, 'Facebook'],
  [/instagram/i, 'Instagram'],
  [/tiktok/i, 'TikTok'],
  [/youtube|youtu\.be/i, 'YouTube'],
  [/linkedin|lnkd\.in/i, 'LinkedIn'],
  [/twitter|t\.co$|^x\.com$/i, 'X'],
  [/google|bing|duckduckgo|yahoo|ecosia|qwant/i, 'Moteurs de recherche'],
];

function detectSource(utm, referrer) {
  const text = String(utm || '').trim().slice(0, 40);
  const fromUtm = text && SOURCE_RULES.find(([re]) => re.test(text));
  if (fromUtm) return fromUtm[1];

  if (referrer) {
    try {
      const host = new URL(referrer).hostname;
      const hit = SOURCE_RULES.find(([re]) => re.test(host));
      return hit ? hit[1] : host.replace(/^www\./, '').slice(0, 40);
    } catch {
      /* référent illisible : on retombe sur "Direct" */
    }
  }
  return text ? text : 'Direct';
}

// POST /api/visits  (ou /api/visits/hit)  → 204, ne bloque jamais le site
// Chemin volontairement neutre : certains bloqueurs de publicités filtrent les adresses contenant « analytics ».
async function recordHit(req, res) {
  try {
    const { visitorId, sessionId, path, ref, utm, entry } = req.body || {};
    const ua = req.headers['user-agent'] || '';

    if (!VISITOR_RE.test(String(visitorId || '')) || BOT_RE.test(ua)) {
      return res.status(204).end();
    }

    let cleanPath = typeof path === 'string' ? path.split('?')[0].split('#')[0].trim() : '';
    if (!cleanPath.startsWith('/') || cleanPath.length > 300 || /^\/admin(\/|$)/.test(cleanPath)) {
      return res.status(204).end();
    }
    if (cleanPath.length > 1) cleanPath = cleanPath.replace(/\/+$/, '');

    const isEntry = entry === true;

    await Visit.create({
      visitorId: String(visitorId),
      sessionId: VISITOR_RE.test(String(sessionId || '')) ? String(sessionId) : '',
      path: cleanPath,
      entry: isEntry,
      source: isEntry ? detectSource(utm, typeof ref === 'string' ? ref : '') : 'Direct',
      device: detectDevice(ua),
    });
  } catch (err) {
    console.error('[Analytics] Enregistrement ignoré :', err.message);
  }
  return res.status(204).end();
}

router.post('/', HIT_LIMIT, recordHit);
router.post('/hit', HIT_LIMIT, recordHit);

// ---------------------------------------------------------------------------
// Statistiques (administrateurs authentifiés) — lecture seule
// ---------------------------------------------------------------------------

const DAY = 24 * 60 * 60 * 1000;
const ALLOWED_DAYS = [7, 30, 90, 365];

function startOfDayUTC(date) {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
}

async function uniqueVisitors(since, until) {
  const range = { $gte: since };
  if (until) range.$lt = until;
  const rows = await Visit.aggregate([
    { $match: { createdAt: range } },
    { $group: { _id: '$visitorId' } },
    { $count: 'n' },
  ]);
  return rows[0]?.n || 0;
}

function fillDays(days, today, map, keys) {
  const out = [];
  for (let i = days - 1; i >= 0; i -= 1) {
    const d = new Date(today.getTime() - i * DAY);
    const key = d.toISOString().slice(0, 10);
    const row = map.get(key) || {};
    const point = { date: key };
    keys.forEach((k) => {
      point[k] = row[k] || 0;
    });
    out.push(point);
  }
  return out;
}

async function topForPrefix(prefix, since, limit) {
  const rows = await Visit.aggregate([
    { $match: { createdAt: { $gte: since }, path: { $regex: `^${prefix}/[^/]+$` } } },
    { $group: { _id: '$path', views: { $sum: 1 }, visitors: { $addToSet: '$visitorId' } } },
    { $project: { views: 1, visitors: { $size: '$visitors' } } },
    { $sort: { views: -1 } },
    { $limit: limit },
  ]);

  const keys = rows.map((r) => r._id.split('/').pop());
  const ids = keys.filter((k) => mongoose.isValidObjectId(k));
  const found = keys.length
    ? await Property.find({ $or: [{ slug: { $in: keys } }, { _id: { $in: ids } }] })
        .select('title slug')
        .lean()
    : [];

  return rows.map((r) => {
    const key = r._id.split('/').pop();
    const p = found.find((f) => f.slug === key || String(f._id) === key);
    return { path: r._id, title: p?.title || key, views: r.views, visitors: r.visitors };
  });
}

const LISTING_CANON = {
  Vente: 'vente',
  Location: 'location',
  Nuitée: 'location_nuitee',
  'Location nuitée': 'location_nuitee',
  'Location journalière': 'location_journaliere',
};

function mergeCounts(rows, canon = (x) => x) {
  const map = new Map();
  rows.forEach((r) => {
    const key = canon(r._id) || 'autre';
    map.set(key, (map.get(key) || 0) + r.count);
  });
  return [...map.entries()].map(([label, count]) => ({ label, count })).sort((a, b) => b.count - a.count);
}

// Compléments du tableau de bord : tendances, heures, entonnoir, catalogue, activité récente (lecture seule)
async function buildExtras({ now, today, since, days, visitorsPeriod }) {
  const prevSince = new Date(since.getTime() - days * DAY);
  const hourStart = new Date(Math.floor(now.getTime() / 3600000) * 3600000 - 23 * 3600000);
  const match = { createdAt: { $gte: since } };

  const [
    prevVisitors,
    prevPageViews,
    prevUsers,
    prevLeads,
    hourlyRows,
    heatRows,
    viewedProperty,
    leadsDailyRows,
    leadStatusRows,
    listingRows,
    typeRows,
    statusRows,
    recentLeads,
    recentUsers,
    newVisitors,
    returningVisitors,
  ] = await Promise.all([
    uniqueVisitors(prevSince, since),
    Visit.countDocuments({ createdAt: { $gte: prevSince, $lt: since } }),
    User.countDocuments({ createdAt: { $gte: prevSince, $lt: since } }),
    Lead.countDocuments({ createdAt: { $gte: prevSince, $lt: since } }),
    Visit.aggregate([
      { $match: { createdAt: { $gte: hourStart } } },
      {
        $group: {
          _id: { h: { $dateToString: { format: '%Y-%m-%dT%H', date: '$createdAt', timezone: 'UTC' } }, v: '$visitorId' },
          pv: { $sum: 1 },
        },
      },
      { $group: { _id: '$_id.h', visitors: { $sum: 1 }, pageViews: { $sum: '$pv' } } },
    ]),
    Visit.aggregate([
      { $match: match },
      { $group: { _id: { d: { $dayOfWeek: '$createdAt' }, h: { $hour: '$createdAt' } }, count: { $sum: 1 } } },
    ]),
    Visit.aggregate([
      { $match: { ...match, path: { $regex: '^/biens/[^/]+$' } } },
      { $group: { _id: '$visitorId' } },
      { $count: 'n' },
    ]).then((r) => r[0]?.n || 0),
    Lead.aggregate([
      { $match: match },
      { $group: { _id: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt', timezone: 'UTC' } }, leads: { $sum: 1 } } },
    ]),
    Lead.aggregate([{ $group: { _id: '$status', count: { $sum: 1 } } }]),
    Property.aggregate([{ $match: { active: true } }, { $group: { _id: '$listingType', count: { $sum: 1 } } }]),
    Property.aggregate([{ $match: { active: true } }, { $group: { _id: '$type', count: { $sum: 1 } } }]),
    Property.aggregate([{ $match: { active: true } }, { $group: { _id: '$status', count: { $sum: 1 } } }]),
    Lead.find({}).sort({ createdAt: -1 }).limit(6).select('fullName service status createdAt').lean(),
    User.find({}).sort({ createdAt: -1 }).limit(5).select('fullName createdAt').lean(),
    // Nouveaux visiteurs : leur toute première visite date de la période
    Visit.aggregate([
      { $group: { _id: '$visitorId', first: { $min: '$createdAt' } } },
      { $match: { first: { $gte: since } } },
      { $count: 'n' },
    ]).then((r) => r[0]?.n || 0),
    // Visiteurs revenus : venus au moins 2 jours différents sur la période
    Visit.aggregate([
      { $match: match },
      {
        $group: {
          _id: { v: '$visitorId', d: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt', timezone: 'UTC' } } },
        },
      },
      { $group: { _id: '$_id.v', days: { $sum: 1 } } },
      { $match: { days: { $gte: 2 } } },
      { $count: 'n' },
    ]).then((r) => r[0]?.n || 0),
  ]);

  const hourMap = new Map(hourlyRows.map((r) => [r._id, r]));
  const hourly = [];
  for (let i = 0; i < 24; i += 1) {
    const t = new Date(hourStart.getTime() + i * 3600000);
    const row = hourMap.get(t.toISOString().slice(0, 13)) || {};
    hourly.push({ t: t.toISOString(), visitors: row.visitors || 0, pageViews: row.pageViews || 0 });
  }

  // Matrice jour (lundi → dimanche) × heure (0 → 23)
  const heatmap = Array.from({ length: 7 }, () => Array(24).fill(0));
  heatRows.forEach((r) => {
    const day = (r._id.d + 5) % 7; // $dayOfWeek : 1 = dimanche
    heatmap[day][r._id.h] += r.count;
  });

  const leadMap = new Map(leadsDailyRows.map((r) => [r._id, r]));

  return {
    visitorKinds: { new: newVisitors, returning: returningVisitors },
    previous: { visitors: prevVisitors, pageViews: prevPageViews, users: prevUsers, leads: prevLeads },
    hourly,
    heatmap,
    funnel: { visitors: visitorsPeriod, viewedProperty, leads: await Lead.countDocuments(match) },
    leadsDaily: fillDays(days, today, leadMap, ['leads']),
    leadsByStatus: leadStatusRows.map((r) => ({ label: r._id, count: r.count })),
    catalog: {
      byListing: mergeCounts(listingRows, (k) => LISTING_CANON[k] || k),
      byType: mergeCounts(typeRows),
      byStatus: mergeCounts(statusRows),
    },
    recent: {
      leads: recentLeads.map((l) => ({
        _id: l._id,
        fullName: l.fullName,
        service: l.service,
        status: l.status,
        createdAt: l.createdAt,
      })),
      users: recentUsers.map((u) => ({ _id: u._id, fullName: u.fullName, createdAt: u.createdAt })),
    },
  };
}

// GET /api/analytics/admin/overview?days=30
// Mémoire de 30 s : plusieurs ouvertures rapprochées de la page ne refont pas tous les calculs.
const OVERVIEW_CACHE = new Map();
const OVERVIEW_TTL = 30 * 1000;

router.get('/admin/overview', requireAuth, async (req, res, next) => {
  try {
    const asked = Number(req.query.days);
    const days = ALLOWED_DAYS.includes(asked) ? asked : 30;

    const hit = OVERVIEW_CACHE.get(days);
    if (hit && Date.now() - hit.at < OVERVIEW_TTL) return res.json(hit.body);

    const now = new Date();
    const today = startOfDayUTC(now);
    const since = new Date(today.getTime() - (days - 1) * DAY);
    const match = { createdAt: { $gte: since } };

    const [
      visitorsToday,
      visitors7,
      visitors30,
      visitorsPeriod,
      visitorsAllTime,
      online,
      pageViewsPeriod,
      dailyRows,
      deviceRows,
      sourceRows,
      pageRows,
      topProperties,
      topVideos,
      usersTotal,
      usersPeriod,
      userDailyRows,
      leadsTotal,
      leadsNew,
      leadsPeriod,
      leadsByService,
      propertiesActive,
      videoRows,
      servicesActive,
    ] = await Promise.all([
      uniqueVisitors(today),
      uniqueVisitors(new Date(today.getTime() - 6 * DAY)),
      uniqueVisitors(new Date(today.getTime() - 29 * DAY)),
      uniqueVisitors(since),
      Visit.aggregate([{ $group: { _id: '$visitorId' } }, { $count: 'n' }]).then((r) => r[0]?.n || 0),
      uniqueVisitors(new Date(now.getTime() - 5 * 60 * 1000)),
      Visit.countDocuments(match),
      Visit.aggregate([
        { $match: match },
        {
          $group: {
            _id: { d: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt', timezone: 'UTC' } }, v: '$visitorId' },
            pv: { $sum: 1 },
          },
        },
        { $group: { _id: '$_id.d', visitors: { $sum: 1 }, pageViews: { $sum: '$pv' } } },
      ]),
      Visit.aggregate([
        { $match: match },
        { $group: { _id: { d: '$device', v: '$visitorId' } } },
        { $group: { _id: '$_id.d', count: { $sum: 1 } } },
      ]),
      Visit.aggregate([
        { $match: { ...match, entry: true } },
        { $group: { _id: '$source', count: { $sum: 1 } } },
        { $sort: { count: -1 } },
        { $limit: 8 },
      ]),
      Visit.aggregate([
        { $match: match },
        { $group: { _id: '$path', views: { $sum: 1 } } },
        { $sort: { views: -1 } },
        { $limit: 8 },
      ]),
      topForPrefix('/biens', since, 5),
      topForPrefix('/galerie-video', since, 5),
      User.countDocuments({}),
      User.countDocuments({ createdAt: { $gte: since } }),
      User.aggregate([
        { $match: match },
        { $group: { _id: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt', timezone: 'UTC' } }, users: { $sum: 1 } } },
      ]),
      Lead.countDocuments({}),
      Lead.countDocuments({ status: 'nouveau' }),
      Lead.countDocuments(match),
      Lead.aggregate([
        { $match: match },
        { $group: { _id: '$service', count: { $sum: 1 } } },
        { $sort: { count: -1 } },
      ]),
      Property.countDocuments({ active: true }),
      Property.aggregate([
        { $match: { active: true } },
        { $project: { n: { $size: { $ifNull: ['$videos', []] } } } },
        { $group: { _id: null, total: { $sum: '$n' } } },
      ]),
      Service.countDocuments({ active: true }),
    ]);

    const extras = await buildExtras({ now, today, since, days, visitorsPeriod });

    const dailyMap = new Map(dailyRows.map((r) => [r._id, r]));
    const userMap = new Map(userDailyRows.map((r) => [r._id, r]));

    const body = {
      success: true,
      data: {
        days,
        generatedAt: now.toISOString(),
        ...extras,
        visitors: {
          online,
          today: visitorsToday,
          last7: visitors7,
          last30: visitors30,
          period: visitorsPeriod,
          allTime: visitorsAllTime,
        },
        pageViews: pageViewsPeriod,
        daily: fillDays(days, today, dailyMap, ['visitors', 'pageViews']),
        devices: deviceRows.map((r) => ({ label: r._id, count: r.count })),
        sources: sourceRows.map((r) => ({ label: r._id, count: r.count })),
        topPages: pageRows.map((r) => ({ path: r._id, views: r.views })),
        topProperties,
        topVideos,
        users: {
          total: usersTotal,
          period: usersPeriod,
          daily: fillDays(days, today, userMap, ['users']),
        },
        leads: {
          total: leadsTotal,
          new: leadsNew,
          period: leadsPeriod,
          byService: leadsByService.map((r) => ({ label: r._id, count: r.count })),
        },
        content: {
          properties: propertiesActive,
          videos: videoRows[0]?.total || 0,
          services: servicesActive,
        },
      },
    };
    OVERVIEW_CACHE.set(days, { at: Date.now(), body });
    res.json(body);
  } catch (err) {
    next(err);
  }
});

module.exports = router;
