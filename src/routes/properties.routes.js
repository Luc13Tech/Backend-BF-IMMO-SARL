const express = require('express');
const mongoose = require('mongoose');
const Property = require('../models/Property');
const { requireAuth } = require('../middleware/auth');
const { deleteFromCloudinary, deleteVideoFromCloudinary } = require('../config/cloudinary');
const { logAction } = require('../utils/audit');
const { buildPropertySlug } = require('../utils/slugify');
const { normalizeVideos } = require('../utils/videos');

const router = express.Router();

// ===== PUBLIC =====

// GET /api/properties?listingType=vente&type=villa&status=disponible&q=dakar&featured=true&limit=1
// + hasVideo=true : uniquement les biens qui ont au moins une vidéo (Galerie Vidéo)
router.get('/', async (req, res, next) => {
  try {
    const { listingType, type, status, q, minPrice, maxPrice, featured, limit, hasVideo } = req.query;
    const filter = { active: true };

    if (listingType) filter.listingType = listingType;
    if (type) filter.type = type;
    if (status) filter.status = status;
    if (featured === 'true') filter.featured = true;
    if (hasVideo === 'true') filter['videos.0'] = { $exists: true };
    if (minPrice || maxPrice) {
      filter.price = {};
      if (minPrice) filter.price.$gte = Number(minPrice);
      if (maxPrice) filter.price.$lte = Number(maxPrice);
    }
    if (q) filter.$text = { $search: q };

    let query = Property.find(filter).sort({ featured: -1, createdAt: -1 });
    if (limit) query = query.limit(Number(limit));
    const properties = await query;

    res.json({ success: true, data: properties });
  } catch (err) {
    next(err);
  }
});

// GET /api/properties/:idOrSlug
// Accepte à la fois le slug lisible (nouveaux liens partageables) et l'ID
// MongoDB (anciens liens déjà partagés) — aucun lien existant ne se casse.
router.get('/:idOrSlug', async (req, res, next) => {
  try {
    const { idOrSlug } = req.params;
    const conditions = [{ slug: idOrSlug }];
    if (mongoose.Types.ObjectId.isValid(idOrSlug)) {
      conditions.push({ _id: idOrSlug });
    }

    const property = await Property.findOne({ active: true, $or: conditions });
    if (!property) {
      return res.status(404).json({ success: false, message: 'Bien introuvable.' });
    }
    res.json({ success: true, data: property });
  } catch (err) {
    next(err);
  }
});

// ===== ADMIN (protégé) =====

router.get('/admin/all', requireAuth, async (req, res, next) => {
  try {
    const properties = await Property.find().sort({ createdAt: -1 });
    res.json({ success: true, data: properties });
  } catch (err) {
    next(err);
  }
});

router.post('/', requireAuth, async (req, res, next) => {
  try {
    const payload = { ...req.body };
    delete payload.slug; // le slug est toujours généré côté serveur, jamais fourni par le client
    payload.slug = buildPropertySlug(payload.title || 'bien');
    if (payload.videos !== undefined) payload.videos = normalizeVideos(payload.videos);

    const property = await Property.create(payload);

    await logAction(req, {
      action: 'CREATE_PROPERTY',
      targetType: 'Property',
      targetId: property._id,
      details: `Création : ${property.title}${property.videos?.length ? ` (${property.videos.length} vidéo(s))` : ''}`,
    });

    res.status(201).json({ success: true, data: property });
  } catch (err) {
    next(err);
  }
});

router.put('/:id', requireAuth, async (req, res, next) => {
  try {
    const payload = { ...req.body };
    // Le slug reste STABLE après création, même si le titre change : un lien
    // déjà partagé à un client ne doit jamais cesser de fonctionner.
    delete payload.slug;

    // Vidéos : validées côté serveur ; les fichiers Cloudinary retirés du bien
    // sont supprimés pour ne pas consommer le quota gratuit inutilement.
    let removedVideoIds = [];
    if (payload.videos !== undefined) {
      payload.videos = normalizeVideos(payload.videos);
      const existing = await Property.findById(req.params.id).select('videos');
      if (existing) {
        const keep = new Set(payload.videos.map((v) => v.publicId).filter(Boolean));
        removedVideoIds = (existing.videos || [])
          .map((v) => v.publicId)
          .filter((id) => id && !keep.has(id));
      }
    }

    const property = await Property.findByIdAndUpdate(req.params.id, payload, {
      new: true,
      runValidators: true,
    });
    if (!property) {
      return res.status(404).json({ success: false, message: 'Bien introuvable.' });
    }

    await Promise.all(removedVideoIds.map((id) => deleteVideoFromCloudinary(id)));

    await logAction(req, {
      action: 'UPDATE_PROPERTY',
      targetType: 'Property',
      targetId: property._id,
      details: `Modification : ${property.title}${removedVideoIds.length ? ` (${removedVideoIds.length} vidéo(s) retirée(s))` : ''}`,
    });

    res.json({ success: true, data: property });
  } catch (err) {
    next(err);
  }
});

router.delete('/:id', requireAuth, async (req, res, next) => {
  try {
    const property = await Property.findByIdAndDelete(req.params.id);
    if (!property) {
      return res.status(404).json({ success: false, message: 'Bien introuvable.' });
    }

    await Promise.all([
      ...(property.images || []).map((img) => deleteFromCloudinary(img.publicId)),
      ...(property.videos || []).map((v) => deleteVideoFromCloudinary(v.publicId)),
    ]);

    await logAction(req, {
      action: 'DELETE_PROPERTY',
      targetType: 'Property',
      targetId: req.params.id,
      details: `Suppression : ${property.title}`,
    });

    res.json({ success: true, message: 'Bien supprimé.' });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
