import { api } from './api';
import { NO_DRAFT, afterSending, hasChanges, notSent, saveAndAskAgain, startSending, tidy, typeInto, type Draft, type Saved } from './draft';
import { lists, ownSourceIn, type OwnSource } from './lists';
import { valueOf } from './loads';
import { loginStore, whileSignedIn, type Outcome } from './login';
import { NO_APP, fieldsOf, textOf, type SourceAppDraft, type SourceFields } from './own-source';
import type { SourceManifest } from '../../../shared/types';

interface OwnEdits {
  /** The JSON. Only this is saved, so only this can stand against what somebody else saved. */
  text: Draft<{ text: string }>;
  fields: Draft<SourceFields>;
  app: SourceAppDraft;
  doing: 'saving' | 'reloading' | null;
}

/** What was typed into the person's own source. It is still there when they look up a link on another page and come back. */
export const ownEdits = loginStore<OwnEdits>({ text: NO_DRAFT, fields: NO_DRAFT, app: NO_APP, doing: null });

export const savedText = ({ source, version }: OwnSource): Saved<{ text: string }> => ({ values: { text: textOf(source) }, version });
export const savedFields = ({ source, version }: OwnSource): Saved<SourceFields> => ({ values: fieldsOf(source), version });

/** Each part is compared with what SideLink has now. Without that nothing can be typed either. */
function change(next: (saved: OwnSource, now: OwnEdits) => Partial<OwnEdits>) {
  const saved = valueOf(lists.ownSource.get(), null);
  if (saved) ownEdits.set({ ...ownEdits.get(), ...next(saved, ownEdits.get()) });
}

export const typeText = (text: string): void => change((saved, now) => ({ text: typeInto(savedText(saved), now.text, { text }) }));
export const typeFields = (fields: Partial<SourceFields>): void => change((saved, now) => ({ fields: typeInto(savedFields(saved), now.fields, fields) }));
export const typeApp = (app: Partial<SourceAppDraft>): void => ownEdits.set({ ...ownEdits.get(), app: { ...ownEdits.get().app, ...app } });

/** SideLink said what it has. What is the same there is no change here any more. */
export const lookAtOwn = (): void => change((saved, now) => ({ text: tidy(savedText(saved), now.text), fields: tidy(savedFields(saved), now.fields) }));

/** Saves the JSON in place of the version the person has seen, and of no other. */
export async function saveOwn(replaces: string): Promise<Outcome<{ isChangedSince: boolean }> | null> {
  const { text, fields } = ownEdits.get();
  let source: SourceManifest;
  try {
    source = JSON.parse(text.changes.text ?? '') as SourceManifest;
  } catch {
    return { ok: false, cause: new Error('This is not valid JSON. Check the text and save it again') };
  }
  // The fields are not sent. But until this has ended, nobody knows which of them are in the JSON that was.
  ownEdits.set({ ...ownEdits.get(), text: startSending(text), fields: startSending(fields, {}), doing: 'saving' });
  const outcome = await saveAndAskAgain(lists.ownSource, () => api.updateSelfHostedSource(source, replaces).then(ownSourceIn));
  if (!outcome) return null;
  if (!outcome.ok) {
    change((saved, now) => ({ text: notSent(savedText(saved), now.text), fields: notSent(savedFields(saved), now.fields), doing: null }));
    return outcome;
  }
  const { version } = outcome.value;
  let isChangedSince = false;
  change((saved, now) => {
    const left = afterSending(savedText(saved), now.text, version);
    isChangedSince = saved.version !== version && !hasChanges(left);
    return { text: left, fields: afterSending(savedFields(saved), now.fields, version), doing: null };
  });
  return { ok: true, value: { isChangedSince } };
}

/** Takes what SideLink has, and drops what stood here when that was asked for. Without an answer it all stays. */
export async function reloadOwn(): Promise<void> {
  const { text, fields } = ownEdits.get();
  ownEdits.set({ ...ownEdits.get(), text: startSending(text), fields: startSending(fields), doing: 'reloading' });
  const outcome = await whileSignedIn(() => lists.ownSource.read());
  if (!outcome?.ok) return;
  const end = outcome.value.state === 'loaded' && outcome.value.problem === null ? afterSending : notSent;
  change((saved, now) => ({ text: end(savedText(saved), now.text), fields: end(savedFields(saved), now.fields), doing: null }));
}
