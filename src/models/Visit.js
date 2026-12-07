const mongoose = require('mongoose');

/**
 * Une page vue sur le site public (statistiques de l'administration).
 *
 * Respect de la vie privée : aucune adresse IP, aucun nom, aucun e-mail.
 * Seul un identifiant anonyme généré par le navigateur du visiteur est stocké.
 * Les visites ne sont jamais supprimées automatiquement.
 */
const visitSchema = new mongoose.Schema(
  {
    visitorId: { type: String, required: true, maxlength: 64 },
    sessionId: { type: String, default: '', maxlength: 64 },
    path: { type: String, required: true, maxlength: 300 },
    // true = première page de la session (sert à mesurer la provenance du trafic)
    entry: { type: Boolean, default: false },
    source: { type: String, default: 'Direct', maxlength: 40 },
    device: { type: String, enum: ['mobile', 'tablet', 'desktop'], default: 'desktop' },
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);

visitSchema.index({ createdAt: -1 });
visitSchema.index({ visitorId: 1, createdAt: -1 });
visitSchema.index({ path: 1, createdAt: -1 });

module.exports = mongoose.model('Visit', visitSchema);
