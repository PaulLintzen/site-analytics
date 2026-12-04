// Client-side tracking script, served by the Worker at /t.js.
// The site includes it with:
//   <script src="https://<worker-host>/t.js" defer></script>
// The beacon endpoint is filled in from the Worker's own origin, so the
// script never needs editing when the Worker's URL changes.

export function trackerScript(workerOrigin) {
  const endpoint = JSON.stringify(`${workerOrigin}/hit`);
  return `// Counts one visit per browser session and reports where it came from.
(function () {
  var ENDPOINT = ${endpoint};

  var params = new URLSearchParams(location.search);
  var src = params.get("src");

  // Strip ?src=qr so refreshes, bookmarks and shared links aren't counted as QR
  if (src) {
    params.delete("src");
    var qs = params.toString();
    history.replaceState(null, "", location.pathname + (qs ? "?" + qs : "") + location.hash);
  }

  // One count per session: the first page they land on carries the real source
  try {
    if (sessionStorage.getItem("visit-counted")) return;
    sessionStorage.setItem("visit-counted", "1");
  } catch (e) {}

  var body = JSON.stringify({ src: src, ref: document.referrer, path: location.pathname });

  // text/plain keeps this a "simple" request, so there's no CORS preflight
  if (navigator.sendBeacon) {
    navigator.sendBeacon(ENDPOINT, new Blob([body], { type: "text/plain" }));
  } else {
    fetch(ENDPOINT, { method: "POST", body: body, keepalive: true, mode: "no-cors" });
  }
})();
`;
}
