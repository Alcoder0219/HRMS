import { useEffect, useState } from 'react';
import Button from '@mui/material/Button';
import Grid from '@mui/material/Grid';
import MenuItem from '@mui/material/MenuItem';
import Stack from '@mui/material/Stack';
import TextField from '@mui/material/TextField';
import Typography from '@mui/material/Typography';
import Tooltip from '@mui/material/Tooltip';
import AddIcon from '@mui/icons-material/Add';
import EditIcon from '@mui/icons-material/EditOutlined';

import FormDialog from '@components/common/FormDialog.jsx';
import ImportDialog from '@components/common/ImportDialog.jsx';
import EmployeePicker from '@components/common/EmployeePicker.jsx';
import CurrencyAdornment from '@components/common/CurrencyAdornment.jsx';
import payrollService from '@services/modules/payroll.service.js';
import { humanize } from '@utils/format.js';
import { getRowId, displayName } from '@utils/dataGrid.js';
import { cleanCategoryName, duplicateMessage, findDuplicateCategory } from '@utils/assetCategories.js';
import useAssetCategories from '@hooks/useAssetCategories.js';
import usePermissions from '@hooks/usePermissions.js';
import { RESOURCES, ACTIONS } from '@utils/permissions.js';
import { useToast } from '@contexts/ToastContext.jsx';

/** Mirrors ASSET_CONDITION in backend/utils/constants.js. */
export const ASSET_CONDITIONS = ['NEW', 'GOOD', 'FAIR', 'DAMAGED', 'UNUSABLE'];

const today = () => new Date().toISOString().slice(0, 10);

const EMPTY_ASSET = {
  assetCode: '',
  name: '',
  category: 'LAPTOP',
  serialNumber: '',
  make: '',
  model: '',
  purchaseDate: '',
  purchaseCost: '',
  recoveryValue: '',
  condition: 'NEW',
  notes: '',
};

const CATEGORY_NAME_MAX = 40;

/**
 * Adds an asset category, saved on the server for everyone. The same rule the
 * server applies -- case, spacing and punctuation do not count -- flags a
 * duplicate before it is sent; the server still has the last word.
 */
export const AddAssetCategoryDialog = ({ open, categories = [], onClose, onSaved }) => {
  const [name, setName] = useState('');
  const [error, setError] = useState(null);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (open) {
      setName('');
      setError(null);
    }
  }, [open]);

  const clean = cleanCategoryName(name);
  const duplicate = clean ? findDuplicateCategory(categories, clean) : null;
  const tooLong = clean.length > CATEGORY_NAME_MAX;
  const fieldError = duplicate
    ? duplicateMessage(duplicate, clean)
    : tooLong
      ? `At most ${CATEGORY_NAME_MAX} characters`
      : null;

  const handleSubmit = async () => {
    if (!clean || fieldError) return;
    setSubmitting(true);
    setError(null);
    try {
      const response = await payrollService.createAssetCategory({ name: clean });
      onSaved(response.data);
    } catch (rejection) {
      setError(rejection?.message ?? 'The category could not be saved');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <FormDialog
      open={open}
      title="Add category"
      error={error}
      submitting={submitting}
      submitLabel="Save"
      disabled={!clean || Boolean(fieldError)}
      onSubmit={handleSubmit}
      onClose={onClose}
      maxWidth="xs"
    >
      <TextField
        label="Category Name"
        value={name}
        onChange={(event) => setName(event.target.value)}
        fullWidth
        required
        autoFocus
        error={Boolean(fieldError)}
        helperText={fieldError ?? 'For example Printer, Monitor or Router'}
        slotProps={{ htmlInput: { maxLength: CATEGORY_NAME_MAX + 10 } }}
        sx={{ mt: 0.5 }}
      />
    </FormDialog>
  );
};

/**
 * Renames an existing asset category. Only its name changes: the category
 * keeps its code, so every asset in it stays in it. Duplicates are flagged
 * before sending by the server's own rule; the server has the last word.
 */
export const EditAssetCategoryDialog = ({ open, categories = [], initialCode = null, onClose, onSaved }) => {
  const [code, setCode] = useState('');
  const [name, setName] = useState('');
  const [error, setError] = useState(null);
  const [submitting, setSubmitting] = useState(false);

  // On opening, the category chosen in the asset form, under its current name.
  useEffect(() => {
    if (!open) return;
    const start = categories.find((category) => category.code === initialCode) ?? categories[0] ?? null;
    setCode(start?.code ?? '');
    setName(start?.name ?? '');
    setError(null);
    // Only when the dialog opens: a later list refresh must not undo typing.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const current = categories.find((category) => category.code === code) ?? null;
  const clean = cleanCategoryName(name);
  const duplicate = clean ? findDuplicateCategory(categories, clean, code) : null;
  const fieldError = !clean
    ? 'Enter a category name'
    : duplicate
      ? duplicateMessage(duplicate, clean)
      : clean.length > CATEGORY_NAME_MAX
        ? `At most ${CATEGORY_NAME_MAX} characters`
        : null;
  const unchanged = Boolean(current) && clean === current.name;

  const handleSubmit = async () => {
    if (!current || fieldError || unchanged) return;
    setSubmitting(true);
    setError(null);
    try {
      const response = await payrollService.renameAssetCategory(current.code, { name: clean });
      onSaved(response.data, current.name);
    } catch (rejection) {
      setError(rejection?.message ?? 'The category could not be saved');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <FormDialog
      open={open}
      title="Edit category"
      error={error}
      submitting={submitting}
      submitLabel="Save"
      disabled={!current || Boolean(fieldError) || unchanged}
      onSubmit={handleSubmit}
      onClose={onClose}
      maxWidth="xs"
    >
      <Stack spacing={2} sx={{ pt: 0.5 }}>
        <TextField
          select
          label="Category"
          value={code}
          onChange={(event) => {
            const next = categories.find((category) => category.code === event.target.value);
            setCode(event.target.value);
            setName(next?.name ?? '');
          }}
          fullWidth
        >
          {categories.map((category) => (
            <MenuItem key={category.code} value={category.code}>
              {category.name}
            </MenuItem>
          ))}
        </TextField>
        <TextField
          label="Category Name"
          value={name}
          onChange={(event) => setName(event.target.value)}
          fullWidth
          required
          autoFocus
          error={Boolean(fieldError)}
          helperText={fieldError ?? 'Assets in this category keep it under the new name'}
          slotProps={{ htmlInput: { maxLength: CATEGORY_NAME_MAX + 10 } }}
        />
      </Stack>
    </FormDialog>
  );
};

/**
 * Add an item to the asset register.
 *
 * `assetCode` is optional -- the server generates one when it is left blank,
 * and duplicating that rule in the browser would let the two drift.
 */
export const AssetFormDialog = ({ open, onClose, onSaved }) => {
  const [form, setForm] = useState(EMPTY_ASSET);
  const [error, setError] = useState(null);
  const [submitting, setSubmitting] = useState(false);
  // Optional: who the new asset is issued to. Left empty, it goes into stock.
  const [employee, setEmployee] = useState(null);
  // Required fields the user has left, so their message shows only once visited.
  const [touched, setTouched] = useState({});
  // Categories from the server: the built-in ones plus any added.
  const { categories, reload: reloadCategories } = useAssetCategories({ enabled: open });
  const [addingCategory, setAddingCategory] = useState(false);
  const [editingCategory, setEditingCategory] = useState(false);
  const toast = useToast();
  // Renaming a category needs the same permission as changing an asset.
  const { can } = usePermissions();
  const canEditCategories = can(RESOURCES.PAYROLL, ACTIONS.UPDATE);

  const handleCategoryRenamed = async (category, previousName) => {
    setEditingCategory(false);
    // The code is unchanged, so the form's choice stays; only its label moves.
    await reloadCategories();
    toast.success(`Category "${previousName}" renamed to "${category?.name ?? ''}"`);
  };

  const handleCategoryAdded = async (category) => {
    setAddingCategory(false);
    await reloadCategories();
    if (category?.code) setForm((previous) => ({ ...previous, category: category.code }));
    toast.success(`Category "${category?.name ?? ''}" added`);
  };

  useEffect(() => {
    if (open) {
      setForm(EMPTY_ASSET);
      setError(null);
      setEmployee(null);
      setTouched({});
    }
  }, [open]);

  const set = (field) => (event) => setForm((previous) => ({ ...previous, [field]: event.target.value }));

  /** Make, Model, Serial Number and Issue Date are required; spaces alone do not count. */
  const REQUIRED = { make: 'Make', model: 'Model', serialNumber: 'Serial number', purchaseDate: 'Issue Date' };
  const missing = Object.keys(REQUIRED).filter((field) => !form[field].trim());
  const requiredProps = (field) => {
    const showError = touched[field] && missing.includes(field);
    return {
      required: true,
      onBlur: () => setTouched((previous) => ({ ...previous, [field]: true })),
      error: showError,
      helperText: showError ? `${REQUIRED[field]} is required` : undefined,
    };
  };

  const handleSubmit = async () => {
    if (missing.length) {
      setTouched(Object.fromEntries(Object.keys(REQUIRED).map((field) => [field, true])));
      setError(`${missing.map((field) => REQUIRED[field]).join(', ')} ${missing.length === 1 ? 'is' : 'are'} required`);
      return;
    }
    setSubmitting(true);
    setError(null);

    let created = null;
    try {
      // Empty strings are dropped rather than sent: the validator allows null
      // for the optional fields but rejects an empty date.
      const response = await payrollService.createAsset({
        ...(form.assetCode.trim() ? { assetCode: form.assetCode.trim().toUpperCase() } : {}),
        name: form.name.trim(),
        category: form.category,
        serialNumber: form.serialNumber.trim(),
        make: form.make.trim(),
        model: form.model.trim(),
        ...(form.purchaseDate ? { purchaseDate: form.purchaseDate } : {}),
        purchaseCost: Number(form.purchaseCost) || 0,
        recoveryValue: Number(form.recoveryValue) || 0,
        condition: form.condition,
        notes: form.notes.trim() || null,
      });
      created = response.data ?? null;

      if (!employee) {
        onSaved('Asset added to the register');
        return;
      }

      /**
       * Issued through the same endpoint as the Issue button (and as the
       * Excel import does): the assignment record, the ASSIGNED status and the
       * holder's employee reference are written exactly as they are there.
       */
      await payrollService.assignAsset(getRowId(created), {
        employeeId: getRowId(employee),
        condition: form.condition,
      });
      onSaved(`${created?.assetCode ?? 'Asset'} added and issued to ${displayName(employee)}`);
    } catch (rejection) {
      if (created) {
        // The asset exists; saving again would add it twice. Close, and say so.
        onSaved(
          `${created.assetCode ?? 'Asset'} added, but not issued: ${rejection?.message ?? 'the issue failed'}. Issue it from the register.`,
          'warning',
        );
        return;
      }
      setError(rejection?.message ?? 'The asset could not be saved');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <>
    <FormDialog
      open={open}
      title="Add asset"
      subtitle="Company property that can be issued to an employee"
      error={error}
      submitting={submitting}
      submitLabel="Add asset"
      disabled={form.name.trim().length < 2}
      onSubmit={handleSubmit}
      onClose={onClose}
      maxWidth="md"
    >
      <Grid container spacing={2} sx={{ pt: 0.5 }}>
        <Grid size={{ xs: 12, sm: 8 }}>
          <TextField label="Name" value={form.name} onChange={set('name')} fullWidth required autoFocus />
        </Grid>

        <Grid size={{ xs: 12, sm: 4 }}>
          <TextField
            label="Asset code"
            value={form.assetCode}
            onChange={set('assetCode')}
            fullWidth
            helperText="Leave blank to generate"
          />
        </Grid>

        {/* Wider than the other cells: the Category field shares its row with two buttons. */}
        <Grid size={{ xs: 12, sm: 6 }}>
          {/* Stretch: the button takes the field's own height, whatever the density. */}
          <Stack direction="row" spacing={1} sx={{ alignItems: 'stretch' }}>
            <TextField
              select
              label="Category"
              value={form.category}
              onChange={set('category')}
              fullWidth
              sx={{ minWidth: 0 }}
            >
              {categories.map((category) => (
                <MenuItem key={category.code} value={category.code}>
                  {category.name}
                </MenuItem>
              ))}
            </TextField>
            <Button
              variant="outlined"
              startIcon={<AddIcon />}
              onClick={() => setAddingCategory(true)}
              sx={{ flexShrink: 0, whiteSpace: 'nowrap' }}
            >
              Add Category
            </Button>
            {canEditCategories && (
              <Tooltip title="Edit category">
                <Button
                  variant="outlined"
                  aria-label="Edit category"
                  onClick={() => setEditingCategory(true)}
                  sx={{ flexShrink: 0, minWidth: 0, px: 1.25 }}
                >
                  <EditIcon fontSize="small" />
                </Button>
              </Tooltip>
            )}
          </Stack>
        </Grid>

        <Grid size={{ xs: 12, sm: 3 }}>
          <TextField label="Make" value={form.make} onChange={set('make')} fullWidth {...requiredProps('make')} />
        </Grid>

        <Grid size={{ xs: 12, sm: 3 }}>
          <TextField label="Model" value={form.model} onChange={set('model')} fullWidth {...requiredProps('model')} />
        </Grid>

        <Grid size={{ xs: 12, sm: 6 }}>
          <TextField
            label="Serial number"
            value={form.serialNumber}
            onChange={set('serialNumber')}
            fullWidth
            {...requiredProps('serialNumber')}
          />
        </Grid>

        <Grid size={{ xs: 12, sm: 6 }}>
          <TextField
            select
            label="Condition"
            value={form.condition}
            onChange={set('condition')}
            fullWidth
          >
            {ASSET_CONDITIONS.map((condition) => (
              <MenuItem key={condition} value={condition}>
                {humanize(condition)}
              </MenuItem>
            ))}
          </TextField>
        </Grid>

        <Grid size={{ xs: 12, sm: 4 }}>
          <TextField
            label="Issue Date"
            type="date"
            value={form.purchaseDate}
            onChange={set('purchaseDate')}
            fullWidth
            {...requiredProps('purchaseDate')}
            slotProps={{ inputLabel: { shrink: true } }}
          />
        </Grid>

        <Grid size={{ xs: 12, sm: 4 }}>
          <TextField
            label="Purchase cost"
            type="number"
            value={form.purchaseCost}
            onChange={set('purchaseCost')}
            fullWidth
            slotProps={{
              input: {
                startAdornment: <CurrencyAdornment />,
                inputProps: { min: 0 },
              },
            }}
          />
        </Grid>

        <Grid size={{ xs: 12, sm: 4 }}>
          <TextField
            label="Recovery value"
            type="number"
            value={form.recoveryValue}
            onChange={set('recoveryValue')}
            fullWidth
            helperText="Charged on exit if not returned"
            slotProps={{
              input: {
                startAdornment: <CurrencyAdornment />,
                inputProps: { min: 0 },
              },
            }}
          />
        </Grid>

        <Grid size={12}>
          <TextField label="Notes" value={form.notes} onChange={set('notes')} fullWidth multiline rows={2} />
        </Grid>

        {/* ------------------------------------------------ employee details */}
        <Grid size={12}>
          <Typography variant="subtitle2">Employee details</Typography>
          <Typography variant="caption" color="text.secondary">
            Optional. Choose an employee to issue the asset to them now; leave empty to add it to stock.
          </Typography>
        </Grid>

        <Grid size={12}>
          <EmployeePicker
            value={employee}
            onChange={setEmployee}
            label="Employee"
            placeholder="Search by name, Employee Code or Employee ID"
            size="medium"
          />
        </Grid>

        {employee && (
          <>
            {[
              { label: 'Employee Code', value: employee.employeeCode, size: 4 },
              { label: 'Employee Name', value: displayName(employee), size: 8 },
              { label: 'Employee ID', value: employee.employeeId, size: 4 },
              { label: 'Unit', value: employee.unitId?.name, size: 4 },
              { label: 'Department', value: employee.departmentId?.name, size: 4 },
            ].map((field) => (
              <Grid key={field.label} size={{ xs: 12, sm: field.size }}>
                <TextField
                  label={field.label}
                  value={field.value || '—'}
                  fullWidth
                  slotProps={{ input: { readOnly: true } }}
                />
              </Grid>
            ))}
          </>
        )}
      </Grid>
    </FormDialog>

    {/*
      A sibling, not a child: React carries events up through portals, so a
      Save inside the asset form would submit the asset form too.
    */}
    <AddAssetCategoryDialog
      open={addingCategory}
      categories={categories}
      onClose={() => setAddingCategory(false)}
      onSaved={handleCategoryAdded}
    />
    <EditAssetCategoryDialog
      open={editingCategory}
      categories={categories}
      initialCode={form.category}
      onClose={() => setEditingCategory(false)}
      onSaved={handleCategoryRenamed}
    />
    </>
  );
};

/** Issue an available asset to someone. */
export const AssetAssignDialog = ({ open, asset, onClose, onSaved }) => {
  const [employee, setEmployee] = useState(null);
  const [form, setForm] = useState({ assignedOn: today(), condition: 'GOOD', remarks: '' });
  const [error, setError] = useState(null);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (open) {
      setEmployee(null);
      setForm({ assignedOn: today(), condition: asset?.condition ?? 'GOOD', remarks: '' });
      setError(null);
    }
  }, [open, asset]);

  const set = (field) => (event) => setForm((previous) => ({ ...previous, [field]: event.target.value }));

  const handleSubmit = async () => {
    setSubmitting(true);
    setError(null);

    try {
      await payrollService.assignAsset(getRowId(asset), {
        employeeId: getRowId(employee),
        assignedOn: form.assignedOn,
        condition: form.condition,
        remarks: form.remarks.trim() || null,
      });

      onSaved(`${asset.name} issued to ${displayName(employee)}`);
    } catch (rejection) {
      setError(rejection?.message ?? 'The asset could not be assigned');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <FormDialog
      open={open}
      title="Issue asset"
      subtitle={asset ? `${asset.assetCode} — ${asset.name}` : ''}
      error={error}
      submitting={submitting}
      submitLabel="Issue"
      disabled={!employee}
      onSubmit={handleSubmit}
      onClose={onClose}
    >
      <Grid container spacing={2} sx={{ pt: 0.5 }}>
        <Grid size={12}>
          <EmployeePicker value={employee} onChange={setEmployee} label="Issue to" size="medium" required />
        </Grid>

        <Grid size={{ xs: 12, sm: 6 }}>
          <TextField
            label="Issued on"
            type="date"
            value={form.assignedOn}
            onChange={set('assignedOn')}
            fullWidth
            slotProps={{ inputLabel: { shrink: true } }}
          />
        </Grid>

        <Grid size={{ xs: 12, sm: 6 }}>
          <TextField select label="Condition on issue" value={form.condition} onChange={set('condition')} fullWidth>
            {ASSET_CONDITIONS.map((condition) => (
              <MenuItem key={condition} value={condition}>
                {humanize(condition)}
              </MenuItem>
            ))}
          </TextField>
        </Grid>

        <Grid size={12}>
          <TextField label="Remarks" value={form.remarks} onChange={set('remarks')} fullWidth multiline rows={2} />
        </Grid>
      </Grid>
    </FormDialog>
  );
};

/** Take an asset back, optionally recovering a cost for damage. */
export const AssetReturnDialog = ({ open, asset, onClose, onSaved }) => {
  const [form, setForm] = useState({ returnedOn: today(), condition: 'GOOD', recoveryAmount: '', remarks: '' });
  const [error, setError] = useState(null);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (open) {
      setForm({ returnedOn: today(), condition: 'GOOD', recoveryAmount: '', remarks: '' });
      setError(null);
    }
  }, [open]);

  const set = (field) => (event) => setForm((previous) => ({ ...previous, [field]: event.target.value }));

  const handleSubmit = async () => {
    setSubmitting(true);
    setError(null);

    try {
      await payrollService.returnAsset(getRowId(asset), {
        returnedOn: form.returnedOn,
        condition: form.condition,
        recoveryAmount: Number(form.recoveryAmount) || 0,
        remarks: form.remarks.trim() || null,
      });

      onSaved(`${asset.name} returned to stock`);
    } catch (rejection) {
      setError(rejection?.message ?? 'The return could not be recorded');
    } finally {
      setSubmitting(false);
    }
  };

  const damaged = ['DAMAGED', 'UNUSABLE'].includes(form.condition);

  return (
    <FormDialog
      open={open}
      title="Return asset"
      subtitle={asset ? `${asset.assetCode} — ${asset.name}` : ''}
      error={error}
      submitting={submitting}
      submitLabel="Record return"
      onSubmit={handleSubmit}
      onClose={onClose}
    >
      <Grid container spacing={2} sx={{ pt: 0.5 }}>
        <Grid size={{ xs: 12, sm: 6 }}>
          <TextField
            label="Returned on"
            type="date"
            value={form.returnedOn}
            onChange={set('returnedOn')}
            fullWidth
            slotProps={{ inputLabel: { shrink: true } }}
          />
        </Grid>

        <Grid size={{ xs: 12, sm: 6 }}>
          <TextField select label="Condition on return" value={form.condition} onChange={set('condition')} fullWidth>
            {ASSET_CONDITIONS.map((condition) => (
              <MenuItem key={condition} value={condition}>
                {humanize(condition)}
              </MenuItem>
            ))}
          </TextField>
        </Grid>

        <Grid size={12}>
          <TextField
            label="Recovery amount"
            type="number"
            value={form.recoveryAmount}
            onChange={set('recoveryAmount')}
            fullWidth
            helperText={
              damaged
                ? 'Deducted from the final settlement if the employee is exiting'
                : 'Usually zero for an undamaged return'
            }
            slotProps={{
              input: {
                startAdornment: <CurrencyAdornment />,
                inputProps: { min: 0 },
              },
            }}
          />
        </Grid>

        <Grid size={12}>
          <TextField label="Remarks" value={form.remarks} onChange={set('remarks')} fullWidth multiline rows={2} />
        </Grid>
      </Grid>
    </FormDialog>
  );
};

/** Write an asset off as lost. Approval-grade on the server. */
export const AssetLostDialog = ({ open, asset, onClose, onSaved }) => {
  const [form, setForm] = useState({ recoveryAmount: '', remarks: '' });
  const [error, setError] = useState(null);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (open) {
      setForm({ recoveryAmount: String(asset?.recoveryValue ?? ''), remarks: '' });
      setError(null);
    }
  }, [open, asset]);

  const set = (field) => (event) => setForm((previous) => ({ ...previous, [field]: event.target.value }));

  const handleSubmit = async () => {
    setSubmitting(true);
    setError(null);

    try {
      await payrollService.markAssetLost(getRowId(asset), {
        recoveryAmount: Number(form.recoveryAmount) || 0,
        remarks: form.remarks.trim() || null,
      });

      onSaved(`${asset.name} written off`);
    } catch (rejection) {
      setError(rejection?.message ?? 'The write-off could not be recorded');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <FormDialog
      open={open}
      title="Write off as lost"
      subtitle={asset ? `${asset.assetCode} — ${asset.name}` : ''}
      error={error}
      submitting={submitting}
      submitLabel="Write off"
      submitColor="error"
      onSubmit={handleSubmit}
      onClose={onClose}
    >
      <Typography variant="body2" color="text.secondary" sx={{ mb: 2 }}>
        The asset leaves the available register. Any recovery amount is charged to the holder&apos;s final
        settlement.
      </Typography>

      <Grid container spacing={2}>
        <Grid size={12}>
          <TextField
            label="Recovery amount"
            type="number"
            value={form.recoveryAmount}
            onChange={set('recoveryAmount')}
            fullWidth
            slotProps={{
              input: {
                startAdornment: <CurrencyAdornment />,
                inputProps: { min: 0 },
              },
            }}
          />
        </Grid>

        <Grid size={12}>
          <TextField label="Remarks" value={form.remarks} onChange={set('remarks')} fullWidth multiline rows={2} />
        </Grid>
      </Grid>
    </FormDialog>
  );
};

/**
 * Bulk import into the register: the shared validate-then-import dialog with
 * the asset template and endpoint. Every row goes through the same server-side
 * create (and, with Issue To, issue) as the dialogs above.
 */
export const AssetImportDialog = ({ open, onClose, onImported }) => (
  <ImportDialog
    open={open}
    title="Import assets"
    templateName="asset-import-template.xlsx"
    importLabel="Import assets"
    description={
      <>
        Download the template and fill in the <strong>Assets</strong> sheet, one asset per row. Only{' '}
        <strong>Name</strong> is required. Category and Condition must be one of the listed values, and Asset
        Code (blank to generate) and Serial Number must not already exist. Put an Employee Code in{' '}
        <strong>Issue To</strong> to issue the asset straight away; otherwise it is added in stock. The{' '}
        <strong>Instructions</strong> sheet lists every rule and an example. Validate first: rows with errors
        are listed by row number and are not imported.
      </>
    }
    onTemplate={() => payrollService.downloadAssetTemplate()}
    onImport={(file, dryRun) => payrollService.importAssets(file, dryRun)}
    onClose={onClose}
    onImported={onImported}
  />
);

export default { AssetFormDialog, AssetAssignDialog, AssetReturnDialog, AssetLostDialog, AssetImportDialog };
