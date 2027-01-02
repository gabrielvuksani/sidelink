import { useState, useEffect, useRef, useCallback } from 'react';
import { useSearchParams } from 'react-router-dom';
import { api } from '../lib/api';
import { getErrorMessage } from '../lib/errors';
import { usePageRefresh } from '../hooks/usePageRefresh';
import { useToast } from '../components/Toast';
import { useConfirm } from '../components/ConfirmModal';
import { useInstallModal } from '../components/InstallModal';
import { PageHeader, EmptyState, SectionHeading, SearchInput, DropZone } from '../components/Shared';
import { FormError } from '../components/ErrorBox';
import { LoadedList } from '../components/LoadedList';
import { countText, useLoad, valueOf } from '../lib/loads';
import { lists } from '../lib/lists';
import { linkImport, runLinkImport, runUpload, upload } from '../lib/library-transfers';
import { useStore } from '../lib/store';
import { sentence } from '../lib/plain-words';
import { formatFileSize } from '../lib/format';
import { asButton } from '../lib/as-button';
import { FileDeletion } from '../lib/delete-file';
import type { IpaArtifact } from '../../../shared/types';
import { IPA_TOO_LARGE_MESSAGE, UI_LIMITS } from '../../../shared/constants';

const MAX_FILE_SIZE = UI_LIMITS.maxIpaFileSizeBytes;

export default function AppsPage() {
  const appFiles = useLoad(lists.appFiles);
  const [refreshing, setRefreshing] = useState(false);
  const { file: selectedFile, isRunning: uploading, percent: uploadPct, problem: uploadError } = useStore(upload);
  const importing = useStore(linkImport);
  const [params, setParams] = useSearchParams();
  const fileRef = useRef<HTMLInputElement>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [expandedIpa, setExpandedIpa] = useState<string | null>(null);
  const [selectionMode, setSelectionMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [bulkDeleting, setBulkDeleting] = useState(false);
  const [deletion] = useState(() => new FileDeletion());
  const isDeletionOpen = useStore(deletion.isBusy);
  const { toast } = useToast();
  const confirm = useConfirm();
  const { openInstall } = useInstallModal();

  const matching = (ipas: IpaArtifact[]) => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return ipas;
    return ipas.filter((ipa) =>
      (ipa.bundleName ?? ipa.originalName).toLowerCase().includes(q)
      || ipa.bundleId.toLowerCase().includes(q)
      || (ipa.bundleShortVersion ?? '').toLowerCase().includes(q),
    );
  };

  const changeImport = (part: Partial<ReturnType<typeof linkImport.get>>) => linkImport.set({ ...linkImport.get(), ...part });
  useEffect(() => {
    if (params.get('import') !== 'url') return;
    changeImport({ isOpen: true });
    setParams({}, { replace: true });
  }, [params, setParams]);

  const reload = useCallback(async () => {
    if (valueOf(lists.appFiles.get(), []).length > 0) setRefreshing(true);
    await lists.appFiles.read();
    setRefreshing(false);
  }, []);

  usePageRefresh(reload, { minIntervalMs: 20_000 });

  const whatCame = (ipa: IpaArtifact | undefined, otherwise: string) => ipa?.previousVersion
    ? `Updated from v${ipa.previousVersion.version} (${formatFileSize(ipa.previousVersion.fileSize)}) to v${ipa.bundleShortVersion} (${formatFileSize(ipa.fileSize)})`
    : otherwise;

  const send = async (file: File) => {
    if (upload.get().isRunning) return;
    const explain = (cause: unknown) => getErrorMessage(cause, 'The upload failed');
    const outcome = await runUpload(file, async (onPercent) => {
      if (file.size > MAX_FILE_SIZE) throw new Error(IPA_TOO_LARGE_MESSAGE);
      return api.uploadIpa(file, onPercent);
    }, explain);
    if (fileRef.current) fileRef.current.value = '';
    if (!outcome) return;
    if (outcome.ok) {
      toast('success', whatCame(outcome.value.data, `Uploaded ${file.name}`));
      void reload();
    // On this page what went wrong stands below the file. Somewhere else it takes a message.
    } else if (!upload.isWatched) {
      toast('error', `${file.name} was not added. ${explain(outcome.cause)}`);
    }
  };

  const handleFiles = (files: FileList | null) => {
    if (!files?.length || uploading) return;
    const f = files[0];
    if (!f.name.endsWith('.ipa')) {
      toast('warning', 'Choose an .ipa file');
      return;
    }
    void send(f);
  };

  const chooseFile = () => {
    if (!uploading) fileRef.current?.click();
  };

  const onDropFiles = (files: FileList) => {
    handleFiles(files);
  };

  const handleImportUrl = async () => {
    if (!linkImport.get().link.trim() || linkImport.get().isRunning) return;
    const explain = (cause: unknown) => getErrorMessage(cause, 'The import failed');
    const outcome = await runLinkImport(api.importIpaFromUrl, explain);
    if (!outcome) return;
    if (outcome.ok) {
      const { data } = outcome.value;
      toast('success', whatCame(data, `Imported ${data?.bundleName ?? 'the app file'}`));
      void reload();
    } else if (!linkImport.isWatched) {
      toast('error', `The app from your link was not imported. ${sentence(explain(outcome.cause))} Library still shows it.`);
    }
  };

  const remove = async (ipa: IpaArtifact) => {
    try {
      await deletion.start([ipa], confirm, async () => {
        await api.deleteIpa(ipa.id);
        toast('success', 'File deleted');
        void reload();
      });
    } catch (e: unknown) {
      toast('error', getErrorMessage(e, 'The file was not deleted'));
    }
  };

  const toggleSelection = (id: string) => {
    setSelectedIds(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const exitSelectionMode = () => {
    setSelectionMode(false);
    setSelectedIds(new Set());
  };

  const bulkDelete = async () => {
    const files = valueOf(appFiles, []).filter((ipa) => selectedIds.has(ipa.id));
    try {
      await deletion.start(files, confirm, async () => {
        setBulkDeleting(true);
        let deleted = 0;
        for (const file of files) {
          try {
            await api.deleteIpa(file.id);
            deleted++;
          } catch (e: unknown) {
            toast('error', `${file.bundleName ?? file.originalName} was not deleted. ${getErrorMessage(e, '')}`.trim());
          }
        }
        if (deleted > 0) toast('success', `Deleted ${deleted} file${deleted !== 1 ? 's' : ''}`);
        exitSelectionMode();
        setBulkDeleting(false);
        void reload();
      });
    } catch (e: unknown) {
      toast('error', getErrorMessage(e, 'Could not check which apps need this'));
    }
  };

  return (
    <div className="sl-page animate-fadeIn">
      <PageHeader
        eyebrow="Library"
        title="Your app files"
        description="Upload an app file (.ipa), then install it on a device."
        stats={[
          { label: 'Files', value: countText(appFiles, (files) => files.length), tone: 'teal' },
          { label: 'Upload', value: uploading ? `${uploadPct}%` : 'Not running', tone: uploading ? 'amber' : 'slate' },
          { label: 'Largest file', value: UI_LIMITS.maxIpaFileSizeText, tone: 'sky' },
        ]}
      />

      <SectionHeading
        eyebrow="Upload"
        title="Add an app file"
      />

      {refreshing && !uploading && (
        <div className="sl-card px-4 py-2 text-[12px] text-[var(--sl-muted)]">Loading app files...</div>
      )}

      {/* Upload zone */}
      <DropZone onDrop={onDropFiles} accept=".ipa" className="cursor-pointer">
        <div
          {...asButton(chooseFile, uploading)}
          className={`relative p-8 text-center transition-all ${
            uploading ? 'cursor-wait' : 'cursor-pointer'
          }`}
          aria-label="Upload an app file. Click, or drop an .ipa file here."
        >
          <input
            ref={fileRef}
            type="file"
            accept=".ipa"
            onChange={(e) => handleFiles(e.target.files)}
            className="hidden"
            aria-hidden="true"
          />
          {uploading ? (
            <div className="space-y-3">
              <div className="flex h-12 w-12 items-center justify-center rounded-2xl bg-[var(--sl-accent)]/10 mx-auto">
                <svg className="w-6 h-6 text-[var(--sl-accent)] animate-pulse" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M3 16.5v2.25A2.25 2.25 0 005.25 21h13.5A2.25 2.25 0 0021 18.75V16.5m-13.5-9L12 3m0 0l4.5 4.5M12 3v13.5" />
                </svg>
              </div>
              <p className="text-[var(--sl-accent)] text-[14px] font-semibold">Uploading... {uploadPct}%</p>
              {selectedFile && (
                <p className="text-[12px] text-[var(--sl-muted)]">{selectedFile.name} ({formatFileSize(selectedFile.size)})</p>
              )}
              <div className="max-w-xs mx-auto h-2 bg-[var(--sl-surface-soft)] rounded-full overflow-hidden">
                <div
                  className="h-full bg-[var(--sl-accent)] rounded-full transition-all duration-200"
                  style={{ width: `${uploadPct}%` }}
                  role="progressbar"
                  aria-valuenow={uploadPct}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-label="Upload progress"
                />
              </div>
            </div>
          ) : (
            <>
              <div className="flex h-12 w-12 items-center justify-center rounded-2xl bg-[var(--sl-surface-soft)] mx-auto mb-3 border-2 border-dashed border-[var(--sl-border)]">
                <svg className="w-6 h-6 text-[var(--sl-muted)]" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M3 16.5v2.25A2.25 2.25 0 005.25 21h13.5A2.25 2.25 0 0021 18.75V16.5m-13.5-9L12 3m0 0l4.5 4.5M12 3v13.5" />
                </svg>
              </div>
              <p className="text-[14px] font-semibold text-[var(--sl-text)]">Drop an app file (.ipa) here, or click to choose one</p>
              <p className="text-[12px] text-[var(--sl-muted)] mt-1">Up to {UI_LIMITS.maxIpaFileSizeText}</p>
            </>
          )}
        </div>
      </DropZone>
      <FormError id="upload-error" title="The file was not added" message={uploadError} className="mt-2" />

      {!importing.isOpen && (
        <button
          onClick={() => changeImport({ isOpen: true })}
          className="mt-2 flex items-center gap-1.5 text-[12px] text-[var(--sl-muted)] hover:text-[var(--sl-accent)] transition-colors"
        >
          <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
            <path strokeLinecap="round" strokeLinejoin="round" d="M13.19 8.688a4.5 4.5 0 011.242 7.244l-4.5 4.5a4.5 4.5 0 01-6.364-6.364l1.757-1.757m9.86-2.54a4.5 4.5 0 00-1.242-7.244l-4.5-4.5a4.5 4.5 0 00-6.364 6.364L4.34 8.798" />
          </svg>
          Import from a link
        </button>
      )}

      {importing.isOpen && (
        <div className="sl-card p-4 mt-2 animate-fadeInUp">
          <div className="flex items-center justify-between mb-3">
            <h3 className="text-sm font-semibold text-[var(--sl-text)]">Import from a link</h3>
            <button onClick={() => changeImport({ isOpen: false })} aria-label="Close" className="-m-2 rounded-md p-2 text-[var(--sl-muted)] hover:text-[var(--sl-text)]">
              <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" /></svg>
            </button>
          </div>
          <div className="flex gap-2">
            <input
              type="url"
              value={importing.link}
              onChange={e => changeImport({ link: e.target.value })}
              onKeyDown={e => e.key === 'Enter' && handleImportUrl()}
              placeholder="https://example.com/app.ipa"
              className="sl-input flex-1"
              aria-label="Link to an app file"
              aria-describedby={importing.problem ? 'import-error' : undefined}
              autoFocus
            />
            <button onClick={handleImportUrl} disabled={!importing.link.trim() || importing.isRunning} className="sl-btn-primary sl-btn-sm">
              {importing.isRunning ? 'Importing...' : 'Import'}
            </button>
          </div>
          <p className="text-[11px] text-[var(--sl-muted)] mt-2">Paste a link that leads straight to an .ipa file.</p>
          <FormError id="import-error" title="The app was not imported" message={importing.problem} className="mt-3" />
        </div>
      )}

      {/* IPA list */}
      <LoadedList from={lists.appFiles} loading={
        <div className="animate-fadeIn space-y-2">
          <SectionHeading eyebrow="Library" title="Ready to install" />
          {[1, 2, 3].map((i) => (
            <div key={i} className="sl-card flex items-center justify-between p-3.5">
              <div className="flex items-center gap-3 min-w-0">
                <div className="sl-skeleton h-10 w-10 rounded-xl shrink-0" />
                <div className="space-y-2">
                  <div className="sl-skeleton h-4 w-36" />
                  <div className="flex gap-2">
                    <div className="sl-skeleton h-3 w-28" />
                    <div className="sl-skeleton h-3 w-12" />
                    <div className="sl-skeleton h-3 w-16" />
                  </div>
                </div>
              </div>
              <div className="flex gap-1.5 shrink-0 ml-3">
                <div className="sl-skeleton h-7 w-16 rounded-lg" />
                <div className="sl-skeleton h-7 w-16 rounded-lg" />
              </div>
            </div>
          ))}
        </div>
      } empty={
        <EmptyState
          title="No app files yet"
          description="Upload an app file (.ipa) to install it on your iPhone or iPad."
          icon={
            <svg className="w-10 h-10" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M20.25 7.5l-.625 10.632a2.25 2.25 0 01-2.247 2.118H6.622a2.25 2.25 0 01-2.247-2.118L3.75 7.5m8.25 3v6.75m0 0l-3-3m3 3l3-3M3.375 7.5h17.25c.621 0 1.125-.504 1.125-1.125v-1.5c0-.621-.504-1.125-1.125-1.125H3.375c-.621 0-1.125.504-1.125 1.125v1.5c0 .621.504 1.125 1.125 1.125z" />
            </svg>
          }
          action={
            <button onClick={chooseFile} className="sl-btn-primary flex items-center gap-2" aria-label="Upload your first app file">
              <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M12 4.5v15m7.5-7.5h-15" /></svg>
              Upload your first app file
            </button>
          }
        />
      }>
        {(ipas) => <div className="space-y-2 stagger-children">
          <SectionHeading
            eyebrow="Library"
            title="Ready to install"
            action={
              <div className="flex items-center gap-2">
                <button
                  onClick={() => selectionMode ? exitSelectionMode() : setSelectionMode(true)}
                  className={selectionMode ? 'sl-btn-ghost sl-btn-sm border border-[var(--sl-accent)] text-[var(--sl-accent)]' : 'sl-btn-ghost sl-btn-sm'}
                  aria-label={selectionMode ? 'Cancel selection' : 'Select files'}
                >
                  {selectionMode ? 'Cancel' : 'Select'}
                </button>
                <button onClick={() => openInstall()} className="sl-btn-primary sl-btn-sm" aria-label="Install an app from Library">Install app</button>
              </div>
            }
          />
          {(ipas.length > 3 || searchQuery) && (
            <SearchInput
              value={searchQuery}
              onChange={setSearchQuery}
              placeholder="Search by name, bundle ID or version..."
            />
          )}
          {matching(ipas).length === 0 && searchQuery ? (
            <div className="sl-card px-4 py-8 text-center">
              <p className="text-[13px] text-[var(--sl-muted)]">No app files match &ldquo;{searchQuery}&rdquo;</p>
            </div>
          ) : matching(ipas).map(ipa => (
            <div key={ipa.id} className={`sl-card sl-card-interactive group p-3.5 animate-fadeInUp ${selectionMode && selectedIds.has(ipa.id) ? 'ring-1 ring-[var(--sl-accent)]' : ''}`}>
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-3 min-w-0">
                  {selectionMode && (
                    <input
                      type="checkbox"
                      checked={selectedIds.has(ipa.id)}
                      onChange={() => toggleSelection(ipa.id)}
                      className="h-4 w-4 shrink-0 rounded border-[var(--sl-border)] bg-transparent text-[var(--sl-accent)] focus:ring-[var(--sl-accent)]"
                      aria-label={`Select ${ipa.bundleName ?? ipa.originalName}`}
                    />
                  )}
                  {ipa.iconData ? (
                    <img src={`data:image/png;base64,${ipa.iconData}`} alt={`${ipa.bundleName ?? ipa.originalName} icon`} className="w-10 h-10 rounded-xl shrink-0" />
                  ) : (
                    <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-gradient-to-br from-[var(--sl-accent)]/20 to-[var(--sl-accent-2)]/20 shrink-0">
                      <svg className="w-5 h-5 text-[var(--sl-muted)]" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
                        <path strokeLinecap="round" strokeLinejoin="round" d="M20.25 7.5l-.625 10.632a2.25 2.25 0 01-2.247 2.118H6.622a2.25 2.25 0 01-2.247-2.118L3.75 7.5M10 11.25h4M3.375 7.5h17.25c.621 0 1.125-.504 1.125-1.125v-1.5c0-.621-.504-1.125-1.125-1.125H3.375c-.621 0-1.125.504-1.125 1.125v1.5c0 .621.504 1.125 1.125 1.125z" />
                      </svg>
                    </div>
                  )}
                  <div className="min-w-0">
                    <p className="text-[13px] font-semibold text-[var(--sl-text)] truncate">{ipa.bundleName ?? ipa.originalName}</p>
                    <div className="flex flex-wrap items-center gap-x-2 mt-0.5">
                      {ipa.bundleId && <span className="text-[11px] font-mono text-[var(--sl-muted)] truncate max-w-[180px]">{ipa.bundleId}</span>}
                      {ipa.bundleShortVersion && <span className="text-[11px] text-[var(--sl-muted)]">v{ipa.bundleShortVersion}</span>}
                      <span className="text-[11px] text-[var(--sl-muted)]">{formatFileSize(ipa.fileSize)}</span>
                      {(ipa.extensions?.length ?? 0) > 0 && (
                        <span className="text-[11px] text-[var(--sl-accent)]">{ipa.extensions.length} extension{ipa.extensions.length > 1 ? 's' : ''}</span>
                      )}
                    </div>
                  </div>
                </div>
                {!selectionMode && (
                  <div className="flex items-center gap-1.5 shrink-0 ml-3">
                    <button
                      onClick={() => setExpandedIpa(expandedIpa === ipa.id ? null : ipa.id)}
                      className="text-[var(--sl-muted)] hover:text-[var(--sl-text)] transition-colors p-1"
                      aria-label={expandedIpa === ipa.id ? 'Hide details' : 'Show details'}
                    >
                      <svg className={`w-4 h-4 transition-transform ${expandedIpa === ipa.id ? 'rotate-180' : ''}`} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M19.5 8.25l-7.5 7.5-7.5-7.5" /></svg>
                    </button>
                    <button
                      onClick={() => openInstall({ ipaId: ipa.id })}
                      className="sl-btn-primary sl-btn-sm sl-hover-action transition-opacity"
                      aria-label={`Install ${ipa.bundleName ?? ipa.originalName}`}
                    >
                      Install
                    </button>
                    <button
                      onClick={() => remove(ipa)}
                      // Not disabled while another one is asked about: that would take the focus away.
                      aria-disabled={isDeletionOpen}
                      className="sl-btn-danger sl-btn-xs sl-hover-action transition-opacity aria-disabled:opacity-50"
                      aria-label={`Delete ${ipa.bundleName ?? ipa.originalName}`}
                    >
                      Delete
                    </button>
                  </div>
                )}
              </div>
              {!selectionMode && expandedIpa === ipa.id && (
                <div className="sl-card-soft p-4 mt-3 space-y-3 animate-fadeInUp rounded-xl">
                  <div className="grid grid-cols-2 gap-3 text-[12px]">
                    <div><span className="text-[var(--sl-muted)]">Bundle ID</span><p className="font-mono text-[var(--sl-text)]">{ipa.bundleId}</p></div>
                    <div><span className="text-[var(--sl-muted)]">Version</span><p className="text-[var(--sl-text)]">{ipa.bundleShortVersion} ({ipa.bundleVersion})</p></div>
                    <div><span className="text-[var(--sl-muted)]">Needs iOS</span><p className="text-[var(--sl-text)]">{ipa.minOsVersion || 'Not stated'}</p></div>
                    <div><span className="text-[var(--sl-muted)]">Size</span><p className="text-[var(--sl-text)]">{formatFileSize(ipa.fileSize)}</p></div>
                  </div>
                  {ipa.extensions.length > 0 && (
                    <div>
                      <p className="text-[11px] font-semibold uppercase tracking-wider text-[var(--sl-muted)] mb-1">Extensions ({ipa.extensions.length})</p>
                      <div className="space-y-1">
                        {ipa.extensions.map(ext => (
                          <div key={ext.bundleId} className="text-[12px] font-mono text-[var(--sl-text)]">{ext.name} <span className="text-[var(--sl-muted)]">({ext.bundleId})</span></div>
                        ))}
                      </div>
                    </div>
                  )}
                  {Object.keys(ipa.entitlements).length > 0 && (
                    <div>
                      <p className="text-[11px] font-semibold uppercase tracking-wider text-[var(--sl-muted)] mb-1">What the app asks for</p>
                      <div className="space-y-0.5">
                        {Object.entries(ipa.entitlements).map(([key, val]) => (
                          <div key={key} className="text-[12px] font-mono"><span className="text-[var(--sl-accent)]">{key}</span> <span className="text-[var(--sl-muted)]">= {JSON.stringify(val)}</span></div>
                        ))}
                      </div>
                    </div>
                  )}
                  {ipa.warnings.length > 0 && (
                    <div>
                      <p className="text-[11px] font-semibold uppercase tracking-wider text-[var(--sl-warning)] mb-1">Warnings</p>
                      {ipa.warnings.map((w, i) => <p key={i} className="text-[12px] text-[var(--sl-warning)]">{w}</p>)}
                    </div>
                  )}
                </div>
              )}
            </div>
          ))}

          {/* It stays in view while the list passes, and stands below the last file at the end. */}
          {selectionMode && selectedIds.size > 0 && (
            <div className="sticky bottom-4 z-20 mx-auto w-fit animate-fadeInUp">
              <div className="flex items-center gap-3 rounded-2xl border border-[var(--sl-border)] bg-[var(--sl-surface)] px-5 py-3 shadow-2xl backdrop-blur-xl">
                <span className="text-[13px] text-[var(--sl-text)]">{selectedIds.size} selected</span>
                <button
                  onClick={bulkDelete}
                  disabled={bulkDeleting}
                  className="sl-btn-danger sl-btn-sm flex items-center gap-2"
                >
                  {bulkDeleting && <span className="h-3.5 w-3.5 animate-spin rounded-full border-2 border-white/30 border-t-white" />}
                  {bulkDeleting ? 'Deleting...' : `Delete selected (${selectedIds.size})`}
                </button>
              </div>
            </div>
          )}
        </div>}
      </LoadedList>
    </div>
  );
}
