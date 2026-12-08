import path from 'node:path';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import ExcelJS from 'exceljs';
import JSZip from 'jszip';

/**
 * The Weekly Report workbook, laid out after "AMSONS GROUP WEEKLY ATTENDANCE
 * REPORT": one sheet per unit, each a framed page with the group header, the
 * daily attendance table (DATE / ATTENDANCE / VALUE), the staff attendance
 * summary (one row per date) and a line chart of that summary.
 *
 * The reference's pivot table, slicer and timeline are Excel-only features;
 * the summary is written as formatted cells and the chart as a native Excel
 * line chart over them, which ExcelJS cannot write -- it is added to the
 * saved file afterwards (see `addCharts`).
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const GROUP_LOGO = path.join(here, '..', 'assets', 'reports', 'amsons-group-logo.png');

/* ------------------------------------------------------------- palette -- */

/** Excel's tint: lighten (positive) or darken (negative) in HSL, as Office does. */
const tint = (hex, amount) => {
  const [r, g, b] = [0, 2, 4].map((at) => parseInt(hex.slice(at, at + 2), 16) / 255);
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  let h = 0;
  let s = 0;
  let l = (max + min) / 2;
  if (max !== min) {
    const d = max - min;
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    h = max === r ? (g - b) / d + (g < b ? 6 : 0) : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
    h /= 6;
  }
  l = amount < 0 ? l * (1 + amount) : l * (1 - amount) + amount;
  const hue = (p, q, t) => {
    const x = t < 0 ? t + 1 : t > 1 ? t - 1 : t;
    if (x < 1 / 6) return p + (q - p) * 6 * x;
    if (x < 1 / 2) return q;
    if (x < 2 / 3) return p + (q - p) * (2 / 3 - x) * 6;
    return p;
  };
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  const channels = s === 0 ? [l, l, l] : [hue(p, q, h + 1 / 3), hue(p, q, h), hue(p, q, h - 1 / 3)];
  return channels.map((value) => Math.round(value * 255).toString(16).padStart(2, '0').toUpperCase()).join('');
};

// The reference workbook's theme.
const ACCENT1 = '156082';
const ACCENT6 = '4EA72E';
const SERIES_COLOURS = ['156082', 'E97132', '196B24', '0F9ED5'];

const COLOUR = {
  black: 'FF000000',
  greenFill: 'FFC6EFCE',
  greenText: 'FF006100',
  amberFill: 'FFFFEB9C',
  amberTitle: 'FF9C5700',
  amberText: 'FF9C6500',
  yellow: 'FFFFFF00',
  blueBand: `FF${tint(ACCENT1, 0.8)}`,
  note: `FF${tint('E8E8E8', -0.25)}`,
  tab: `FF${tint(ACCENT6, 0.4)}`,
};

/* -------------------------------------------------------------- styling -- */

const FONT = 'Calibri';
const font = (overrides = {}) => ({ name: FONT, size: 8, color: { argb: COLOUR.black }, ...overrides });
const solid = (argb) => ({ type: 'pattern', pattern: 'solid', fgColor: { argb } });
const line = (style) => (style ? { style, color: { argb: COLOUR.black } } : undefined);
const box = ({ left, right, top, bottom } = {}) =>
  Object.fromEntries(Object.entries({ left: line(left), right: line(right), top: line(top), bottom: line(bottom) }).filter(([, value]) => value));
const CENTRE = { horizontal: 'center', vertical: 'middle' };
const DATE_FORMAT = 'mm-dd-yy'; // Excel's built-in short date (14), shown in the reader's own date style
const COUNT_FORMAT = '0';

const put = (sheet, address, value, style = {}) => {
  const cell = sheet.getCell(address);
  if (value !== undefined) cell.value = value;
  cell.font = style.font ?? font();
  cell.alignment = style.alignment ?? CENTRE;
  if (style.fill) cell.fill = style.fill;
  if (style.border) cell.border = style.border;
  if (style.numFmt) cell.numFmt = style.numFmt;
  return cell;
};

/** Excel's day number for "YYYY-MM-DD" -- written as a number, so no time zone can move it. */
const serial = (isoDay) => {
  const [year, month, day] = isoDay.split('-').map(Number);
  return Date.UTC(year, month - 1, day) / 86_400_000 + 25_569;
};

// The reference's widths, except F (at 7.3 a dd-mm-yyyy date shows as #####
// there) and J (wide enough for "Uninformed Absent (Unpaid)" on one line).
const COLUMN_WIDTHS = { A: 0.7, B: 8.6, C: 19.7, D: 6.6, E: 0.6, F: 8.6, G: 15.5, H: 7.3, I: 8.1, J: 19, K: 1.3, L: 9.1, M: 9.1, N: 9.1 };
// The reference's rows are 8-point text at about 10 points high.
const ROW_HEIGHT = 10.2;
const SUMMARY_COLUMNS = [
  { column: 'G', key: 'earlyGoing' },
  { column: 'H', key: 'lateComing' },
  { column: 'I', key: 'notPunched' },
  { column: 'J', key: 'uninformedAbsent' },
];
const CHART_ROWS = 16;

/** A worksheet name Excel accepts: no []:*?/\, at most 31 characters, unique. */
export const sheetNameFor = (name, taken) => {
  const base = String(name ?? 'Unit').replace(/[[\]:*?/\\]/g, ' ').replace(/^'+|'+$/g, '').replace(/\s+/g, ' ').trim().slice(0, 31) || 'Unit';
  let candidate = base.toLowerCase() === 'history' ? `${base} ` : base;
  for (let copy = 2; taken.has(candidate.toLowerCase()); copy += 1) {
    const suffix = ` (${copy})`;
    candidate = `${base.slice(0, 31 - suffix.length)}${suffix}`;
  }
  taken.add(candidate.toLowerCase());
  return candidate;
};

/* ------------------------------------------------------------ one sheet -- */

const writeUnitSheet = (workbook, logoId, sheetName, unit, report, preparedBy) => {
  const sheet = workbook.addWorksheet(sheetName, {
    properties: { tabColor: { argb: COLOUR.tab }, defaultRowHeight: 10.2 },
    views: [{ showGridLines: false }],
    pageSetup: {
      paperSize: 9,
      orientation: 'landscape',
      fitToPage: true,
      fitToWidth: 1,
      fitToHeight: 0,
      margins: { left: 0.7, right: 0.7, top: 0.75, bottom: 0.75, header: 0.3, footer: 0.3 },
    },
  });
  Object.entries(COLUMN_WIDTHS).forEach(([column, width]) => {
    sheet.getColumn(column).width = width;
  });

  const categories = report.categories;
  const labelOf = Object.fromEntries(categories.map((category) => [category.key, category.label]));
  const days = unit.days;
  const dailyEnd = 6 + days.length * categories.length;
  const summaryEnd = 7 + days.length;
  const chartTop = summaryEnd + 2;
  const noteRow = chartTop + CHART_ROWS + 1;
  const frameBottom = Math.max(dailyEnd, noteRow) + 1;

  /* Header: logo and AMSONS GROUP on green, the title on amber, the week on blue. */
  sheet.getRow(1).height = 10.8;
  sheet.getRow(2).height = 49.5;
  ['B', 'C', 'D', 'E', 'F', 'G'].forEach((column) =>
    put(sheet, `${column}2`, undefined, { fill: solid(COLOUR.greenFill), border: box({ top: 'medium', left: column === 'B' ? 'medium' : null }) }),
  );
  sheet.mergeCells('H2:N2');
  put(sheet, 'H2', 'AMSONS GROUP', {
    font: font({ size: 20, bold: true, color: { argb: COLOUR.greenText } }),
    fill: solid(COLOUR.greenFill),
    alignment: { horizontal: 'left', vertical: 'middle' },
    border: box({ top: 'medium', right: 'medium' }),
  });
  sheet.addImage(logoId, { tl: { col: 6.1, row: 1.08 }, ext: { width: 76, height: 54 }, editAs: 'oneCell' });

  sheet.getRow(3).height = 14.4;
  sheet.mergeCells('B3:N3');
  put(sheet, 'B3', 'STAFF ATTENDANCE REPORT', {
    font: font({ size: 11, bold: true, color: { argb: COLOUR.amberTitle } }),
    fill: solid(COLOUR.amberFill),
    border: box({ left: 'medium', right: 'medium' }),
  });

  sheet.getRow(4).height = 14.4;
  sheet.mergeCells('B4:N4');
  put(sheet, 'B4', report.label, {
    font: font({ size: 11, bold: true }),
    fill: solid(COLOUR.blueBand),
    border: box({ left: 'medium', right: 'medium' }),
  });
  sheet.getRow(5).height = 10.8;

  /* Daily attendance: DATE / ATTENDANCE / VALUE, four rows a day. */
  const headerStyle = (border) => ({ font: font({ bold: true, color: { argb: COLOUR.amberText } }), fill: solid(COLOUR.amberFill), border });
  put(sheet, 'B6', 'DATE', headerStyle(box({ left: 'medium', right: 'thin', bottom: 'thin' })));
  put(sheet, 'C6', 'ATTENDANCE', headerStyle(box({ left: 'thin', right: 'thin', bottom: 'thin' })));
  put(sheet, 'D6', 'VALUE', headerStyle(box({ left: 'thin', bottom: 'thin' })));
  sheet.getRow(6).height = 10.8;
  sheet.getRow(7).height = 10.8;

  let row = 7;
  days.forEach((day) => {
    categories.forEach((category) => {
      // Banded like the reference's table style: every other data row shaded.
      const band = (row - 7) % 2 === 0 ? solid(COLOUR.blueBand) : undefined;
      const thin = box({ left: 'thin', right: 'thin', top: 'thin', bottom: 'thin' });
      put(sheet, `B${row}`, serial(day.date), { numFmt: DATE_FORMAT, fill: band, border: box({ left: 'medium', right: 'thin', top: 'thin', bottom: 'thin' }) });
      put(sheet, `C${row}`, category.label, { fill: band, border: thin });
      put(sheet, `D${row}`, day[category.key], { numFmt: COUNT_FORMAT, fill: band, border: thin });
      row += 1;
    });
  });
  sheet.autoFilter = `B6:D${dailyEnd}`;

  /* Staff attendance summary: one row per date, the four categories across. */
  sheet.mergeCells('G6:J6');
  put(sheet, 'F6', ' ', { border: box({ left: 'medium', right: 'medium', top: 'medium', bottom: 'medium' }) });
  put(sheet, 'G6', 'STAFF ATTENDANCE', { border: box({ left: 'medium', right: 'medium', top: 'medium', bottom: 'medium' }) });
  put(sheet, 'F7', 'Date', { border: box({ left: 'medium', right: 'medium', top: 'medium', bottom: 'medium' }) });
  SUMMARY_COLUMNS.forEach(({ column, key }, index) => {
    put(sheet, `${column}7`, labelOf[key], {
      fill: solid(COLOUR.yellow),
      border: box({ left: index === 0 ? 'medium' : 'thin', right: index === SUMMARY_COLUMNS.length - 1 ? 'medium' : 'thin', top: 'medium', bottom: 'medium' }),
    });
  });
  days.forEach((day, index) => {
    const at = 8 + index;
    const top = index === 0 ? 'medium' : 'thin';
    const bottom = index === days.length - 1 ? 'medium' : 'thin';
    put(sheet, `F${at}`, serial(day.date), { numFmt: DATE_FORMAT, border: box({ left: 'medium', right: 'medium', top, bottom }) });
    SUMMARY_COLUMNS.forEach(({ column, key }, position) => {
      put(sheet, `${column}${at}`, day[key], {
        numFmt: COUNT_FORMAT,
        border: box({ left: position === 0 ? 'medium' : 'thin', right: position === SUMMARY_COLUMNS.length - 1 ? 'medium' : 'thin', top, bottom }),
      });
    });
  });

  /* Prepared-by note under the chart, as the reference signs its pages. */
  sheet.mergeCells(`L${noteRow}:N${noteRow}`);
  put(sheet, `L${noteRow}`, `Prepared by: ${preparedBy ?? 'Amsons HRMS'}`, {
    font: font({ italic: true, color: { argb: COLOUR.note } }),
    alignment: { horizontal: 'right', vertical: 'middle' },
  });

  /* The page frame: medium lines down B and N, closed along the bottom. */
  for (let at = 5; at < frameBottom; at += 1) {
    const left = sheet.getCell(`B${at}`);
    if (!left.border?.left) left.border = { ...(left.border ?? {}), left: line('medium') };
    const right = sheet.getCell(`N${at}`);
    right.border = { ...(right.border ?? {}), right: line('medium') };
  }
  ['B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J', 'K', 'L', 'M', 'N'].forEach((column) => {
    const cell = sheet.getCell(`${column}${frameBottom}`);
    cell.border = box({ bottom: 'medium', left: column === 'B' ? 'medium' : null, right: column === 'N' ? 'medium' : null });
  });
  // Every row from the tables down at the reference's compact height: the
  // workbook's default 11-point font would otherwise make them half as tall again.
  for (let at = 5; at <= frameBottom; at += 1) sheet.getRow(at).height = ROW_HEIGHT;
  sheet.pageSetup.printArea = `A1:N${frameBottom}`;

  return { sheetName, unit, chartTop, summaryEnd };
};

/* --------------------------------------------------------------- charts -- */

// Element text only (never attributes), so quotes stay as Excel writes them.
const xml = (text) => String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const ref = (sheetName, range) => `'${sheetName.replace(/'/g, "''")}'!${range}`;

const textProps = (size = 900, extra = '') =>
  `<c:txPr><a:bodyPr rot="${extra || '-60000000'}" spcFirstLastPara="1" vertOverflow="ellipsis" vert="horz" wrap="square" anchor="ctr" anchorCtr="1"/><a:lstStyle/><a:p><a:pPr><a:defRPr sz="${size}" b="0" i="0" u="none" strike="noStrike" kern="1200" baseline="0"><a:solidFill><a:srgbClr val="000000"/></a:solidFill><a:latin typeface="+mn-lt"/><a:ea typeface="+mn-ea"/><a:cs typeface="+mn-cs"/></a:defRPr></a:pPr><a:endParaRPr lang="en-US"/></a:p></c:txPr>`;
const gridLine = '<a:ln w="9525" cap="flat" cmpd="sng" algn="ctr"><a:solidFill><a:srgbClr val="D9D9D9"/></a:solidFill><a:round/></a:ln>';

/**
 * Whole-number gridline steps: counts are people, and without a fixed step an
 * all-zero sheet is labelled 0, 0.2, 0.4 ... -- shown as "0 0 0 1 1 1".
 */
const axisStep = (largest) => {
  // About five gridlines at most: the chart is short, and more crowd the labels.
  if (largest <= 5) return 1;
  return [2, 5, 10, 20, 25, 50, 100, 200, 250, 500, 1000].find((step) => largest / step <= 5) ?? Math.ceil(largest / 5);
};

/** A line chart of the summary table, as the reference charts its pivot. */
const chartXml = ({ sheetName, unit, report }) => {
  const days = unit.days;
  const largest = Math.max(0, ...days.flatMap((day) => SUMMARY_COLUMNS.map(({ key }) => day[key] ?? 0)));
  const step = axisStep(largest);
  const top = Math.max(step, Math.ceil(largest / step) * step);
  const first = 8;
  const last = 7 + days.length;
  const labelOf = Object.fromEntries(report.categories.map((category) => [category.key, category.label]));
  const dateCache = `<c:numCache><c:formatCode>m/d/yyyy</c:formatCode><c:ptCount val="${days.length}"/>${days.map((day, index) => `<c:pt idx="${index}"><c:v>${serial(day.date)}</c:v></c:pt>`).join('')}</c:numCache>`;

  const series = SUMMARY_COLUMNS.map(({ column, key }, index) => {
    const colour = SERIES_COLOURS[index];
    return `<c:ser><c:idx val="${index}"/><c:order val="${index}"/>`
      + `<c:tx><c:strRef><c:f>${xml(ref(sheetName, `$${column}$7`))}</c:f><c:strCache><c:ptCount val="1"/><c:pt idx="0"><c:v>${xml(labelOf[key])}</c:v></c:pt></c:strCache></c:strRef></c:tx>`
      + `<c:spPr><a:ln w="28575" cap="rnd"><a:solidFill><a:srgbClr val="${colour}"/></a:solidFill><a:round/></a:ln><a:effectLst/></c:spPr>`
      + `<c:marker><c:symbol val="circle"/><c:size val="5"/><c:spPr><a:solidFill><a:srgbClr val="${colour}"/></a:solidFill><a:ln w="9525"><a:solidFill><a:srgbClr val="${colour}"/></a:solidFill></a:ln><a:effectLst/></c:spPr></c:marker>`
      + `<c:cat><c:numRef><c:f>${xml(ref(sheetName, `$F$${first}:$F$${last}`))}</c:f>${dateCache}</c:numRef></c:cat>`
      + `<c:val><c:numRef><c:f>${xml(ref(sheetName, `$${column}$${first}:$${column}$${last}`))}</c:f><c:numCache><c:formatCode>0</c:formatCode><c:ptCount val="${days.length}"/>${days.map((day, at) => `<c:pt idx="${at}"><c:v>${day[key]}</c:v></c:pt>`).join('')}</c:numCache></c:numRef></c:val>`
      + '<c:smooth val="0"/></c:ser>';
  }).join('');

  const title = String(unit.name).toUpperCase();
  return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
    + '<c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
    + '<c:date1904 val="0"/><c:lang val="en-US"/><c:roundedCorners val="0"/>'
    + '<c:chart>'
    + `<c:title><c:tx><c:rich><a:bodyPr rot="0" spcFirstLastPara="1" vertOverflow="ellipsis" vert="horz" wrap="square" anchor="ctr" anchorCtr="1"/><a:lstStyle/><a:p><a:pPr><a:defRPr sz="1600" b="1" i="0" u="none" strike="noStrike" kern="1200" baseline="0"><a:solidFill><a:srgbClr val="${ACCENT6}"/></a:solidFill><a:latin typeface="+mn-lt"/><a:ea typeface="+mn-ea"/><a:cs typeface="+mn-cs"/></a:defRPr></a:pPr><a:r><a:rPr lang="en-US" sz="1600" b="1"><a:solidFill><a:srgbClr val="${ACCENT6}"/></a:solidFill></a:rPr><a:t>${xml(title)}</a:t></a:r></a:p></c:rich></c:tx><c:overlay val="0"/><c:spPr><a:noFill/><a:ln><a:noFill/></a:ln><a:effectLst/></c:spPr></c:title>`
    + '<c:autoTitleDeleted val="0"/>'
    + '<c:plotArea><c:layout/>'
    + `<c:lineChart><c:grouping val="standard"/><c:varyColors val="0"/>${series}`
    + '<c:dLbls><c:showLegendKey val="0"/><c:showVal val="0"/><c:showCatName val="0"/><c:showSerName val="0"/><c:showPercent val="0"/><c:showBubbleSize val="0"/></c:dLbls>'
    + '<c:marker val="1"/><c:smooth val="0"/><c:axId val="500000001"/><c:axId val="500000002"/></c:lineChart>'
    + '<c:catAx><c:axId val="500000001"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:delete val="0"/><c:axPos val="b"/>'
    + '<c:numFmt formatCode="m/d/yyyy" sourceLinked="1"/><c:majorTickMark val="none"/><c:minorTickMark val="none"/><c:tickLblPos val="nextTo"/>'
    + `<c:spPr><a:noFill/>${gridLine}<a:effectLst/></c:spPr>${textProps(900, '-2700000')}`
    + '<c:crossAx val="500000002"/><c:crosses val="autoZero"/><c:auto val="1"/><c:lblAlgn val="ctr"/><c:lblOffset val="100"/><c:noMultiLvlLbl val="0"/></c:catAx>'
    + `<c:valAx><c:axId val="500000002"/><c:scaling><c:orientation val="minMax"/><c:max val="${top}"/><c:min val="0"/></c:scaling><c:delete val="0"/><c:axPos val="l"/>`
    + `<c:majorGridlines><c:spPr>${gridLine}<a:effectLst/></c:spPr></c:majorGridlines>`
    + '<c:numFmt formatCode="0" sourceLinked="0"/><c:majorTickMark val="none"/><c:minorTickMark val="none"/><c:tickLblPos val="nextTo"/>'
    + `<c:spPr><a:noFill/><a:ln><a:noFill/></a:ln><a:effectLst/></c:spPr>${textProps()}`
    + `<c:crossAx val="500000001"/><c:crosses val="autoZero"/><c:crossBetween val="between"/><c:majorUnit val="${step}"/></c:valAx>`
    + '</c:plotArea>'
    + `<c:legend><c:legendPos val="r"/><c:overlay val="0"/><c:spPr><a:noFill/><a:ln><a:solidFill><a:srgbClr val="808080"/></a:solidFill></a:ln><a:effectLst/></c:spPr>${textProps(900, '0')}</c:legend>`
    + '<c:plotVisOnly val="1"/><c:dispBlanksAs val="gap"/></c:chart>'
    + '<c:spPr><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill><a:ln w="19050" cap="flat" cmpd="sng" algn="ctr"><a:solidFill><a:srgbClr val="000000"/></a:solidFill><a:prstDash val="solid"/><a:miter lim="800000"/></a:ln><a:effectLst/></c:spPr>'
    + '<c:txPr><a:bodyPr/><a:lstStyle/><a:p><a:pPr><a:defRPr/></a:pPr><a:endParaRPr lang="en-US"/></a:p></c:txPr>'
    + '<c:printSettings><c:headerFooter/><c:pageMargins b="0.75" l="0.7" r="0.7" t="0.75" header="0.3" footer="0.3"/><c:pageSetup/></c:printSettings>'
    + '</c:chartSpace>';
};

const chartAnchor = ({ chartTop }, relId) =>
  '<xdr:twoCellAnchor editAs="oneCell">'
  + `<xdr:from><xdr:col>5</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>${chartTop - 1}</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:from>`
  + `<xdr:to><xdr:col>13</xdr:col><xdr:colOff>520000</xdr:colOff><xdr:row>${chartTop - 1 + CHART_ROWS}</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:to>`
  + '<xdr:graphicFrame macro=""><xdr:nvGraphicFramePr><xdr:cNvPr id="1001" name="Attendance chart"/><xdr:cNvGraphicFramePr/></xdr:nvGraphicFramePr>'
  + '<xdr:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/></xdr:xfrm>'
  + '<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/chart">'
  + `<c:chart xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" r:id="${relId}"/>`
  + '</a:graphicData></a:graphic></xdr:graphicFrame><xdr:clientData/></xdr:twoCellAnchor>';

/**
 * Adds one chart part to each sheet's drawing in the saved workbook. Every
 * sheet already has a drawing -- it holds the logo -- so the chart is one more
 * anchor in it, one relationship and one content-type entry.
 */
const addCharts = async (buffer, sheets, report) => {
  const zip = await JSZip.loadAsync(buffer);
  let types = await zip.file('[Content_Types].xml').async('string');

  for (const [index, sheet] of sheets.entries()) {
    const number = index + 1;
    const sheetRels = await zip.file(`xl/worksheets/_rels/sheet${number}.xml.rels`)?.async('string');
    const drawingTarget = sheetRels?.match(/Type="[^"]*\/drawing" Target="\.\.\/drawings\/([^"]+)"/)?.[1];
    if (!drawingTarget) throw new Error(`Weekly report: sheet ${number} has no drawing to hold its chart`);

    const drawingPath = `xl/drawings/${drawingTarget}`;
    const drawingRelsPath = `xl/drawings/_rels/${drawingTarget}.rels`;
    const relId = 'rIdWeeklyChart';
    const chartName = `chart${number}.xml`;

    const drawing = await zip.file(drawingPath).async('string');
    zip.file(drawingPath, drawing.replace('</xdr:wsDr>', `${chartAnchor(sheet, relId)}</xdr:wsDr>`));

    const relsFile = zip.file(drawingRelsPath);
    const rels = relsFile
      ? await relsFile.async('string')
      : '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"></Relationships>';
    zip.file(
      drawingRelsPath,
      rels.replace('</Relationships>', `<Relationship Id="${relId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/chart" Target="../charts/${chartName}"/></Relationships>`),
    );

    zip.file(`xl/charts/${chartName}`, chartXml({ sheetName: sheet.sheetName, unit: sheet.unit, report }));
    types = types.replace('</Types>', `<Override PartName="/xl/charts/${chartName}" ContentType="application/vnd.openxmlformats-officedocument.drawingml.chart+xml"/></Types>`);
  }

  zip.file('[Content_Types].xml', types);
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
};

/* ------------------------------------------------------------- workbook -- */

/**
 * @param {object} input.report      weeklyReport() output
 * @param {string} [input.preparedBy] who generated it, for the signature line
 * @returns {Promise<Buffer>}
 */
export const buildWeeklyReportWorkbook = async ({ report, preparedBy = null }) => {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'Amsons HRMS';
  workbook.title = `AMSONS GROUP WEEKLY ATTENDANCE REPORT (${report.from} to ${report.to})`;
  workbook.created = new Date();

  const logoId = workbook.addImage({ buffer: fs.readFileSync(GROUP_LOGO), extension: 'png' });
  const taken = new Set();
  const units = report.units.length ? report.units : [];
  const sheets = units.map((unit) => writeUnitSheet(workbook, logoId, sheetNameFor(unit.name, taken), unit, report, preparedBy));

  if (!sheets.length) {
    // No active unit in reach: a workbook still needs a sheet, and says why.
    const sheet = workbook.addWorksheet('Weekly Report');
    sheet.getCell('B2').value = 'No active units to report on.';
    return Buffer.from(await workbook.xlsx.writeBuffer());
  }

  const saved = Buffer.from(await workbook.xlsx.writeBuffer());
  return addCharts(saved, sheets, report);
};

export default { buildWeeklyReportWorkbook, sheetNameFor };
