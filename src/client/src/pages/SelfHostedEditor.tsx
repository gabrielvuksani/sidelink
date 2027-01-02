import { useEffect, useRef, useState } from 'react';
import { useConfirm } from '../components/ConfirmModal';
import { FieldError } from '../components/ErrorBox';
import { useToast } from '../components/Toast';
import { hasChanges, shown, wasChangedElsewhere } from '../lib/draft';
import { getErrorMessage } from '../lib/errors';
import { lists, type OwnSource } from '../lib/lists';
import { problemOf } from '../lib/loads';
import { lookAtOwn, ownEdits, reloadOwn, saveOwn, savedFields, savedText, typeApp, typeFields, typeText } from '../lib/own-source-edits';
import { useStore } from '../lib/store';
import type { SourceManifest } from '../../../shared/types';
import { NO_APP, fieldsOf, parseManifestText, withApp, type SourceFields } from '../lib/own-source';

// ── Utility functions ────────────────────────────────────────────────

export function emptySelfHostedManifest(): SourceManifest {
  return {
    name: 'SideLink Self Hosted',
    identifier: 'com.sidelink.self-hosted',
    sourceURL: '/api/sources/self-hosted',
    apps: [],
  };
}

export function formStateToManifestPatch(form: SourceFields): Omit<SourceManifest, 'apps'> {
  return {
    name: form.name.trim() || 'SideLink Self Hosted',
    identifier: form.identifier.trim() || undefined,
    subtitle: form.subtitle.trim() || undefined,
    description: form.description.trim() || undefined,
    website: form.website.trim() || undefined,
    iconURL: form.iconURL.trim() || undefined,
    headerURL: form.headerURL.trim() || undefined,
    tintColor: form.tintColor.trim() || undefined,
    sourceURL: form.sourceURL.trim() || '/api/sources/self-hosted',
  };
}

// ── Component ────────────────────────────────────────────────────────

/** What was typed is kept outside, so that it is still here after looking something up on another page. */
export function SelfHostedEditor({ saved }: { saved: OwnSource }) {
  const { toast } = useToast();
  const confirm = useConfirm();
  const { text: textDraft, fields: fieldsDraft, app: appDraft, doing } = useStore(ownEdits);
  const { text } = shown(savedText(saved), textDraft);
  const fields = shown(savedFields(saved), fieldsDraft);
  const isConflict = wasChangedElsewhere(savedText(saved), textDraft);
  const other = `"${saved.source.name}" with ${saved.source.apps.length} app${saved.source.apps.length === 1 ? '' : 's'}`;
  useEffect(lookAtOwn, [saved.version]);

  /** A save was refused for another version. What to do about it comes into view then, and only then: never while somebody types. */
  const [refusal, setRefusal] = useState({ count: 0, isAgain: false });
  const choiceRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (refusal.count === 0) return;
    choiceRef.current?.scrollIntoView({ block: 'nearest' });
    // The button that was pressed is gone, and the focus with it.
    if (document.activeElement === document.body) choiceRef.current?.focus({ preventScroll: true });
  }, [refusal.count]);

  const inJson = text.trim() === '' ? emptySelfHostedManifest() : parseManifestText(text);
  const fromFields = formStateToManifestPatch(fields);
  /** Only after something needed the JSON, and not while it is being typed. It goes when the mistake does. */
  const [isMistakeShown, setMistakeShown] = useState(false);
  const isReadable = inJson !== null;
  useEffect(() => { if (isReadable) setMistakeShown(false); }, [isReadable]);
  const mistake = isMistakeShown && !inJson ? 'There is a mistake in this JSON. Check the commas and brackets, and that every app has a name, a bundle ID, and a number and a link for each version.' : '';
  const areFieldsLeftOut = (Object.keys(fieldsDraft.changes) as (keyof SourceFields)[]).some((key) => inJson?.[key] !== fromFields[key]);

  const applyFormToManifest = () => {
    if (!inJson) {
      setMistakeShown(true);
      toast('error', 'The JSON below has a mistake. Correct it before you put the fields in it');
      return;
    }
    typeText(JSON.stringify({ ...inJson, ...fromFields }, null, 2));
    toast('info', 'The fields are in the JSON now');
  };

  const loadFormFromManifest = () => {
    if (!inJson) {
      setMistakeShown(true);
      toast('error', 'The JSON below has a mistake, so the fields could not be filled in');
      return;
    }
    typeFields(fieldsOf(inJson));
    toast('success', 'The fields show the JSON now');
  };

  const exportSelfHostedManifest = () => {
    if (!inJson) {
      setMistakeShown(true);
      toast('error', 'The JSON below has a mistake. Correct it before you export');
      return;
    }

    const blob = new Blob([JSON.stringify(inJson, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = 'self-hosted-source.json';
    anchor.click();
    URL.revokeObjectURL(url);
    toast('success', 'Your source is exported');
  };

  const addDraftAppToManifest = () => {
    if (!appDraft.name.trim() || !appDraft.bundleIdentifier.trim() || !appDraft.downloadURL.trim()) {
      toast('warning', 'Enter the name, the bundle ID and the download link of the app');
      return;
    }

    if (!inJson) {
      setMistakeShown(true);
      toast('error', 'The JSON below has a mistake. Correct it before you add an app');
      return;
    }
    const exists = inJson.apps.some((app) => app.bundleIdentifier === appDraft.bundleIdentifier.trim());
    typeText(JSON.stringify(withApp(inJson, appDraft), null, 2));
    typeApp(NO_APP);
    toast('success', exists ? 'App changed in the JSON' : 'App added to the JSON');
  };

  const save = async (replaces: string, isAgain = false) => {
    const outcome = await saveOwn(replaces);
    if (!outcome) return;
    if (!outcome.ok) setMistakeShown(true);
    const isRefused = !outcome.ok && (outcome.cause as { status?: number }).status === 412;
    // The page says it itself once it knows what is there now.
    if (isRefused && problemOf(lists.ownSource.get()) === null) setRefusal(({ count }) => ({ count: count + 1, isAgain }));
    else if (!outcome.ok) toast('error', getErrorMessage(outcome.cause, 'Your own source was not saved'));
    else if (outcome.value.isChangedSince) toast('info', 'Your own source is saved. It was changed somewhere else after that, and you see how it is now.');
    else toast('success', 'Your own source is saved');
  };

  /** The version is the one this question is about. When there is another one by the time it is answered, nothing is replaced. */
  const saveInstead = async () => {
    const { version } = saved;
    if (await confirm({
      title: 'Save yours instead?',
      message: `SideLink has ${other} now, saved somewhere else. Yours takes its place, and what was changed there is gone.`,
      confirmLabel: 'Save mine instead',
      danger: true,
    })) await save(version, true);
  };

  const reload = async () => {
    if ((hasChanges(textDraft) || hasChanges(fieldsDraft)) && !await confirm({
      title: 'Drop your changes?',
      message: 'What you changed here and did not save is replaced by what SideLink has.',
      confirmLabel: 'Drop mine',
      danger: true,
    })) return;
    await reloadOwn();
  };

  return (
    <section className="sl-card p-4">
      <h3 className="text-[13px] font-semibold text-[var(--sl-text)]">Your own source</h3>
      <p className="mt-1 text-[12px] text-[var(--sl-muted)]">A list of apps that others can add as a source. SideLink offers it at <code>/api/sources/self-hosted</code>.</p>
      <div className="mt-3 grid gap-2 sm:grid-cols-2">
        <input
          value={fields.name}
          onChange={(e) => typeFields({ name: e.target.value })}
          aria-label="Source name"
          placeholder="Source name"
          className="sl-input"
        />
        <input
          value={fields.identifier}
          onChange={(e) => typeFields({ identifier: e.target.value })}
          aria-label="Source identifier"
          placeholder="Identifier, such as com.example.source"
          className="sl-input"
        />
        <input
          value={fields.subtitle}
          onChange={(e) => typeFields({ subtitle: e.target.value })}
          aria-label="Source subtitle"
          placeholder="Subtitle"
          className="sl-input"
        />
        <input
          value={fields.website}
          onChange={(e) => typeFields({ website: e.target.value })}
          aria-label="Source website link"
          placeholder="Website link"
          className="sl-input"
        />
        <input
          value={fields.iconURL}
          onChange={(e) => typeFields({ iconURL: e.target.value })}
          aria-label="Source icon link"
          placeholder="Icon link"
          className="sl-input"
        />
        <input
          value={fields.headerURL}
          onChange={(e) => typeFields({ headerURL: e.target.value })}
          aria-label="Source header link"
          placeholder="Header link"
          className="sl-input"
        />
        <input
          value={fields.tintColor}
          onChange={(e) => typeFields({ tintColor: e.target.value })}
          aria-label="Source color"
          placeholder="Color (#RRGGBB)"
          className="sl-input"
        />
        <input
          value={fields.sourceURL}
          onChange={(e) => typeFields({ sourceURL: e.target.value })}
          aria-label="Source link"
          placeholder="Source link"
          className="sl-input"
        />
      </div>
      <textarea
        value={fields.description}
        onChange={(e) => typeFields({ description: e.target.value })}
        aria-label="Source description"
        placeholder="Source description"
        className="sl-input mt-2 min-h-[90px]"
      />
      <div className="mt-2 flex flex-wrap gap-2">
        <button onClick={applyFormToManifest} className="sl-btn-ghost sl-btn-sm">Put fields in the JSON</button>
        <button onClick={loadFormFromManifest} className="sl-btn-ghost sl-btn-sm">Read fields from the JSON</button>
        <button onClick={exportSelfHostedManifest} className="sl-btn-ghost sl-btn-sm">Export JSON</button>
      </div>

      <div className="mt-4 rounded-xl border border-[var(--sl-border)] bg-[var(--sl-surface-soft)] p-3">
        <p className="text-[12px] font-semibold text-[var(--sl-text)]">Add an app</p>
        <p className="mt-0.5 text-[11px] text-[var(--sl-muted)]">An app that is in the JSON already, with the same bundle ID, gets what you enter here. The rest of it and its other versions stay.</p>
        <div className="mt-2 grid gap-2 sm:grid-cols-2">
          <input value={appDraft.name} onChange={(e) => typeApp({ name: e.target.value })} placeholder="App name" aria-label="App name" className="sl-input" />
          <input value={appDraft.bundleIdentifier} onChange={(e) => typeApp({ bundleIdentifier: e.target.value })} placeholder="Bundle ID" aria-label="Bundle ID" className="sl-input" />
          <input value={appDraft.developerName} onChange={(e) => typeApp({ developerName: e.target.value })} placeholder="Developer" aria-label="Developer name" className="sl-input" />
          <input value={appDraft.version} onChange={(e) => typeApp({ version: e.target.value })} placeholder="Version, empty for the newest" aria-label="App version, empty for the newest" className="sl-input" />
          <input value={appDraft.downloadURL} onChange={(e) => typeApp({ downloadURL: e.target.value })} placeholder="Download link" aria-label="Download link" className="sl-input sm:col-span-2" />
          <input value={appDraft.iconURL} onChange={(e) => typeApp({ iconURL: e.target.value })} placeholder="Icon link" aria-label="Icon link" className="sl-input sm:col-span-2" />
        </div>
        <textarea
          value={appDraft.localizedDescription}
          onChange={(e) => typeApp({ localizedDescription: e.target.value })}
          placeholder="App description"
          aria-label="App description"
          className="sl-input mt-2 min-h-[72px]"
        />
        <button onClick={addDraftAppToManifest} className="sl-btn-primary sl-btn-sm mt-2">Add or change app</button>
      </div>

      <textarea
        value={text}
        onChange={(e) => typeText(e.target.value)}
        spellCheck={false}
        aria-label="The source as JSON"
        aria-invalid={mistake !== ''}
        aria-describedby={mistake ? 'source-json-mistake' : undefined}
        className="sl-input mt-3 min-h-[260px] font-mono text-[11px]"
      />
      <FieldError id="source-json-mistake" message={mistake} />
      {areFieldsLeftOut && <p className="mt-3 text-[12px] text-[var(--sl-muted)]">What you typed in the fields is not in the JSON yet, and only the JSON is saved.</p>}
      <div ref={choiceRef} tabIndex={-1} className="scroll-my-4 outline-none">
      <div role="status">
        {isConflict && (
          <div className="sl-card sl-card-amber-strong mt-3 p-4 text-[13px] leading-6 text-amber-100">
            <p className="font-semibold">{refusal.isAgain ? 'Your own source was changed once more, so yours was not saved' : 'Your own source was changed somewhere else'}</p>
            <p className="mt-1 [overflow-wrap:anywhere]">SideLink has {other} now. What you typed is still here, and it is not saved yet. Save it in place of the other one, or drop it and go on with what SideLink has.</p>
          </div>
        )}
      </div>
      <div className="mt-3 flex flex-wrap items-center gap-2">
        {isConflict ? (
          <>
            <button onClick={() => void saveInstead()} className="sl-btn-secondary">Save mine instead</button>
            <button onClick={() => void reload()} className="sl-btn-secondary">Drop mine</button>
          </>
        ) : (
          <>
            <button
              onClick={() => void save(textDraft.base ?? saved.version)}
              disabled={!hasChanges(textDraft) || doing !== null}
              className="sl-btn-primary"
            >
              {doing === 'saving' ? 'Saving...' : 'Save your source'}
            </button>
            <button onClick={() => void reload()} disabled={doing !== null} className="sl-btn-ghost disabled:opacity-50">{doing === 'reloading' ? 'Loading...' : 'Reload'}</button>
          </>
        )}
      </div>
      </div>
    </section>
  );
}
