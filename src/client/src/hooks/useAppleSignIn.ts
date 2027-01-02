import { useEffect, useState } from 'react';
import { AppleSignIn } from '../lib/apple-sign-in';
import { useStore } from '../lib/store';

/** The sign-in of one form. Leaving the form leaves it too. */
export function useAppleSignIn() {
  const [signIn] = useState(() => new AppleSignIn());
  useEffect(() => () => signIn.leave(), [signIn]);
  return [signIn, useStore(signIn.state)] as const;
}
