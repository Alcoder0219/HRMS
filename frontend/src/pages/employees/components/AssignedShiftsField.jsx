import Box from '@mui/material/Box';
import Checkbox from '@mui/material/Checkbox';
import Chip from '@mui/material/Chip';
import ListItemText from '@mui/material/ListItemText';
import MenuItem from '@mui/material/MenuItem';
import Stack from '@mui/material/Stack';
import TextField from '@mui/material/TextField';

import { needsPrimaryShift, withSelectedShifts } from '@utils/shiftAssignment.js';

/**
 * Every shift assigned to the employee, and -- once there is more than one --
 * which of them is the primary shift attendance is worked out on.
 *
 * `options` is the active Shift Master; `assigned` adds any shift the employee
 * already has that is no longer active, so it stays visible and removable.
 */
const AssignedShiftsField = ({ shiftId, shiftIds, options = [], assigned = [], errors = {}, onChange }) => {
  const shifts = new Map([...assigned.filter((shift) => shift?._id), ...options].map((shift) => [shift._id, shift]));
  const nameOf = (id) => shifts.get(id)?.name ?? 'Unknown shift';
  const several = shiftIds.length > 1;
  const choose = needsPrimaryShift({ shiftId, shiftIds });
  const select = (selected) => onChange(withSelectedShifts(shiftId, selected));

  return (
    <Stack spacing={2}>
      <TextField
        select
        label="Assigned Shifts"
        value={shiftIds}
        onChange={(event) => select(event.target.value)}
        error={Boolean(errors.shiftIds)}
        helperText={errors.shiftIds}
        slotProps={{
          select: {
            multiple: true,
            renderValue: (selected) => (
              <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 0.5 }}>
                {selected.map((id) => (
                  <Chip
                    key={id}
                    size="small"
                    label={nameOf(id)}
                    color={several && id === shiftId ? 'primary' : 'default'}
                    onDelete={() => select(shiftIds.filter((other) => other !== id))}
                    // Otherwise pressing the chip's delete icon opens the menu.
                    onMouseDown={(event) => event.stopPropagation()}
                  />
                ))}
              </Box>
            ),
          },
        }}
      >
        {[...shifts.values()].map((shift) => (
          <MenuItem key={shift._id} value={shift._id} dense>
            <Checkbox size="small" checked={shiftIds.includes(shift._id)} sx={{ py: 0 }} />
            <ListItemText primary={shift.name} />
          </MenuItem>
        ))}
      </TextField>

      {several && (
        <TextField
          select
          required
          label="Primary shift"
          value={shiftId}
          onChange={(event) => onChange({ shiftIds, shiftId: event.target.value })}
          error={choose || Boolean(errors.shiftId)}
          helperText={errors.shiftId ?? (choose ? 'Choose the primary shift' : 'Attendance and overtime are worked out on this shift')}
        >
          {shiftIds.map((id) => (
            <MenuItem key={id} value={id}>
              {nameOf(id)}
            </MenuItem>
          ))}
        </TextField>
      )}
    </Stack>
  );
};

export default AssignedShiftsField;
