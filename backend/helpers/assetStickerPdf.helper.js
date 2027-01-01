import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import PDFDocument from 'pdfkit';
import qrcode from 'qrcode-generator';

/**
 * Asset QR stickers, as a PDF.
 *
 * One sticker is 63.5 x 38.1 mm: the size of the common A4 sheet of 21 labels
 * (3 across, 7 down). A single sticker is a page of exactly that size, for a
 * label printer; several are laid out on A4 sheets in that grid, so they print
 * straight onto such a label sheet -- or onto plain paper, with a faint outline
 * to cut along.
 *
 * Everything is pure black on white, the QR code drawn as vector squares, so it
 * stays sharp and scannable on any printer, colour or not.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const LOGO = path.join(here, '..', 'assets', 'reports', 'amsons-group-logo.png');

const POINTS_PER_MM = 72 / 25.4;
const mm = (value) => value * POINTS_PER_MM;

export const STICKER_MM = { width: 63.5, height: 38.1 };

/** The A4 21-label grid, in mm: 3 columns x 7 rows, from the top-left label. */
export const SHEET_MM = { columns: 3, rows: 7, left: 7.2, top: 15.15, pitchX: 66.0, pitchY: 38.1 };
export const STICKERS_PER_SHEET = SHEET_MM.columns * SHEET_MM.rows;

const QR_SIDE_MM = 28;
const INSET_MM = 3.5;

/**
 * The QR code's modules. Error correction level Q: up to a quarter of the code
 * can be scratched or smudged and it still reads, which a sticker on a laptop
 * lid needs. Version is chosen by the encoder -- 6 (41 x 41) for a verify link.
 */
export const qrMatrix = (text) => {
  const qr = qrcode(0, 'Q');
  qr.addData(text, 'Byte');
  qr.make();
  const size = qr.getModuleCount();
  return { size, isDark: (row, column) => qr.isDark(row, column) };
};

/**
 * Each run of dark modules in a row is one rectangle, filled black in a single
 * path. Rows overlap by a hair so no viewer draws a seam between them.
 */
const drawQr = (doc, text, x, y, side) => {
  const { size, isDark } = qrMatrix(text);
  const cell = side / size;
  const seam = 0.05;

  for (let row = 0; row < size; row += 1) {
    let column = 0;
    while (column < size) {
      if (!isDark(row, column)) {
        column += 1;
        continue;
      }
      const start = column;
      while (column < size && isDark(row, column)) column += 1;
      doc.rect(x + start * cell, y + row * cell, (column - start) * cell, cell + (row < size - 1 ? seam : 0));
    }
  }
  doc.fillColor('#000000').fill();
};

/** The largest size, between max and min, at which the text fits the width. */
const fittedSize = (doc, text, width, max, min) => {
  let size = max;
  while (size > min && doc.fontSize(size).widthOfString(text) > width) size -= 0.5;
  return size;
};

const drawSticker = (doc, sticker, x, y, { outline, logo }) => {
  const width = mm(STICKER_MM.width);
  const height = mm(STICKER_MM.height);

  if (outline) {
    doc.save().roundedRect(x + 0.5, y + 0.5, width - 1, height - 1, 5).lineWidth(0.4).strokeColor('#b3b3b3').stroke().restore();
  }

  // QR on the left, centred top to bottom; the inset is its quiet zone.
  const qrSide = mm(QR_SIDE_MM);
  drawQr(doc, sticker.url, x + mm(INSET_MM), y + (height - qrSide) / 2, qrSide);

  // Logo, name and code in the column beside it.
  const left = x + mm(INSET_MM + QR_SIDE_MM + 3);
  const columnWidth = x + width - mm(3) - left;

  if (logo) doc.image(logo, left, y + mm(3.5), { fit: [columnWidth, mm(9)], align: 'left', valign: 'top' });

  doc
    .font('Helvetica-Bold')
    .fontSize(7.5)
    .fillColor('#000000')
    .text(sticker.name, left, y + mm(14), { width: columnWidth, height: mm(7.2), ellipsis: true, lineGap: 0.5 });

  // The code on one line, as large as fits down to 9pt; a code too long for
  // that wraps onto two lines at 8pt rather than shrinking past reading size.
  doc.font('Helvetica-Bold');
  const codeSize = fittedSize(doc, sticker.assetCode, columnWidth, 12, 9);
  if (doc.fontSize(codeSize).widthOfString(sticker.assetCode) <= columnWidth) {
    doc.text(sticker.assetCode, left, y + mm(26.5), { width: columnWidth, lineBreak: false });
  } else {
    doc.fontSize(8).text(sticker.assetCode, left, y + mm(25.5), { width: columnWidth, height: mm(7.5), ellipsis: true, lineGap: 0.5 });
  }
};

/**
 * Builds the PDF.
 *
 *   stickers  [{ name, assetCode, url }], in print order
 *   layout    'single' -- one sticker-sized page each; 'sheet' -- A4, 21 a page
 */
export const buildAssetStickerPdf = (stickers, { layout = 'sheet', title = 'Asset QR stickers' } = {}) =>
  new Promise((resolve, reject) => {
    const single = layout === 'single';
    const doc = new PDFDocument({
      size: single ? [mm(STICKER_MM.width), mm(STICKER_MM.height)] : 'A4',
      margin: 0,
      autoFirstPage: false,
      info: { Title: title, Author: 'Amsons Group HRMS' },
    });

    const chunks = [];
    doc.on('data', (chunk) => chunks.push(chunk));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    // By path, so pdfkit embeds the image once however many stickers use it.
    const logo = fs.existsSync(LOGO) ? LOGO : null;
    const perPage = single ? 1 : STICKERS_PER_SHEET;

    stickers.forEach((sticker, index) => {
      if (index % perPage === 0) doc.addPage();

      if (single) {
        drawSticker(doc, sticker, 0, 0, { outline: false, logo });
        return;
      }

      const slot = index % perPage;
      const column = slot % SHEET_MM.columns;
      const row = Math.floor(slot / SHEET_MM.columns);
      drawSticker(doc, sticker, mm(SHEET_MM.left + column * SHEET_MM.pitchX), mm(SHEET_MM.top + row * SHEET_MM.pitchY), {
        outline: true,
        logo,
      });
    });

    doc.end();
  });

export default { buildAssetStickerPdf, qrMatrix, STICKER_MM, SHEET_MM, STICKERS_PER_SHEET };
