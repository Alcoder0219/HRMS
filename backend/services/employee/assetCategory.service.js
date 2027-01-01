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

/**
 * Every category, for the dropdowns: the built-ins in their usual order, the
 * added ones by name, and Other last. Each code appears once.
 *
 * A built-in category that has been renamed has a record here under its own
 * code, holding only the new name; its code -- and so every asset in it -- is
 * unchanged.
 */
export const listCategories = async (req) => {
  const stored = await AssetCategory.find({ tenantId: tenantOf(req) }).select('code name').sort({ name: 1 }).lean();

  const renamed = new Map();
  const seen = new Set();
  const custom = [];
  for (const category of stored) {
    if (isBuiltIn(category.code)) {
      if (!renamed.has(category.code)) renamed.set(category.code, category.name);
      continue;
    }
    if (seen.has(category.code)) continue;
    seen.add(category.code);
    custom.push({ code: category.code, name: category.name, builtIn: false });
  }

  const builtIn = (code) => ({ code, name: renamed.get(code) ?? labelOf(code), builtIn: true });

  return [
    ...BUILT_IN.filter((code) => code !== ASSET_CATEGORY.OTHER).map(builtIn),
    ...custom,
    builtIn(ASSET_CATEGORY.OTHER),
  ];
};

/** A typed name, checked and cleaned, with the key duplicates are judged on. */
const checkedName = (name) => {
  const clean = cleanName(name);
  if (!clean) throw ApiError.badRequest('Enter a category name');
  if (clean.length > NAME_MAX) throw ApiError.badRequest(`A category name can be at most ${NAME_MAX} characters`);

  const key = codeFor(clean);
  if (!key) throw ApiError.badRequest('A category name needs at least one letter or digit');
  if (key.length > NAME_MAX) throw ApiError.badRequest(`A category name can be at most ${NAME_MAX} characters`);
  return { clean, key };
};

/**
 * Refuses (409) a name another category already has -- its current name, or
 * the code it was created with (kept when it is renamed, so a new category
 * could not take it). Case, spacing and punctuation do not count.
 */
const assertNameFree = (categories, key, { except = null } = {}) => {
  const clash = categories.find((category) => category.code !== except && (codeFor(category.name) === key || category.code === key));
  if (!clash) return;
  if (codeFor(clash.name) === key) throw ApiError.conflict(`The category "${clash.name}" already exists`);
  throw ApiError.conflict(`That name is taken by the category "${clash.name}"`);
};

/**
 * Adds a category. A name that another category -- built-in or added -- already
 * has is refused (409), whatever its case or spacing.
 *
 * Inserted only if absent, in one operation, so two people adding the same
 * name at once do not both create it.
 */
export const createCategory = async ({ name }, req) => {
  const { clean, key: code } = checkedName(name);

  assertNameFree(await listCategories(req), code);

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

/**
 * Renames a category. Only its name changes: its code -- what every asset in
 * it stores -- stays, so no asset is touched and none loses its category.
 *
 * An added category's record is updated in place. A built-in one gets a
 * record under its own code holding the new name (updated in place on later
 * renames). A name another category has is refused (409).
 */
export const renameCategory = async (code, { name }, req) => {
  const { clean, key } = checkedName(name);

  const categories = await listCategories(req);
  const current = categories.find((category) => category.code === code);
  if (!current) throw ApiError.notFound('No such category');

  assertNameFree(categories, key, { except: code });
  if (clean === current.name) return current;

  const tenantId = tenantOf(req);
  const category = current.builtIn
    ? await AssetCategory.findOneAndUpdate(
        { tenantId, code },
        { $set: { name: clean }, $setOnInsert: { tenantId, code, createdBy: req?.user?.id ?? null } },
        { upsert: true, new: true, lean: true },
      )
    : await AssetCategory.findOneAndUpdate({ tenantId, code }, { $set: { name: clean } }, { new: true, lean: true });

  if (!category) throw ApiError.notFound('No such category');

  await recordAudit({
    req,
    entity: 'AssetCategory',
    entityId: category._id,
    entityLabel: category.name,
    action: AUDIT_ACTIONS.UPDATE,
    changes: [{ field: 'name', from: current.name, to: category.name }],
    metadata: { code },
  });

  return { code, name: category.name, builtIn: current.builtIn };
};

/** Refuses (400) a category that is neither built in nor added. */
export const assertCategoryExists = async (code, req) => {
  if (code === undefined || code === null || isBuiltIn(code)) return;
  const found = await AssetCategory.exists({ tenantId: tenantOf(req), code });
  if (!found) throw ApiError.badRequest('Choose a category from the list');
};

export default { listCategories, createCategory, renameCategory, assertCategoryExists, codeFor, cleanName };
