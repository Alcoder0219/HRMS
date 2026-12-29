import ApiError from '../../utils/ApiError.js';
import { ASSET_CATEGORY, AUDIT_ACTIONS } from '../../utils/constants.js';
import AssetCategory from '../../models/employee/assetCategory.model.js';
import { recordAudit } from '../../helpers/audit.helper.js';

/**
 * Asset categories: the built-in ones (ASSET_CATEGORY, in code) plus those
 * users add from the Add asset form (the AssetCategory collection).
 *
 * An asset stores a category CODE either way -- LAPTOP, ACCESS_CARD, PRINTER --
 * so existing assets are untouched and a new category is used exactly as a
 * built-in one is.
 */

export const NAME_MAX = 40;

/** Matches the code an asset may store: capitals, digits and underscores. */
export const CATEGORY_CODE_PATTERN = /^[\p{Lu}\p{Lo}\p{N}_]{1,40}$/u;

const tenantOf = (req) => req?.user?.tenantId ?? null;

/** "ACCESS_CARD" -> "Access Card": the label the screens already show. */
const labelOf = (code) =>
  code
    .toLowerCase()
    .split('_')
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');

/** Trimmed, with every run of spaces made one. */
export const cleanName = (value) => String(value ?? '').normalize('NFKC').trim().replace(/\s+/g, ' ');

/**
 * The code a name stands for. Case, spacing and punctuation do not count, so
 * "Access card", "access-card" and " ACCESS  CARD " all give ACCESS_CARD.
 */
export const codeFor = (name) =>
  cleanName(name)
    .toUpperCase()
    .replace(/[^\p{L}\p{N}]+/gu, '_')
    .replace(/^_+|_+$/g, '');

const BUILT_IN = Object.values(ASSET_CATEGORY);
const isBuiltIn = (code) => BUILT_IN.includes(code);
const builtIn = (code) => ({ code, name: labelOf(code), builtIn: true });

/**
 * Every category, for the dropdowns: the built-ins in their usual order, the
 * added ones by name, and Other last. Each code appears once.
 */
export const listCategories = async (req) => {
  const added = await AssetCategory.find({ tenantId: tenantOf(req) }).select('code name').sort({ name: 1 }).lean();

  const seen = new Set(BUILT_IN);
  const custom = [];
  for (const category of added) {
    if (seen.has(category.code)) continue;
    seen.add(category.code);
    custom.push({ code: category.code, name: category.name, builtIn: false });
  }

  return [
    ...BUILT_IN.filter((code) => code !== ASSET_CATEGORY.OTHER).map(builtIn),
    ...custom,
    builtIn(ASSET_CATEGORY.OTHER),
  ];
};

/**
 * Adds a category. A name that comes to the same code as an existing category
 * -- built-in or added -- is refused (409), whatever its case or spacing.
 *
 * Inserted only if absent, in one operation, so two people adding the same
 * name at once do not both create it.
 */
export const createCategory = async ({ name }, req) => {
  const clean = cleanName(name);
  if (!clean) throw ApiError.badRequest('Enter a category name');
  if (clean.length > NAME_MAX) throw ApiError.badRequest(`A category name can be at most ${NAME_MAX} characters`);

  const code = codeFor(clean);
  if (!code) throw ApiError.badRequest('A category name needs at least one letter or digit');
  if (code.length > NAME_MAX) throw ApiError.badRequest(`A category name can be at most ${NAME_MAX} characters`);

  if (isBuiltIn(code)) throw ApiError.conflict(`The category "${labelOf(code)}" already exists`);

  const tenantId = tenantOf(req);
  let result;
  try {
    result = await AssetCategory.findOneAndUpdate(
      { tenantId, code },
      { $setOnInsert: { tenantId, code, name: clean, createdBy: req?.user?.id ?? null } },
      { upsert: true, new: true, includeResultMetadata: true, lean: true },
    );
  } catch (error) {
    // The unique index, where it exists, refusing a simultaneous duplicate.
    if (error?.code === 11000) throw ApiError.conflict(`The category "${clean}" already exists`);
    throw error;
  }

  const category = result.value;
  if (result.lastErrorObject?.updatedExisting) {
    throw ApiError.conflict(`The category "${category.name}" already exists`);
  }

  await recordAudit({
    req,
    entity: 'AssetCategory',
    entityId: category._id,
    entityLabel: category.name,
    action: AUDIT_ACTIONS.CREATE,
    changes: [{ field: 'name', from: null, to: category.name }],
  });

  return { code: category.code, name: category.name, builtIn: false };
};

/** Refuses (400) a category that is neither built in nor added. */
export const assertCategoryExists = async (code, req) => {
  if (code === undefined || code === null || isBuiltIn(code)) return;
  const found = await AssetCategory.exists({ tenantId: tenantOf(req), code });
  if (!found) throw ApiError.badRequest('Choose a category from the list');
};

export default { listCategories, createCategory, assertCategoryExists, codeFor, cleanName };
