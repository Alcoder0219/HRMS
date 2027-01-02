import { useState } from 'react';
import Alert from '@mui/material/Alert';
import AlertTitle from '@mui/material/AlertTitle';
import Box from '@mui/material/Box';
import Card from '@mui/material/Card';
import CardContent from '@mui/material/CardContent';
import Checkbox from '@mui/material/Checkbox';
import Chip from '@mui/material/Chip';
import FormControlLabel from '@mui/material/FormControlLabel';
import Grid from '@mui/material/Grid';
import Stack from '@mui/material/Stack';
import TextField from '@mui/material/TextField';
import ToggleButton from '@mui/material/ToggleButton';
import ToggleButtonGroup from '@mui/material/ToggleButtonGroup';
import Typography from '@mui/material/Typography';

import FaceCapture from './FaceCapture.jsx';
import EmployeePicker from '@components/common/EmployeePicker.jsx';
import { faceService } from '@services/modules/face.service.js';
import { FACE_CONSENT_TEXT, REGISTRATION_STATUS, faceErrorMessage } from '@utils/faceCapture.js';
import { getRowId } from '@utils/dataGrid.js';
import { formatDateTime } from '@utils/format.js';

/**
 * Employee Face Registration.
 *
 * SELF: the signed-in employee types their own Employee ID (the server checks
 * it is the one linked to their login) and agrees to the consent text.
 * ASSISTED (HR only): HR registers an employee standing in front of them --
 * most staff have no HRMS login. Either way the result waits for approval.
 */

const Consent = ({ checked, onChange, assisted }) => (
  <Box sx={{ p: 1.5, border: 1, borderColor: 'divider', borderRadius: 1, bgcolor: 'action.hover' }}>
    <Typography variant="subtitle2" gutterBottom>
      Consent to face registration
    </Typography>
    {FACE_CONSENT_TEXT.map((line) => (
      <Typography key={line} variant="body2" color="text.secondary" sx={{ mb: 0.75 }}>
        {line}
      </Typography>
    ))}
    <FormControlLabel
      control={<Checkbox checked={checked} onChange={(event) => onChange(event.target.checked)} />}
      label={
        assisted
          ? 'The employee has read this (or had it read to them) and agrees.'
          : 'I have read this and I agree.'
      }
    />
  </Box>
);

const FaceRegistrationSection = ({ status, canAdminister, onChanged }) => {
  const [mode, setMode] = useState('SELF');
  const [employeeCode, setEmployeeCode] = useState('');
  const [employee, setEmployee] = useState(null);
  const [consent, setConsent] = useState(false);
  const [error, setError] = useState(null);
  const [done, setDone] = useState(null);

  const assisted = mode === 'ASSISTED';
  const registration = status?.registration;
  const selfBlocked =
    !status?.employee
      ? 'Your login is not linked to an employee record. Ask HR to register your face.'
      : !status.employee.active
        ? 'Only active employees can register.'
        : registration && registration.status !== 'REJECTED'
          ? {
              PENDING_APPROVAL: 'Your registration is awaiting HR approval.',
              APPROVED: 'Your face is registered and approved. You can mark attendance.',
              SUSPENDED: 'Face attendance is suspended for you. Contact HR.',
            }[registration.status]
          : null;

  const ready = status?.available && consent && (assisted ? Boolean(employee) : employeeCode.trim().length > 0);

  const start = async () => {
    setError(null);
    setDone(null);
    try {
      const response = await faceService.challenge('REGISTER');
      return response.data;
    } catch (rejection) {
      setError(faceErrorMessage(rejection));
      throw rejection;
    }
  };

  const complete = async (challenge, frames) => {
    try {
      const body = { consent: true, challengeId: challenge.challengeId, frames };
      const response = assisted
        ? await faceService.assistedRegister({ ...body, employeeId: getRowId(employee) })
        : await faceService.register({ ...body, employeeCode: employeeCode.trim() });
      setDone({ ...response.data, who: assisted ? employee : null });
      setConsent(false);
      if (assisted) setEmployee(null);
      onChanged?.();
    } catch (rejection) {
      setError(faceErrorMessage(rejection));
    }
  };

  return (
    <Grid container spacing={2}>
      <Grid size={{ xs: 12, md: 6 }}>
        <Card variant="outlined">
          <CardContent>
            <Stack spacing={2}>
              {canAdminister && (
                <ToggleButtonGroup
                  size="small"
                  exclusive
                  value={mode}
                  onChange={(_event, next) => {
                    if (!next) return;
                    setMode(next);
                    setConsent(false);
                    setError(null);
                    setDone(null);
                  }}
                >
                  <ToggleButton value="SELF">My own face</ToggleButton>
                  <ToggleButton value="ASSISTED">Register an employee (HR)</ToggleButton>
                </ToggleButtonGroup>
              )}

              {!status?.available && <Alert severity="warning">{status?.unavailableReason ?? 'Face registration is not available right now.'}</Alert>}

              {!assisted && registration && (
                <Stack direction="row" spacing={1} sx={{ alignItems: 'center' }}>
                  <Typography variant="body2">Your registration:</Typography>
                  <Chip size="small" color={REGISTRATION_STATUS[registration.status]?.color} label={REGISTRATION_STATUS[registration.status]?.label} />
                  {registration.submittedAt && (
                    <Typography variant="caption" color="text.secondary">
                      submitted {formatDateTime(registration.submittedAt)}
                    </Typography>
                  )}
                </Stack>
              )}
              {!assisted && registration?.status === 'REJECTED' && (
                <Alert severity="warning">
                  {registration.reRegistrationRequested ? 'HR has asked you to register again.' : 'Your last registration was rejected.'}
                  {registration.reviewNote ? ` Reason: ${registration.reviewNote}` : ''}
                </Alert>
              )}

              {!assisted && selfBlocked ? (
                <Alert severity="info">{selfBlocked}</Alert>
              ) : (
                <>
                  {assisted ? (
                    <EmployeePicker value={employee} onChange={setEmployee} label="Employee" required />
                  ) : (
                    <TextField
                      size="small"
                      label="Your Employee ID"
                      value={employeeCode}
                      onChange={(event) => setEmployeeCode(event.target.value.toUpperCase())}
                      helperText="The Employee ID (code) on your HR record"
                      required
                      slotProps={{ htmlInput: { maxLength: 20 } }}
                    />
                  )}
                  <Consent checked={consent} onChange={setConsent} assisted={assisted} />
                </>
              )}
            </Stack>
          </CardContent>
        </Card>
      </Grid>

      <Grid size={{ xs: 12, md: 6 }}>
        <Stack spacing={2}>
          {done && (
            <Alert severity="success">
              <AlertTitle>Registration submitted</AlertTitle>
              {done.who ? `${done.who.firstName ?? ''} ${done.who.lastName ?? ''}`.trim() + '’s' : 'Your'} face was registered and is waiting for HR
              approval. It can be used for attendance once approved.
            </Alert>
          )}
          {error && <Alert severity="error">{error}</Alert>}
          {(assisted || !selfBlocked) && (
            <Card variant="outlined">
              <CardContent>
                <FaceCapture
                  onStart={start}
                  onComplete={complete}
                  startLabel="Start face capture"
                  disabled={!ready}
                  hint={assisted ? 'Ask the employee to face the camera in good light.' : undefined}
                />
                {!ready && status?.available && (
                  <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mt: 1, textAlign: 'center' }}>
                    {assisted ? 'Choose the employee and confirm consent to begin.' : 'Enter your Employee ID and give consent to begin.'}
                  </Typography>
                )}
              </CardContent>
            </Card>
          )}
        </Stack>
      </Grid>
    </Grid>
  );
};

export default FaceRegistrationSection;
