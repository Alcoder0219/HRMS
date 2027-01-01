import { useCallback, useEffect, useState } from 'react';
import Alert from '@mui/material/Alert';
import Button from '@mui/material/Button';
import Link from '@mui/material/Link';
import Stack from '@mui/material/Stack';
import Typography from '@mui/material/Typography';
import QrIcon from '@mui/icons-material/QrCode2Outlined';
import OpenIcon from '@mui/icons-material/OpenInNewOutlined';
import RenewIcon from '@mui/icons-material/AutorenewOutlined';

import FormDialog from '@components/common/FormDialog.jsx';
import payrollService from '@services/modules/payroll.service.js';
import { downloadBlob } from '@services/modules/employee.service.js';
import { openPdfTab, showPdf, stickerErrorMessage } from '@utils/assetQr.js';
import { formatDate } from '@utils/format.js';

/**
 * The asset's QR sticker, on its detail page: whether it has one, its public
 * page, printing it, and replacing it when a sticker is lost or copied.
 *
 * Reading never creates a QR code; the asset gets one when it is issued or its
 * sticker first printed.
 */
const AssetQrPanel = ({ asset, canUpdate, onNotice }) => {
  const assetId = asset._id;
  const [qr, setQr] = useState(null);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [renewError, setRenewError] = useState(null);

  const load = useCallback(() => {
    setError(null);
    payrollService
      .getAssetQr(assetId)
      .then((response) => setQr(response.data))
      .catch((rejection) => setError(rejection?.message ?? 'Could not load the QR code'));
  }, [assetId]);

  useEffect(() => {
    load();
  }, [load]);

  const print = async () => {
    setBusy(true);
    const tab = openPdfTab();
    try {
      const blob = await payrollService.printAssetQrSticker(assetId);
      showPdf(tab, blob, `qr-sticker-${asset.assetCode}.pdf`, downloadBlob);
      // Printing gives an asset without a QR code its first one.
      load();
    } catch (rejection) {
      tab?.close();
      onNotice({ severity: 'error', message: stickerErrorMessage(rejection) });
    } finally {
      setBusy(false);
    }
  };

  const regenerate = async () => {
    setBusy(true);
    setRenewError(null);
    try {
      const response = await payrollService.regenerateAssetQr(assetId);
      setQr(response.data);
      setConfirming(false);
      onNotice({ severity: 'success', message: response.message ?? 'New QR code generated. Print a new sticker.' });
    } catch (rejection) {
      setRenewError(rejection?.message ?? 'The QR code could not be replaced');
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <Typography variant="caption" color="text.secondary">
        QR sticker
      </Typography>

      {error && (
        <Alert severity="error" sx={{ mt: 1 }}>
          {error}
        </Alert>
      )}

      {qr && (
        <Typography variant="body2" sx={{ mt: 0.5 }}>
          {qr.qrToken ? (
            <>
              In use since {formatDate(qr.qrGeneratedAt)} ·{' '}
              <Link href={qr.verifyUrl} target="_blank" rel="noopener noreferrer" underline="hover">
                Open public page <OpenIcon sx={{ fontSize: 14, verticalAlign: 'text-bottom' }} />
              </Link>
            </>
          ) : (
            <Typography component="span" variant="body2" color="text.secondary">
              Not generated yet. It is created when the asset is issued or its sticker is printed.
            </Typography>
          )}
        </Typography>
      )}

      {canUpdate && (
        <Stack direction="row" spacing={1} sx={{ mt: 1.5, flexWrap: 'wrap' }} useFlexGap data-print="hide">
          <Button size="small" variant="outlined" startIcon={<QrIcon />} disabled={busy} onClick={print}>
            Print QR sticker
          </Button>
          {qr?.qrToken && (
            <Button size="small" color="inherit" startIcon={<RenewIcon />} disabled={busy} onClick={() => setConfirming(true)}>
              Regenerate QR
            </Button>
          )}
        </Stack>
      )}

      <FormDialog
        open={confirming}
        title="Regenerate this asset's QR code?"
        submitLabel="Regenerate"
        submitColor="warning"
        submitting={busy}
        error={renewError}
        onSubmit={regenerate}
        onClose={() => {
          setConfirming(false);
          setRenewError(null);
        }}
        maxWidth="xs"
      >
        <Typography variant="body2">
          The sticker on {asset.assetCode} stops working immediately and its link will show nothing. Use this when a sticker
          is lost, copied or on the wrong item, then print and attach a new one.
        </Typography>
      </FormDialog>
    </>
  );
};

export default AssetQrPanel;
