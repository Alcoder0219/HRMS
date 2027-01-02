import { useCallback, useEffect, useRef, useState } from 'react';
import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import CircularProgress from '@mui/material/CircularProgress';
import LinearProgress from '@mui/material/LinearProgress';
import Stack from '@mui/material/Stack';
import Typography from '@mui/material/Typography';
import CameraIcon from '@mui/icons-material/PhotoCameraFrontOutlined';
import LeftIcon from '@mui/icons-material/ArrowBackRounded';
import RightIcon from '@mui/icons-material/ArrowForwardRounded';
import FaceIcon from '@mui/icons-material/FaceRetouchingNaturalOutlined';

import {
  CAPTURE_WIDTH,
  JPEG_QUALITY,
  MAX_FRAME_BASE64,
  CAPTURE_EXPLAINER,
  cameraErrorMessage,
  captureDurationMs,
  captureSchedule,
  stepPrompt,
  stripDataUrl,
} from '@utils/faceCapture.js';

/**
 * The camera and the guided liveness capture.
 *
 * `onStart()` is called when the person presses the button and must resolve to
 * a server challenge `{ challengeId, steps, framesPerStep }` (the parent may do
 * other work first). The capture then follows the challenge -- look at the
 * camera, one head turn to a random side, look back -- and
 * `onComplete(challenge, frames)` is awaited while
 * "Verifying" shows. The parent shows the outcome.
 *
 * The preview is mirrored, as people expect a selfie view to be; the frames
 * sent are the camera's own, unmirrored -- which is what the server measures
 * head turns against.
 *
 * `actions` (optional) replaces the single start button with one button per
 * action -- `[{ value, label, color, icon }]`. The pressed action is passed to
 * `onStart(value)`, fixed for that attempt, and named on the preview while
 * the capture runs. Without it there is one button, labelled `startLabel`.
 */

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));

const PromptIcon = ({ step, large }) => {
  const sx = { fontSize: large ? 56 : 36 };
  // The preview is mirrored: turning to your left moves your face to the screen's left.
  if (step === 'LEFT') return <LeftIcon sx={sx} />;
  if (step === 'RIGHT') return <RightIcon sx={sx} />;
  return <FaceIcon sx={sx} />;
};

const FaceCapture = ({
  onStart,
  onComplete,
  actions = null,
  startLabel = 'Start',
  disabled = false,
  large = false,
  hint = 'Face the camera in good light. Remove sunglasses or anything covering your face.',
}) => {
  const video = useRef(null);
  const stream = useRef(null);
  const mounted = useRef(true);

  const [cameraState, setCameraState] = useState('starting'); // starting | ready | error
  const [cameraError, setCameraError] = useState(null);
  const [phase, setPhase] = useState('idle'); // idle | preparing | capturing | verifying
  const [step, setStep] = useState(null); // { step, index } of the prompt showing
  const [progress, setProgress] = useState(0);
  const [chosen, setChosen] = useState(null); // the action of the attempt in progress

  const stopCamera = () => {
    stream.current?.getTracks().forEach((track) => track.stop());
    stream.current = null;
  };

  const startCamera = useCallback(async () => {
    setCameraState('starting');
    setCameraError(null);
    try {
      if (!navigator.mediaDevices?.getUserMedia) throw Object.assign(new Error('unsupported'), { name: 'NotFoundError' });
      const media = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: 'user', width: { ideal: 640 }, height: { ideal: 480 } },
        audio: false,
      });
      if (!mounted.current) {
        media.getTracks().forEach((track) => track.stop());
        return;
      }
      stream.current = media;
      if (video.current) {
        video.current.srcObject = media;
        await video.current.play().catch(() => undefined);
      }
      setCameraState('ready');
    } catch (error) {
      if (!mounted.current) return;
      setCameraError(cameraErrorMessage(error));
      setCameraState('error');
    }
  }, []);

  useEffect(() => {
    mounted.current = true;
    startCamera();
    return () => {
      mounted.current = false;
      stopCamera();
    };
  }, [startCamera]);

  const grabFrame = () => {
    const source = video.current;
    const width = CAPTURE_WIDTH;
    const height = Math.round((source.videoHeight / source.videoWidth) * width) || Math.round(width * 0.75);
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    canvas.getContext('2d').drawImage(source, 0, 0, width, height);
    let data = stripDataUrl(canvas.toDataURL('image/jpeg', JPEG_QUALITY));
    if (data.length > MAX_FRAME_BASE64) data = stripDataUrl(canvas.toDataURL('image/jpeg', 0.6));
    return data;
  };

  const run = async (action) => {
    if (cameraState !== 'ready' || phase !== 'idle') return;
    setPhase('preparing');
    setChosen(action ?? null);
    setProgress(0);
    let challenge;
    try {
      challenge = await onStart(action);
    } catch {
      if (mounted.current) {
        setPhase('idle');
        setChosen(null);
      }
      return;
    }
    if (!challenge || !mounted.current) {
      setPhase('idle');
      setChosen(null);
      return;
    }

    setPhase('capturing');
    const schedule = captureSchedule(challenge.steps, challenge.framesPerStep);
    const total = captureDurationMs(challenge.steps, challenge.framesPerStep);
    const started = performance.now();
    const frames = [];

    let currentStep = -1;
    for (const shot of schedule) {
      if (shot.stepIndex !== currentStep) {
        currentStep = shot.stepIndex;
        await sleep(shot.promptAtMs - (performance.now() - started));
        setStep({ step: shot.step, index: shot.stepIndex });
      }
      await sleep(shot.atMs - (performance.now() - started));
      if (!mounted.current || !video.current?.videoWidth) {
        setPhase('idle');
        setChosen(null);
        return;
      }
      frames.push({ step: shot.stepIndex, image: grabFrame() });
      setProgress(Math.min(100, ((performance.now() - started) / total) * 100));
    }

    setStep(null);
    setPhase('verifying');
    try {
      await onComplete(challenge, frames);
    } finally {
      if (mounted.current) {
        setPhase('idle');
        setProgress(0);
        setChosen(null);
      }
    }
  };

  const busy = phase !== 'idle';
  // Kiosk / tablet: the preview shrinks to the screen's height, so the buttons
  // under it stay in view on a landscape tablet without scrolling.
  const size = large ? { maxWidth: 'min(560px, max(280px, calc((100dvh - 300px) * 0.75)))' } : { maxWidth: 420 };
  const chosenAction = actions?.find((action) => action.value === chosen) ?? null;
  const busyLabel = phase === 'preparing' ? 'Preparing…' : 'Please wait…';

  return (
    <Stack spacing={1.5} sx={{ alignItems: 'center', width: '100%' }}>
      <Box
        sx={{
          position: 'relative',
          width: '100%',
          ...size,
          aspectRatio: '3 / 4',
          bgcolor: 'grey.900',
          borderRadius: 2,
          overflow: 'hidden',
        }}
      >
        <Box
          component="video"
          ref={video}
          playsInline
          muted
          autoPlay
          sx={{ width: '100%', height: '100%', objectFit: 'cover', transform: 'scaleX(-1)', display: 'block' }}
        />

        {/* Oval guide: where to put the face. */}
        <Box
          sx={{
            position: 'absolute',
            left: '50%',
            top: '46%',
            width: '62%',
            height: '62%',
            transform: 'translate(-50%, -50%)',
            borderRadius: '50%',
            border: 3,
            borderColor: phase === 'capturing' ? 'success.light' : 'common.white',
            boxShadow: '0 0 0 9999px rgba(0,0,0,0.35)',
            pointerEvents: 'none',
          }}
        />

        {/* The action this attempt will record, for as long as it runs. */}
        {chosenAction && busy && (
          <Box
            sx={{
              position: 'absolute',
              top: 12,
              left: '50%',
              transform: 'translateX(-50%)',
              px: 2,
              py: 0.5,
              borderRadius: 5,
              bgcolor: `${chosenAction.color}.main`,
              color: `${chosenAction.color}.contrastText`,
              fontWeight: 600,
              boxShadow: 2,
            }}
          >
            {chosenAction.label}
          </Box>
        )}

        {cameraState === 'starting' && (
          <Stack sx={{ justifyContent: 'center', alignItems: 'center', position: 'absolute', inset: 0 }}>
            <CircularProgress sx={{ color: 'common.white' }} />
          </Stack>
        )}

        {(phase === 'capturing' || phase === 'verifying') && (
          <Stack
            sx={{ alignItems: 'center', position: 'absolute', left: 0, right: 0, bottom: 0, p: 2, bgcolor: 'rgba(0,0,0,0.6)', color: 'common.white' }}
            spacing={0.5}
            aria-live="assertive"
          >
            {phase === 'capturing' ? (
              <>
                <PromptIcon step={step?.step} large={large} />
                <Typography variant={large ? 'h5' : 'h6'} align="center" sx={{ fontWeight: 600 }}>
                  {stepPrompt(step?.step, step?.index)}
                </Typography>
              </>
            ) : (
              <Stack direction="row" spacing={1} sx={{ alignItems: 'center' }}>
                <CircularProgress size={22} sx={{ color: 'common.white' }} />
                <Typography variant={large ? 'h5' : 'h6'}>{chosenAction ? `Verifying ${chosenAction.label}…` : 'Verifying…'}</Typography>
              </Stack>
            )}
          </Stack>
        )}
      </Box>

      {phase === 'capturing' && <LinearProgress variant="determinate" value={progress} sx={{ width: '100%', ...size }} />}

      {cameraState === 'error' ? (
        <Alert
          severity="error"
          sx={{ width: '100%', ...size }}
          action={
            <Button color="inherit" size="small" onClick={startCamera}>
              Retry
            </Button>
          }
        >
          {cameraError}
        </Alert>
      ) : (
        <>
          {actions ? (
            <Stack direction="row" spacing={2} sx={{ width: '100%', ...size, justifyContent: 'center' }}>
              {actions.map((action) => (
                <Button
                  key={action.value}
                  variant="contained"
                  color={action.color}
                  size="large"
                  startIcon={busy && chosen === action.value ? <CircularProgress size={18} color="inherit" /> : action.icon}
                  onClick={() => run(action.value)}
                  disabled={disabled || busy || cameraState !== 'ready'}
                  sx={{
                    flex: 1,
                    py: large ? 2.25 : 1.25,
                    fontWeight: 600,
                    whiteSpace: 'nowrap',
                    ...(large ? { fontSize: '1.3rem', '& .MuiButton-startIcon > svg': { fontSize: 30 } } : {}),
                  }}
                >
                  {busy && chosen === action.value ? busyLabel : action.label}
                </Button>
              ))}
            </Stack>
          ) : (
            <Button
              variant="contained"
              size={large ? 'large' : 'medium'}
              startIcon={busy ? <CircularProgress size={18} color="inherit" /> : <CameraIcon />}
              onClick={() => run()}
              disabled={disabled || busy || cameraState !== 'ready'}
              sx={{ minWidth: 220, ...(large ? { py: 1.5, fontSize: '1.15rem' } : {}) }}
            >
              {phase === 'preparing' ? 'Preparing…' : phase === 'idle' ? startLabel : 'Please wait…'}
            </Button>
          )}
          {!busy && (
            <Typography variant="caption" color="text.secondary" align="center" sx={size}>
              {hint} {CAPTURE_EXPLAINER}
            </Typography>
          )}
        </>
      )}
    </Stack>
  );
};

export default FaceCapture;
