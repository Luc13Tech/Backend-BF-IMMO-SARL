const mongoose = require('mongoose');

/**
 * Validation et normalisation des vidéos d'un bien.
 *
 * Sources acceptées :
 *  - cloudinary : fichier téléversé depuis l'admin (jamais d'URL Cloudinary d'un autre compte)
 *  - youtube / facebook / tiktok : lien collé, converti en lien d'intégration (embed)
 *  - external : lien direct vers un fichier .mp4 / .webm / .mov / .m4v
 *
 * Tout est validé côté serveur : https obligatoire, hôtes connus uniquement
 * pour les intégrations, aucun HTML ni script accepté.
 */

const MAX_VIDEOS = 10;
const DIRECT_FILE = /\.(mp4|webm|mov|m4v)$/i;

function videoError(message) {
  const err = new Error(message);
  err.statusCode = 400;
  return err;
}

function parseHttpsUrl(value) {
  try {
    const u = new URL(String(value || '').trim());
    return u.protocol === 'https:' ? u : null;
  } catch {
    return null;
  }
}

function hostIs(u, ...domains) {
  const h = u.hostname.toLowerCase();
  return domains.some((d) => h === d || h.endsWith(`.${d}`));
}

function youtubeId(u) {
  let id = null;
  if (u.hostname.toLowerCase() === 'youtu.be') {
    id = u.pathname.split('/')[1] || null;
  } else if (hostIs(u, 'youtube.com', 'youtube-nocookie.com')) {
    if (u.pathname === '/watch') {
      id = u.searchParams.get('v');
    } else {
      const m = u.pathname.match(/^\/(embed|shorts|live|v)\/([\w-]+)/);
      if (m) id = m[2];
    }
  }
  return id && /^[\w-]{6,20}$/.test(id) ? id : null;
}

function tiktokId(u) {
  const m = u.pathname.match(/\/video\/(\d{8,25})/);
  return m ? m[1] : null;
}

function cloudinaryThumbnail(url) {
  return url
    .replace('/video/upload/', '/video/upload/so_0,w_800,h_450,c_fill,q_auto,f_jpg/')
    .replace(/\.[a-z0-9]+$/i, '.jpg');
}

function normalizeVideo(raw) {
  if (!raw || typeof raw !== 'object') return null;

  const u = parseHttpsUrl(raw.url);
  if (!u) {
    throw videoError('Lien vidéo invalide : un lien https:// complet est obligatoire.');
  }

  const out = {
    title: String(raw.title || '').trim().slice(0, 120),
    url: u.toString(),
  };

  if (raw._id && mongoose.Types.ObjectId.isValid(raw._id)) {
    out._id = raw._id;
  }

  // --- Fichier téléversé sur le Cloudinary de BF IMMO ---
  if (hostIs(u, 'res.cloudinary.com')) {
    const cloud = process.env.CLOUDINARY_CLOUD_NAME;
    const publicId = String(raw.publicId || '');
    if (
      !u.pathname.includes('/video/upload/') ||
      (cloud && !u.pathname.startsWith(`/${cloud}/`)) ||
      !publicId.startsWith('bfimmo/')
    ) {
      throw videoError('Vidéo Cloudinary non reconnue.');
    }
    out.source = 'cloudinary';
    out.publicId = publicId;
    out.thumbnail = cloudinaryThumbnail(out.url);
    out.duration = Number(raw.duration) > 0 ? Math.round(Number(raw.duration)) : 0;
    return out;
  }

  // --- YouTube ---
  const yt = youtubeId(u);
  if (yt) {
    out.source = 'youtube';
    out.embedUrl = `https://www.youtube-nocookie.com/embed/${yt}`;
    out.thumbnail = `https://img.youtube.com/vi/${yt}/hqdefault.jpg`;
    return out;
  }
  if (hostIs(u, 'youtube.com', 'youtu.be')) {
    throw videoError('Lien YouTube non reconnu. Copiez le lien de la vidéo depuis « Partager ».');
  }

  // --- TikTok ---
  if (hostIs(u, 'tiktok.com')) {
    const id = tiktokId(u);
    if (!id) {
      throw videoError(
        'Lien TikTok incomplet. Utilisez le lien complet de la vidéo (…/video/123456789…) et non un lien raccourci.'
      );
    }
    out.source = 'tiktok';
    out.embedUrl = `https://www.tiktok.com/embed/v2/${id}`;
    return out;
  }

  // --- Facebook ---
  if (hostIs(u, 'facebook.com', 'fb.watch')) {
    out.source = 'facebook';
    out.embedUrl =
      'https://www.facebook.com/plugins/video.php?show_text=false&href=' +
      encodeURIComponent(out.url);
    return out;
  }

  // --- Fichier vidéo direct ---
  if (DIRECT_FILE.test(u.pathname)) {
    out.source = 'external';
    return out;
  }

  throw videoError(
    'Lien non pris en charge. Utilisez YouTube, Facebook, TikTok ou un lien direct vers un fichier .mp4.'
  );
}

/**
 * Normalise la liste complète. Lève une erreur 400 lisible si une vidéo est invalide.
 */
function normalizeVideos(list) {
  if (!Array.isArray(list)) return [];
  if (list.length > MAX_VIDEOS) {
    throw videoError(`Maximum ${MAX_VIDEOS} vidéos par bien.`);
  }
  return list.map(normalizeVideo).filter(Boolean);
}

module.exports = { normalizeVideos, normalizeVideo, MAX_VIDEOS };
