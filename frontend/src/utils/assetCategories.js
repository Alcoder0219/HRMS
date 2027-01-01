/**
 * Asset categories, as the screens need them.
 *
 * The list comes from the server (`GET /payroll/assets/categories`): the
 * built-in categories plus those added from the Add asset form. An asset
 * stores a category CODE (LAPTOP, ACCESS_CARD, PRINTER); `name` is its label.
 * The server decides what is a duplicate; the same rule here only lets the
 * form say so before sending.
 */

/** Mirrors ASSET_CATEGORY in backend/utils/constants.js -- shown until the list loads. */
const BUILT_IN_CODES = ['LAPTOP', 'DESKTOP', 'MOBILE', 'SIM', 'ACCESS_CARD', 'VEHICLE', 'FURNITURE', 'TOOL', 'OTHER'];

/** "ACCESS_CARD" -> "Access Card", as `humanize` shows it. */
const labelOf = (code) =>
  String(code)
    .toLowerCase()
    .split('_')
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');

export const BUILT_IN_ASSET_CATEGORIES = BUILT_IN_CODES.map((code) => ({ code, name: labelOf(code), builtIn: true }));

/** Trimmed, with every run of spaces made one. */
export const cleanCategoryName = (value) => String(value ?? '').normalize('NFKC').trim().replace(/\s+/g, ' ');

/**
 * The code a name stands for -- the server's rule: case, spacing and
 * punctuation do not count, so "Access card" and "access-card" are one.
 */
export const categoryCode = (name) =>
  cleanCategoryName(name)
    .toUpperCase()
    .replace(/[^\p{L}\p{N}]+/gu, '_')
    .replace(/^_+|_+$/g, '');

/**
 * The category a typed name clashes with, or null: one whose current name is
 * the same, or whose code is (a renamed category keeps the code it was created
 * with). `exceptCode` leaves out the category being renamed.
 */
export const findDuplicateCategory = (categories = [], name = '', exceptCode = null) => {
  const code = categoryCode(name);
  if (!code) return null;
  return (
    categories.find(
      (category) => category.code !== exceptCode && (categoryCode(category.name) === code || category.code === code),
    ) ?? null
  );
};

/** The message for a clash found by `findDuplicateCategory`. */
export const duplicateMessage = (duplicate, name) =>
  categoryCode(duplicate.name) === categoryCode(name)
    ? `"${duplicate.name}" already exists`
    : `That name is taken by "${duplicate.name}"`;

/** The label of a stored category code; a code not in the list is shown as before. */
export const categoryLabel = (categories = [], code) => {
  if (!code) return '—';
  return categories.find((category) => category.code === code)?.name ?? labelOf(code);
};

export default { BUILT_IN_ASSET_CATEGORIES, cleanCategoryName, categoryCode, findDuplicateCategory, duplicateMessage, categoryLabel };
