/**
 * Asset QR stickers on the register: which assets are ticked, and opening the
 * sticker PDF to print.
 *
 * Ticked assets are kept as a Set of ids, so a tick survives paging and
 * filtering -- the sheet prints what was ticked, wherever it was ticked.
 */

/** As many as one request may print (the server's own cap). */
export const MAX_QR_STICKERS = 1000;

/** The Set with this id ticked, or unticked if it was. */
export const toggleOne = (selected, id) => {
  const next = new Set(selected);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  return next;
};

/** The header checkbox's state for the rows on this page. */
export const pageState = (selected, ids) => {
  const ticked = ids.filter((id) => selected.has(id)).length;
  return { all: ids.length > 0 && ticked === ids.length, some: ticked > 0 && ticked < ids.length };
};

/** Ticks every row on the page -- or, when all are ticked, unticks them. */
export const togglePage = (selected, ids) => {
  const { all } = pageState(selected, ids);
  const next = new Set(selected);
  ids.forEach((id) => (all ? next.delete(id) : next.add(id)));
  return next;
};

/** The reason a print failed, from its status; a PDF request's body is not JSON. */
export const stickerErrorMessage = (rejection) => {
  switch (rejection?.status) {
    case 404:
      return 'Some of the selected assets are no longer in the register or not yours to print. Refresh the list and try again.';
    case 400:
      return `No assets match these filters, or more than ${MAX_QR_STICKERS.toLocaleString('en')} do. Narrow the filters first.`;
    case 403:
      return 'You do not have permission to print QR stickers.';
    default:
      return rejection?.message && rejection.message !== 'Request failed' ? rejection.message : 'The QR stickers could not be generated';
  }
};

/**
 * A tab for the PDF, opened at the moment of the click -- a tab opened only
 * once the PDF has arrived is blocked as a pop-up. It says what it is waiting
 * for meanwhile. Null when the browser blocks it anyway.
 */
export const openPdfTab = () => {
  const tab = window.open('', '_blank');
  if (tab) {
    tab.document.title = 'QR stickers';
    tab.document.body.style.fontFamily = 'system-ui, sans-serif';
    tab.document.body.textContent = 'Preparing the QR stickers…';
  }
  return tab;
};

/**
 * Shows the PDF in the tab, where the browser's viewer prints it; with no tab,
 * downloads it instead.
 */
export const showPdf = (tab, blob, filename, download) => {
  if (!tab || tab.closed) {
    download(blob, filename);
    return;
  }
  const href = URL.createObjectURL(new Blob([blob], { type: 'application/pdf' }));
  tab.location.href = href;
  // Long enough for the viewer to have it; it keeps what it loaded.
  setTimeout(() => URL.revokeObjectURL(href), 5 * 60 * 1000);
};

export default { MAX_QR_STICKERS, toggleOne, pageState, togglePage, stickerErrorMessage, openPdfTab, showPdf };
