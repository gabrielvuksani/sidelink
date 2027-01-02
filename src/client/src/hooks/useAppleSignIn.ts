import { useEffect, useState } from 'react';
import { AppleSignIn } from '../lib/apple-sign-in';
import { useStore } from '../lib/store';

/** The sign-in of one form. Leaving the form leaves it too. */
export function useAppleSignIn(known?: ConstructorParameters<typeof AppleSignIn>[0]) {
  const [signIn] = useState(() => new AppleSignIn(known));
  useEffect(() => () => signIn.leave(), [signIn]);
  return [signIn, useStore(signIn.state)] as const;
}
