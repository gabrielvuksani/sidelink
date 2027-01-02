// ─── Device Routes ───────────────────────────────────────────────────
// GET  /api/devices          — list connected devices
// POST /api/devices/:udid/pair — pair a device
// POST /api/devices/refresh  — force device list refresh

import { Router } from 'express';
import type { AppContext } from '../context';
import type { DeviceInfo } from '../../shared/types';
import { describeError } from '../utils/errors';
import { isValidUDID } from '../utils/security';

export function deviceRoutes(ctx: AppContext): Router {
  const router = Router();

  // With a problem, some of these may be gone and others missing.
  const answer = (devices: DeviceInfo[]) => {
    const { problem } = ctx.devices;
    return { ok: true, data: devices, ...(problem ? { problem: describeError(problem) } : {}) };
  };

  // List connected devices
  router.get('/', async (_req, res, next) => {
    try {
      res.json(answer(await ctx.devices.known()));
    } catch (err) {
      next(err);
    }
  });

  // Force refresh
  router.post('/refresh', async (req, res, next) => {
    try {
      res.json(answer(await ctx.devices.refresh()));
    } catch (err) {
      next(err);
    }
  });

  // Pair device
  router.post('/:udid/pair', async (req, res, next) => {
    if (!isValidUDID(req.params.udid)) {
      return res.status(400).json({ ok: false, error: 'This is not the number of a device' });
    }
    try {
      await ctx.devices.pair(req.params.udid);
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  // Device capabilities (LiveContainer detection, etc.)
  router.get('/:udid/capabilities', async (req, res, next) => {
    try {
      const udid = req.params.udid;
      const device = ctx.devices.get(udid);
      if (!device) return res.status(404).json({ ok: false, error: 'SideLink does not see this device now' });

      const installedBundleIds = await ctx.devices.listInstalledApps(udid);
      const liveContainerIds = [
        'com.kdt.livecontainer',
        'com.kdt.livecontainer2',
        'io.github.livecontainer.LiveContainer',
      ];
      const hasLiveContainer = installedBundleIds.some(id =>
        liveContainerIds.some(lcId => id.toLowerCase().includes(lcId.toLowerCase()) || id.toLowerCase().includes('livecontainer'))
      );

      res.json({
        ok: true,
        data: {
          udid,
          hasLiveContainer,
          liveContainerBundleId: hasLiveContainer
            ? installedBundleIds.find(id => id.toLowerCase().includes('livecontainer')) ?? null
            : null,
          totalAppsInstalled: installedBundleIds.length,
        },
      });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
