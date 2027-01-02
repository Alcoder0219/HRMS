import { useCallback, useEffect, useState } from 'react';
import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Chip from '@mui/material/Chip';
import Dialog from '@mui/material/Dialog';
import DialogActions from '@mui/material/DialogActions';
import DialogContent from '@mui/material/DialogContent';
import DialogTitle from '@mui/material/DialogTitle';
import MenuItem from '@mui/material/MenuItem';
import Stack from '@mui/material/Stack';
import TextField from '@mui/material/TextField';
import Typography from '@mui/material/Typography';
import AddIcon from '@mui/icons-material/AddOutlined';

import DataTable from '@components/common/DataTable.jsx';
import FormDialog from '@components/common/FormDialog.jsx';
import ConfirmDialog from '@components/feedback/ConfirmDialog.jsx';
import { useToast } from '@contexts/ToastContext.jsx';
import { faceService } from '@services/modules/face.service.js';
import { KIOSK_STATUS, failureLabel, faceErrorMessage } from '@utils/faceCapture.js';
import { formatDateTime } from '@utils/format.js';
import { getRowId } from '@utils/dataGrid.js';
import { PATHS } from '@routes/paths.js';

/**
 * Kiosk Management: register a kiosk for a unit, activate it with a one-time
 * code, deactivate / reactivate / revoke it, and see what it has been doing.
 */

const kioskUrl = () => `${window.location.origin}${PATHS.faceKiosk}`;

const ActivationCode = ({ data, onClose }) => (
  <Dialog open onClose={onClose} maxWidth="xs" fullWidth>
    <DialogTitle>Activate the kiosk</DialogTitle>
    <DialogContent>
      <Stack spacing={1.5}>
        <Typography variant="body2">On the kiosk device, open:</Typography>
        <Typography variant="body2" sx={{ fontWeight: 600, wordBreak: 'break-all' }}>
          {kioskUrl()}
        </Typography>
        <Typography variant="body2">and enter:</Typography>
        <Box sx={{ p: 1.5, bgcolor: 'action.hover', borderRadius: 1 }}>
          <Typography variant="body2" color="text.secondary">
            Device code
          </Typography>
          <Typography variant="h6" sx={{ fontFamily: 'monospace' }}>
            {data.kiosk.deviceCode}
          </Typography>
          <Typography variant="body2" color="text.secondary" sx={{ mt: 1 }}>
            Activation code
          </Typography>
          <Typography variant="h5" sx={{ fontFamily: 'monospace', letterSpacing: 3 }}>
            {data.activationCode}
          </Typography>
        </Box>
        <Alert severity="warning">
          The activation code is shown only now and works once, until {formatDateTime(data.activationExpiresAt)}. If it is lost, issue a new one.
        </Alert>
      </Stack>
    </DialogContent>
    <DialogActions>
      <Button onClick={onClose} variant="contained">
        Done
      </Button>
    </DialogActions>
  </Dialog>
);

const Activity = ({ kiosk, onClose }) => {
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  useEffect(() => {
    faceService
      .kioskActivity(getRowId(kiosk))
      .then((response) => setData(response.data))
      .catch((rejection) => setError(faceErrorMessage(rejection)));
  }, [kiosk]);

  return (
    <Dialog open onClose={onClose} maxWidth="md" fullWidth>
      <DialogTitle>
        {kiosk.name} · {kiosk.deviceCode}
      </DialogTitle>
      <DialogContent>
        {error && <Alert severity="error">{error}</Alert>}
        {data && (
          <Stack spacing={1.5}>
            <Stack direction="row" spacing={1}>
              <Chip color="success" label={`Today: ${data.today?.SUCCESS ?? 0} recorded`} />
              <Chip color="error" variant="outlined" label={`Today: ${data.today?.FAILED ?? 0} failed`} />
              <Chip variant="outlined" label={`Last seen: ${data.kiosk.lastSeenAt ? formatDateTime(data.kiosk.lastSeenAt) : 'never'}`} />
            </Stack>
            <DataTable
              columns={[
                { key: 'time', label: 'Time', render: (row) => formatDateTime(row.createdAt) },
                {
                  key: 'employee',
                  label: 'Employee',
                  render: (row) => (row.employeeId ? `${row.employeeId.employeeCode} ${row.employeeId.firstName ?? ''}` : '—'),
                },
                {
                  key: 'outcome',
                  label: 'Outcome',
                  render: (row) =>
                    row.outcome === 'SUCCESS' ? (
                      <Chip size="small" color="success" label={row.punchType === 'IN' ? 'Check-in' : 'Check-out'} />
                    ) : (
                      <Chip size="small" color="error" variant="outlined" label={failureLabel(row.reason)} />
                    ),
                },
              ]}
              rows={data.recent}
              emptyTitle="No activity yet"
            />
          </Stack>
        )}
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose}>Close</Button>
      </DialogActions>
    </Dialog>
  );
};

const KioskManagementSection = ({ units = [] }) => {
  const toast = useToast();
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [form, setForm] = useState(null);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState(null);
  const [code, setCode] = useState(null);
  const [confirm, setConfirm] = useState(null);
  const [activity, setActivity] = useState(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const response = await faceService.kiosks({ limit: 100 });
      setRows(response.data ?? []);
    } catch (rejection) {
      setError(faceErrorMessage(rejection));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const save = async () => {
    setSaving(true);
    setFormError(null);
    try {
      if (form.id) {
        await faceService.updateKiosk(form.id, { name: form.name, unitId: form.unitId });
        toast.success('Kiosk updated');
      } else {
        const response = await faceService.createKiosk({ name: form.name, unitId: form.unitId, deviceCode: form.deviceCode || null });
        setCode(response.data);
      }
      setForm(null);
      load();
    } catch (rejection) {
      setFormError(faceErrorMessage(rejection));
    } finally {
      setSaving(false);
    }
  };

  const run = async () => {
    const { kind, row } = confirm;
    try {
      if (kind === 'code') {
        const response = await faceService.newActivationCode(getRowId(row));
        setCode(response.data);
      } else {
        await faceService[{ deactivate: 'deactivateKiosk', reactivate: 'reactivateKiosk', revoke: 'revokeKiosk' }[kind]](getRowId(row));
        toast.success({ deactivate: 'Kiosk deactivated', reactivate: 'Kiosk reactivated', revoke: 'Kiosk revoked' }[kind]);
      }
      setConfirm(null);
      load();
    } catch (rejection) {
      toast.error(faceErrorMessage(rejection));
    }
  };

  const CONFIRM = {
    code: { title: 'Issue a new activation code', message: 'The device currently using this kiosk will be signed out until it is activated with the new code.', label: 'Issue code', color: 'warning' },
    deactivate: { title: 'Deactivate kiosk', message: 'The kiosk stops accepting attendance until it is reactivated.', label: 'Deactivate', color: 'warning' },
    reactivate: { title: 'Reactivate kiosk', message: 'The kiosk accepts attendance again.', label: 'Reactivate', color: 'primary' },
    revoke: { title: 'Revoke kiosk', message: 'The kiosk is permanently disabled and its credential destroyed. This cannot be undone; register a new kiosk to replace it.', label: 'Revoke', color: 'error' },
  };

  const columns = [
    {
      key: 'name',
      label: 'Kiosk',
      render: (row) => (
        <Stack>
          <Typography variant="body2" sx={{ fontWeight: 500 }}>
            {row.name}
          </Typography>
          <Typography variant="caption" color="text.secondary" sx={{ fontFamily: 'monospace' }}>
            {row.deviceCode}
          </Typography>
        </Stack>
      ),
    },
    {
      key: 'unit',
      label: 'Unit',
      render: (row) => (
        <Stack direction="row" spacing={0.5} sx={{ alignItems: 'center' }}>
          <span>{row.unitId?.name ?? '—'}</span>
          {row.unitConfigured === false && <Chip size="small" color="warning" variant="outlined" label="Location not set" />}
        </Stack>
      ),
    },
    { key: 'status', label: 'Status', render: (row) => <Chip size="small" color={KIOSK_STATUS[row.status]?.color} label={KIOSK_STATUS[row.status]?.label ?? row.status} /> },
    { key: 'lastSeen', label: 'Last seen', render: (row) => (row.lastSeenAt ? formatDateTime(row.lastSeenAt) : '—') },
    {
      key: 'session',
      label: 'Signed in until',
      render: (row) => {
        if (!row.sessionExpiresAt) return '—';
        if (row.sessionExpired) return <Chip size="small" color="warning" variant="outlined" label="Expired — issue a new code" />;
        return formatDateTime(row.sessionExpiresAt);
      },
    },
    {
      key: 'actions',
      label: '',
      align: 'right',
      render: (row) => (
        <Stack direction="row" spacing={0.5} useFlexGap sx={{ justifyContent: 'flex-end', flexWrap: 'wrap' }}>
          <Button size="small" onClick={() => setActivity(row)}>
            Activity
          </Button>
          {row.status !== 'REVOKED' && (
            <>
              <Button size="small" onClick={() => setForm({ id: getRowId(row), name: row.name, unitId: getRowId(row.unitId) })}>
                Edit
              </Button>
              <Button size="small" onClick={() => setConfirm({ kind: 'code', row })}>
                {row.status === 'PENDING_ACTIVATION' ? 'New code' : 'Re-activate device'}
              </Button>
            </>
          )}
          {row.status === 'ACTIVE' && (
            <Button size="small" color="warning" onClick={() => setConfirm({ kind: 'deactivate', row })}>
              Deactivate
            </Button>
          )}
          {row.status === 'INACTIVE' && (
            <Button size="small" onClick={() => setConfirm({ kind: 'reactivate', row })}>
              Reactivate
            </Button>
          )}
          {row.status !== 'REVOKED' && (
            <Button size="small" color="error" onClick={() => setConfirm({ kind: 'revoke', row })}>
              Revoke
            </Button>
          )}
        </Stack>
      ),
    },
  ];

  return (
    <Stack spacing={2}>
      <Stack direction={{ xs: 'column', sm: 'row' }} spacing={2} sx={{ justifyContent: 'space-between', alignItems: { xs: 'stretch', sm: 'center' } }}>
        <Typography variant="body2" color="text.secondary">
          A kiosk is a tablet or laptop fixed at a unit. Employees mark attendance on it by face, without signing in.
        </Typography>
        <Button variant="contained" size="small" startIcon={<AddIcon />} sx={{ flexShrink: 0 }} onClick={() => setForm({ name: '', unitId: '', deviceCode: '' })}>
          Register kiosk
        </Button>
      </Stack>

      <DataTable columns={columns} rows={rows} loading={loading} error={error} onRetry={load} emptyTitle="No kiosks yet" emptyMessage="Register a kiosk to let employees mark attendance at a unit." />

      {form && (
        <FormDialog
          open
          title={form.id ? 'Edit kiosk' : 'Register kiosk'}
          error={formError}
          submitting={saving}
          submitLabel={form.id ? 'Save' : 'Register'}
          disabled={!form.name?.trim() || !form.unitId}
          onSubmit={save}
          onClose={() => setForm(null)}
        >
          <Stack spacing={2} sx={{ pt: 1 }}>
            <TextField size="small" label="Kiosk name" required value={form.name} onChange={(event) => setForm({ ...form, name: event.target.value })} slotProps={{ htmlInput: { maxLength: 120 } }} />
            <TextField select size="small" label="Unit" required value={form.unitId} onChange={(event) => setForm({ ...form, unitId: event.target.value })}>
              {units.map((unit) => (
                <MenuItem key={getRowId(unit)} value={getRowId(unit)}>
                  {unit.name}
                </MenuItem>
              ))}
            </TextField>
            {!form.id && (
              <TextField
                size="small"
                label="Device code (optional)"
                helperText="Leave blank to generate one"
                value={form.deviceCode}
                onChange={(event) => setForm({ ...form, deviceCode: event.target.value.toUpperCase() })}
                slotProps={{ htmlInput: { maxLength: 40 } }}
              />
            )}
          </Stack>
        </FormDialog>
      )}

      {code && <ActivationCode data={code} onClose={() => setCode(null)} />}
      {activity && <Activity kiosk={activity} onClose={() => setActivity(null)} />}
      {confirm && (
        <ConfirmDialog
          open
          title={CONFIRM[confirm.kind].title}
          message={`${confirm.row.name} (${confirm.row.deviceCode}). ${CONFIRM[confirm.kind].message}`}
          confirmLabel={CONFIRM[confirm.kind].label}
          confirmColor={CONFIRM[confirm.kind].color}
          onConfirm={run}
          onClose={() => setConfirm(null)}
        />
      )}
    </Stack>
  );
};

export default KioskManagementSection;
