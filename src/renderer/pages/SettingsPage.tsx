import React, { useEffect, useMemo, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Download, ExternalLink, FolderOpen, RefreshCw, Save } from 'lucide-react';
import type {
  AppSettings,
  ExternalPlayerKind,
  LegacyImportResult,
  ProxyConfig,
  SiteCategory,
  SiteInfo,
  UpdateCheckResult,
} from '../../shared/ipc';
import { Select } from '../components/ui/Select';
import { Switch } from '../components/ui/Switch';

const SITE_CATEGORY_GROUPS: Array<{ key: SiteCategory; label: string }> = [
  { key: 'jav', label: 'Jav' },
  { key: 'hentai', label: 'Hentai' },
  { key: 'classic', label: 'Classic' },
  { key: 'desi', label: 'Desi' },
  { key: 'extreme', label: 'Extreme' },
  { key: 'albums', label: 'Albums' },
];

export function SettingsPage(): React.ReactElement {
  const queryClient = useQueryClient();
  const [form, setForm] = useState<AppSettings | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveNotice, setSaveNotice] = useState<string | null>(null);
  const [importing, setImporting] = useState(false);
  const [importNotice, setImportNotice] = useState<string | null>(null);
  const [appVersion, setAppVersion] = useState<string>('');
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [updateResult, setUpdateResult] = useState<UpdateCheckResult | null>(null);

  const sitesQuery = useQuery({
    queryKey: ['sites'],
    queryFn: () => window.api.listSites(),
  });

  useEffect(() => {
    void window.api.getSettings().then((s) => setForm(s));
    void window.api.getAppVersion().then((v) => setAppVersion(v));
  }, []);

  const groupedSites = useMemo(() => {
    const allSites = sitesQuery.data ?? [];
    return SITE_CATEGORY_GROUPS.map((group) => ({
      ...group,
      sites: allSites.filter((s: SiteInfo) => (s.category ?? 'classic') === group.key),
    })).filter((g) => g.sites.length > 0);
  }, [sitesQuery.data]);

  if (!form) {
    return <div style={{ color: 'var(--text-secondary)', fontSize: 13.5 }}>Loading settings…</div>;
  }

  const disabledSet = new Set((form.disabledSites ?? []).map((s) => s.toLowerCase()));

  const updateField = <K extends keyof AppSettings>(key: K, value: AppSettings[K]) => {
    setForm((prev) => (prev ? { ...prev, [key]: value } : prev));
    setSaveNotice(null);
  };

  const handleToggleSite = async (siteKey: string, enabled: boolean) => {
    const key = siteKey.toLowerCase();
    const next = new Set((form.disabledSites ?? []).map((s) => s.toLowerCase()));
    if (enabled) {
      next.delete(key);
    } else {
      next.add(key);
    }
    const nextDisabled = Array.from(next);
    updateField('disabledSites', nextDisabled);
    try {
      const saved = await window.api.setSettings({ disabledSites: nextDisabled });
      queryClient.setQueryData(['settings'], saved);
      void queryClient.invalidateQueries({ queryKey: ['settings'] });
    } catch (err) {
      setSaveNotice(err instanceof Error ? err.message : 'Failed to update site setting.');
    }
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setSaveNotice(null);
    try {
      const saved = await window.api.setSettings(form);
      setForm(saved);
      queryClient.setQueryData(['settings'], saved);
      void queryClient.invalidateQueries({ queryKey: ['settings'] });
      setSaveNotice('Settings saved.');
    } catch (err) {
      setSaveNotice(err instanceof Error ? err.message : 'Failed to save settings.');
    } finally {
      setSaving(false);
    }
  };

  const handlePickDownloadDir = async () => {
    const dir = await window.api.pickDirectory(form.destDir);
    if (dir) updateField('destDir', dir);
  };

  const handlePickPlayerExe = async () => {
    const file = await window.api.pickExecutable(form.externalPlayerPath);
    if (file) {
      updateField('externalPlayerPath', file);
      updateField('externalPlayer', 'custom');
    }
  };

  const handleImportLegacy = async () => {
    setImporting(true);
    setImportNotice(null);
    try {
      const res: LegacyImportResult = await window.api.importLegacyData();
      setImportNotice(
        `Imported ${res.bookmarks} bookmarks, ${res.history} history, ${res.downloads} queue/history items, ${res.siteSessions} CF sessions.`
      );
      const refreshed = await window.api.getSettings();
      setForm(refreshed);
    } catch (err) {
      setImportNotice(err instanceof Error ? err.message : 'Legacy import failed.');
    } finally {
      setImporting(false);
    }
  };

  const handleCheckForUpdates = async () => {
    setCheckingUpdate(true);
    try {
      const res = await window.api.checkForUpdates({ force: true });
      setUpdateResult(res);
      setAppVersion(res.currentVersion);
    } catch (err) {
      setUpdateResult({
        status: 'error',
        currentVersion: appVersion,
        latestVersion: null,
        tagName: null,
        releaseName: null,
        releaseUrl: null,
        releaseNotes: null,
        publishedAt: null,
        asset: null,
        checkedAt: Date.now(),
        error: err instanceof Error ? err.message : 'Failed to check for updates.',
      });
    } finally {
      setCheckingUpdate(false);
    }
  };

  return (
    <form
      onSubmit={(e) => void handleSave(e)}
      style={{
        flex: 1,
        minHeight: 0,
        display: 'flex',
        flexDirection: 'column',
        gap: 14,
      }}
    >
      <div
        style={{
          flexShrink: 0,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 12,
          padding: '2px 2px',
        }}
      >
        <h2 style={{ margin: 0, fontSize: 16, fontWeight: 600, color: 'var(--text-primary)' }}>
          Preferences
        </h2>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          {saveNotice && (
            <span className="pill-base pill-success" style={{ fontSize: 12 }}>
              {saveNotice}
            </span>
          )}
          <button
            type="submit"
            disabled={saving}
            className="btn-base btn-primary"
            style={{ height: 36, padding: '0 18px', fontSize: 13, borderRadius: 9999 }}
          >
            <Save size={14} />
            <span>{saving ? 'Saving…' : 'Save Settings'}</span>
          </button>
        </div>
      </div>

      <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', paddingRight: 4, paddingBottom: 24 }}>
        <div
          style={{
            width: '100%',
            maxWidth: 820,
            display: 'flex',
            flexDirection: 'column',
            gap: 28,
            paddingTop: 8,
          }}
        >

        <section style={sectionStyle}>
          <div style={sectionTitleStyle}>Downloads & Remux</div>

          <label style={fieldLabelStyle}>
            <span>Download Directory</span>
            <div style={{ display: 'flex', gap: 8 }}>
              <input
                type="text"
                value={form.destDir}
                onChange={(e) => updateField('destDir', e.target.value)}
                className="input-theme"
                style={{ ...inputStyle, flex: 1, minWidth: 0 }}
              />
              <button
                type="button"
                onClick={() => void handlePickDownloadDir()}
                className="btn-base btn-outline"
                style={{ height: 42, padding: '0 16px', fontSize: 13, flexShrink: 0 }}
              >
                <FolderOpen size={14} />
                <span>Browse</span>
              </button>
            </div>
          </label>

          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(190px, 1fr))', gap: 14 }}>
            <label style={fieldLabelStyle}>
              <span>Max Concurrent Jobs (1–6)</span>
              <input
                type="number"
                min={1}
                max={6}
                value={form.maxConcurrentDownloads}
                onChange={(e) => updateField('maxConcurrentDownloads', Number(e.target.value))}
                className="input-theme font-metric"
                style={inputStyle}
              />
            </label>

            <label style={fieldLabelStyle}>
              <span>Workers Per Job (4–16)</span>
              <input
                type="number"
                min={4}
                max={16}
                value={form.workersPerVideo}
                onChange={(e) => updateField('workersPerVideo', Number(e.target.value))}
                className="input-theme font-metric"
                style={inputStyle}
              />
            </label>

            <div style={fieldLabelStyle}>
              <span>Preferred Resolution</span>
              <Select
                fullWidth
                value={form.resolutionPref}
                onChange={(val) => updateField('resolutionPref', val)}
                options={[
                  { value: 'best', label: 'Best Available' },
                  { value: '1080p', label: '1080p' },
                  { value: '720p', label: '720p' },
                  { value: '480p', label: '480p' },
                  { value: 'lowest', label: 'Lowest' },
                ]}
              />
            </div>
          </div>

          <div style={{ paddingTop: 4 }}>
            <Switch
              checked={form.faststart}
              onChange={(checked) => updateField('faststart', checked)}
              label="Enable MP4 faststart (-movflags +faststart on FFmpeg remux)"
            />
          </div>
        </section>

        <section style={sectionStyle}>
          <div style={sectionTitleStyle}>Network & Proxy</div>

          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 14 }}>
            <div style={{ ...fieldLabelStyle, flex: '0 1 220px', minWidth: 180 }}>
              <span>Proxy Mode</span>
              <Select
                fullWidth
                value={form.proxyMode ?? 'none'}
                onChange={(val) => updateField('proxyMode', val as ProxyConfig['mode'])}
                options={[
                  { value: 'none', label: 'Direct (None)' },
                  { value: 'system', label: 'System Proxy' },
                  { value: 'custom', label: 'Custom URL' },
                ]}
              />
            </div>

            <label style={{ ...fieldLabelStyle, flex: '1 1 280px', minWidth: 0 }}>
              <span>Proxy URL</span>
              <input
                type="text"
                disabled={(form.proxyMode ?? 'none') !== 'custom'}
                placeholder="http://127.0.0.1:7890 or socks5://127.0.0.1:1080"
                value={form.proxyUrl ?? ''}
                onChange={(e) => updateField('proxyUrl', e.target.value)}
                className="input-theme"
                style={{
                  ...inputStyle,
                  opacity: (form.proxyMode ?? 'none') === 'custom' ? 1 : 0.45,
                }}
              />
            </label>
          </div>
        </section>

        <section style={sectionStyle}>
          <div style={sectionTitleStyle}>External Player</div>

          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 14 }}>
            <div style={{ ...fieldLabelStyle, flex: '0 1 250px', minWidth: 200 }}>
              <span>Player</span>
              <Select
                fullWidth
                value={form.externalPlayer ?? 'auto'}
                onChange={(val) => updateField('externalPlayer', val as ExternalPlayerKind)}
                options={[
                  { value: 'auto', label: 'Auto-detect (mpv / IINA / VLC)' },
                  { value: 'mpv', label: 'mpv' },
                  { value: 'iina', label: 'IINA (macOS)' },
                  { value: 'vlc', label: 'VLC' },
                  { value: 'custom', label: 'Custom Path' },
                ]}
              />
            </div>

            <label style={{ ...fieldLabelStyle, flex: '1 1 300px', minWidth: 0 }}>
              <span>Custom Executable Path (optional)</span>
              <div style={{ display: 'flex', gap: 8 }}>
                <input
                  type="text"
                  placeholder="/Applications/mpv.app/Contents/MacOS/mpv"
                  value={form.externalPlayerPath ?? ''}
                  onChange={(e) => updateField('externalPlayerPath', e.target.value)}
                  className="input-theme"
                  style={{ ...inputStyle, flex: 1, minWidth: 0 }}
                />
                <button
                  type="button"
                  onClick={() => void handlePickPlayerExe()}
                  className="btn-base btn-outline"
                  style={{ height: 42, padding: '0 16px', fontSize: 13, flexShrink: 0 }}
                >
                  <FolderOpen size={14} />
                  <span>Pick</span>
                </button>
              </div>
            </label>
          </div>
        </section>

        <section style={sectionStyle}>
          <div style={sectionTitleStyle}>Sites & Sources</div>
          <div style={{ fontSize: 13, color: 'var(--text-secondary)', lineHeight: 1.5 }}>
            Enable or disable sources in category tabs. Changes apply immediately while direct URL
            downloads remain available.
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
            {groupedSites.map((group) => (
              <div
                key={group.key}
                className="card-theme"
                style={{
                  padding: '14px 16px',
                  borderRadius: 16,
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 12,
                }}
              >
                <div
                  style={{
                    fontSize: 12,
                    fontWeight: 700,
                    letterSpacing: '0.04em',
                    textTransform: 'uppercase',
                    color: 'var(--text-secondary)',
                  }}
                >
                  {group.label}
                </div>
                <div
                  style={{
                    display: 'grid',
                    gridTemplateColumns: 'repeat(auto-fill, minmax(190px, 1fr))',
                    gap: 12,
                  }}
                >
                  {group.sites.map((s) => {
                    const enabled = !disabledSet.has(s.key.toLowerCase());
                    return (
                      <div
                        key={s.key}
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: 10,
                          padding: '6px 10px',
                          borderRadius: 12,
                          backgroundColor: 'var(--surface-input-inset)',
                          border: '1px solid var(--border-hairline)',
                        }}
                      >
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                          <span
                            style={{
                              fontSize: 13.5,
                              fontWeight: 600,
                              color: 'var(--text-primary)',
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                              whiteSpace: 'nowrap',
                            }}
                          >
                            {s.name}
                          </span>
                          {s.supportsCf && (
                            <span
                              className="pill-base pill-light"
                              style={{ fontSize: 10, padding: '1px 6px' }}
                              title="May require Cloudflare check"
                            >
                              CF
                            </span>
                          )}
                        </div>
                        <Switch
                          checked={enabled}
                          onChange={(checked) => void handleToggleSite(s.key, checked)}
                        />
                      </div>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        </section>

        <section style={sectionStyle}>
          <div style={sectionTitleStyle}>Legacy Data Migration</div>
          <div style={{ fontSize: 13, color: 'var(--text-secondary)', lineHeight: 1.55 }}>
            Import bookmarks, favorite tags, history, Cloudflare sessions, and download queue items from
            FetchJAV (<code style={inlineCodeStyle}>~/FetchJAV</code> or{' '}
            <code style={inlineCodeStyle}>%APPDATA%/FetchJAV</code>) without modifying the original files.
          </div>
          <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 12 }}>
            <button
              type="button"
              disabled={importing}
              onClick={() => void handleImportLegacy()}
              className="btn-base btn-outline"
              style={{ height: 38, padding: '0 16px', fontSize: 13, borderRadius: 9999 }}
            >
              <RefreshCw size={14} />
              <span>{importing ? 'Importing…' : 'Re-import Legacy Data'}</span>
            </button>
            {importNotice && (
              <span
                className="pill-base pill-info"
                style={{ fontSize: 12, whiteSpace: 'normal', borderRadius: 14, padding: '5px 12px' }}
              >
                {importNotice}
              </span>
            )}
          </div>
        </section>

        <section style={sectionStyle}>
          <div style={sectionTitleStyle}>Updates</div>
          <div style={{ fontSize: 13, color: 'var(--text-secondary)', lineHeight: 1.55 }}>
            Current version:{' '}
            <code style={inlineCodeStyle}>{appVersion ? `v${appVersion}` : '…'}</code>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 12 }}>
            <button
              type="button"
              disabled={checkingUpdate}
              onClick={() => void handleCheckForUpdates()}
              className="btn-base btn-outline"
              style={{ height: 38, padding: '0 16px', fontSize: 13, borderRadius: 9999 }}
            >
              <RefreshCw size={14} />
              <span>{checkingUpdate ? 'Checking…' : 'Check for Updates'}</span>
            </button>

            {updateResult?.status === 'up-to-date' && (
              <span
                className="pill-base pill-info"
                style={{ fontSize: 12, borderRadius: 14, padding: '5px 12px' }}
              >
                You’re on the latest version ({updateResult.tagName ?? `v${updateResult.latestVersion}`}).
              </span>
            )}

            {updateResult?.status === 'update-available' && (
              <>
                <span
                  className="pill-base pill-info"
                  style={{ fontSize: 12, borderRadius: 14, padding: '5px 12px' }}
                >
                  New version available: {updateResult.tagName ?? `v${updateResult.latestVersion}`}
                </span>
                {(updateResult.asset?.downloadUrl ?? updateResult.releaseUrl) && (
                  <button
                    type="button"
                    onClick={() =>
                      void window.api.openExternalUrl(
                        (updateResult.asset?.downloadUrl ?? updateResult.releaseUrl)!
                      )
                    }
                    className="btn-base btn-primary"
                    style={{ height: 36, padding: '0 14px', fontSize: 12.5, borderRadius: 9999 }}
                  >
                    <Download size={13.5} />
                    <span>{updateResult.asset ? `Download ${updateResult.asset.name}` : 'View Release'}</span>
                  </button>
                )}
                {updateResult.releaseUrl && updateResult.asset && (
                  <button
                    type="button"
                    onClick={() => void window.api.openExternalUrl(updateResult.releaseUrl!)}
                    className="btn-base btn-outline"
                    style={{ height: 36, padding: '0 14px', fontSize: 12.5, borderRadius: 9999 }}
                  >
                    <ExternalLink size={13} />
                    <span>Release Notes</span>
                  </button>
                )}
              </>
            )}

            {updateResult?.status === 'error' && (
              <span
                className="pill-base pill-light"
                style={{ fontSize: 12, whiteSpace: 'normal', borderRadius: 14, padding: '5px 12px' }}
              >
                {updateResult.error || 'Could not check for updates.'}
              </span>
            )}
          </div>
        </section>
        </div>
      </div>
    </form>
  );
}

const sectionStyle: React.CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 14,
};

const sectionTitleStyle: React.CSSProperties = {
  fontSize: 15,
  fontWeight: 600,
  color: 'var(--text-primary)',
};

const fieldLabelStyle: React.CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 6,
  fontSize: 12.5,
  fontWeight: 500,
  color: 'var(--text-secondary)',
};

const inputStyle: React.CSSProperties = {
  width: '100%',
  height: 42,
  padding: '0 14px',
};

const inlineCodeStyle: React.CSSProperties = {
  fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
  fontSize: 12,
  padding: '1px 6px',
  borderRadius: 6,
  backgroundColor: 'var(--border-hairline)',
  color: 'var(--text-primary)',
};
