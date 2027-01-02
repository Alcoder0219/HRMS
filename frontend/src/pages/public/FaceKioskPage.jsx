import { useCallback, useEffect, useRef, useState } from 'react';
import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Card from '@mui/material/Card';
import CardContent from '@mui/material/CardContent';
import CircularProgress from '@mui/material/CircularProgress';
import Stack from '@mui/material/Stack';
import TextField from '@mui/material/TextField';
import Typography from '@mui/material/Typography';
import CheckIcon from '@mui/icons-material/CheckCircleRounded';
import ErrorIcon from '@mui/icons-material/ErrorOutlineRounded';

import BrandMark from '@components/common/BrandMark.jsx';
import FaceCapture from '@pages/attendance/face/FaceCapture.jsx';
import { kioskService, kioskToken } from '@services/modules/face.service.js';
import { faceErrorMessage } from '@utils/faceCapture.js';

/**
 * The face attendance kiosk: a tablet or laptop fixed at a unit.
 *
 * Nobody signs in. The device is activated once by HR with a one-time code;
 * after that it holds its own device credential and the unit is whatever HR
 * registered it to. Employees press the button, follow the prompts, and see
 * who was recognised and whether it was a check-in or check-out.
 */

const RESULT_MS = 6000;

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

const Activation = ({ onActivated }) => {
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
          <Typography variant="body2" color="text.secondary">
            Enter the device code and one-time activation code from Attendance → Face Recognition → Kiosk Management.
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

const FaceKioskPage = () => {
  const [session, setSession] = useState(null);
  const [state, setState] = useState(kioskToken.get() ? 'loading' : 'activate'); // loading | activate | ready | blocked
  const [blocked, setBlocked] = useState(null);
  const [outcome, setOutcome] = useState(null);
  const timer = useRef(null);

  const loadSession = useCallback(async () => {
    setState('loading');
    try {
      const data = await kioskService.session();
      setSession(data);
      setState('ready');
    } catch (rejection) {
      if (rejection.status === 401) {
        kioskToken.clear();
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

  const start = async () => {
    setOutcome(null);
    try {
      return await kioskService.challenge();
    } catch (rejection) {
      if (rejection.status === 401 || rejection.status === 403) loadSession();
      show({ ok: false, message: faceErrorMessage(rejection) });
      throw rejection;
    }
  };

  const complete = async (challenge, frames) => {
    try {
      const result = await kioskService.punch({ challengeId: challenge.challengeId, frames });
      show({ ok: true, result });
    } catch (rejection) {
      if (rejection.status === 401 || (rejection.status === 403 && rejection.code === 'KIOSK_INACTIVE')) loadSession();
      show({ ok: false, message: faceErrorMessage(rejection) });
    }
  };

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

      <Stack sx={{ justifyContent: 'center', alignItems: 'center', flex: 1, p: { xs: 2, md: 4 } }} spacing={3}>
        {state === 'loading' && <CircularProgress />}
        {state === 'activate' && <Activation onActivated={loadSession} />}
        {state === 'blocked' && (
          <Alert severity="error" action={<Button color="inherit" onClick={loadSession}>Retry</Button>} sx={{ maxWidth: 560 }}>
            {blocked}
          </Alert>
        )}
        {state === 'ready' && unavailable && <Alert severity="warning" sx={{ maxWidth: 560 }}>{unavailable}</Alert>}
        {state === 'ready' && !unavailable && (
          <Stack direction={{ xs: 'column', lg: 'row' }} spacing={4} sx={{ alignItems: 'center', width: '100%', maxWidth: 1100 }}>
            <Box sx={{ flex: 1, width: '100%' }}>
              <FaceCapture large onStart={start} onComplete={complete} startLabel="Mark attendance" />
            </Box>
            <Box sx={{ flex: 1, width: '100%', minHeight: 200 }} aria-live="polite">
              {outcome?.ok && (
                <Card sx={{ bgcolor: 'success.main', color: 'success.contrastText' }}>
                  <CardContent>
                    <Stack spacing={1} sx={{ alignItems: 'center', textAlign: 'center' }}>
                      <CheckIcon sx={{ fontSize: 72 }} />
                      <Typography variant="h4" sx={{ fontWeight: 700 }}>
                        {outcome.result.punchType === 'IN' ? 'Checked in' : 'Checked out'}
                      </Typography>
                      <Typography variant="h5">{outcome.result.employee?.name}</Typography>
                      <Typography variant="h6">{outcome.result.employee?.code}</Typography>
                      <Typography variant="h6">
                        {new Date(outcome.result.time).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                      </Typography>
                    </Stack>
                  </CardContent>
                </Card>
              )}
              {outcome && !outcome.ok && (
                <Card sx={{ bgcolor: 'error.main', color: 'error.contrastText' }}>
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
                  Press “Mark attendance”, look at the camera and follow the prompts.
                </Typography>
              )}
            </Box>
          </Stack>
        )}
      </Stack>
    </Box>
  );
};

export default FaceKioskPage;
