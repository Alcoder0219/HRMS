import { useEffect, useState } from 'react';
import { useParams } from 'react-router-dom';
import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Chip from '@mui/material/Chip';
import CircularProgress from '@mui/material/CircularProgress';
import Divider from '@mui/material/Divider';
import Paper from '@mui/material/Paper';
import Stack from '@mui/material/Stack';
import Typography from '@mui/material/Typography';
import { alpha } from '@mui/material/styles';
import VerifiedIcon from '@mui/icons-material/VerifiedUserOutlined';
import StockIcon from '@mui/icons-material/Inventory2Outlined';
import WarningIcon from '@mui/icons-material/ReportProblemOutlined';
import UnknownIcon from '@mui/icons-material/QrCodeScannerOutlined';
import PersonIcon from '@mui/icons-material/PersonOutlineOutlined';
import DevicesIcon from '@mui/icons-material/DevicesOutlined';

import BrandMark from '@components/common/BrandMark.jsx';
import { verifyAsset } from '@services/modules/publicAsset.service.js';
import { humanize } from '@utils/format.js';

/**
 * What a scanned asset QR sticker opens: public, read-only, no sign-in.
 *
 * Built for a phone held over a sticker -- one column, large type, the answer
 * ("who has this?") at the top. It shows only what the API's public endpoint
 * returns, which is only what identifies the item and who it is with.
 */

const STATUS_COLOR = {
  AVAILABLE: 'success',
  ASSIGNED: 'primary',
  RETURNED: 'default',
  LOST: 'error',
  DAMAGED: 'warning',
  RETIRED: 'default',
};

/** The one-line answer at the top, by the asset's state. */
const headline = (asset, holder) => {
  if (holder) return { severity: 'info', icon: <VerifiedIcon />, text: `Assigned to ${holder.name}` };
  switch (asset.status) {
    case 'AVAILABLE':
      return { severity: 'success', icon: <StockIcon />, text: 'In stock — not assigned to anyone' };
    case 'DAMAGED':
      return { severity: 'warning', icon: <WarningIcon />, text: 'Returned damaged — not assigned to anyone' };
    case 'LOST':
      return { severity: 'error', icon: <WarningIcon />, text: 'Reported lost — not assigned to anyone' };
    case 'RETIRED':
      return { severity: 'warning', icon: <WarningIcon />, text: 'Retired — no longer in use' };
    default:
      return { severity: 'info', icon: <StockIcon />, text: 'Not assigned to anyone' };
  }
};

const Row = ({ label, value }) => (
  <Stack direction="row" spacing={2} sx={{ py: 0.9, justifyContent: 'space-between', alignItems: 'baseline' }}>
    <Typography variant="body2" color="text.secondary" sx={{ flexShrink: 0 }}>
      {label}
    </Typography>
    <Typography variant="body2" sx={{ fontWeight: 600, textAlign: 'right', wordBreak: 'break-word' }}>
      {value || '—'}
    </Typography>
  </Stack>
);

const Section = ({ icon: Icon, title, children }) => (
  <Paper variant="outlined" sx={{ p: { xs: 2, sm: 2.5 }, borderRadius: 3 }}>
    <Stack direction="row" spacing={1} sx={{ alignItems: 'center', mb: 1 }}>
      <Icon fontSize="small" color="primary" />
      <Typography variant="subtitle1" sx={{ fontWeight: 700 }}>
        {title}
      </Typography>
    </Stack>
    <Divider sx={{ mb: 0.5 }} />
    {children}
  </Paper>
);

const Shell = ({ children }) => (
  <Box
    sx={{
      minHeight: '100vh',
      px: 2,
      py: { xs: 2.5, sm: 4 },
      background: (theme) =>
        theme.palette.mode === 'light'
          ? 'linear-gradient(140deg, #eef3fb 0%, #f7f9fc 55%, #eaf0f8 100%)'
          : 'linear-gradient(140deg, #0d1218 0%, #121922 55%, #0f151c 100%)',
    }}
  >
    <Box sx={{ width: '100%', maxWidth: 560, mx: 'auto' }}>
      <Stack direction="row" sx={{ alignItems: 'center', justifyContent: 'space-between', mb: 2.5 }}>
        <BrandMark />
        <Typography variant="caption" color="text.secondary" sx={{ fontWeight: 600, textAlign: 'right' }}>
          Asset verification
        </Typography>
      </Stack>
      <Stack spacing={2}>{children}</Stack>
    </Box>
  </Box>
);

const AssetVerifyPage = () => {
  const { token } = useParams();
  const [result, setResult] = useState(null);
  const [error, setError] = useState(null);
  const [loading, setLoading] = useState(true);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);

    verifyAsset(token)
      .then((data) => {
        if (!cancelled) setResult(data);
      })
      .catch((rejection) => {
        if (!cancelled) {
          setResult(null);
          setError(rejection);
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [token, attempt]);

  // Kept out of search engines, as the API response itself is.
  useEffect(() => {
    const robots = document.createElement('meta');
    robots.name = 'robots';
    robots.content = 'noindex, nofollow';
    document.head.appendChild(robots);
    return () => robots.remove();
  }, []);

  useEffect(() => {
    document.title = result ? `${result.asset.assetCode} · Asset verification` : 'Asset verification · Amsons Group';
  }, [result]);

  if (loading) {
    return (
      <Shell>
        <Box sx={{ display: 'grid', placeItems: 'center', py: 10 }}>
          <CircularProgress aria-label="Checking the QR code" />
        </Box>
      </Shell>
    );
  }

  if (error) {
    const notFound = error.status === 404;
    return (
      <Shell>
        <Paper variant="outlined" sx={{ p: 3, borderRadius: 3, textAlign: 'center' }}>
          <UnknownIcon color={notFound ? 'warning' : 'disabled'} sx={{ fontSize: 48, mb: 1 }} />
          <Typography variant="h6" sx={{ fontWeight: 700 }}>
            {notFound ? 'QR code not recognised' : 'Could not check this QR code'}
          </Typography>
          <Typography variant="body2" color="text.secondary" sx={{ mt: 1 }}>
            {notFound
              ? 'This QR code is not valid or is no longer in use. If it is on company property, please report it to the HR or IT department.'
              : error.message}
          </Typography>
          {!notFound && (
            <Button variant="outlined" sx={{ mt: 2 }} onClick={() => setAttempt((count) => count + 1)}>
              Try again
            </Button>
          )}
        </Paper>
      </Shell>
    );
  }

  const { asset, holder, holderAssets } = result;
  const top = headline(asset, holder);

  return (
    <Shell>
      <Alert severity={top.severity} icon={top.icon} sx={{ borderRadius: 3, alignItems: 'center', '& .MuiAlert-message': { fontWeight: 600 } }}>
        {top.text}
      </Alert>

      <Section icon={DevicesIcon} title="Asset">
        <Box sx={{ pt: 1, pb: 0.5 }}>
          <Typography variant="h6" sx={{ fontWeight: 700, lineHeight: 1.25, wordBreak: 'break-word' }}>
            {asset.name}
          </Typography>
          <Typography variant="body2" color="text.secondary" sx={{ fontWeight: 600, letterSpacing: '0.04em' }}>
            {asset.assetCode}
          </Typography>
        </Box>
        <Row label="Category" value={asset.category} />
        <Row label="Make" value={asset.make} />
        <Row label="Model" value={asset.model} />
        <Row label="Serial number" value={asset.serialNumber} />
        <Row label="Condition" value={asset.condition ? humanize(asset.condition) : null} />
        <Stack direction="row" spacing={2} sx={{ py: 0.9, justifyContent: 'space-between', alignItems: 'center' }}>
          <Typography variant="body2" color="text.secondary">
            Status
          </Typography>
          <Chip size="small" label={humanize(asset.status)} color={STATUS_COLOR[asset.status] ?? 'default'} variant="outlined" />
        </Stack>
      </Section>

      {holder && (
        <Section icon={PersonIcon} title="Assigned to">
          <Row label="Employee name" value={holder.name} />
          <Row label="Employee ID" value={[holder.employeeId, holder.employeeCode].filter(Boolean).join(' · ')} />
          <Row label="Unit" value={holder.unit} />
          <Row label="Department" value={holder.department} />
          <Row label="Assets currently assigned" value={String(holder.assetCount)} />
        </Section>
      )}

      {holder && holderAssets.length > 0 && (
        <Section icon={DevicesIcon} title={`All assets with ${holder.name}`}>
          <Stack spacing={1} sx={{ pt: 1 }}>
            {holderAssets.map((item) => (
              <Box
                key={item.assetCode}
                aria-current={item.scanned ? 'true' : undefined}
                sx={(theme) => ({
                  p: 1.5,
                  borderRadius: 2,
                  border: 1,
                  borderColor: item.scanned ? 'primary.main' : 'divider',
                  borderWidth: item.scanned ? 2 : 1,
                  bgcolor: item.scanned ? alpha(theme.palette.primary.main, theme.palette.mode === 'light' ? 0.08 : 0.16) : 'transparent',
                })}
              >
                <Stack direction="row" spacing={1} sx={{ justifyContent: 'space-between', alignItems: 'flex-start' }}>
                  <Box sx={{ minWidth: 0 }}>
                    <Typography variant="body2" sx={{ fontWeight: 700, wordBreak: 'break-word' }}>
                      {item.name}
                    </Typography>
                    <Typography variant="caption" color="text.secondary" sx={{ display: 'block' }}>
                      {[item.assetCode, item.category, [item.make, item.model].filter(Boolean).join(' ')].filter(Boolean).join(' · ')}
                    </Typography>
                  </Box>
                  {item.scanned && <Chip size="small" color="primary" label="Scanned" sx={{ flexShrink: 0 }} />}
                </Stack>
              </Box>
            ))}
          </Stack>
        </Section>
      )}

      <Typography variant="caption" color="text.secondary" sx={{ textAlign: 'center', px: 2 }}>
        Current record in Amsons Group HRMS, checked {new Date(result.checkedAt).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' })}.
      </Typography>
    </Shell>
  );
};

export default AssetVerifyPage;
