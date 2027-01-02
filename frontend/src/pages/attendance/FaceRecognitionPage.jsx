import { useCallback, useEffect, useMemo, useState } from 'react';
import { Navigate, useNavigate, useParams } from 'react-router-dom';
import Badge from '@mui/material/Badge';
import Box from '@mui/material/Box';
import Paper from '@mui/material/Paper';
import Tab from '@mui/material/Tab';
import Tabs from '@mui/material/Tabs';

import PageHeader from '@components/common/PageHeader.jsx';
import { LoadingState, ErrorState } from '@components/common/StateBlock.jsx';
import usePermissions from '@hooks/usePermissions.js';
import { faceService } from '@services/modules/face.service.js';
import organizationService from '@services/modules/organization.service.js';
import { RESOURCES, ACTIONS } from '@utils/permissions.js';
import { faceErrorMessage } from '@utils/faceCapture.js';
import { PATHS } from '@routes/paths.js';

import FaceAttendanceSection from './face/FaceAttendanceSection.jsx';
import FaceRegistrationSection from './face/FaceRegistrationSection.jsx';
import FaceRegistrationsSection from './face/FaceRegistrationsSection.jsx';
import KioskManagementSection from './face/KioskManagementSection.jsx';
import UnitLocationSection from './face/UnitLocationSection.jsx';
import FaceLogSection from './face/FaceLogSection.jsx';

/**
 * Attendance -> Face Recognition. One page, eight sections, each shown only to
 * those allowed to use it -- the server enforces the same rules on every call.
 *
 * Administration needs attendance approve AND update (HR, company admins):
 * the same pair the API requires.
 */

const SECTIONS = [
  { key: 'attendance', label: 'Face Attendance', need: 'create' },
  { key: 'registration', label: 'Employee Face Registration', need: 'create' },
  { key: 'approvals', label: 'Registration Approvals', need: 'admin' },
  { key: 'registered', label: 'Registered Employees', need: 'admin' },
  { key: 'kiosks', label: 'Kiosk Management', need: 'admin' },
  { key: 'units', label: 'Unit Location Configuration', need: 'admin' },
  { key: 'history', label: 'Face Attendance History', need: 'read' },
  { key: 'failures', label: 'Failed Verification Logs', need: 'admin' },
];

export const faceSectionPath = (key) => PATHS.faceAttendanceSection.replace(':section', key);

const FaceRecognitionPage = () => {
  const { section } = useParams();
  const navigate = useNavigate();
  const { can } = usePermissions();

  const grants = useMemo(
    () => ({
      read: can(RESOURCES.ATTENDANCE, ACTIONS.READ),
      create: can(RESOURCES.ATTENDANCE, ACTIONS.CREATE),
      admin: can(RESOURCES.ATTENDANCE, ACTIONS.APPROVE) && can(RESOURCES.ATTENDANCE, ACTIONS.UPDATE),
      approve: can(RESOURCES.ATTENDANCE, ACTIONS.APPROVE),
    }),
    [can],
  );
  const visible = SECTIONS.filter((entry) => grants[entry.need]);

  const [status, setStatus] = useState(null);
  const [units, setUnits] = useState([]);
  const [pending, setPending] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);

  const refresh = useCallback(async () => {
    setError(null);
    try {
      const [me, unitList, counts] = await Promise.all([
        faceService.me(),
        organizationService.units().catch(() => ({ data: [] })),
        grants.admin ? faceService.registrationCounts().catch(() => null) : Promise.resolve(null),
      ]);
      setStatus(me.data);
      setUnits(unitList.data ?? []);
      setPending(counts?.data?.PENDING_APPROVAL ?? 0);
    } catch (rejection) {
      setError(faceErrorMessage(rejection));
    } finally {
      setLoading(false);
    }
  }, [grants.admin]);

  useEffect(() => {
    refresh();
  }, [refresh]);

  if (!visible.length) return <Navigate to={PATHS.dashboard} replace />;
  const active = visible.find((entry) => entry.key === section) ?? visible[0];
  if (section !== active.key) return <Navigate to={faceSectionPath(active.key)} replace />;

  const body = () => {
    switch (active.key) {
      case 'attendance':
        return <FaceAttendanceSection status={status} onChanged={refresh} />;
      case 'registration':
        return <FaceRegistrationSection status={status} canAdminister={grants.admin} onChanged={refresh} />;
      case 'approvals':
        return <FaceRegistrationsSection key="pending" mode="pending" units={units} onChanged={refresh} />;
      case 'registered':
        return <FaceRegistrationsSection key="registered" mode="registered" units={units} onChanged={refresh} />;
      case 'kiosks':
        return <KioskManagementSection units={units} />;
      case 'units':
        return <UnitLocationSection onChanged={refresh} />;
      case 'history':
        return <FaceLogSection key="history" mode="history" units={units} selfOnly={!grants.approve} />;
      case 'failures':
        return <FaceLogSection key="failures" mode="failures" units={units} />;
      default:
        return null;
    }
  };

  return (
    // width 0 + min-width 100%: the scrollable tab strip must not widen the
    // layout's <main> (a flex item) past the screen on phones; this box fills
    // <main> without contributing the tabs' natural width to it.
    <Box sx={{ width: 0, minWidth: '100%' }}>
      <PageHeader
        title="Face Recognition"
        breadcrumbs={[{ label: 'Home', to: PATHS.dashboard }, { label: 'Attendance' }, { label: 'Face Recognition' }]}
      />
      <Paper variant="outlined" sx={{ mb: 2 }}>
        <Tabs value={active.key} onChange={(_event, key) => navigate(faceSectionPath(key))} variant="scrollable" scrollButtons="auto">
          {visible.map((entry) => (
            <Tab
              key={entry.key}
              value={entry.key}
              label={
                entry.key === 'approvals' && pending > 0 ? (
                  <Badge color="warning" badgeContent={pending} sx={{ pr: 1.5 }}>
                    {entry.label}
                  </Badge>
                ) : (
                  entry.label
                )
              }
            />
          ))}
        </Tabs>
      </Paper>
      {loading ? <LoadingState message="Loading…" minHeight={240} /> : error ? <ErrorState message={error} onRetry={refresh} /> : body()}
    </Box>
  );
};

export default FaceRecognitionPage;
