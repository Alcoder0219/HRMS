import { useCallback, useEffect, useState } from 'react';
import Alert from '@mui/material/Alert';
import Avatar from '@mui/material/Avatar';
import Button from '@mui/material/Button';
import Chip from '@mui/material/Chip';
import MenuItem from '@mui/material/MenuItem';
import Stack from '@mui/material/Stack';
import TextField from '@mui/material/TextField';
import Tooltip from '@mui/material/Tooltip';
import Typography from '@mui/material/Typography';
import PersonIcon from '@mui/icons-material/PersonOutlineOutlined';

import DataTable from '@components/common/DataTable.jsx';
import ConfirmDialog from '@components/feedback/ConfirmDialog.jsx';
import { useToast } from '@contexts/ToastContext.jsx';
import { faceService } from '@services/modules/face.service.js';
import { REGISTRATION_STATUS, faceErrorMessage, percent } from '@utils/faceCapture.js';
import { formatDateTime } from '@utils/format.js';
import { getRowId } from '@utils/dataGrid.js';

/**
 * Registration Approvals (`mode="pending"`) and Registered Employees
 * (`mode="registered"`). No template or photo ever reaches this list; the
 * approver's photo is fetched one at a time, only for pending registrations.
 */

const ReviewPhoto = ({ id }) => {
  const [src, setSrc] = useState(null);
  useEffect(() => {
    let url = null;
    let live = true;
    faceService
      .reviewPhoto(id)
      .then((blob) => {
        if (!live) return;
        url = URL.createObjectURL(blob);
        setSrc(url);
      })
      .catch(() => undefined);
    return () => {
      live = false;
      if (url) URL.revokeObjectURL(url);
    };
  }, [id]);
  return (
    <Avatar variant="rounded" src={src ?? undefined} sx={{ width: 56, height: 56 }} alt="Registration photo">
      <PersonIcon />
    </Avatar>
  );
};

const nameOf = (employee) => [employee?.firstName, employee?.lastName].filter(Boolean).join(' ') || '—';
const userName = (user) => (user ? [user.firstName, user.lastName].filter(Boolean).join(' ') || user.email : '—');

const ACTIONS = {
  approve: { title: 'Approve face registration', confirmLabel: 'Approve', color: 'success', call: 'approve', reason: false, done: 'Registration approved' },
  reject: { title: 'Reject face registration', confirmLabel: 'Reject', color: 'error', call: 'reject', reason: true, done: 'Registration rejected' },
  suspend: { title: 'Suspend face attendance', confirmLabel: 'Suspend', color: 'warning', call: 'suspend', reason: true, done: 'Face attendance suspended' },
  reactivate: { title: 'Reactivate face attendance', confirmLabel: 'Reactivate', color: 'primary', call: 'reactivate', reason: false, done: 'Face attendance reactivated' },
  reRegister: { title: 'Request re-registration', confirmLabel: 'Request', color: 'warning', call: 'requestReRegistration', reason: true, done: 'Re-registration requested' },
  remove: { title: 'Delete face data', confirmLabel: 'Delete', color: 'error', call: 'removeRegistration', reason: true, done: 'Face data deleted' },
};

const MESSAGES = {
  approve: 'The employee will be able to mark attendance by face. The review photo is deleted on approval.',
  reject: 'The face template and photo are deleted. The employee can register again.',
  suspend: 'The employee cannot mark face attendance until reactivated. The template is kept.',
  reactivate: 'The employee can mark face attendance again.',
  reRegister: 'The current face template is deleted now and the employee is asked to register again.',
  remove: 'The face template, any photo and the registration are permanently deleted. Attendance already recorded is kept.',
};

const FaceRegistrationsSection = ({ mode, units = [], onChanged }) => {
  const toast = useToast();
  const pending = mode === 'pending';
  const [rows, setRows] = useState([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [limit, setLimit] = useState(20);
  const [filters, setFilters] = useState({ status: pending ? 'PENDING_APPROVAL' : 'APPROVED,SUSPENDED', unitId: '', search: '' });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [action, setAction] = useState(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const response = await faceService.registrations({ ...filters, page, limit });
      setRows(response.data ?? []);
      setTotal(response.meta?.total ?? 0);
    } catch (rejection) {
      setError(faceErrorMessage(rejection));
    } finally {
      setLoading(false);
    }
  }, [filters, page, limit]);

  useEffect(() => {
    load();
  }, [load]);

  const act = async (note) => {
    const config = ACTIONS[action.kind];
    setBusy(true);
    try {
      await faceService[config.call](getRowId(action.row), note ?? undefined);
      toast.success(config.done);
      setAction(null);
      load();
      onChanged?.();
    } catch (rejection) {
      toast.error(faceErrorMessage(rejection));
    } finally {
      setBusy(false);
    }
  };

  const button = (row, kind, label, color = 'primary') => (
    <Button key={kind} size="small" color={color} onClick={() => setAction({ kind, row })}>
      {label}
    </Button>
  );

  const columns = [
    ...(pending ? [{ key: 'photo', label: 'Photo', width: 72, render: (row) => <ReviewPhoto id={getRowId(row)} /> }] : []),
    {
      key: 'employee',
      label: 'Employee',
      render: (row) => (
        <Stack>
          <Typography variant="body2" sx={{ fontWeight: 500 }}>
            {nameOf(row.employeeId)}
          </Typography>
          <Typography variant="caption" color="text.secondary">
            {row.employeeId?.employeeCode ?? '—'}
          </Typography>
        </Stack>
      ),
    },
    { key: 'unit', label: 'Unit', render: (row) => row.employeeId?.unitId?.name ?? '—' },
    {
      key: 'status',
      label: 'Status',
      render: (row) => (
        <Stack direction="row" spacing={0.5} sx={{ alignItems: 'center' }}>
          <Chip size="small" color={REGISTRATION_STATUS[row.status]?.color} label={REGISTRATION_STATUS[row.status]?.label ?? row.status} />
          {row.reRegistrationRequested && <Chip size="small" variant="outlined" label="Re-register" />}
        </Stack>
      ),
    },
    {
      key: 'mode',
      label: 'Registered',
      render: (row) => (
        <Stack>
          <Typography variant="body2">{row.enrolmentMode === 'ASSISTED' ? `By HR (${userName(row.enrolledBy)})` : 'Self'}</Typography>
          <Typography variant="caption" color="text.secondary">
            {formatDateTime(row.submittedAt)}
          </Typography>
        </Stack>
      ),
    },
    {
      key: 'quality',
      label: 'Liveness',
      render: (row) => (
        <Tooltip title="Anti-spoofing score at registration">
          <span>{percent(row.quality?.livenessScore)}</span>
        </Tooltip>
      ),
    },
    ...(!pending
      ? [
          {
            key: 'reviewed',
            label: 'Reviewed',
            render: (row) => (
              <Stack>
                <Typography variant="body2">{userName(row.reviewedBy)}</Typography>
                <Typography variant="caption" color="text.secondary">
                  {row.reviewedAt ? formatDateTime(row.reviewedAt) : ''}
                  {row.reviewNote ? ` · ${row.reviewNote}` : ''}
                </Typography>
              </Stack>
            ),
          },
        ]
      : []),
    {
      key: 'actions',
      label: '',
      align: 'right',
      render: (row) => (
        <Stack direction="row" spacing={0.5} useFlexGap sx={{ justifyContent: 'flex-end', flexWrap: 'wrap' }}>
          {row.status === 'PENDING_APPROVAL' && [button(row, 'approve', 'Approve', 'success'), button(row, 'reject', 'Reject', 'error')]}
          {row.status === 'APPROVED' && button(row, 'suspend', 'Suspend', 'warning')}
          {row.status === 'SUSPENDED' && button(row, 'reactivate', 'Reactivate')}
          {!pending && row.status !== 'REJECTED' && button(row, 'reRegister', 'Re-register', 'warning')}
          {!pending && button(row, 'remove', 'Delete data', 'error')}
        </Stack>
      ),
    },
  ];

  const config = action ? ACTIONS[action.kind] : null;

  return (
    <Stack spacing={2}>
      <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1.5}>
        {!pending && (
          <TextField
            select
            size="small"
            label="Status"
            value={filters.status}
            onChange={(event) => {
              setPage(1);
              setFilters((previous) => ({ ...previous, status: event.target.value }));
            }}
            sx={{ width: { xs: '100%', sm: 220 } }}
          >
            <MenuItem value="APPROVED,SUSPENDED">Approved and suspended</MenuItem>
            <MenuItem value="APPROVED">Approved</MenuItem>
            <MenuItem value="SUSPENDED">Suspended</MenuItem>
            <MenuItem value="REJECTED">Rejected / re-register</MenuItem>
          </TextField>
        )}
        <TextField
          select
          size="small"
          label="Unit"
          value={filters.unitId}
          onChange={(event) => {
            setPage(1);
            setFilters((previous) => ({ ...previous, unitId: event.target.value }));
          }}
          sx={{ width: { xs: '100%', sm: 220 } }}
        >
          <MenuItem value="">All units</MenuItem>
          {units.map((unit) => (
            <MenuItem key={getRowId(unit)} value={getRowId(unit)}>
              {unit.name}
            </MenuItem>
          ))}
        </TextField>
        <TextField
          size="small"
          label="Search code or name"
          value={filters.search}
          onChange={(event) => {
            setPage(1);
            setFilters((previous) => ({ ...previous, search: event.target.value }));
          }}
          sx={{ width: { xs: '100%', sm: 260 } }}
        />
      </Stack>

      {pending && (
        <Alert severity="info">
          Compare the photo with the employee before approving. The photo is deleted as soon as you approve or reject.
        </Alert>
      )}

      <DataTable
        columns={columns}
        rows={rows}
        loading={loading}
        error={error}
        onRetry={load}
        emptyTitle={pending ? 'No registrations waiting' : 'No registered employees'}
        emptyMessage={pending ? 'New face registrations appear here for approval.' : 'Approved registrations appear here.'}
        page={page}
        limit={limit}
        total={total}
        onPageChange={setPage}
        onLimitChange={(next) => {
          setLimit(next);
          setPage(1);
        }}
      />

      {config && (
        <ConfirmDialog
          open
          title={config.title}
          message={`${nameOf(action.row.employeeId)} (${action.row.employeeId?.employeeCode ?? '—'}). ${MESSAGES[action.kind]}`}
          confirmLabel={config.confirmLabel}
          confirmColor={config.color}
          requireReason={config.reason}
          reasonLabel={action.kind === 'reject' || action.kind === 'reRegister' ? 'Reason (shown to the employee)' : 'Reason'}
          loading={busy}
          onConfirm={act}
          onClose={() => setAction(null)}
        />
      )}
      <Typography variant="caption" color="text.secondary">
        Face templates are stored encrypted and are never shown or exported.
      </Typography>
    </Stack>
  );
};

export default FaceRegistrationsSection;
