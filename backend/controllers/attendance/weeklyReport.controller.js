import asyncHandler from '../../utils/asyncHandler.js';
import ApiResponse from '../../utils/ApiResponse.js';
import service from '../../services/attendance/weeklyReport.service.js';

const query = (req) => req.validatedQuery ?? {};

/** The Weekly Report figures for the chosen unit(s) and dates. */
export const weeklyReport = asyncHandler(async (req, res) =>
  ApiResponse.ok(res, await service.weeklyReport(query(req), req), 'Weekly report'),
);

/** The same report as the Excel workbook, one sheet per unit. */
export const exportWeeklyReport = asyncHandler(async (req, res) => {
  const { buffer, filename, sheetCount } = await service.exportWeeklyReport(query(req), req);

  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.setHeader('X-Total-Count', String(sheetCount));
  return res.status(200).send(buffer);
});

export default { weeklyReport, exportWeeklyReport };
