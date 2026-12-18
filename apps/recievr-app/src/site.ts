/** Which dashboard this is (test or live), and where the other one lives. Read once, before the first screen. */
import { api } from "./api";

export const site: { mode: "test" | "live"; other: string | null; volumes: string[]; testMode: boolean } = { mode: "test", other: null, volumes: [], testMode: false };

export async function loadSite(): Promise<void> {
  try {
    const o = await api.options();
    site.mode = o.mode === "live" ? "live" : "test";
    site.other = o.otherDashboard;
    site.volumes = o.volumes;
    site.testMode = !!o.testMode;
  } catch {
    // Offline or starting: the test dashboard's words are the safe default; the server still decides what's allowed.
  }
}

export const live = () => site.mode === "live";
