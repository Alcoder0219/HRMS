import { useEffect, useState } from 'react';
import Alert from '@mui/material/Alert';
import AlertTitle from '@mui/material/AlertTitle';
import Button from '@mui/material/Button';
import Card from '@mui/material/Card';
import CardContent from '@mui/material/CardContent';
import Chip from '@mui/material/Chip';
import Grid from '@mui/material/Grid';
import Stack from '@mui/material/Stack';
import Typography from '@mui/material/Typography';
import CheckIcon from '@mui/icons-material/CheckCircleOutlined';
import CheckInIcon from '@mui/icons-material/LoginRounded';
import CheckOutIcon from '@mui/icons-material/LogoutRounded';
import PlaceIcon from '@mui/icons-material/PlaceOutlined';

import FaceCapture from './FaceCapture.jsx';
import { useToast } from '@contexts/ToastContext.jsx';
import { faceService } from '@services/modules/face.service.js';
import {
  DAY_STATE_LABELS,
  PUNCH_ACTION_LABELS,
  PUNCH_TYPE_REFUSALS,
  dutyMinutesNow,
  faceErrorMessage,
  formatDuty,
  locationErrorMessage,
  locationPermission,
  punchTypeMessage,
  readPrecisePosition,
} from '@utils/faceCapture.js';
import { formatDateTime } from '@utils/format.js';
import { formatAttendanceTime } from '@utils/attendanceTime.js';

const PUNCH_ACTIONS = [
  { value: 'IN', label: PUNCH_ACTION_LABELS.IN, color: 'success', icon: <CheckInIcon /> },
  { value: 'OUT', label: PUNCH_ACTION_LABELS.OUT, color: 'error', icon: <CheckOutIcon /> },
];

/**
 * Today at a glance: where the day stands, time worked so far (running while
 * checked in), each Check In / Check Out session and the breaks between them.
 */
const TodayCard = ({ today }) => {
  const [now, setNow] = useState(() => Date.now());
  const running = today?.state === 'CHECKED_IN';
  useEffect(() => {
    if (!running) return undefined;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, [running, today]);

  if (!today) return null;
  const state = DAY_STATE_LABELS[today.state] ?? DAY_STATE_LABELS.NOT_STARTED;
  const sessions = today.sessions ?? [];

  return (
    <Card variant="outlined">
      <CardContent>
        <Stack direction="row" spacing={1} sx={{ justifyContent: 'space-between', alignItems: 'center', mb: 1 }}>
          <Typography variant="subtitle2">Today</Typography>
          <Chip size="small" color={state.color} label={state.label} />
        </Stack>
        <Typography variant="h5" component="p">
          {formatDuty(dutyMinutesNow(today, now))}
        </Typography>
        <Typography variant="caption" color="text.secondary" sx={{ display: 'block' }}>
          Worked today{running ? ', including the session in progress' : ''}. Breaks between sessions are not counted.
        </Typography>
        {sessions.length > 0 && (
          <Stack spacing={0.5} sx={{ mt: 1.5 }}>
            {sessions.map((session, index) => (
              <Stack key={`${session.in}-${index}`} direction="row" sx={{ justifyContent: 'space-between' }}>
                <Typography variant="body2">
                  {formatAttendanceTime(session.in)} – {session.out ? formatAttendanceTime(session.out) : 'now'}
                </Typography>
                <Typography variant="body2" color="text.secondary">
                  {session.out ? formatDuty(session.minutes) : 'In progress'}
                </Typography>
              </Stack>
            ))}
            {today.breakMinutes > 0 && (
              <Typography variant="caption" color="text.secondary">
                Breaks: {formatDuty(today.breakMinutes)}
              </Typography>
            )}
          </Stack>
        )}
      </CardContent>
    </Card>
  );
};

/**
 * Face Attendance: the employee marks attendance on their own phone.
 *
 * The employee chooses Check In or Check Out first; that choice is fixed for
 * the attempt and is the only action submitted. Then the location (one
 * reading, nothing tracked) and the liveness capture, then the server checks
 * the choice against today's attendance, geofence, liveness and identity. The
 * unit is worked out by the server from the position.
 */
const FaceAttendanceSection = ({ status, onChanged }) => {
  const toast = useToast();
  const [position, setPosition] = useState(null);
  const [result, setResult] = useState(null);
  const [error, setError] = useState(null);

  const registration = status?.registration;
  const approved = registration?.status === 'APPROVED';
  const configuredUnits = (status?.units ?? []).filter((unit) => unit.configured);

  const blocker = (() => {
    if (!status) return null;
    if (!status.available) return status.unavailableReason ?? 'Face attendance is not available right now.';
    if (!status.employee) return 'Your login is not linked to an employee record, so you cannot mark attendance here. Contact HR.';
    if (!status.employee.active) return 'Your employee record is not active, so attendance cannot be marked.';
    if (!registration) return 'Your face is not registered yet. Register it under "Employee Face Registration", or ask HR to register it for you.';
    if (registration.status === 'PENDING_APPROVAL') return 'Your face registration is awaiting HR approval.';
    if (registration.status === 'SUSPENDED') return 'Face attendance is suspended for you. Contact HR.';
    if (registration.status === 'REJECTED') {
      return registration.reRegistrationRequested
        ? 'HR has asked you to register your face again.'
        : 'Your face registration was rejected. Please register again.';
    }
    if (!configuredUnits.length) return 'Face attendance is not set up for your unit yet. Contact HR.';
    return null;
  })();

  // The GPS fix is read fresh for every punch (high accuracy, no cached fix).
  // With location already allowed it is read while the face is captured, so
  // the person is not kept waiting for it first; otherwise it is read before
  // the capture, so the browser's permission dialog cannot cover the camera.
  const start = async (punchType) => {
    setError(null);
    setResult(null);
    const refusal = punchTypeMessage(status?.today, punchType);
    if (refusal) {
      setError(refusal);
      toast.warning(refusal);
      throw new Error(refusal);
    }
    const permission = await locationPermission();
    if (permission === 'denied') {
      setError(locationErrorMessage({ code: 1 }));
      throw new Error('location denied');
    }
    const reading = readPrecisePosition().then((fix) => {
      setPosition(fix);
      return fix;
    });
    reading.catch(() => undefined); // handled in complete(); never unhandled meanwhile
    if (permission !== 'granted') {
      try {
        await reading;
      } catch (locationError) {
        setError(locationErrorMessage(locationError));
        throw locationError;
      }
    }
    try {
      const response = await faceService.challenge('ATTEND');
      return { ...response.data, reading, punchType };
    } catch (rejection) {
      setError(faceErrorMessage(rejection));
      throw rejection;
    }
  };

  const complete = async (challenge, frames) => {
    let fix;
    try {
      fix = await challenge.reading;
    } catch (locationError) {
      setError(locationErrorMessage(locationError));
      return;
    }
    try {
      const response = await faceService.punch({ challengeId: challenge.challengeId, frames, location: fix, punchType: challenge.punchType });
      setResult(response.data);
      toast.success(`${PUNCH_ACTION_LABELS[response.data.punchType] ?? 'Attendance'} successful`);
      onChanged?.();
    } catch (rejection) {
      const message = faceErrorMessage(rejection);
      setError(message);
      if (PUNCH_TYPE_REFUSALS.includes(rejection?.code)) {
        toast.warning(message);
        onChanged?.(); // today's status moved on since the page loaded
      }
    }
  };

  return (
    <Grid container spacing={2}>
      <Grid size={{ xs: 12, md: 7 }}>
        <Card variant="outlined">
          <CardContent>
            {blocker ? (
              <Alert severity="info">{blocker}</Alert>
            ) : (
              <FaceCapture onStart={start} onComplete={complete} actions={PUNCH_ACTIONS} />
            )}
          </CardContent>
        </Card>
      </Grid>

      <Grid size={{ xs: 12, md: 5 }}>
        <Stack spacing={2}>
          {result && (
            <Alert severity="success" icon={<CheckIcon fontSize="inherit" />}>
              <AlertTitle>{result.punchType === 'IN' ? 'Check In successful' : 'Check Out successful'}</AlertTitle>
              <Typography variant="body2">
                {result.employee?.name} ({result.employee?.code}) · {formatDateTime(result.time)}
              </Typography>
              <Typography variant="body2">At {result.unit?.name}</Typography>
            </Alert>
          )}
          {error && (
            <Alert severity="error" action={<Button color="inherit" size="small" onClick={() => setError(null)}>Dismiss</Button>}>
              {error}
            </Alert>
          )}

          {approved && <TodayCard today={status?.today} />}

          <Card variant="outlined">
            <CardContent>
              <Typography variant="subtitle2" gutterBottom>
                Where you can mark attendance
              </Typography>
              {(status?.units ?? []).length === 0 && (
                <Typography variant="body2" color="text.secondary">
                  No unit is assigned to you.
                </Typography>
              )}
              <Stack spacing={1}>
                {(status?.units ?? []).map((unit) => (
                  <Stack key={unit.id} direction="row" spacing={1} sx={{ justifyContent: 'space-between', alignItems: 'center' }}>
                    <Stack direction="row" spacing={1} sx={{ alignItems: 'center' }}>
                      <PlaceIcon fontSize="small" color={unit.configured ? 'primary' : 'disabled'} />
                      <Typography variant="body2">{unit.name}</Typography>
                    </Stack>
                    {unit.configured ? (
                      <Chip size="small" label={`Within ${unit.radiusMetres} m`} />
                    ) : (
                      <Chip size="small" variant="outlined" label="Not set up" />
                    )}
                  </Stack>
                ))}
              </Stack>
              {position && (
                <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mt: 1.5 }}>
                  Last location reading accurate to about {position.accuracy} m. Your location is read once per punch and is not tracked.
                </Typography>
              )}
              {approved && !position && (
                <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mt: 1.5 }}>
                  Your location is read once when you mark attendance, with GPS, and is not tracked.
                </Typography>
              )}
            </CardContent>
          </Card>
        </Stack>
      </Grid>
    </Grid>
  );
};

export default FaceAttendanceSection;
