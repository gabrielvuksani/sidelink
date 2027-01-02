import type { AppleAccount } from '../../shared/types';
import type { AppleTeam } from './developer-services';

/**
 * Free is AltSign's rule for real accounts (ALTTeam.m): an individual team with
 * exactly one membership that has "free" in its name. SideLink may give up a
 * certificate of another tool for those, so nothing else counts as free. Paid
 * needs a clear sign too. Everything else is unknown, and then nothing is given
 * up and no limit is shown.
 */
export function accountTypeOf(team: AppleTeam): AppleAccount['accountType'] {
  const memberships = team.memberships ?? [];
  if (team.type === 'Individual' && memberships.length === 1 && /free/i.test(memberships[0]?.name ?? '')) return 'free';

  const texts = memberships.map(membership => [membership?.name, membership?.membershipType, membership?.type].join(' '));
  return texts.some(text => /developer program|enterprise|paid/i.test(text)) && !texts.some(text => /free/i.test(text)) ? 'paid' : 'unknown';
}
