// ─── IPA Routes ──────────────────────────────────────────────────────
// POST /api/ipas/upload  — upload an IPA
// GET  /api/ipas         — list uploaded IPAs
// GET  /api/ipas/:id     — get IPA details
// DELETE /api/ipas/:id   — delete an IPA

import { Router } from 'express';
import multer from 'multer';
import path from 'node:path';
import fs from 'node:fs/promises';
import crypto from 'node:crypto';
import type { AppContext } from '../context';
import { IPA_TOO_LARGE_MESSAGE, UI_LIMITS } from '../../shared/constants';
import { uploadRateLimit } from '../utils/security';
import { downloadToFileWithLimit } from '../utils/fetch';
import { isLocalNetworkHost } from '../utils/network';
import { allowUpload } from '../utils/web-server';

export function ipaRoutes(ctx: AppContext): Router {
  const router = Router();

  const upload = multer({
    dest: ctx.unfinishedDir,
    limits: { fileSize: UI_LIMITS.maxIpaFileSizeBytes },
    fileFilter: (_req, file, cb) => {
      if (path.extname(file.originalname).toLowerCase() === '.ipa') {
        cb(null, true);
      } else {
        cb(new Error('Only .ipa files are accepted'));
      }
    },
  });

  // Upload IPA
  router.post('/upload', uploadRateLimit, allowUpload, upload.single('ipa'), async (req, res, next) => {
    try {
      if (!req.file) {
        return res.status(400).json({ ok: false, error: 'Choose an app file (.ipa)' });
      }
      const ipa = await ctx.ipas.processUpload(req.file.path, req.file.originalname);
      res.json({ ok: true, data: ipa });
    } catch (err) {
      // Clean up multer temp file on processing failure
      if (req.file?.path) {
        await fs.unlink(req.file.path).catch(() => {});
      }
      next(err);
    }
  });

  // List IPAs
  router.get('/', (req, res) => {
    const ipas = ctx.ipas.list();
    res.json({ ok: true, data: ipas });
  });

  // Get IPA
  router.get('/:id', (req, res) => {
    const ipa = ctx.ipas.get(req.params.id);
    if (!ipa) return res.status(404).json({ ok: false, error: 'This app file is no longer in Library' });
    res.json({ ok: true, data: ipa });
  });

  // Delete IPA
  router.delete('/:id', async (req, res, next) => {
    try {
      await ctx.ipas.delete(req.params.id);
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  // Import IPA from URL
  router.post('/import-url', uploadRateLimit, async (req, res, next) => {
    const rawUrl = String(req.body?.url ?? '').trim();
    if (!rawUrl) {
      return res.status(400).json({ ok: false, error: 'Enter an address' });
    }

    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      return res.status(400).json({ ok: false, error: 'This is not a web address' });
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return res.status(400).json({ ok: false, error: 'The address has to begin with https:// or http://' });
    }
    if (parsed.protocol === 'http:' && !isLocalNetworkHost(parsed.hostname)) {
      return res.status(400).json({ ok: false, error: 'An address with http:// works only on your home network. Use https://' });
    }

    const tempPath = path.join(ctx.unfinishedDir, `import-${crypto.randomUUID()}.ipa`);

    try {
      await downloadToFileWithLimit(parsed.href, tempPath, {
        contextLabel: 'This address',
        timeoutMs: 120_000,
        publicOnly: ctx.sources.mustBePublic(parsed),
        maxBytes: UI_LIMITS.maxIpaFileSizeBytes,
        errorStatusCode: 400,
      });

      const originalName = path.basename(parsed.pathname || '').toLowerCase().endsWith('.ipa')
        ? path.basename(parsed.pathname)
        : 'Imported.ipa';
      const ipa = await ctx.ipas.processUpload(tempPath, originalName);
      res.json({ ok: true, data: ipa });
    } catch (err) {
      await fs.unlink(tempPath).catch(() => {});
      next(err);
    }
  });

  // For files opened from Finder. A page could name any file on this computer.
  router.post('/import-path', uploadRateLimit, async (req, res, next) => {
    if (req.userId !== '__internal__') {
      return res.status(403).json({ ok: false, error: 'Only the SideLink desktop app can open a file by its path. Upload the file here instead.' });
    }
    const rawPath = String(req.body?.path ?? '').trim();
    if (!rawPath) {
      return res.status(400).json({ ok: false, error: 'Choose a file' });
    }

    const resolvedPath = path.resolve(rawPath);

    // Security: reject paths that traverse above the user's home directory or into system dirs
    const homedir = require('node:os').homedir();
    const forbidden = ['/etc', '/var', '/usr', '/bin', '/sbin', '/System', '/Library', '/private'];
    const isForbidden = forbidden.some(prefix => resolvedPath.startsWith(prefix) && !resolvedPath.startsWith(path.join(homedir, 'Library')));
    if (isForbidden) {
      return res.status(403).json({ ok: false, error: 'SideLink does not open files from system folders' });
    }

    const tempPath = path.join(ctx.unfinishedDir, `import-local-${crypto.randomUUID()}.ipa`);

    try {
      const stat = await fs.stat(resolvedPath);
      if (!stat.isFile()) {
        return res.status(400).json({ ok: false, error: 'This is not a file' });
      }
      if (path.extname(resolvedPath).toLowerCase() !== '.ipa') {
        return res.status(400).json({ ok: false, error: 'Choose an .ipa file' });
      }
      if (stat.size > UI_LIMITS.maxIpaFileSizeBytes) {
        return res.status(413).json({ ok: false, error: IPA_TOO_LARGE_MESSAGE });
      }

      await fs.copyFile(resolvedPath, tempPath);
      const ipa = await ctx.ipas.processUpload(tempPath, path.basename(resolvedPath));
      res.json({ ok: true, data: ipa });
    } catch (err) {
      await fs.unlink(tempPath).catch(() => {});
      next(err);
    }
  });

  return router;
}
