import mongoose from 'mongoose';

const { Schema, model } = mongoose;

/**
 * An asset category added by a user, beyond the built-in ones in
 * ASSET_CATEGORY (utils/constants.js), which stay in code. A built-in one
 * appears here only once renamed: a record under its own code holding the new
 * name.
 *
 * `code` is what an asset stores in its `category`, the same way it stores a
 * built-in such as ACCESS_CARD; `name` is the label as it was typed. The code
 * is derived from the name -- upper-cased, every run of spaces or punctuation
 * one underscore -- so "Access card", "access-card" and " ACCESS  CARD " are
 * the same category, and that is how duplicates are refused.
 *
 * Renaming changes `name` only. The code stays, so every asset in the
 * category keeps it.
 */
const assetCategorySchema = new Schema(
  {
    tenantId: { type: Schema.Types.ObjectId, ref: 'Tenant', default: null, index: true },
    code: { type: String, required: true, trim: true, maxlength: 40 },
    name: { type: String, required: true, trim: true, maxlength: 40 },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
  },
  { timestamps: true },
);

assetCategorySchema.index({ tenantId: 1, code: 1 }, { unique: true });

export default model('AssetCategory', assetCategorySchema);
