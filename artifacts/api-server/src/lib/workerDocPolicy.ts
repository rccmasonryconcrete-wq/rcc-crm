// Job-document categories that hold internal financial content and must
// never be visible to portal workers — neither in the worker job-folder
// listing nor through the file-download route. Admins and PM/foreman
// portals are unaffected.
export const WORKER_HIDDEN_DOC_CATEGORIES: ReadonlySet<string> = new Set([
  "signed-quote",
  "receipt",
  "sub-invoice",
]);
