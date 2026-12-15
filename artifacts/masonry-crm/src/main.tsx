import { createRoot } from "react-dom/client";
import App from "./App";
import "./index.css";

const root = document.getElementById("root")!;

// The built index.html ships with the marketing landing page prerendered into
// #root for search crawlers. Users who already picked a portal (admin/employee)
// shouldn't see it flash before React mounts — clear it up front for them.
try {
  if (sessionStorage.getItem("portalChoice")) {
    root.replaceChildren();
  }
} catch {
  // sessionStorage unavailable — leave the prerendered content in place.
}

createRoot(root).render(<App />);
