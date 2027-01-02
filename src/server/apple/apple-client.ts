/**
 * How SideLink names itself to Apple. Apple compares this between making a
 * machine identity and using it, so every request says the same: the identity,
 * the sign-in, the code, the token and the developer pages.
 *
 * Apple refuses a sign-in without the name of an app (-20970), most identities
 * made without a serial number (-29004), and "macOS" for "Mac OS X" (503).
 * An identity belongs to the values it was made with. Change one here, and
 * people need a new identity and a new code.
 *
 * The values are the ones isideload uses since 26 December 2026. Apple took them
 * from SideLink on 31 December. scripts/check-apple-signin.ts asks again.
 * https://github.com/nab138/isideload/blob/main/isideload/src/auth/grandslam.rs
 */
export const APPLE_CLIENT = {
  'X-MMe-Client-Info': '<MacBookPro17,1> <Mac OS X;27.2.1;26B131> <com.apple.AuthKit/1 (com.apple.akd/1.0)>',
  'User-Agent': 'akd/1.0 CFNetwork/3896.200.61 Darwin/27.2.0',
  'X-Apple-I-SRL-NO': 'C02000000000',
  'X-Apple-Client-App-Name': 'Xcode',
  'X-Apple-I-Client-Bundle-Id': 'com.apple.dt.Xcode',
  'X-Xcode-Version': '27.0 (27A5218g)',
  'X-Apple-App-Info': 'com.apple.gs.xcode.auth',
} as const;
