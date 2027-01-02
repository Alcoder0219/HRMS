import { useCallback, useEffect, useRef, useState } from 'react';
import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Card from '@mui/material/Card';
import CardContent from '@mui/material/CardContent';
import Chip from '@mui/material/Chip';
import CircularProgress from '@mui/material/CircularProgress';
import Dialog from '@mui/material/Dialog';
import DialogActions from '@mui/material/DialogActions';
import DialogContent from '@mui/material/DialogContent';
import DialogTitle from '@mui/material/DialogTitle';
import Stack from '@mui/material/Stack';
import TextField from '@mui/material/TextField';
import Typography from '@mui/material/Typography';
import CheckIcon from '@mui/icons-material/CheckCircleRounded';
import CheckInIcon from '@mui/icons-material/LoginRounded';
import CheckOutIcon from '@mui/icons-material/LogoutRounded';
import ErrorIcon from '@mui/icons-material/ErrorOutlineRounded';

import BrandMark from '@components/common/BrandMark.jsx';
import FaceCapture from '@pages/attendance/face/FaceCapture.jsx';
import authService from '@services/modules/auth.service.js';
import { kioskService, kioskToken } from '@services/modules/face.service.js';
import {
  PUNCH_ACTION_LABELS,
  PUNCH_TYPE_REFUSALS,
  faceErrorMessage,
  formatDuty,
  locationErrorMessage,
  locationPermission,
  readPrecisePosition,
} from '@utils/faceCapture.js';
import { formatDate } from '@utils/format.js';

/**
 * The face attendance kiosk: a tablet or laptop at a unit -- including a
 * shared unit tablet that every approved employee of the unit uses.
 *
 * Nobody signs in. The device is activated once by HR with a one-time code;
 * after that it holds its own device credential, which identifies the device
 * and its unit and nothing else. Each employee chooses Check In or Check Out,
 * follows the prompts, and is identified by face; the punch is saved against
 * that employee. The device's GPS position must place it at its unit.
 *
 * A browser used as a kiosk carries no HRMS login: any found here is signed
 * out, so the HRMS itself cannot be reached from the shared device.
 */

const RESULT_MS = 6000;
const EXPIRY_WARNING_MS = 7 * 86_400_000;

const PUNCH_ACTIONS = [
  { value: 'IN', label: PUNCH_ACTION_LABELS.IN, color: 'success', icon: <CheckInIcon /> },
  { value: 'OUT', label: PUNCH_ACTION_LABELS.OUT, color: 'error', icon: <CheckOutIcon /> },
];

/** Ends any HRMS user session in this browser (the refresh cookie). Harmless when there is none. */
const endUserSession = () => authService.logout().catch(() => undefined);

const Clock = () => {
  const [now, setNow] = useState(new Date());
  useEffect(() => {
    const timer = setInterval(() => setNow(new Date()), 1000);
    return () => clearInterval(timer);
  }, []);
  return (
    <Stack sx={{ alignItems: 'flex-end' }}>
      <Typography variant="h4" sx={{ fontWeight: 600, fontVariantNumeric: 'tabular-nums' }}>
        {now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}
      </Typography>
      <Typography variant="body2" color="text.secondary">
        {now.toLocaleDateString([], { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })}
      </Typography>
    </Stack>
  );
};

const Activation = ({ onActivated, notice }) => {
  const [deviceCode, setDeviceCode] = useState('');
  const [activationCode, setActivationCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);

  const submit = async (event) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const result = await kioskService.activate(deviceCode.trim(), activationCode.trim());
      kioskToken.set(result.token);
      endUserSession();
      // Ask for location now, while HR is setting the device up, so the
      // browser's permission prompt never appears during an employee's punch.
      readPrecisePosition().catch(() => undefined);
      onActivated();
    } catch (rejection) {
      setError(faceErrorMessage(rejection));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card sx={{ maxWidth: 440, width: '100%' }}>
      <CardContent component="form" onSubmit={submit}>
        <Stack spacing={2}>
          <Typography variant="h6">Activate this kiosk</Typography>
          {notice && <Alert severity="warning">{notice}</Alert>}
          <Typography variant="body2" color="text.secondary">
            Enter the device code and one-time activation code from Attendance → Face Recognition → Kiosk Management. Allow camera and location when the browser asks.
          </Typography>
          <TextField label="Device code" value={deviceCode} onChange={(event) => setDeviceCode(event.target.value.toUpperCase())} required autoFocus />
          <TextField
            label="Activation code"
            value={activationCode}
            onChange={(event) => setActivationCode(event.target.value.toUpperCase())}
            required
            slotProps={{ htmlInput: { autoComplete: 'off', style: { letterSpacing: 3, fontFamily: 'monospace' } } }}
          />
          {error && <Alert severity="error">{error}</Alert>}
          <Button type="submit" variant="contained" disabled={busy || !deviceCode.trim() || !activationCode.trim()}>
            {busy ? <CircularProgress size={20} color="inherit" /> : 'Activate'}
          </Button>
        </Stack>
      </CardContent>
    </Card>
  );
};

/** The device signs itself out; the device code (from Kiosk Management) confirms it. */
const SignOutDialog = ({ open, onClose, onSignedOut }) => {
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);

  const submit = async (event) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await kioskService.signOut(code.trim());
      onSignedOut();
    } catch (rejection) {
      setError(faceErrorMessage(rejection));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onClose={busy ? undefined : onClose} maxWidth="xs" fullWidth>
      <form onSubmit={submit}>
        <DialogTitle>Sign out this device</DialogTitle>
        <DialogContent>
          <Stack spacing={2} sx={{ pt: 1 }}>
            <Typography variant="body2" color="text.secondary">
              Attendance cannot be marked here until HR issues a new activation code. Enter this device&apos;s code to confirm.
            </Typography>
            <TextField label="Device code" value={code} onChange={(event) => setCode(event.target.value.toUpperCase())} required autoFocus />
            {error && <Alert severity="error">{error}</Alert>}
          </Stack>
        </DialogContent>
        <DialogActions>
          <Button onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button type="submit" color="error" variant="contained" disabled={busy || !code.trim()}>
            Sign out
          </Button>
        </DialogActions>
      </form>
    </Dialog>
  );
};

const FaceKioskPage = () => {
  const [session, setSession] = useState(null);
  const [state, setState] = useState(kioskToken.get() ? 'loading' : 'activate'); // loading | activate | ready | blocked
  const [blocked, setBlocked] = useState(null);
  const [notice, setNotice] = useState(null);
  const [outcome, setOutcome] = useState(null);
  const [signingOut, setSigningOut] = useState(false);
  const timer = useRef(null);

  const loadSession = useCallback(async () => {
    setState('loading');
    try {
      const data = await kioskService.session();
      setSession(data);
      setNotice(null);
      setState('ready');
      endUserSession();
    } catch (rejection) {
      if (rejection.status === 401) {
        kioskToken.clear();
        setNotice(rejection.code === 'KIOSK_SESSION_EXPIRED' ? faceErrorMessage(rejection) : null);
        setState('activate');
        return;
      }
      setBlocked(faceErrorMessage(rejection));
      setState('blocked');
    }
  }, []);

  useEffect(() => {
    document.title = 'Face Attendance Kiosk';
    if (kioskToken.get()) loadSession();
    return () => clearTimeout(timer.current);
  }, [loadSession]);

  const show = (next) => {
    clearTimeout(timer.current);
    setOutcome(next);
    timer.current = setTimeout(() => setOutcome(null), RESULT_MS);
  };

  // The device's position is read fresh for every punch. With location already
  // allowed it is read while the face is captured; otherwise first, so the
  // permission prompt cannot cover the camera.
  const start = async (punchType) => {
    setOutcome(null);
    const permission = await locationPermission();
    if (permission === 'denied') {
      const message = 'Location is blocked for this site on this device. Allow location in the browser settings, then try again.';
      show({ ok: false, message });
      throw new Error(message);
    }
    const reading = readPrecisePosition();
    reading.catch(() => undefined); // handled in complete()
    if (permission !== 'granted') {
      try {
        await reading;
      } catch (locationError) {
        show({ ok: false, message: locationErrorMessage(locationError) });
        throw locationError;
      }
    }
    try {
      return { ...(await kioskService.challenge()), reading, punchType };
    } catch (rejection) {
      if (rejection.status === 401 || rejection.status === 403) loadSession();
      show({ ok: false, message: faceErrorMessage(rejection) });
      throw rejection;
    }
  };

  const complete = async (challenge, frames) => {
    let location;
    try {
      location = await challenge.reading;
    } catch (locationError) {
      show({ ok: false, message: locationErrorMessage(locationError) });
      return;
    }
    try {
      const result = await kioskService.punch({ challengeId: challenge.challengeId, frames, punchType: challenge.punchType, location });
      show({ ok: true, result });
    } catch (rejection) {
      if (rejection.status === 401 || (rejection.status === 403 && rejection.code === 'KIOSK_INACTIVE')) loadSession();
      show({ ok: false, refusal: PUNCH_TYPE_REFUSALS.includes(rejection.code), message: faceErrorMessage(rejection) });
    }
  };

  const signedOut = () => {
    setSigningOut(false);
    kioskToken.clear();
    setSession(null);
    setNotice('This device has been signed out. Ask HR for a new activation code to use it again.');
    setState('activate');
  };

  const expiresAt = session?.sessionExpiresAt ? new Date(session.sessionExpiresAt) : null;
  const expiringSoon = expiresAt && expiresAt - Date.now() < EXPIRY_WARNING_MS;

  const unavailable =
    session && (!session.available ? session.unavailableReason ?? 'Face attendance is not available right now.' : !session.unit?.configured ? `Face attendance is not set up for ${session.unit?.name ?? 'this unit'}. Contact HR.` : null);

  return (
    <Box sx={{ minHeight: '100vh', bgcolor: 'background.default', display: 'flex', flexDirection: 'column' }}>
      <Stack direction="row" sx={{ justifyContent: 'space-between', alignItems: 'center', px: { xs: 2, md: 4 }, py: 2, borderBottom: 1, borderColor: 'divider' }}>
        <Stack direction="row" spacing={2} sx={{ alignItems: 'center' }}>
          <BrandMark />
          <Stack>
            <Typography variant="h6">Face Attendance</Typography>
            {session && (
              <Typography variant="body2" color="text.secondary">
                {session.unit?.name} · {session.name}
              </Typography>
            )}
          </Stack>
        </Stack>
        {state === 'ready' && <Clock />}
      </Stack>
      {state === 'ready' && expiringSoon && (
        <Alert severity="warning" sx={{ borderRadius: 0 }}>
          This device&apos;s session ends on {formatDate(expiresAt)}. Ask HR for a new activation code before then.
        </Alert>
      )}

      <Stack sx={{ justifyContent: 'center', alignItems: 'center', flex: 1, p: { xs: 2, md: 4 } }} spacing={3}>
        {state === 'loading' && <CircularProgress />}
        {state === 'activate' && <Activation onActivated={loadSession} notice={notice} />}
        {state === 'blocked' && (
          <Alert severity="error" action={<Button color="inherit" onClick={loadSession}>Retry</Button>} sx={{ maxWidth: 560 }}>
            {blocked}
          </Alert>
        )}
        {state === 'ready' && unavailable && <Alert severity="warning" sx={{ maxWidth: 560 }}>{unavailable}</Alert>}
        {state === 'ready' && !unavailable && (
          <Stack direction={{ xs: 'column', lg: 'row' }} spacing={4} sx={{ alignItems: 'center', width: '100%', maxWidth: 1100 }}>
            <Box sx={{ flex: 1, width: '100%' }}>
              <FaceCapture large onStart={start} onComplete={complete} actions={PUNCH_ACTIONS} />
            </Box>
            <Box sx={{ flex: 1, width: '100%', minHeight: 200 }} aria-live="polite">
              {outcome?.ok && (
                <Card sx={{ bgcolor: 'success.main', color: 'success.contrastText' }}>
                  <CardContent>
                    <Stack spacing={1} sx={{ alignItems: 'center', textAlign: 'center' }}>
                      <CheckIcon sx={{ fontSize: 72 }} />
                      <Typography variant="h4" sx={{ fontWeight: 700 }}>
                        {`${PUNCH_ACTION_LABELS[outcome.result.punchType] ?? 'Attendance'} successful`}
                      </Typography>
                      <Typography variant="h5">{outcome.result.employee?.name}</Typography>
                      <Typography variant="h6">{outcome.result.employee?.code}</Typography>
                      <Typography variant="h6">
                        {new Date(outcome.result.time).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                      </Typography>
                      {outcome.result.today?.workedMinutes > 0 && (
                        <Typography variant="body1">
                          {`Worked today: ${formatDuty(outcome.result.today.workedMinutes)}`}
                          {outcome.result.today.completedSessions > 1 ? ` in ${outcome.result.today.completedSessions} sessions` : ''}
                        </Typography>
                      )}
                    </Stack>
                  </CardContent>
                </Card>
              )}
              {outcome && !outcome.ok && (
                <Card sx={{ bgcolor: outcome.refusal ? 'warning.main' : 'error.main', color: outcome.refusal ? 'warning.contrastText' : 'error.contrastText' }}>
                  <CardContent>
                    <Stack spacing={1} sx={{ alignItems: 'center', textAlign: 'center' }}>
                      <ErrorIcon sx={{ fontSize: 64 }} />
                      <Typography variant="h6">{outcome.message}</Typography>
                    </Stack>
                  </CardContent>
                </Card>
              )}
              {!outcome && (
                <Typography variant="h6" color="text.secondary" align="center">
                  Press Check In or Check Out, look at the camera and follow the prompts.
                </Typography>
              )}
            </Box>
          </Stack>
        )}
        {(state === 'ready' || state === 'blocked') && (
          <Button size="small" color="inherit" onClick={() => setSigningOut(true)} sx={{ opacity: 0.6 }}>
            Sign out this device
          </Button>
        )}
      </Stack>
      <SignOutDialog open={signingOut} onClose={() => setSigningOut(false)} onSignedOut={signedOut} />
    </Box>
  );
};

export default FaceKioskPage;
