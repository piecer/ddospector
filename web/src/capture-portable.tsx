import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./styles.css";
import { sampleCatalog } from "./pages/evidence/catalog";
import { verifyBytes, type loadSample } from "./pages/evidence/client";
import { CaptureTrial } from "./pages/runs/CaptureTrial";

declare const __CAPTURE_SAMPLES__: Record<string, string>;

// Verify bundled PCAP bytes against the same catalog as the web workspace.
const bundled: typeof loadSample = async (id, signal) => {
  const sample = sampleCatalog.find((row) => row.sample_id === id);
  if (!sample) throw Error("SAMPLE");
  async function read(item: (typeof sampleCatalog)[number]["ingress" | "egress"]) {
    signal?.throwIfAborted();
    const raw = atob(__CAPTURE_SAMPLES__[item.filename]);
    const bytes = Uint8Array.from(raw, (char) => char.charCodeAt(0));
    await verifyBytes(bytes, item);
    signal?.throwIfAborted();
    return new File([bytes], item.filename);
  }
  return { ingress: await read(sample.ingress), egress: await read(sample.egress) };
};

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <CaptureTrial samples={bundled} />
  </StrictMode>,
);
