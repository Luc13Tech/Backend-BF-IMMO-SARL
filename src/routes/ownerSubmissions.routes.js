const express = require('express');
const multer = require('multer');
const mongoose = require('mongoose');
const PropertySubmission = require('../models/PropertySubmission');
const { requireUserAuth } = require('../middleware/userAuth');
const { requireAuth } = require('../middleware/auth');
const { rateLimit } = require('../middleware/security');
const { cloudinary, uploadBufferToCloudinary } = require('../config/cloudinary');

const router = express.Router();

/* ------------------------------------------------------------------ */
/* Constantes                                                          */
/* ------------------------------------------------------------------ */

const IMAGE_FOLDER = 'owners'; // → bfimmo/owners
const VIDEO_FOLDER = 'bfimmo/owners-videos';
const MAX_IMAGES = 12;
const MAX_VIDEOS = 3;
const MAX_SUBMISSIONS_PER_OWNER = 30;

const TYPES = [
  'villa', 'appartement', 'maison', 'immeuble', 'studio',
  'chambre', 'terrain', 'bureau', 'commerce', 'hotel', 'autre',
];
const LISTINGS = ['vente', 'location', 'location_nuitee', 'gerance'];
const CONTACTS = ['telephone', 'whatsapp', 'email', 'message'];
const STATUSES = ['nouveau', 'en_cours', 'accepte', 'refuse'];
const EDITABLE_STATUSES = ['nouveau', 'en_cours'];

const perUser = (req) => `owner:${req.user?._id || req.ip || 'unknown'}`;

const WRITE_LIMIT = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 20,
  keyGenerator: perUser,
  message: 'Trop d\'envois. Réessayez dans une heure.',
});
const UPLOAD_LIMIT = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 40,
  keyGenerator: perUser,
  message: 'Trop de fichiers envoyés. Réessayez dans une heure.',
});
const MESSAGE_LIMIT = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 30,
  keyGenerator: perUser,
  message: 'Trop de messages envoyés. Réessayez dans quelques minutes.',
});

/* ------------------------------------------------------------------ */
/* Utilitaires                                                         */
/* ------------------------------------------------------------------ */

function httpError(status, message) {
  const err = new Error(message);
  err.statusCode = status;
  return err;
}

function sendError(res, err, next) {
  if (err.statusCode) {
    return res.status(err.statusCode).json({ success: false, message: err.message });
  }
  return next(err);
}

const str = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const num = (v) => {
  const n = Number(String(v ?? '').replace(/[\s ]/g, '').replace(',', '.'));
  return Number.isFinite(n) && n >= 0 ? n : 0;
};

function isCloudinaryUrl(value, resource) {
  try {
    const u = new URL(String(value));
    if (u.protocol !== 'https:' || u.hostname !== 'res.cloudinary.com') return false;
    const cloud = process.env.CLOUDINARY_CLOUD_NAME;
    if (cloud && !u.pathname.startsWith(`/${cloud}/`)) return false;
    return u.pathname.includes(`/${resource}/upload/`);
  } catch {
    return false;
  }
}

function cloudinaryThumbnail(url) {
  return url
    .replace('/video/upload/', '/video/upload/so_0,w_800,h_450,c_fill,q_auto,f_jpg/')
    .replace(/\.[a-z0-9]+$/i, '.jpg');
}

/** Valide et nettoie les champs d'une proposition. */
function cleanSubmission(body = {}) {
  const title = str(body.title, 140);
  const location = str(body.location, 200);
  const description = str(body.description, 4000);
  const contactPhone = str(body.contactPhone, 40);

  if (title.length < 4) throw httpError(400, 'Donnez un titre à votre bien (4 caractères minimum).');
  if (!TYPES.includes(body.type)) throw httpError(400, 'Choisissez le type de bien.');
  if (!LISTINGS.includes(body.listingType)) throw httpError(400, 'Choisissez : vente, location ou gérance.');
  if (location.length < 3) throw httpError(400, 'Indiquez où se trouve le bien (quartier, ville).');
  if (description.length < 20) throw httpError(400, 'Décrivez votre bien en quelques phrases (20 caractères minimum).');
  if (contactPhone.replace(/\D/g, '').length < 8) throw httpError(400, 'Indiquez un numéro de téléphone valide.');

  const contactEmail = str(body.contactEmail, 120).toLowerCase();
  if (contactEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(contactEmail)) {
    throw httpError(400, 'Adresse e-mail invalide.');
  }

  const features = Array.isArray(body.features)
    ? [...new Set(body.features.map((f) => str(f, 60)).filter(Boolean))].slice(0, 20)
    : [];

  // Photos : uniquement celles envoyées par l'espace propriétaire
  const rawImages = Array.isArray(body.images) ? body.images : [];
  const images = rawImages
    .filter(
      (img) =>
        img &&
        isCloudinaryUrl(img.url, 'image') &&
        String(img.publicId || '').startsWith('bfimmo/owners/')
    )
    .slice(0, MAX_IMAGES)
    .map((img) => ({ url: String(img.url), publicId: String(img.publicId) }));

  const rawVideos = Array.isArray(body.videos) ? body.videos : [];
  const videos = rawVideos
    .filter(
      (v) =>
        v &&
        isCloudinaryUrl(v.url, 'video') &&
        String(v.publicId || '').startsWith(`${VIDEO_FOLDER}/`)
    )
    .slice(0, MAX_VIDEOS)
    .map((v) => ({
      url: String(v.url),
      publicId: String(v.publicId),
      thumbnail: cloudinaryThumbnail(String(v.url)),
      duration: Number(v.duration) > 0 ? Math.round(Number(v.duration)) : 0,
    }));

  if (images.length === 0 && videos.length === 0) {
    throw httpError(400, 'Ajoutez au moins une photo ou une vidéo de votre bien.');
  }

  return {
    title,
    type: body.type,
    listingType: body.listingType,
    price: num(body.price),
    priceNote: str(body.priceNote, 120),
    city: str(body.city, 80),
    location,
    surface: num(body.surface),
    bedrooms: Math.round(num(body.bedrooms)),
    bathrooms: Math.round(num(body.bathrooms)),
    features,
    description,
    titleDeed: str(body.titleDeed, 120),
    contactPhone,
    contactWhatsapp: str(body.contactWhatsapp, 40),
    contactEmail,
    preferredContact: CONTACTS.includes(body.preferredContact) ? body.preferredContact : 'telephone',
    images,
    videos,
  };
}

function ensureId(id) {
  if (!mongoose.Types.ObjectId.isValid(id)) throw httpError(400, 'Identifiant invalide.');
}

/** Vue propriétaire : pas de note interne, compteur de messages non lus. */
function ownerView(doc) {
  const o = doc.toObject ? doc.toObject() : doc;
  delete o.adminNote;
  delete o.owner;
  o.unread = (o.messages || []).filter((m) => m.from === 'admin' && !m.readByOwner).length;
  o.messages = (o.messages || []).map((m) => ({
    _id: m._id,
    from: m.from,
    text: m.text,
    createdAt: m.createdAt,
  }));
  return o;
}

/** Vue administrateur : tout, plus le compteur de messages non lus. */
function adminView(doc) {
  const o = doc.toObject ? doc.toObject() : doc;
  o.unread = (o.messages || []).filter((m) => m.from === 'owner' && !m.readByAdmin).length;
  return o;
}

/* ------------------------------------------------------------------ */
/* Téléversement (propriétaire connecté)                              */
/* ------------------------------------------------------------------ */

const ALLOWED_MIME = new Set(['image/jpeg', 'image/png', 'image/webp']);

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 8 * 1024 * 1024, files: 6, fields: 5, parts: 15 },
  fileFilter: (req, file, cb) => {
    if (!ALLOWED_MIME.has(file.mimetype)) {
      return cb(new Error('Format non autorisé. Utilisez des photos JPEG, PNG ou WEBP.'));
    }
    return cb(null, true);
  },
});

function validImageSignature(buffer, mime) {
  if (!buffer || buffer.length < 12) return false;
  if (mime === 'image/jpeg') return buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  if (mime === 'image/png') {
    return buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47;
  }
  if (mime === 'image/webp') {
    return buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP';
  }
  return false;
}

// POST /api/owner/upload/images
router.post(
  '/upload/images',
  requireUserAuth,
  UPLOAD_LIMIT,
  (req, res, next) => {
    upload.array('files', 6)(req, res, (err) => {
      if (!err) return next();
      const message =
        err.code === 'LIMIT_FILE_SIZE'
          ? 'Une photo dépasse 8 Mo. Réduisez-la puis réessayez.'
          : err.message || 'Envoi impossible.';
      return res.status(400).json({ success: false, message });
    });
  },
  async (req, res, next) => {
    try {
      if (!req.files || req.files.length === 0) {
        return res.status(400).json({ success: false, message: 'Aucune photo reçue.' });
      }
      for (const f of req.files) {
        if (!validImageSignature(f.buffer, f.mimetype)) {
          return res.status(400).json({
            success: false,
            message: 'Un des fichiers n\'est pas une photo valide.',
          });
        }
      }
      const results = await Promise.all(
        req.files.map((f) => uploadBufferToCloudinary(f.buffer, IMAGE_FOLDER))
      );
      return res.status(201).json({ success: true, data: results });
    } catch (err) {
      return next(err);
    }
  }
);

// POST /api/owner/upload/video-signature
// Signature courte pour envoyer une vidéo directement vers Cloudinary,
// limitée au dossier bfimmo/owners-videos.
router.post('/upload/video-signature', requireUserAuth, UPLOAD_LIMIT, (req, res, next) => {
  try {
    if (
      !process.env.CLOUDINARY_CLOUD_NAME ||
      !process.env.CLOUDINARY_API_KEY ||
      !process.env.CLOUDINARY_API_SECRET
    ) {
      return res.status(500).json({ success: false, message: 'Le stockage des vidéos n\'est pas configuré.' });
    }
    const timestamp = Math.round(Date.now() / 1000);
    const signature = cloudinary.utils.api_sign_request(
      { timestamp, folder: VIDEO_FOLDER },
      process.env.CLOUDINARY_API_SECRET
    );
    return res.json({
      success: true,
      data: {
        cloudName: process.env.CLOUDINARY_CLOUD_NAME,
        apiKey: process.env.CLOUDINARY_API_KEY,
        timestamp,
        folder: VIDEO_FOLDER,
        signature,
      },
    });
  } catch (err) {
    return next(err);
  }
});

/* ------------------------------------------------------------------ */
/* Administration (équipe BF IMMO)                                    */
/* Déclarées AVANT les routes "/:id" du propriétaire.                  */
/* ------------------------------------------------------------------ */

// GET /api/owner/admin/all
router.get('/admin/all', requireAuth, async (req, res, next) => {
  try {
    const list = await PropertySubmission.find()
      .sort({ createdAt: -1 })
      .limit(500)
      .populate('owner', 'fullName email phone createdAt');
    res.json({ success: true, data: list.map(adminView) });
  } catch (err) {
    next(err);
  }
});

// GET /api/owner/admin/summary  — pastille du menu et tableau de bord
router.get('/admin/summary', requireAuth, async (req, res, next) => {
  try {
    const [nouveau, enCours, total, unreadAgg] = await Promise.all([
      PropertySubmission.countDocuments({ status: 'nouveau' }),
      PropertySubmission.countDocuments({ status: 'en_cours' }),
      PropertySubmission.estimatedDocumentCount(),
      PropertySubmission.countDocuments({
        messages: { $elemMatch: { from: 'owner', readByAdmin: false } },
      }),
    ]);
    res.json({ success: true, data: { nouveau, enCours, total, unreadThreads: unreadAgg } });
  } catch (err) {
    next(err);
  }
});

// PUT /api/owner/admin/:id/status
router.put('/admin/:id/status', requireAuth, async (req, res, next) => {
  try {
    ensureId(req.params.id);
    if (!STATUSES.includes(req.body?.status)) throw httpError(400, 'Statut invalide.');
    const doc = await PropertySubmission.findByIdAndUpdate(
      req.params.id,
      { $set: { status: req.body.status } },
      { new: true }
    ).populate('owner', 'fullName email phone createdAt');
    if (!doc) throw httpError(404, 'Proposition introuvable.');
    res.json({ success: true, data: adminView(doc) });
  } catch (err) {
    sendError(res, err, next);
  }
});

// PUT /api/owner/admin/:id/note
router.put('/admin/:id/note', requireAuth, async (req, res, next) => {
  try {
    ensureId(req.params.id);
    const doc = await PropertySubmission.findByIdAndUpdate(
      req.params.id,
      { $set: { adminNote: str(req.body?.adminNote, 2000) } },
      { new: true }
    ).populate('owner', 'fullName email phone createdAt');
    if (!doc) throw httpError(404, 'Proposition introuvable.');
    res.json({ success: true, data: adminView(doc) });
  } catch (err) {
    sendError(res, err, next);
  }
});

// POST /api/owner/admin/:id/messages — écrire au propriétaire
router.post('/admin/:id/messages', requireAuth, async (req, res, next) => {
  try {
    ensureId(req.params.id);
    const text = str(req.body?.text, 2000);
    if (!text) throw httpError(400, 'Écrivez votre message.');

    const doc = await PropertySubmission.findById(req.params.id).populate(
      'owner',
      'fullName email phone createdAt'
    );
    if (!doc) throw httpError(404, 'Proposition introuvable.');

    doc.messages.push({
      from: 'admin',
      text,
      adminEmail: req.admin.email,
      readByAdmin: true,
      readByOwner: false,
    });
    // Une première réponse fait passer le dossier "en cours"
    if (doc.status === 'nouveau') doc.status = 'en_cours';
    await doc.save();

    res.status(201).json({ success: true, data: adminView(doc) });
  } catch (err) {
    sendError(res, err, next);
  }
});

// PUT /api/owner/admin/:id/read — marque les messages du propriétaire comme lus
router.put('/admin/:id/read', requireAuth, async (req, res, next) => {
  try {
    ensureId(req.params.id);
    await PropertySubmission.updateOne(
      { _id: req.params.id },
      { $set: { 'messages.$[m].readByAdmin': true } },
      { arrayFilters: [{ 'm.from': 'owner', 'm.readByAdmin': false }] }
    );
    res.json({ success: true });
  } catch (err) {
    sendError(res, err, next);
  }
});

/* ------------------------------------------------------------------ */
/* Espace propriétaire                                                 */
/* ------------------------------------------------------------------ */

// GET /api/owner/submissions
router.get('/submissions', requireUserAuth, async (req, res, next) => {
  try {
    const list = await PropertySubmission.find({ owner: req.user._id }).sort({ createdAt: -1 });
    res.json({ success: true, data: list.map(ownerView) });
  } catch (err) {
    next(err);
  }
});

// POST /api/owner/submissions
router.post('/submissions', requireUserAuth, WRITE_LIMIT, async (req, res, next) => {
  try {
    const count = await PropertySubmission.countDocuments({ owner: req.user._id });
    if (count >= MAX_SUBMISSIONS_PER_OWNER) {
      throw httpError(400, 'Vous avez atteint le nombre maximum de propositions. Contactez-nous directement.');
    }
    const data = cleanSubmission(req.body);
    const doc = await PropertySubmission.create({ ...data, owner: req.user._id });
    res.status(201).json({ success: true, data: ownerView(doc) });
  } catch (err) {
    sendError(res, err, next);
  }
});

// GET /api/owner/submissions/:id
router.get('/submissions/:id', requireUserAuth, async (req, res, next) => {
  try {
    ensureId(req.params.id);
    const doc = await PropertySubmission.findOne({ _id: req.params.id, owner: req.user._id });
    if (!doc) throw httpError(404, 'Proposition introuvable.');

    // L'ouverture du dossier marque les messages de l'équipe comme lus
    let changed = false;
    doc.messages.forEach((m) => {
      if (m.from === 'admin' && !m.readByOwner) {
        m.readByOwner = true;
        changed = true;
      }
    });
    const view = ownerView(doc);
    if (changed) await doc.save();
    res.json({ success: true, data: view });
  } catch (err) {
    sendError(res, err, next);
  }
});

// PUT /api/owner/submissions/:id — modifier tant que le dossier n'est ni accepté ni refusé
router.put('/submissions/:id', requireUserAuth, WRITE_LIMIT, async (req, res, next) => {
  try {
    ensureId(req.params.id);
    const doc = await PropertySubmission.findOne({ _id: req.params.id, owner: req.user._id });
    if (!doc) throw httpError(404, 'Proposition introuvable.');
    if (!EDITABLE_STATUSES.includes(doc.status)) {
      throw httpError(400, 'Ce dossier a été traité : il ne peut plus être modifié. Écrivez-nous un message.');
    }
    doc.set(cleanSubmission(req.body));
    await doc.save();
    res.json({ success: true, data: ownerView(doc) });
  } catch (err) {
    sendError(res, err, next);
  }
});

// POST /api/owner/submissions/:id/messages — répondre à l'équipe
router.post('/submissions/:id/messages', requireUserAuth, MESSAGE_LIMIT, async (req, res, next) => {
  try {
    ensureId(req.params.id);
    const text = str(req.body?.text, 2000);
    if (!text) throw httpError(400, 'Écrivez votre message.');

    const doc = await PropertySubmission.findOne({ _id: req.params.id, owner: req.user._id });
    if (!doc) throw httpError(404, 'Proposition introuvable.');

    doc.messages.push({ from: 'owner', text, readByOwner: true, readByAdmin: false });
    await doc.save();
    res.status(201).json({ success: true, data: ownerView(doc) });
  } catch (err) {
    sendError(res, err, next);
  }
});

// GET /api/owner/unread — pastille « message » dans le compte
router.get('/unread', requireUserAuth, async (req, res, next) => {
  try {
    const count = await PropertySubmission.countDocuments({
      owner: req.user._id,
      messages: { $elemMatch: { from: 'admin', readByOwner: false } },
    });
    res.json({ success: true, data: { count } });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
