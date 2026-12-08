import { useEffect, useMemo, useState } from 'react';
import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Chip from '@mui/material/Chip';
import LinearProgress from '@mui/material/LinearProgress';
import MenuItem from '@mui/material/MenuItem';
import Stack from '@mui/material/Stack';
import TextField from '@mui/material/TextField';
import Typography from '@mui/material/Typography';
import RefreshIcon from '@mui/icons-material/Refresh';
import DownloadIcon from '@mui/icons-material/FileDownloadOutlined';

import DataTable from '@components/common/DataTable.jsx';
import attendanceService from '@services/modules/attendance.service.js';
import { downloadBlob } from '@services/modules/employee.service.js';
import { formatDate } from '@utils/format.js';
import { toAttendanceClock } from '@utils/attendanceTime.js';

const ALL = 'ALL';
/** Mirrors MAX_WEEKLY_REPORT_DAYS on the server. */
const MAX_DAYS = 93;

const pad = (number) => String(number).padStart(2, '0');
const isoDay = (date) => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
const fromIso = (text) => {
  const [year, month, day] = String(text).split('-').map(Number);
  return new Date(year, month - 1, day);
};
const daysInRange = (from, to) => Math.round((fromIso(to) - fromIso(from)) / 86_400_000) + 1;

/**
 * This week's Monday to Saturday on the attendance clock. On a Sunday that is
 * the week just finished.
 */
const currentWeek = () => {
  const today = toAttendanceClock(new Date());
  const sinceMonday = (today.getDay() + 6) % 7;
  const monday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - sinceMonday);
  const saturday = new Date(monday.getFullYear(), monday.getMonth(), monday.getDate() + 5);
  return { from: isoDay(monday), to: isoDay(saturday) };
};

/** "11-23-2026", the reference report's own date style for its file name. */
const usDay = (text) => {
  const [year, month, day] = text.split('-');
  return `${month}-${day}-${year}`;
};

const COLUMNS = [
  { key: 'date', label: 'Date', render: (row) => (row.total ? <strong>Total</strong> : formatDate(fromIso(row.date), 'dd-MM-yyyy')) },
  { key: 'earlyGoing', label: 'Early going', align: 'right' },
  { key: 'lateComing', label: 'Late coming', align: 'right' },
  { key: 'notPunched', label: 'Not punched', align: 'right' },
  { key: 'uninformedAbsent', label: 'Uninformed Absent (Unpaid)', align: 'right' },
];
const withTotals = (unit) => [...unit.days, { date: 'total', total: true, ...unit.totals }].map((row) =>
  row.total ? Object.fromEntries(Object.entries(row).map(([key, value]) => [key, typeof value === 'number' ? <strong key={key}>{value}</strong> : value])) : row,
);

/**
 * Weekly Report: per active unit and day, how many uninformed absences, early
 * goings, late comings and missing punches -- the figures the Late coming,
 * Early going and Absence tabs and the Monthly Summary already give -- with an
 * Excel export of one sheet per unit.
 */
const WeeklyReportTab = ({ units = [] }) => {
  const offersAll = units.length > 1;
  const [unitId, setUnitId] = useState(offersAll ? ALL : '');
  const [range, setRange] = useState(currentWeek);
  const [report, setReport] = useState(null);
  const [generatedFor, setGeneratedFor] = useState(null);
  const [loading, setLoading] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [error, setError] = useState(null);

  // Units arrive after the page loads: default to all of them, or to the only one.
  useEffect(() => {
    if (unitId) return;
    if (units.length > 1) setUnitId(ALL);
    else if (units.length === 1) setUnitId(units[0]._id);
  }, [units, unitId]);

  const problem = useMemo(() => {
    if (!unitId) return 'Choose a unit';
    if (!range.from) return 'Choose a start date';
    if (!range.to) return 'Choose an end date';
    if (range.to < range.from) return 'The end date cannot be before the start date';
    if (daysInRange(range.from, range.to) > MAX_DAYS) return `Choose at most ${MAX_DAYS} days`;
    return null;
  }, [unitId, range]);

  const params = { unitId, from: range.from, to: range.to };
  const key = JSON.stringify(params);
  // Export only what is on screen: a filter changed since Generate disables it.
  const exportReady = Boolean(report) && generatedFor === key && !problem;

  const generate = async () => {
    if (problem) return;
    setLoading(true);
    setError(null);
    try {
      const response = await attendanceService.weeklyReport(params);
      setReport(response.data ?? null);
      setGeneratedFor(key);
    } catch (rejection) {
      setReport(null);
      setGeneratedFor(null);
      setError(rejection?.message ?? 'Could not generate the report');
    } finally {
      setLoading(false);
    }
  };

  const exportExcel = async () => {
    setExporting(true);
    setError(null);
    try {
      const blob = await attendanceService.exportWeeklyReport(params);
      const single = unitId !== ALL ? ` - ${report.units[0]?.code ?? ''}` : '';
      downloadBlob(blob, `AMSONS GROUP WEEKLY ATTENDANCE REPORT(${usDay(range.from)} to ${usDay(range.to)})${single}.xlsx`);
    } catch (rejection) {
      setError(rejection?.message ?? 'The export failed');
    } finally {
      setExporting(false);
    }
  };

  const setDate = (field) => (event) => setRange((previous) => ({ ...previous, [field]: event.target.value }));

  return (
    <Box>
      {(loading || exporting) && <LinearProgress sx={{ mb: 2 }} />}

      {error && (
        <Alert severity="error" sx={{ mb: 2 }} onClose={() => setError(null)}>
          {error}
        </Alert>
      )}

      <Box
        data-print="hide"
        sx={{
          display: 'grid',
          gridTemplateColumns: { xs: '1fr', sm: 'minmax(220px, 300px) 170px 170px auto auto 1fr' },
          gap: 1,
          alignItems: 'start',
          mb: 2,
        }}
      >
        <TextField select required size="small" label="Unit" value={unitId} onChange={(event) => setUnitId(event.target.value)}>
          {offersAll && <MenuItem value={ALL}>All Active Units</MenuItem>}
          {units.map((unit) => (
            <MenuItem key={unit._id} value={unit._id}>
              {unit.code ? `${unit.name} (${unit.code})` : unit.name}
            </MenuItem>
          ))}
        </TextField>

        <TextField
          required
          size="small"
          type="date"
          label="Start Date"
          value={range.from}
          onChange={setDate('from')}
          slotProps={{ inputLabel: { shrink: true } }}
        />

        <TextField
          required
          size="small"
          type="date"
          label="End Date"
          value={range.to}
          onChange={setDate('to')}
          error={Boolean(range.from && range.to && range.to < range.from)}
          helperText={range.from && range.to && range.to < range.from ? 'Before the start date' : ' '}
          slotProps={{ inputLabel: { shrink: true }, htmlInput: { min: range.from || undefined } }}
        />

        <Button variant="outlined" startIcon={<RefreshIcon />} onClick={generate} disabled={Boolean(problem) || loading}>
          Generate Report
        </Button>

        <Button variant="contained" startIcon={<DownloadIcon />} onClick={exportExcel} disabled={!exportReady || exporting}>
          Export Excel
        </Button>
      </Box>

      {problem && (unitId || units.length === 0) && (
        <Alert severity={units.length === 0 ? 'info' : 'warning'} sx={{ mb: 2 }}>
          {units.length === 0 ? 'No active units are available to you.' : problem}
        </Alert>
      )}

      {report && generatedFor !== key && !loading && (
        <Alert severity="info" sx={{ mb: 2 }}>
          The filters changed since this report was generated. Generate it again to export.
        </Alert>
      )}

      {!report && !loading && !error && (
        <Typography variant="body2" color="text.secondary" sx={{ py: 4, textAlign: 'center' }}>
          Choose a unit and dates, then Generate Report.
        </Typography>
      )}

      {report && (
        <Stack spacing={3}>
          <Stack direction="row" spacing={1} useFlexGap sx={{ flexWrap: 'wrap', alignItems: 'center' }}>
            <Typography variant="subtitle2">{report.label}</Typography>
            <Chip size="small" variant="outlined" label={`${report.units.length} unit${report.units.length === 1 ? '' : 's'}`} />
            <Chip size="small" variant="outlined" label={`${report.days.length} day${report.days.length === 1 ? '' : 's'}`} />
          </Stack>

          {report.units.length === 0 && (
            <Alert severity="info">No active units to report on.</Alert>
          )}

          {report.units.map((unit) => (
            <Box key={unit._id}>
              <Stack direction="row" spacing={1} useFlexGap sx={{ alignItems: 'baseline', mb: 1, flexWrap: 'wrap' }}>
                <Typography variant="subtitle1" sx={{ fontWeight: 600 }}>
                  {unit.name}
                </Typography>
                <Typography variant="caption" color="text.secondary">
                  {unit.code} · {unit.employees} employee{unit.employees === 1 ? '' : 's'}
                </Typography>
              </Stack>
              <DataTable columns={COLUMNS} rows={withTotals(unit)} getKey={(row) => `${unit._id}-${row.date}`} />
            </Box>
          ))}
        </Stack>
      )}
    </Box>
  );
};

export default WeeklyReportTab;
