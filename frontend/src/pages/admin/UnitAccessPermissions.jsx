import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import Checkbox from '@mui/material/Checkbox';
import Chip from '@mui/material/Chip';
import FormControlLabel from '@mui/material/FormControlLabel';
import Stack from '@mui/material/Stack';
import Typography from '@mui/material/Typography';

/**
 * Unit Access Permissions: which units' data an account may see.
 *
 * The linked employee's own unit is ticked and locked -- it is always included
 * and follows the employee if they move. Every other unit is an additional
 * grant the administrator ticks or unticks. Rows come from `unitAccessRows`.
 *
 * A courtesy view: the server enforces the same rules on save and on every
 * request.
 */
const UnitAccessPermissions = ({ rows = [], onToggle, seesEveryUnit = false, roleLabel = '', hasEmployee = false, loading = false }) => {
  const granted = rows.filter((row) => row.checked).length;
  const hasDefault = rows.some((row) => row.isDefault);

  return (
    <Box>
      <Typography variant="subtitle2">Unit Access Permissions</Typography>

      {seesEveryUnit ? (
        <Alert severity="info" sx={{ mt: 1 }}>
          {roleLabel ? `A ${roleLabel} account` : 'This account'} has access to every unit.
        </Alert>
      ) : (
        <>
          <Typography variant="caption" color="text.secondary" display="block" sx={{ mb: 1 }}>
            The account sees data from the ticked units only. The linked employee&apos;s unit is included automatically
            and follows the employee if they move; tick any additional units.
          </Typography>

          <Box
            role="group"
            aria-label="Unit Access Permissions"
            sx={{ border: 1, borderColor: 'divider', borderRadius: 1, maxHeight: 260, overflowY: 'auto', px: 1.5, py: 0.5 }}
          >
            {loading && (
              <Typography variant="body2" color="text.secondary" sx={{ py: 1 }}>
                Loading units…
              </Typography>
            )}
            {!loading && rows.length === 0 && (
              <Typography variant="body2" color="text.secondary" sx={{ py: 1 }}>
                No units are available to assign.
              </Typography>
            )}
            {!loading &&
              rows.map((row) => (
                <Stack key={row._id} direction="row" spacing={1} sx={{ alignItems: 'center', justifyContent: 'space-between' }}>
                  <FormControlLabel
                    sx={{ mr: 0 }}
                    control={
                      <Checkbox
                        size="small"
                        checked={row.checked}
                        disabled={row.locked}
                        onChange={() => onToggle(row._id)}
                      />
                    }
                    label={
                      <Typography variant="body2">
                        {row.name}
                        {row.inactive && (
                          <Typography component="span" variant="body2" color="text.secondary">
                            {' '}
                            (inactive)
                          </Typography>
                        )}
                      </Typography>
                    }
                  />
                  {row.isDefault && <Chip size="small" color="primary" variant="outlined" label="Default employee unit" />}
                  {!row.isDefault && row.locked && <Chip size="small" variant="outlined" label="Outside your units" />}
                </Stack>
              ))}
          </Box>

          {hasEmployee && !hasDefault && !loading && (
            <Typography variant="caption" color="text.secondary" display="block" sx={{ mt: 0.5 }}>
              The linked employee has no unit yet, so there is no default unit.
            </Typography>
          )}

          {!loading &&
            (granted ? (
              <Typography variant="caption" color="text.secondary" display="block" sx={{ mt: 0.5 }}>
                Access to {granted} {granted === 1 ? 'unit' : 'units'}.
              </Typography>
            ) : (
              <Alert severity="warning" sx={{ mt: 1 }}>
                No units selected. This account will see no unit data.
              </Alert>
            ))}
        </>
      )}
    </Box>
  );
};

export default UnitAccessPermissions;
