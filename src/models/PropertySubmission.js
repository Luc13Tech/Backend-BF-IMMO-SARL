const mongoose = require('mongoose');

/**
 * Proposition de bien envoyée par un propriétaire depuis son espace.
 *
 * Cette collection est INDÉPENDANTE de "Property" : une proposition
 * n'apparaît jamais sur le site public et ne modifie aucun bien existant.
 */

const mediaImageSchema = new mongoose.Schema(
  {
    url: { type: String, required: true },
    publicId: { type: String, required: true },
  },
  { _id: false }
);

const mediaVideoSchema = new mongoose.Schema(
  {
    url: { type: String, required: true },
    publicId: { type: String, required: true },
    thumbnail: { type: String, default: '' },
    duration: { type: Number, default: 0 },
  },
  { _id: false }
);

const messageSchema = new mongoose.Schema(
  {
    from: { type: String, enum: ['owner', 'admin'], required: true },
    text: { type: String, required: true, trim: true, maxlength: 2000 },
    adminEmail: { type: String, default: '' },
    readByOwner: { type: Boolean, default: false },
    readByAdmin: { type: Boolean, default: false },
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);

const submissionSchema = new mongoose.Schema(
  {
    owner: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },

    reference: { type: String, unique: true, index: true },

    title: { type: String, required: true, trim: true, maxlength: 140 },
    type: {
      type: String,
      enum: [
        'villa',
        'appartement',
        'maison',
        'immeuble',
        'studio',
        'chambre',
        'terrain',
        'bureau',
        'commerce',
        'hotel',
        'autre',
      ],
      required: true,
    },
    listingType: {
      type: String,
      enum: ['vente', 'location', 'location_nuitee', 'gerance'],
      required: true,
    },

    price: { type: Number, default: 0, min: 0 },
    priceNote: { type: String, default: '', trim: true, maxlength: 120 },

    city: { type: String, default: '', trim: true, maxlength: 80 },
    location: { type: String, required: true, trim: true, maxlength: 200 },

    surface: { type: Number, default: 0, min: 0 },
    bedrooms: { type: Number, default: 0, min: 0 },
    bathrooms: { type: Number, default: 0, min: 0 },
    features: [{ type: String, trim: true, maxlength: 60 }],
    description: { type: String, required: true, trim: true, maxlength: 4000 },
    titleDeed: { type: String, default: '', trim: true, maxlength: 120 }, // titre foncier, bail, etc.

    contactPhone: { type: String, required: true, trim: true, maxlength: 40 },
    contactWhatsapp: { type: String, default: '', trim: true, maxlength: 40 },
    contactEmail: { type: String, default: '', trim: true, lowercase: true, maxlength: 120 },
    preferredContact: {
      type: String,
      enum: ['telephone', 'whatsapp', 'email', 'message'],
      default: 'telephone',
    },

    images: [mediaImageSchema],
    videos: [mediaVideoSchema],

    status: {
      type: String,
      enum: ['nouveau', 'en_cours', 'accepte', 'refuse'],
      default: 'nouveau',
      index: true,
    },
    adminNote: { type: String, default: '', trim: true, maxlength: 2000 },

    messages: [messageSchema],
  },
  { timestamps: true }
);

submissionSchema.index({ createdAt: -1 });

function makeReference() {
  const year = new Date().getFullYear();
  const rand = Math.random().toString(36).slice(2, 7).toUpperCase();
  return `PR-${year}-${rand}`;
}

submissionSchema.pre('validate', async function setReference(next) {
  if (this.reference) return next();
  for (let i = 0; i < 5; i += 1) {
    const candidate = makeReference();
    // eslint-disable-next-line no-await-in-loop
    const exists = await this.constructor.exists({ reference: candidate });
    if (!exists) {
      this.reference = candidate;
      return next();
    }
  }
  this.reference = `${makeReference()}${Date.now().toString(36).slice(-3).toUpperCase()}`;
  return next();
});

module.exports = mongoose.model('PropertySubmission', submissionSchema);
