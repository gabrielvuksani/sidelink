const { spawn } = require('node:child_process');

const CREATION_TICKS_PATTERN = /^(?:0|[1-9][0-9]{0,18})$/;

function normalizeCreationDate(value) {
  if (value == null) return null;
  const normalized = String(value);
  return CREATION_TICKS_PATTERN.test(normalized) ? normalized : null;
}

function normalizeProcess(entry) {
  return {
    pid: Number(entry.ProcessId),
    parentPid: Number(entry.ParentProcessId),
    creationDate: normalizeCreationDate(entry.CreationDate),
  };
}

function identityFor(entry) {
  return entry.creationDate === null
    ? null
    : { pid: entry.pid, creationDate: entry.creationDate };
}

function sameIdentity(entry, identity) {
  return entry.creationDate !== null
    && entry.pid === identity.pid
    && entry.creationDate === identity.creationDate;
}

function creationDatePrecedes(parentCreationDate, childCreationDate) {
  return BigInt(parentCreationDate) < BigInt(childCreationDate);
}

function analyzeDescendants(processes, leaderProcessId, leaderCreationDate, trackedIdentities) {
  const entries = processes.map(normalizeProcess);
  const entriesByPid = new Map(entries.map((entry) => [entry.pid, entry]));
  const identities = new Map(trackedIdentities.map((identity) => [identity.pid, identity]));
  const activeAncestors = new Map();
  const identityErrors = [];
  const reusedProcessIds = new Set();
  const unsafeLiveProcessIds = new Set();

  if (leaderCreationDate !== null) {
    const leader = entriesByPid.get(leaderProcessId);
    if (leader?.creationDate === null) {
      unsafeLiveProcessIds.add(leaderProcessId);
      identityErrors.push(new Error(`Windows process ${leaderProcessId} has no creation identity`));
    } else if (leader?.creationDate === leaderCreationDate) {
      activeAncestors.set(leaderProcessId, leaderCreationDate);
    } else {
      if (leader) reusedProcessIds.add(leaderProcessId);
    }
  }

  for (const identity of identities.values()) {
    const current = entriesByPid.get(identity.pid);
    if (current?.creationDate === null) {
      unsafeLiveProcessIds.add(identity.pid);
      identityErrors.push(new Error(`Windows process ${identity.pid} has no creation identity`));
    } else if (current && sameIdentity(current, identity)) {
      activeAncestors.set(identity.pid, identity.creationDate);
    } else {
      if (current) reusedProcessIds.add(identity.pid);
    }
  }

  const rejectedProcessIds = new Set();
  let changed = true;
  while (changed) {
    changed = false;
    for (const entry of entries) {
      const parentCreationDate = activeAncestors.get(entry.parentPid);
      if (
        parentCreationDate === undefined
        || activeAncestors.has(entry.pid)
        || rejectedProcessIds.has(entry.pid)
      ) continue;
      const tracked = identities.get(entry.pid);
      if (entry.creationDate === null) {
        unsafeLiveProcessIds.add(entry.pid);
        identityErrors.push(new Error(`Windows descendant ${entry.pid} has no creation identity`));
        rejectedProcessIds.add(entry.pid);
        continue;
      }
      if (tracked && !sameIdentity(entry, tracked)) {
        reusedProcessIds.add(entry.pid);
        rejectedProcessIds.add(entry.pid);
        continue;
      }
      if (!creationDatePrecedes(parentCreationDate, entry.creationDate)) {
        identityErrors.push(new Error(
          `Windows process ${entry.pid} is not newer than its reported parent ${entry.parentPid}`,
        ));
        rejectedProcessIds.add(entry.pid);
        continue;
      }
      identities.set(entry.pid, tracked ?? identityFor(entry));
      activeAncestors.set(entry.pid, entry.creationDate);
      changed = true;
    }
  }

  const liveIdentities = [...identities.values()].filter((identity) => {
    const current = entriesByPid.get(identity.pid);
    return current && sameIdentity(current, identity);
  });
  return {
    identities: [...identities.values()],
    liveIdentities,
    identityErrors,
    reusedProcessIds: [...reusedProcessIds].sort((left, right) => left - right),
    unsafeLiveProcessIds: [...unsafeLiveProcessIds].sort((left, right) => left - right),
  };
}

async function queryWindowsProcesses() {
  const output = await new Promise((resolve, reject) => {
    const child = spawn('powershell.exe', [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      "Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,@{Name='CreationDate';Expression={if ($null -eq $_.CreationDate) {$null} else {$_.CreationDate.ToUniversalTime().Ticks.ToString([Globalization.CultureInfo]::InvariantCulture)}}} | ConvertTo-Json -Compress",
    ], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
    child.once('error', reject);
    child.once('close', (code) => {
      if (code !== 0) {
        reject(new Error(`PowerShell process-tree query failed with code ${code ?? 'unknown'}: ${stderr.trim()}`));
        return;
      }
      resolve(stdout);
    });
  });
  const parsed = JSON.parse(output || '[]');
  return Array.isArray(parsed) ? parsed : [parsed];
}

function createWindowsDescendantTracker(
  leaderProcessId,
  { queryProcesses = queryWindowsProcesses, intervalMs = 250 } = {},
) {
  const trackedIdentities = new Map();
  let interval = null;
  let inFlight = null;
  let stopped = false;
  let samplingError = null;
  let leaderCreationDate = null;
  let leaderIdentityCaptureFailed = false;
  let leaderIdentityChanged = false;
  let stoppedSnapshot = null;

  const sampleOnce = async () => {
    if (leaderIdentityCaptureFailed) {
      throw new Error(`Windows process ${leaderProcessId} creation identity capture already failed`);
    }
    const processes = await queryProcesses();
    const leader = processes.map(normalizeProcess).find((entry) => entry.pid === leaderProcessId);
    if (!leader && leaderCreationDate === null) {
      leaderIdentityCaptureFailed = true;
      throw new Error(`Windows process ${leaderProcessId} exited before its creation identity was captured`);
    }
    if (leader?.creationDate === null) {
      if (leaderCreationDate === null) leaderIdentityCaptureFailed = true;
      throw new Error(`Windows process ${leaderProcessId} has no creation identity`);
    }
    if (leader) {
      if (leaderCreationDate === null) leaderCreationDate = leader.creationDate;
      if (leaderCreationDate !== leader.creationDate) {
        leaderIdentityChanged = true;
        throw new Error(`Windows process ${leaderProcessId} was replaced while its tree was tracked`);
      }
    }
    if (leaderCreationDate === null) return;

    const analysis = analyzeDescendants(
      processes,
      leaderProcessId,
      leaderCreationDate,
      [...trackedIdentities.values()],
    );
    for (const identity of analysis.identities) trackedIdentities.set(identity.pid, identity);
    if (analysis.identityErrors.length > 0) {
      throw new AggregateError(analysis.identityErrors, analysis.identityErrors.map((error) => error.message).join('; '));
    }
  };
  const scheduleSample = () => {
    if (stopped || inFlight) return;
    inFlight = sampleOnce()
      .catch((error) => {
        if (leaderCreationDate === null) leaderIdentityCaptureFailed = true;
        samplingError ??= error;
      })
      .finally(() => { inFlight = null; });
  };

  scheduleSample();
  interval = setInterval(scheduleSample, intervalMs);
  interval.unref?.();

  return {
    async stopAndSnapshot() {
      if (stoppedSnapshot) return stoppedSnapshot;
      if (!stopped) {
        stopped = true;
        clearInterval(interval);
        if (inFlight) await inFlight;
        try {
          await sampleOnce();
        } catch (error) {
          samplingError ??= error;
        }
      }
      stoppedSnapshot = {
        identities: [...trackedIdentities.values()].sort((left, right) => left.pid - right.pid),
        leaderCreationDate,
        leaderIdentityChanged,
        queryError: samplingError,
      };
      return stoppedSnapshot;
    },
  };
}

async function taskkillWindowsProcess(identity) {
  // Win32 has no atomic "kill only if CreationDate still matches" primitive.
  // Every caller rechecks the identity immediately before this call, but a PID
  // can still be reused in that unavoidable check-to-kill window. A pre-spawn
  // Job Object is required to eliminate that race.
  return new Promise((resolve, reject) => {
    const killer = spawn('taskkill', ['/pid', String(identity.pid), '/f'], { stdio: 'ignore' });
    killer.once('error', reject);
    killer.once('close', (code) => resolve(code));
  });
}

async function cleanupWindowsDescendants(
  leaderProcessId,
  {
    leaderCreationDate = null,
    queryProcesses = queryWindowsProcesses,
    killProcess = taskkillWindowsProcess,
    maxPasses = 4,
    initialTrackedIdentities = [],
  } = {},
) {
  const trackedIdentities = new Map(initialTrackedIdentities.map((identity) => [identity.pid, identity]));
  const foundProcessIds = new Set();
  const reusedProcessIds = new Set();
  const identityErrors = [];
  const taskkillExitCodes = new Map();

  const inspect = async () => {
    const analysis = analyzeDescendants(
      await queryProcesses(),
      leaderProcessId,
      leaderCreationDate,
      [...trackedIdentities.values()],
    );
    for (const identity of analysis.identities) trackedIdentities.set(identity.pid, identity);
    for (const processId of analysis.reusedProcessIds) reusedProcessIds.add(processId);
    identityErrors.push(...analysis.identityErrors);
    return analysis;
  };

  for (let pass = 0; pass < maxPasses; pass += 1) {
    const analysis = await inspect();
    if (analysis.liveIdentities.length === 0) {
      return {
        foundProcessIds: [...foundProcessIds].sort((left, right) => left - right),
        remainingProcessIds: analysis.unsafeLiveProcessIds,
        reusedProcessIds: [...reusedProcessIds].sort((left, right) => left - right),
        identityErrors,
        taskkillExitCodes,
      };
    }

    for (const identity of analysis.liveIdentities.reverse()) {
      const current = (await queryProcesses()).map(normalizeProcess).find(
        (entry) => entry.pid === identity.pid,
      );
      if (!current) continue;
      if (current.creationDate === null) {
        identityErrors.push(new Error(`Windows process ${identity.pid} has no creation identity immediately before cleanup`));
        continue;
      }
      if (!sameIdentity(current, identity)) {
        reusedProcessIds.add(identity.pid);
        continue;
      }
      foundProcessIds.add(identity.pid);
      try {
        taskkillExitCodes.set(identity.pid, await killProcess(identity));
      } catch (error) {
        identityErrors.push(new Error(
          `Could not terminate Windows process ${identity.pid}: ${error instanceof Error ? error.message : String(error)}`,
        ));
      }
    }
  }

  const finalAnalysis = await inspect();
  return {
    foundProcessIds: [...foundProcessIds].sort((left, right) => left - right),
    remainingProcessIds: [
      ...new Set([
        ...finalAnalysis.liveIdentities.map((identity) => identity.pid),
        ...finalAnalysis.unsafeLiveProcessIds,
      ]),
    ].sort((left, right) => left - right),
    reusedProcessIds: [...reusedProcessIds].sort((left, right) => left - right),
    identityErrors,
    taskkillExitCodes,
  };
}

async function cleanupWindowsLeader(
  leaderProcessId,
  leaderCreationDate,
  {
    queryProcesses = queryWindowsProcesses,
    killProcess = taskkillWindowsProcess,
    maxPasses = 2,
  } = {},
) {
  let found = false;
  const taskkillExitCodes = [];
  for (let pass = 0; pass < maxPasses; pass += 1) {
    const leader = (await queryProcesses()).map(normalizeProcess).find(
      (entry) => entry.pid === leaderProcessId,
    );
    if (!leader) {
      return { found, remaining: false, identityUnavailable: false, identityChanged: false, taskkillExitCodes };
    }
    if (leaderCreationDate === null || leader.creationDate === null) {
      return { found, remaining: true, identityUnavailable: true, identityChanged: false, taskkillExitCodes };
    }
    if (leader.creationDate !== leaderCreationDate) {
      return { found, remaining: false, identityUnavailable: false, identityChanged: true, taskkillExitCodes };
    }
    found = true;
    taskkillExitCodes.push(await killProcess({ pid: leaderProcessId, creationDate: leaderCreationDate }));
  }
  const leader = (await queryProcesses()).map(normalizeProcess).find(
    (entry) => entry.pid === leaderProcessId,
  );
  if (!leader) {
    return { found, remaining: false, identityUnavailable: false, identityChanged: false, taskkillExitCodes };
  }
  if (leaderCreationDate === null || leader.creationDate === null) {
    return { found, remaining: true, identityUnavailable: true, identityChanged: false, taskkillExitCodes };
  }
  return {
    found,
    remaining: leader.creationDate === leaderCreationDate,
    identityUnavailable: false,
    identityChanged: leader.creationDate !== leaderCreationDate,
    taskkillExitCodes,
  };
}

function remainingProcessSummary(cleanup) {
  return cleanup.remainingProcessIds.map(
    (processId) => `${processId} (taskkill ${cleanup.taskkillExitCodes.get(processId) ?? 'not-run'})`,
  );
}

function appendCleanupErrors(errors, cleanup) {
  errors.push(...cleanup.identityErrors);
  if (cleanup.remainingProcessIds.length > 0) {
    errors.push(new Error(`Windows descendants remained alive after identity-safe cleanup: ${remainingProcessSummary(cleanup).join(', ')}`));
  }
}

function throwCollectedErrors(errors) {
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) {
    throw new AggregateError(
      errors,
      errors.map((error) => error instanceof Error ? error.message : String(error)).join('; '),
    );
  }
}

async function terminateWindowsProcessTree(
  child,
  windowsTracker,
  waitForChildClose,
  {
    cleanupDescendants = cleanupWindowsDescendants,
    cleanupLeader = cleanupWindowsLeader,
  } = {},
) {
  let snapshot = {
    identities: [],
    leaderCreationDate: null,
    leaderIdentityChanged: false,
    queryError: null,
  };
  const errors = [];
  try {
    if (windowsTracker) snapshot = await windowsTracker.stopAndSnapshot();
  } catch (error) {
    errors.push(error);
  }

  if (snapshot.queryError) {
    errors.push(new Error(
      `Could not capture the Windows process tree before cleanup: ${snapshot.queryError instanceof Error ? snapshot.queryError.message : String(snapshot.queryError)}`,
    ));
  }
  if (snapshot.leaderIdentityChanged) {
    errors.push(new Error(`Windows process ${child.pid} was replaced while its tree was tracked`));
  }

  try {
    const leaderCleanup = await cleanupLeader(child.pid, snapshot.leaderCreationDate);
    if (leaderCleanup.identityUnavailable) {
      errors.push(new Error(`Could not safely terminate Windows process ${child.pid} because its creation identity was unavailable`));
    } else if (leaderCleanup.remaining) {
      errors.push(new Error(`Windows process ${child.pid} remained alive after repeated identity-safe termination`));
    }
  } catch (error) {
    errors.push(error);
  }

  try {
    await waitForChildClose(child);
  } catch (error) {
    errors.push(error);
  }

  try {
    const cleanup = await cleanupDescendants(child.pid, {
      leaderCreationDate: snapshot.leaderCreationDate,
      initialTrackedIdentities: snapshot.identities,
    });
    appendCleanupErrors(errors, cleanup);
  } catch (error) {
    errors.push(error);
  }
  throwCollectedErrors(errors);
}

async function confirmClosedWindowsProcessTree(child, windowsTracker) {
  const snapshot = windowsTracker
    ? await windowsTracker.stopAndSnapshot()
    : { identities: [], leaderCreationDate: null, queryError: null };
  const errors = [];
  let cleanup = null;
  try {
    cleanup = await cleanupWindowsDescendants(child.pid, {
      leaderCreationDate: snapshot.leaderCreationDate,
      initialTrackedIdentities: snapshot.identities,
    });
    appendCleanupErrors(errors, cleanup);
  } catch (error) {
    errors.push(error);
  }
  if (snapshot.queryError) {
    errors.push(new Error(
      `Could not complete the final Windows process-tree scan: ${snapshot.queryError instanceof Error ? snapshot.queryError.message : String(snapshot.queryError)}`,
    ));
  }
  throwCollectedErrors(errors);
  if (!cleanup || cleanup.foundProcessIds.length === 0) return;
  const leakError = new Error(
    `Windows descendants remained alive after their leader exited and were terminated: ${cleanup.foundProcessIds.join(', ')}`,
  );
  leakError.shutdownConfirmed = true;
  throw leakError;
}

module.exports = {
  analyzeDescendants,
  cleanupWindowsDescendants,
  cleanupWindowsLeader,
  confirmClosedWindowsProcessTree,
  createWindowsDescendantTracker,
  queryWindowsProcesses,
  taskkillWindowsProcess,
  terminateWindowsProcessTree,
};
