// Which typed addresses may become links. Shared by the edit box and the PDF code, so it must not import MuPDF.

/** What may be opened from a PDF Quire writes: web pages, mail and phone numbers; "example.com" and "me@example.com" are completed. Null for anything else. */
export function linkTo(typed) {
  const url = typed.trim();
  if (/^(https?:\/\/|mailto:|tel:)[^\s]+$/i.test(url)) return url;
  if (/^[^\s@:/]+@[^\s@:/]+\.[^\s@:/]+$/.test(url)) return `mailto:${url}`;
  return /^[^\s:/?#@]+\.[^\s:/?#@.]{2,}(:\d+)?([/?#]\S*)?$/.test(url) ? `https://${url}` : null;
}
