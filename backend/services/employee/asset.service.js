import logger from '../../config/logger.js';
import ApiError from '../../utils/ApiError.js';
import { ASSET_STATUS, ASSET_CONDITION, AUDIT_ACTIONS, RESOURCES } from '../../utils/constants.js';
import { buildPagination, buildSort, buildSearch } from '../../utils/queryBuilder.js';
import Asset from '../../models/employee/asset.model.js';
import employeeRepository from '../../repositories/employee/employee.repository.js';
import { recordAudit } from '../../helpers/audit.helper.js';
import { assertCategoryExists } from './assetCategory.service.js';
import { ensureQrToken } from '../../helpers/assetQr.helper.js';
import { allowedEmployeeIds, assertEmployeeAccess, employeeIdAllowed, unitDenied } from '../../helpers/unitScope.helper.js';

const ENTITY = 'Asset';

/**
 * Assets carry no unit of their own; an assigned asset belongs to the unit of
 * the person holding it. A unit-restricted caller can see and act on assets
 * held in their unit and on unassigned stock, and on nothing held elsewhere.
 */
const assertHolderAllowed = (asset, req) => {
  const holder = asset.currentHolderId?._id ?? asset.currentHolderId;
  if (holder && !employeeIdAllowed(req, holder)) {
    throw unitDenied(req, { assetId: String(asset._id) }, 'This asset is held by an employee outside your unit');
  }
};

export const SORTABLE_FIELDS = ['assetCode', 'name', 'category', 'status', 'createdAt'];

/**
 * Company asset register and assignment.
 *
 * Kept deliberately small: it exists so exit settlement can answer "what is
 * still out with this person" authoritatively. A full IT asset-management
 * module (procurement, warranty, depreciation schedules) is separate work.
 */

const nextAssetCode = async (tenantId) => {
  const latest = await Asset.findOne({ tenantId: tenantId ?? null, assetCode: /^AST\d+$/ })
    .sort({ assetCode: -1 })
    .select('assetCode')
    .lean();

  const current = latest ? Number(latest.assetCode.slice(3)) : 0;
  return `AST${String(current + 1).padStart(5, '0')}`;
};

export const createAsset = async (payload, req) => {
  // A built-in category, or one added from the Add asset form.
  await assertCategoryExists(payload.category, req);

  const asset = await Asset.create({
    ...payload,
    tenantId: req.user.tenantId ?? null,
    assetCode: payload.assetCode ?? (await nextAssetCode(req.user.tenantId)),
    // Recovery defaults to the purchase cost only when nothing better is
    // known; charging the original price for a four-year-old laptop is the
    // usual over-recovery mistake, so it is meant to be set explicitly.
    recoveryValue: payload.recoveryValue ?? payload.purchaseCost ?? 0,
    createdBy: req.user.id,
  });

  await recordAudit({
    req,
    entity: ENTITY,
    entityId: asset._id,
    entityLabel: `${asset.assetCode} · ${asset.name}`,
    action: AUDIT_ACTIONS.CREATE,
  });

  return asset;
};

export const assignAsset = async (assetId, { employeeId, assignedOn, condition, remarks }, req) => {
  const asset = await Asset.findById(assetId);
  if (!asset) throw ApiError.notFound('Asset not found');

  if (asset.status === ASSET_STATUS.ASSIGNED) {
    throw ApiError.conflict('This asset is already assigned. Record its return first.');
  }
  if ([ASSET_STATUS.LOST, ASSET_STATUS.RETIRED].includes(asset.status)) {
    throw ApiError.badRequest(`A ${asset.status.toLowerCase()} asset cannot be assigned`);
  }

  const employee = await employeeRepository.findById(employeeId, { populate: false });
  if (!employee) throw ApiError.notFound('Employee not found');
  await assertEmployeeAccess(req, employee.toObject({ depopulate: true }), RESOURCES.PAYROLL);

  asset.assignments.push({
    employeeId: employee._id,
    assignedOn: assignedOn ? new Date(assignedOn) : new Date(),
    assignedBy: req.user.id,
    conditionOnIssue: condition ?? asset.condition ?? ASSET_CONDITION.GOOD,
    remarks: remarks ?? null,
  });

  asset.status = ASSET_STATUS.ASSIGNED;
  asset.currentHolderId = employee._id;
  await asset.save();

  // An issued asset gets its QR token now, if it has none yet; one it already
  // has is kept, so a sticker on it shows the new holder. Not a reason to fail
  // the issue: a token is also given when the sticker is printed.
  try {
    await ensureQrToken(asset._id);
  } catch (error) {
    logger.warn('Asset QR token not given on issue', { assetCode: asset.assetCode, error: error.message });
  }

  await recordAudit({
    req,
    entity: ENTITY,
    entityId: asset._id,
    entityLabel: `${asset.assetCode} · ${asset.name}`,
    action: AUDIT_ACTIONS.UPDATE,
    metadata: { assignedTo: employee.employeeCode },
  });

  logger.info('Asset assigned', { assetCode: asset.assetCode, employee: employee.employeeCode });

  return asset;
};

/**
 * Records a return.
 *
 * A damaged or missing item stays chargeable: the recovery amount is carried
 * on the assignment so the settlement sheet can pick it up even though the
 * asset itself is no longer "assigned".
 */
export const returnAsset = async (assetId, { returnedOn, condition, recoveryAmount, remarks }, req) => {
  const asset = await Asset.findById(assetId);
  if (!asset) throw ApiError.notFound('Asset not found');
  assertHolderAllowed(asset, req);

  const open = asset.assignments.find((entry) => !entry.returnedOn);
  if (!open) throw ApiError.badRequest('This asset is not currently assigned to anyone');

  open.returnedOn = returnedOn ? new Date(returnedOn) : new Date();
  open.returnedTo = req.user.id;
  open.conditionOnReturn = condition ?? ASSET_CONDITION.GOOD;
  open.recoveryAmount = recoveryAmount ?? 0;
  open.remarks = remarks ?? open.remarks;

  const damaged = [ASSET_CONDITION.DAMAGED, ASSET_CONDITION.UNUSABLE].includes(open.conditionOnReturn);

  asset.status = damaged ? ASSET_STATUS.DAMAGED : ASSET_STATUS.AVAILABLE;
  asset.condition = open.conditionOnReturn;
  asset.currentHolderId = null;
  await asset.save();

  await recordAudit({
    req,
    entity: ENTITY,
    entityId: asset._id,
    action: AUDIT_ACTIONS.UPDATE,
    metadata: { returned: true, condition: open.conditionOnReturn, recoveryAmount: open.recoveryAmount },
  });

  return asset;
};

/** Written off as lost; the full recovery value becomes chargeable. */
export const markAssetLost = async (assetId, { recoveryAmount, remarks }, req) => {
  const asset = await Asset.findById(assetId);
  if (!asset) throw ApiError.notFound('Asset not found');
  assertHolderAllowed(asset, req);

  const open = asset.assignments.find((entry) => !entry.returnedOn);
  if (open) {
    open.returnedOn = new Date();
    open.conditionOnReturn = ASSET_CONDITION.UNUSABLE;
    open.recoveryAmount = recoveryAmount ?? asset.recoveryValue;
    open.remarks = remarks ?? 'Reported lost';
  }

  asset.status = ASSET_STATUS.LOST;
  asset.currentHolderId = null;
  await asset.save();

  await recordAudit({
    req,
    entity: ENTITY,
    entityId: asset._id,
    action: AUDIT_ACTIONS.UPDATE,
    metadata: { lost: true, recoveryAmount: recoveryAmount ?? asset.recoveryValue },
  });

  return asset;
};

/** Everything a person still holds -- the exit checklist. */
export const findHeldByEmployee = (employeeId) =>
  Asset.find({ currentHolderId: employeeId, status: ASSET_STATUS.ASSIGNED }).lean();

/** The register's filters, as the list applies them -- and its QR sheet too. */
export const assetListFilter = (query, req) => {
  const filter = { tenantId: req.user.tenantId ?? null, isActive: true };
  if (query.status) filter.status = query.status;
  if (query.category) filter.category = query.category;
  if (query.employeeId) filter.currentHolderId = query.employeeId;

  const search = buildSearch(query.search, ['assetCode', 'name', 'serialNumber']);
  if (search) Object.assign(filter, search);

  // Held in the caller's unit(s), or unassigned. Added under $and so an
  // `employeeId` filter naming someone in another unit returns nothing.
  const allowed = allowedEmployeeIds(req);
  if (allowed) filter.$and = [{ $or: [{ currentHolderId: null }, { currentHolderId: { $in: allowed } }] }];

  return filter;
};

export const listAssets = async (query, req) => {
  const { page, limit, skip } = buildPagination(query);
  const sort = buildSort(query, SORTABLE_FIELDS, { assetCode: 1 });
  const filter = assetListFilter(query, req);

  const [items, total] = await Promise.all([
    Asset.find(filter)
      .sort(sort)
      .skip(skip)
      .limit(limit)
      .populate({ path: 'currentHolderId', select: 'employeeCode employeeId firstName lastName' })
      .lean({ virtuals: true }),
    Asset.countDocuments(filter),
  ]);

  return { items, total, page, limit };
};

export const getAsset = async (assetId, req) => {
  const asset = await Asset.findById(assetId).populate([
    { path: 'currentHolderId', select: 'employeeCode employeeId firstName lastName' },
    { path: 'assignments.employeeId', select: 'employeeCode employeeId firstName lastName' },
  ]);

  if (!asset) throw ApiError.notFound('Asset not found');

  const callerTenant = req.user.tenantId ?? null;
  if (callerTenant !== null && String(asset.tenantId) !== callerTenant) {
    throw ApiError.notFound('Asset not found');
  }
  assertHolderAllowed(asset, req);

  return asset.toObject({ virtuals: true });
};

export default {
  createAsset,
  assignAsset,
  returnAsset,
  markAssetLost,
  findHeldByEmployee,
  listAssets,
  assetListFilter,
  getAsset,
  SORTABLE_FIELDS,
};
