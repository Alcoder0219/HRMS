import { useCallback, useEffect, useState } from 'react';
import Chip from '@mui/material/Chip';
import MenuItem from '@mui/material/MenuItem';
import Stack from '@mui/material/Stack';
import TextField from '@mui/material/TextField';
import Typography from '@mui/material/Typography';

import DataTable from '@components/common/DataTable.jsx';
import EmployeePicker from '@components/common/EmployeePicker.jsx';
import { faceService } from '@services/modules/face.service.js';
import { FAILURE_REASONS, failureLabel, faceErrorMessage, percent } from '@utils/faceCapture.js';
import { formatDateTime } from '@utils/format.js';
import { getRowId } from '@utils/dataGrid.js';

/**
 * Face Attendance History (`mode="history"`) and Failed Verification Logs
 * (`mode="failures"`). Outcomes, places and scores -- never an image or a
 * template, because none is stored with an attempt.
 */

const employeeCell = (row) =>
  row.employeeId ? (
    <Stack>
      <Typography variant="body2" sx={{ fontWeight: 500 }}>
        {[row.employeeId.firstName, row.employeeId.lastName].filter(Boolean).join(' ')}
      </Typography>
      <Typography variant="caption" color="text.secondary">
        {row.employeeId.employeeCode}
      </Typography>
    </Stack>
  ) : (
    <Typography variant="body2" color="text.secondary">
      Unknown
    </Typography>
  );

const deviceCell = (row) => (
  <Stack>
    <Typography variant="body2">{row.kind === 'REGISTRATION' ? 'Registration' : row.deviceType === 'KIOSK' ? 'Kiosk' : 'Mobile'}</Typography>
    {row.kioskId && (
      <Typography variant="caption" color="text.secondary">
        {row.kioskId.name}
      </Typography>
    )}
  </Stack>
);

const distanceCell = (row) => (typeof row.distanceMetres === 'number' ? `${row.distanceMetres} m${row.radiusMetres ? ` / ${row.radiusMetres} m` : ''}` : '—');

const FaceLogSection = ({ mode, units = [], selfOnly = false }) => {
  const failures = mode === 'failures';
  const [rows, setRows] = useState([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [limit, setLimit] = useState(25);
  const [filters, setFilters] = useState({ unitId: '', from: '', to: '', punchType: '', deviceType: '', kind: '', reason: '' });
  const [employee, setEmployee] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);

  const set = (key) => (event) => {
    setPage(1);
    setFilters((previous) => ({ ...previous, [key]: event.target.value }));
  };

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const params = { ...filters, employeeId: employee ? getRowId(employee) : '', page, limit };
      const response = failures ? await faceService.failures(params) : await faceService.history(params);
      setRows(response.data ?? []);
      setTotal(response.meta?.total ?? 0);
    } catch (rejection) {
      setError(faceErrorMessage(rejection));
    } finally {
      setLoading(false);
    }
  }, [failures, filters, employee, page, limit]);

  useEffect(() => {
    load();
  }, [load]);

  const columns = failures
    ? [
        { key: 'time', label: 'Time', render: (row) => formatDateTime(row.createdAt) },
        { key: 'device', label: 'Attempt', render: deviceCell },
        { key: 'employee', label: 'Employee', render: employeeCell },
        { key: 'unit', label: 'Unit', render: (row) => row.unitId?.name ?? '—' },
        { key: 'reason', label: 'Reason', render: (row) => <Chip size="small" color="error" variant="outlined" label={failureLabel(row.reason)} /> },
        {
          key: 'message',
          label: 'Shown to the person',
          render: (row) => (
            <Typography variant="caption" color="text.secondary">
              {row.message ?? '—'}
            </Typography>
          ),
        },
        { key: 'distance', label: 'Distance', render: distanceCell },
        { key: 'scores', label: 'Liveness / match', render: (row) => `${percent(row.scores?.liveness)} / ${percent(row.scores?.match)}` },
      ]
    : [
        { key: 'time', label: 'Time', render: (row) => formatDateTime(row.punchTime ?? row.createdAt) },
        ...(selfOnly ? [] : [{ key: 'employee', label: 'Employee', render: employeeCell }]),
        {
          key: 'punchType',
          label: 'Punch',
          render: (row) => <Chip size="small" color={row.punchType === 'IN' ? 'success' : 'primary'} label={row.punchType === 'IN' ? 'Check-in' : 'Check-out'} />,
        },
        { key: 'unit', label: 'Unit', render: (row) => row.unitId?.name ?? '—' },
        { key: 'device', label: 'Device', render: deviceCell },
        { key: 'distance', label: 'Distance', render: distanceCell },
        { key: 'scores', label: 'Match / liveness', render: (row) => `${percent(row.scores?.match)} / ${percent(row.scores?.liveness)}` },
      ];

  return (
    <Stack spacing={2}>
      <Stack direction="row" spacing={1.5} useFlexGap sx={{ flexWrap: 'wrap' }}>
        {!selfOnly && (
          <TextField select size="small" label="Unit" value={filters.unitId} onChange={set('unitId')} sx={{ width: { xs: '100%', sm: 180 } }}>
            <MenuItem value="">All units</MenuItem>
            {units.map((unit) => (
              <MenuItem key={getRowId(unit)} value={getRowId(unit)}>
                {unit.name}
              </MenuItem>
            ))}
          </TextField>
        )}
        {!selfOnly && (
          <EmployeePicker
            value={employee}
            onChange={(next) => {
              setPage(1);
              setEmployee(next);
            }}
            sx={{ width: { xs: '100%', sm: 260 } }}
          />
        )}
        <TextField size="small" type="date" label="From" value={filters.from} onChange={set('from')} sx={{ width: { xs: '100%', sm: 170 } }} slotProps={{ inputLabel: { shrink: true } }} />
        <TextField size="small" type="date" label="To" value={filters.to} onChange={set('to')} sx={{ width: { xs: '100%', sm: 170 } }} slotProps={{ inputLabel: { shrink: true } }} />
        {!failures && (
          <TextField select size="small" label="Punch" value={filters.punchType} onChange={set('punchType')} sx={{ width: { xs: '100%', sm: 140 } }}>
            <MenuItem value="">All</MenuItem>
            <MenuItem value="IN">Check-in</MenuItem>
            <MenuItem value="OUT">Check-out</MenuItem>
          </TextField>
        )}
        {failures ? (
          <TextField select size="small" label="Attempt" value={filters.kind} onChange={set('kind')} sx={{ width: { xs: '100%', sm: 160 } }}>
            <MenuItem value="">All</MenuItem>
            <MenuItem value="MOBILE">Mobile</MenuItem>
            <MenuItem value="KIOSK">Kiosk</MenuItem>
            <MenuItem value="REGISTRATION">Registration</MenuItem>
          </TextField>
        ) : (
          <TextField select size="small" label="Device" value={filters.deviceType} onChange={set('deviceType')} sx={{ width: { xs: '100%', sm: 140 } }}>
            <MenuItem value="">All</MenuItem>
            <MenuItem value="MOBILE">Mobile</MenuItem>
            <MenuItem value="KIOSK">Kiosk</MenuItem>
          </TextField>
        )}
        {failures && (
          <TextField select size="small" label="Reason" value={filters.reason} onChange={set('reason')} sx={{ width: { xs: '100%', sm: 240 } }}>
            <MenuItem value="">All reasons</MenuItem>
            {Object.entries(FAILURE_REASONS).map(([code, label]) => (
              <MenuItem key={code} value={code}>
                {label}
              </MenuItem>
            ))}
          </TextField>
        )}
      </Stack>

      <DataTable
        columns={columns}
        rows={rows}
        loading={loading}
        error={error}
        onRetry={load}
        emptyTitle={failures ? 'No failed attempts' : 'No face attendance yet'}
        page={page}
        limit={limit}
        total={total}
        onPageChange={setPage}
        onLimitChange={(next) => {
          setLimit(next);
          setPage(1);
        }}
      />
      {failures && (
        <Typography variant="caption" color="text.secondary">
          Failed attempts hold no photos or face data and are deleted automatically after the retention period.
        </Typography>
      )}
    </Stack>
  );
};

export default FaceLogSection;
