import path from 'node:path';

/** Adds an app file opened from Finder to the library, and says how it went. */
export async function importAppFile(
  server: { backendUrl: string; token: string },
  filePath: string,
): Promise<{ imported: boolean; title: string; body: string }> {
  const name = path.basename(filePath);
  try {
    const response = await fetch(`${server.backendUrl}/api/ipas/import-path`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${server.token}` },
      body: JSON.stringify({ path: filePath }),
    });
    const answer = await response.json() as { ok?: boolean; error?: string; data?: { bundleName?: string } };
    if (!answer.ok) throw new Error(answer.error);
    return { imported: true, title: 'App imported', body: answer.data?.bundleName || name };
  } catch (error) {
    return { imported: false, title: 'Import failed', body: `${name}: ${error instanceof Error && error.message || 'SideLink did not answer. Try again'}` };
  }
}
