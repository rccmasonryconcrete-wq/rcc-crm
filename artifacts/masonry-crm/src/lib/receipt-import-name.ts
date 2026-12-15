// Resolve the document name to use after a receipt scan.
//
// The Import Document flow auto-fills the document name from the AI scan's
// `suggestedName`, but must never blank out the field: when the model returns
// no name (null / blank), a malformed value, or the scan fails entirely, we
// keep whatever default is already in place (the original filename).
export function resolveReceiptImportName(
  suggestedName: unknown,
  fallbackName: string,
): string {
  if (typeof suggestedName === "string" && suggestedName.trim()) {
    return suggestedName.trim();
  }
  return fallbackName;
}
