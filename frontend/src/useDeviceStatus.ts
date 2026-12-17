import { useEffect, useState } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";

export type DeviceStatus =
  | "Screen connected"
  | "Screen not found"
  | "Connecting…"
  | "Daemon unavailable";

interface DeviceInfo {
  connected: boolean;
  port: string | null;
}

export function useDeviceStatus(): DeviceStatus {
  const [status, setStatus] = useState<DeviceStatus>("Connecting…");

  useEffect(() => {
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    async function poll() {
      try {
        if (!isTauri()) throw new Error("Desktop bridge unavailable");
        const info = await invoke<DeviceInfo>("info");
        if (typeof info?.connected !== "boolean" ||
            !(info.port === null || typeof info.port === "string")) {
          throw new Error("Invalid device status");
        }
        // INFO also enumerates USB ports without opening or changing the LCD.
        const present = info.connected || Boolean(info.port);
        if (!disposed) setStatus(present ? "Screen connected" : "Screen not found");
      } catch {
        if (!disposed) setStatus("Daemon unavailable");
      } finally {
        // Schedule after completion: never overlap requests or flicker on refresh.
        if (!disposed) timer = setTimeout(poll, 5000);
      }
    }

    void poll();
    return () => { disposed = true; clearTimeout(timer); };
  }, []);

  return status;
}
