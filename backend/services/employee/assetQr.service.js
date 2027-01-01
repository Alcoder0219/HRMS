import logger from '../../config/logger.js';
import ApiError from '../../utils/ApiError.js';
import { ASSET_STATUS, AUDIT_ACTIONS } from '../../utils/constants.js';
import Asset from '../../models/employee/asset.model.js';
import Employee from '../../models/employee/employee.model.js';
// Registered for the holder's unit and department names.
import '../../models/organization/unit.model.js';
import '../../models/organization/department.model.js';
import { recordAudit } from '../../helpers/audit.helper.js';
import { QR_TOKEN_PATTERN, verifyUrl, ensureQrToken, ensureQrTokens, replaceQrToken } from '../../helpers/assetQr.helper.js';
import { buildAssetStickerPdf } from '../../helpers/assetStickerPdf.helper.js';
import { MAX_QR_STICKERS } from '../../validators/payroll/settlement.validator.js';
import { assetListFilter, getAsset } from './asset.service.js';
import { listCategories } from './assetCategory.service.js';

const ENTITY = 'Asset';

/**
 * QR asset tracking: every asset's own sticker, and the public page it opens.
 *
 * A sticker carries a random token, never the record's id or code. The token
 * stays with the asset for its life, so the page always shows whoever holds it
 * NOW -- issue, return and reissue change what it shows, not the sticker.
 */

const qrInfo = (asset) => ({
  qrToken: asset?.qrToken ?? null,
  verifyUrl: asset?.qrToken ? verifyUrl(asset.qrToken) : null,
  qrGeneratedAt: asset?.qrGeneratedAt ?? null,
});

/* --------------------------------------------------------------- admin -- */

/**
 * The asset's QR code, for its detail page. Reading never creates one: an
 * asset gets its token when it is issued or its sticker printed. Access is
 * that of the asset itself -- tenant and unit -- via getAsset.
 */
export const getAssetQr = async (assetId, req) => {
  await getAsset(assetId, req);
  return qrInfo(await Asset.findById(assetId).select('+qrToken qrGeneratedAt').lean());
};

/** A new token; every sticker printed with the old one stops working. */
export const regenerateAssetQr = async (assetId, req) => {
  const asset = await getAsset(assetId, req);
  await replaceQrToken(assetId);

  await recordAudit({
    req,
    entity: ENTITY,
    entityId: asset._id,
    entityLabel: `${asset.assetCode} · ${asset.name}`,
    action: AUDIT_ACTIONS.UPDATE,
    // The token is the secret; the log records only that it changed.
    metadata: { qrRegenerated: true },
  });

  return qrInfo(await Asset.findById(assetId).select('+qrToken qrGeneratedAt').lean());
};

const stickerOf = (asset, token) => ({ name: asset.name, assetCode: asset.assetCode, url: verifyUrl(token) });

/** One sticker, on a page of its own size. */
export const buildAssetSticker = async (assetId, req) => {
  const asset = await getAsset(assetId, req);
  const token = await ensureQrToken(asset._id);
  const pdf = await buildAssetStickerPdf([stickerOf(asset, token)], { layout: 'single', title: `QR sticker ${asset.assetCode}` });
  return { pdf, filename: `qr-sticker-${asset.assetCode}.pdf` };
};

/**
 * Stickers for the ticked assets, or for every asset the list's filters match,
 * on A4 sheets in asset-code order. Each is looked up within what the caller
 * may see -- the list's own tenant, unit and active-only rules -- and a ticked
 * asset that is not found is reported, not silently left off the sheet.
 */
export const buildAssetStickers = async ({ assetIds, filters }, req) => {
  let assets;

  if (assetIds) {
    const filter = { ...assetListFilter({}, req), _id: { $in: assetIds } };
    assets = await Asset.find(filter).select('assetCode name').sort({ assetCode: 1 }).lean();
    const missing = assetIds.length - assets.length;
    if (missing > 0) {
      throw ApiError.notFound(
        missing === 1
          ? 'One of the selected assets was not found or is not yours to print. Refresh the list and try again.'
          : `${missing} of the selected assets were not found or are not yours to print. Refresh the list and try again.`,
      );
    }
  } else {
    const filter = assetListFilter(filters ?? {}, req);
    const count = await Asset.countDocuments(filter);
    if (count === 0) throw ApiError.badRequest('No assets match these filters');
    if (count > MAX_QR_STICKERS) {
      throw ApiError.badRequest(`${count} assets match; at most ${MAX_QR_STICKERS} can be printed at once. Narrow the filters first.`);
    }
    assets = await Asset.find(filter).select('assetCode name').sort({ assetCode: 1 }).lean();
  }

  const tokens = await ensureQrTokens(assets.map((asset) => asset._id));
  // Each sticker is built from its own asset's token, looked up by id; a sheet
  // with a sticker missing its token is not printed at all.
  if (assets.some((asset) => !tokens.get(String(asset._id)))) throw new Error('An asset has no QR token');
  const stickers = assets.map((asset) => stickerOf(asset, tokens.get(String(asset._id))));

  const pdf = await buildAssetStickerPdf(stickers, { layout: 'sheet' });
  logger.info('Asset QR stickers printed', { count: stickers.length, by: req.user.id });
  return { pdf, filename: `qr-stickers-${stickers.length}.pdf`, count: stickers.length };
};

/* -------------------------------------------------------------- public -- */

const NOT_FOUND = 'This QR code is not valid or is no longer in use';

const humanize = (code) =>
  String(code ?? '')
    .toLowerCase()
    .split('_')
    .filter(Boolean)
    .map((word) => word[0].toUpperCase() + word.slice(1))
    .join(' ');

const fullName = (employee) => [employee.firstName, employee.middleName, employee.lastName].filter(Boolean).join(' ');

/**
 * What a scanned sticker shows, to anyone, without signing in.
 *
 * Read-only, and only what identifies the item and who it is with: the asset's
 * description and state, the holder's name, employee ID, unit and department,
 * and the other items they currently hold. No cost or recovery value, no
 * contact details, salary or other personal data, and no database ids.
 *
 * An unknown, replaced or malformed token, and an asset taken off the register,
 * all answer the same not-found, so a probe learns nothing about which it was.
 * Only an asset that is ASSIGNED shows a holder: a returned, lost or retired
 * one shows its state and nobody's name.
 */
export const verifyAssetQr = async (token) => {
  if (typeof token !== 'string' || !QR_TOKEN_PATTERN.test(token)) throw ApiError.notFound(NOT_FOUND);

  const asset = await Asset.findOne({ qrToken: token, isActive: true })
    .select('tenantId assetCode name category make model serialNumber condition status currentHolderId')
    .lean();
  if (!asset) throw ApiError.notFound(NOT_FOUND);

  const tenantId = asset.tenantId ?? null;
  const categories = await listCategories({ user: { tenantId } });
  const categoryName = (code) => categories.find((category) => category.code === code)?.name ?? humanize(code);

  let holder = null;
  let holderAssets = [];

  if (asset.status === ASSET_STATUS.ASSIGNED && asset.currentHolderId) {
    const employee = await Employee.findById(asset.currentHolderId)
      .select('firstName middleName lastName employeeCode employeeId unitId departmentId')
      .populate({ path: 'unitId', select: 'name' })
      .populate({ path: 'departmentId', select: 'name' })
      .lean();

    if (employee) {
      const held = await Asset.find({ tenantId, currentHolderId: employee._id, status: ASSET_STATUS.ASSIGNED, isActive: true })
        .select('assetCode name category make model')
        .sort({ assetCode: 1 })
        .lean();

      holder = {
        name: fullName(employee),
        employeeId: employee.employeeId || null,
        employeeCode: employee.employeeCode || null,
        unit: employee.unitId?.name ?? null,
        department: employee.departmentId?.name ?? null,
        assetCount: held.length,
      };
      holderAssets = held.map((item) => ({
        assetCode: item.assetCode,
        name: item.name,
        category: categoryName(item.category),
        make: item.make ?? null,
        model: item.model ?? null,
        scanned: String(item._id) === String(asset._id),
      }));
    }
  }

  return {
    asset: {
      name: asset.name,
      assetCode: asset.assetCode,
      category: categoryName(asset.category),
      make: asset.make ?? null,
      model: asset.model ?? null,
      serialNumber: asset.serialNumber ?? null,
      condition: asset.condition ?? null,
      status: asset.status,
    },
    holder,
    holderAssets,
    checkedAt: new Date().toISOString(),
  };
};

export default { getAssetQr, regenerateAssetQr, buildAssetSticker, buildAssetStickers, verifyAssetQr };
