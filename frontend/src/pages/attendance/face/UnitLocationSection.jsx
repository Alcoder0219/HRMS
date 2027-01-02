import { useCallback, useEffect, useState } from 'react';
import Alert from '@mui/material/Alert';
import Button from '@mui/material/Button';
import Chip from '@mui/material/Chip';
import Link from '@mui/material/Link';
import Stack from '@mui/material/Stack';
import Typography from '@mui/material/Typography';

import DataTable from '@components/common/DataTable.jsx';
import MasterFormDialog from '@pages/organization/components/MasterFormDialog.jsx';
import { useToast } from '@contexts/ToastContext.jsx';
import usePermissions from '@hooks/usePermissions.js';
import organizationService from '@services/modules/organization.service.js';
import { RESOURCES, ACTIONS } from '@utils/permissions.js';
import { faceErrorMessage } from '@utils/faceCapture.js';
import { getRowId } from '@utils/dataGrid.js';

/**
 * Unit Location Configuration: each unit's face attendance location at a
 * glance. Editing opens the same Organization -> Units form (its "Face
 * Attendance Location Settings" section), so there is one place the data lives.
 */

const configured = (unit) =>
  unit.isActive !== false && unit.faceAttendanceEnabled && Number.isFinite(unit.faceLatitude) && Number.isFinite(unit.faceLongitude);

const UnitLocationSection = ({ onChanged }) => {
  const toast = useToast();
  const { can } = usePermissions();
  const canEdit = can(RESOURCES.ORGANIZATION, ACTIONS.UPDATE);
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [editing, setEditing] = useState(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const response = await organizationService.listMaster('units', { limit: 100, sortBy: 'name', sortOrder: 'asc' });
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

  const columns = [
    {
      key: 'name',
      label: 'Unit',
      render: (row) => (
        <Stack>
          <Typography variant="body2" sx={{ fontWeight: 500 }}>
            {row.name}
          </Typography>
          <Typography variant="caption" color="text.secondary">
            {row.code}
          </Typography>
        </Stack>
      ),
    },
    {
      key: 'state',
      label: 'Face attendance',
      render: (row) => {
        if (configured(row)) return <Chip size="small" color="success" label="Enabled" />;
        if (row.faceAttendanceEnabled) return <Chip size="small" color="warning" label="Enabled, no location" />;
        return <Chip size="small" variant="outlined" label="Off" />;
      },
    },
    { key: 'faceLocationName', label: 'Location', render: (row) => row.faceLocationName || '—' },
    {
      key: 'coordinates',
      label: 'Coordinates',
      render: (row) =>
        Number.isFinite(row.faceLatitude) && Number.isFinite(row.faceLongitude) ? (
          <Link
            href={`https://www.openstreetmap.org/?mlat=${row.faceLatitude}&mlon=${row.faceLongitude}#map=18/${row.faceLatitude}/${row.faceLongitude}`}
            target="_blank"
            rel="noopener"
            variant="body2"
          >
            {row.faceLatitude.toFixed(5)}, {row.faceLongitude.toFixed(5)}
          </Link>
        ) : (
          '—'
        ),
    },
    { key: 'radius', label: 'Radius', render: (row) => (row.faceRadiusMetres ? `${row.faceRadiusMetres} m` : '—') },
    {
      key: 'actions',
      label: '',
      align: 'right',
      render: (row) =>
        canEdit ? (
          <Button size="small" onClick={() => setEditing(row)}>
            Configure
          </Button>
        ) : null,
    },
  ];

  return (
    <Stack spacing={2}>
      <Alert severity="info">
        A unit accepts face attendance only when it is enabled and has a location. Employees must be within the unit’s radius. A unit that is
        enabled without a location accepts nothing.
      </Alert>
      <DataTable columns={columns} rows={rows} loading={loading} error={error} onRetry={load} emptyTitle="No units" getKey={(row) => getRowId(row)} />
      {editing && (
        <MasterFormDialog
          open
          master="units"
          record={editing}
          onClose={() => setEditing(null)}
          onSaved={(message) => {
            toast.success(message);
            setEditing(null);
            load();
            onChanged?.();
          }}
        />
      )}
    </Stack>
  );
};

export default UnitLocationSection;
