import type { DeviceInfo, InstallJob, InstalledApp } from '../shared/types';

/** What the tray and the notices go by. A list that did not come is null, and not empty. */
export interface TrayLists {
  devices: DeviceInfo[] | null;
  jobs: InstallJob[] | null;
  apps: InstalledApp[] | null;
}

export async function readTrayLists(baseUrl: string, headers: Record<string, string>): Promise<TrayLists> {
  const read = async <T>(path: string): Promise<T[] | null> => {
    try {
      const { data } = await (await fetch(`${baseUrl}${path}`, { headers })).json() as { data?: unknown };
      return Array.isArray(data) ? data : null;
    } catch {
      return null;
    }
  };
  const [devices, jobs, apps] = await Promise.all([
    read<DeviceInfo>('/api/devices'), read<InstallJob>('/api/install/jobs'), read<InstalledApp>('/api/install/apps'),
  ]);
  return { devices, jobs, apps };
}
