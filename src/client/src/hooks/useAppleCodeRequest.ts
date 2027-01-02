import { useEffect, useState } from 'react';
import type { Apple2FAChallenge, InstallJob } from '../../../shared/types';
import { api } from '../lib/api';

/** What Apple sent for a job that waits for a code. Asks again when the job changes. */
export function useAppleCodeRequest(job: InstallJob | null) {
  const [challenge, setChallenge] = useState<Apple2FAChallenge | null>(null);
  const accountId = job?.status === 'waiting_2fa' ? job.accountId : null;
  const revision = job?.revision;

  useEffect(() => {
    if (!accountId) {
      setChallenge(null);
      return;
    }
    let isCurrent = true;
    // Without an answer the code can still be typed. Only the other ways to get one are missing.
    api.getAppleCodeRequest(accountId).then(({ data }) => { if (isCurrent) setChallenge(data ?? null); }).catch(() => {});
    return () => { isCurrent = false; };
  }, [accountId, revision]);

  return [challenge, setChallenge] as const;
}
