import asyncHandler from '../../utils/asyncHandler.js';
import ApiResponse from '../../utils/ApiResponse.js';
import assetQrService from '../../services/employee/assetQr.service.js';

/**
 * The public side of an asset QR sticker. Always fresh -- a reissued asset must
 * never show its previous holder from a cache -- and kept out of search engines.
 */
export const verifyAsset = asyncHandler(async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  return ApiResponse.ok(res, await assetQrService.verifyAssetQr(req.params.token));
});

export default { verifyAsset };
