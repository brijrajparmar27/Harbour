import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertTriangle,
  Check,
  ChevronRight,
  Download,
  ExternalLink,
  FileText,
  FolderOpen,
  RefreshCw,
  Save,
  Shield,
  X,
} from 'lucide-react';
import {
  DEFAULT_DISABLED_CATEGORIES,
  type AppSettings,
  type ExternalPlayerKind,
  type LegacyImportResult,
  type ProxyConfig,
  type SiteCategory,
  type SiteInfo,
  type UpdateCheckResult,
  type VpnLocation,
  type VpnState,
} from '../../shared/ipc';
import type { NavTab } from '../components/Sidebar';
import { Select } from '../components/ui/Select';
import { Switch } from '../components/ui/Switch';
import { buildVpnSelectOptions, getLocationCode } from '../utils/vpn';

const SITE_CATEGORY_GROUPS: Array<{ key: SiteCategory; label: string }> = [
  { key: 'jav', label: 'Jav' },
  { key: 'hentai', label: 'Hentai' },
  { key: 'classic', label: 'Classic' },
  { key: 'desi', label: 'Desi' },
  { key: 'extreme', label: 'Extreme' },
  { key: 'albums', label: 'Albums' },
];

function normalizeList(items?: string[]): string[] {
  return Array.from(
    new Set((items ?? []).map((item) => item.trim().toLowerCase()).filter(Boolean))
  ).sort();
}

function areSettingsEqual(a: AppSettings, b: AppSettings): boolean {
  if (a.destDir !== b.destDir) return false;
  if (Number(a.maxConcurrentDownloads) !== Number(b.maxConcurrentDownloads)) return false;
  if (Number(a.workersPerVideo) !== Number(b.workersPerVideo)) return false;
  if (a.resolutionPref !== b.resolutionPref) return false;
  if (Number(a.reorderBufferMb) !== Number(b.reorderBufferMb)) return false;
  if (Boolean(a.faststart) !== Boolean(b.faststart)) return false;
  if ((a.proxyMode ?? 'none') !== (b.proxyMode ?? 'none')) return false;
  if ((a.proxyUrl ?? '') !== (b.proxyUrl ?? '')) return false;
  if ((a.externalPlayer ?? 'auto') !== (b.externalPlayer ?? 'auto')) return false;
  if ((a.externalPlayerPath ?? '') !== (b.externalPlayerPath ?? '')) return false;

  const aSites = normalizeList(a.disabledSites);
  const bSites = normalizeList(b.disabledSites);
  if (aSites.length !== bSites.length || aSites.some((v, i) => v !== bSites[i])) return false;

  const aCategories = normalizeList(a.disabledCategories ?? DEFAULT_DISABLED_CATEGORIES);
  const bCategories = normalizeList(b.disabledCategories ?? DEFAULT_DISABLED_CATEGORIES);
  if (
    aCategories.length !== bCategories.length ||
    aCategories.some((v, i) => v !== bCategories[i])
  ) {
    return false;
  }

  return true;
}

interface SettingsPageProps {
  onDirtyChange: (dirty: boolean) => void;
  pendingNavTab: NavTab | null;
  onCancelPendingNav: () => void;
  onConfirmLeave: (targetTab: NavTab) => void;
  vpnState?: VpnState | null;
  onDisconnectVpnSite?: (siteKey: string) => void | Promise<void>;
  onDisconnectAllVpn?: () => void | Promise<void>;
  onSwitchVpnRegion?: (region: string) => void | Promise<void>;
}

export function SettingsPage({
  onDirtyChange,
  pendingNavTab,
  onCancelPendingNav,
  onConfirmLeave,
  vpnState,
  onDisconnectVpnSite,
  onDisconnectAllVpn,
  onSwitchVpnRegion,
}: SettingsPageProps): React.ReactElement {
  const queryClient = useQueryClient();
  const [form, setForm] = useState<AppSettings | null>(null);
  const [savedForm, setSavedForm] = useState<AppSettings | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveNotice, setSaveNotice] = useState<{ text: string; isError?: boolean } | null>(null);
  const [importing, setImporting] = useState(false);
  const [importNotice, setImportNotice] = useState<string | null>(null);
  const [appVersion, setAppVersion] = useState<string>('');
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [updateResult, setUpdateResult] = useState<UpdateCheckResult | null>(null);
  const [expandedSections, setExpandedSections] = useState<Set<SiteCategory>>(() => new Set());
  const [vpnLocations, setVpnLocations] = useState<VpnLocation[]>(() => vpnState?.locations ?? []);
  const [vpnBusy, setVpnBusy] = useState(false);

  const sitesQuery = useQuery({
    queryKey: ['sites'],
    queryFn: () => window.api.listSites(),
  });

  useEffect(() => {
    void window.api.getSettings().then((s) => {
      setForm(s);
      setSavedForm(s);
    });
    void window.api.getAppVersion().then((v) => setAppVersion(v));
  }, []);

  useEffect(() => {
    if (vpnState?.locations && vpnState.locations.length > 0) {
      setVpnLocations(vpnState.locations);
    }
  }, [vpnState?.locations]);

  useEffect(() => {
    if (!vpnState || vpnState.sites.length === 0) return;
    let cancelled = false;
    void window.api
      .getVpnLocations()
      .then((locs) => {
        if (!cancelled && Array.isArray(locs) && locs.length > 0) {
          setVpnLocations(locs);
        }
      })
      .catch(() => {
        // Keep seeded locations
      });
    return () => {
      cancelled = true;
    };
  }, [vpnState?.sites.length]);

  const isDirty = useMemo(() => {
    if (!form || !savedForm) return false;
    return !areSettingsEqual(form, savedForm);
  }, [form, savedForm]);

  useEffect(() => {
    onDirtyChange(isDirty);
  }, [isDirty, onDirtyChange]);

  useEffect(() => {
    return () => {
      onDirtyChange(false);
    };
  }, [onDirtyChange]);

  useEffect(() => {
    if (!pendingNavTab) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !saving) {
        onCancelPendingNav();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [pendingNavTab, saving, onCancelPendingNav]);

  const groupedSites = useMemo(() => {
    const allSites = sitesQuery.data ?? [];
    return SITE_CATEGORY_GROUPS.map((group) => ({
      ...group,
      sites: allSites.filter((s: SiteInfo) => (s.category ?? 'classic') === group.key),
    })).filter((g) => g.sites.length > 0);
  }, [sitesQuery.data]);

  const saveSettings = useCallback(async (): Promise<boolean> => {
    if (!form) return false;
    setSaving(true);
    setSaveNotice(null);
    try {
      const saved = await window.api.setSettings(form);
      setForm(saved);
      setSavedForm(saved);
      queryClient.setQueryData(['settings'], saved);
      void queryClient.invalidateQueries({ queryKey: ['settings'] });
      setSaveNotice({ text: 'Settings saved.' });
      return true;
    } catch (err) {
      setSaveNotice({
        text: err instanceof Error ? err.message : 'Failed to save settings.',
        isError: true,
      });
      return false;
    } finally {
      setSaving(false);
    }
  }, [form, queryClient]);

  if (!form) {
    return <div style={{ color: 'var(--text-secondary)', fontSize: 13.5 }}>Loading settings…</div>;
  }

  const disabledSet = new Set((form.disabledSites ?? []).map((s) => s.toLowerCase()));
  const disabledCategoriesSet = new Set<SiteCategory>(
    (form.disabledCategories ?? DEFAULT_DISABLED_CATEGORIES).map(
      (c) => c.toLowerCase() as SiteCategory
    )
  );

  const updateField = <K extends keyof AppSettings>(key: K, value: AppSettings[K]) => {
    setForm((prev) => (prev ? { ...prev, [key]: value } : prev));
    setSaveNotice(null);
  };

  const handleToggleSection = (category: SiteCategory, enabled: boolean) => {
    const next = new Set(disabledCategoriesSet);
    if (enabled) {
      next.delete(category);
    } else {
      next.add(category);
    }
    updateField('disabledCategories', Array.from(next));
  };

  const handleToggleSite = (siteKey: string, enabled: boolean) => {
    const key = siteKey.toLowerCase();
    const next = new Set((form.disabledSites ?? []).map((s) => s.toLowerCase()));
    if (enabled) {
      next.delete(key);
    } else {
      next.add(key);
    }
    updateField('disabledSites', Array.from(next));
  };

  const handleToggleExpandSection = (category: SiteCategory) => {
    setExpandedSections((prev) => {
      const next = new Set(prev);
      if (next.has(category)) {
        next.delete(category);
      } else {
        next.add(category);
      }
      return next;
    });
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!isDirty || saving) return;
    await saveSettings();
  };

  const handleDiscardAndLeave = () => {
    if (!pendingNavTab) return;
    if (savedForm) {
      setForm(savedForm);
    }
    onConfirmLeave(pendingNavTab);
  };

  const handleSaveAndLeave = async () => {
    if (!pendingNavTab) return;
    const ok = await saveSettings();
    if (ok) {
      onConfirmLeave(pendingNavTab);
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
      setSavedForm(refreshed);
      queryClient.setQueryData(['settings'], refreshed);
      void queryClient.invalidateQueries({ queryKey: ['settings'] });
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
    <>
    <form
      onSubmit={(e) => void handleSave(e)}
      style={{
        flex: 1,
        width: '100%',
        minWidth: 0,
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
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexShrink: 0 }}>
          {isDirty && !saveNotice?.isError && (
            <span className="pill-base pill-warning" style={{ fontSize: 12 }}>
              Unsaved changes
            </span>
          )}
          {saveNotice && (
            <span
              className={`pill-base ${saveNotice.isError ? 'pill-error' : 'pill-success'}`}
              style={{ fontSize: 12 }}
            >
              {saveNotice.text}
            </span>
          )}
          <button
            type="submit"
            disabled={!isDirty || saving}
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
            display: 'flex',
            flexDirection: 'column',
            gap: 16,
          }}
        >
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(490px, 1fr))',
              gap: 16,
              alignItems: 'stretch',
            }}
          >
            <section className="card-theme smooth-corners" style={cardSectionStyle}>
              <div style={sectionHeaderStyle}>
                <div style={sectionTitleStyle}>Downloads & Remux</div>
                <div style={sectionSubtitleStyle}>
                  Output location, concurrency limits, and FFmpeg post-processing.
                </div>
              </div>

              <div style={fieldLabelStyle}>
                <label htmlFor="settings-dest-dir">Download Directory</label>
                <div style={{ display: 'flex', gap: 8 }}>
                  <input
                    id="settings-dest-dir"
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
              </div>

              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(auto-fit, minmax(135px, 1fr))',
                  gap: 12,
                }}
              >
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

              <div
                className="card-inset"
                style={{
                  marginTop: 'auto',
                  padding: '10px 14px',
                  borderRadius: 12,
                  display: 'flex',
                  alignItems: 'center',
                }}
              >
                <Switch
                  checked={form.faststart}
                  onChange={(checked) => updateField('faststart', checked)}
                  label="Enable MP4 faststart (-movflags +faststart on FFmpeg remux)"
                />
              </div>
            </section>

            <div style={{ display: 'flex', flexDirection: 'column', gap: 16, minWidth: 0 }}>
              <section className="card-theme smooth-corners" style={cardSectionStyle}>
                <div style={sectionHeaderStyle}>
                  <div style={sectionTitleStyle}>Network & Proxy</div>
                  <div style={sectionSubtitleStyle}>
                    Route browsing and download traffic through a system or custom proxy.
                  </div>
                </div>

                <div
                  style={{
                    display: 'grid',
                    gridTemplateColumns: 'minmax(160px, 0.7fr) minmax(200px, 1.3fr)',
                    gap: 12,
                  }}
                >
                  <div style={fieldLabelStyle}>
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

                  <label style={{ ...fieldLabelStyle, minWidth: 0 }}>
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

                <div
                  className="card-inset"
                  style={{
                    marginTop: 4,
                    padding: '12px 14px',
                    borderRadius: 12,
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 10,
                  }}
                >
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 10,
                      flexWrap: 'wrap',
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                      <Shield size={14} style={{ color: 'var(--text-secondary)' }} />
                      <span style={{ fontSize: 13, fontWeight: 600, color: 'var(--text-primary)' }}>
                        On-Demand Site VPN
                      </span>
                      <span
                        className={`pill-base ${
                          vpnState?.status === 'connected'
                            ? 'pill-success'
                            : vpnState?.status === 'connecting'
                              ? 'pill-warning'
                              : vpnState?.status === 'error'
                                ? 'pill-error'
                                : 'pill-light'
                        }`}
                        style={{ fontSize: 11.5 }}
                      >
                        {vpnState?.status === 'connected'
                          ? `Connected · ${getLocationCode(vpnState.region, vpnLocations)} (${vpnState.locationName})${
                              typeof vpnState.latencyMs === 'number' ? ` · ${vpnState.latencyMs}ms` : ''
                            }`
                          : vpnState?.status === 'connecting'
                            ? 'Connecting…'
                            : vpnState?.status === 'error'
                              ? 'Error'
                              : 'Direct (Inactive)'}
                      </span>
                    </div>

                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                      <button
                        type="button"
                        onClick={() => void window.api.openVpnLog()}
                        className="btn-base btn-outline"
                        style={{ height: 30, padding: '0 10px', fontSize: 12, borderRadius: 9999 }}
                        title="Open VPN diagnostic log file"
                      >
                        <FileText size={12} />
                        <span>View Log</span>
                      </button>
                      {vpnState && vpnState.sites.length > 0 && vpnState.status !== 'disconnected' && (
                        <button
                          type="button"
                          disabled={vpnBusy || vpnState.status === 'connecting'}
                          onClick={() => {
                            setVpnBusy(true);
                            Promise.resolve(onDisconnectAllVpn?.()).finally(() => setVpnBusy(false));
                          }}
                          className="btn-base btn-outline"
                          style={{ height: 30, padding: '0 12px', fontSize: 12, borderRadius: 9999 }}
                        >
                          Disconnect All
                        </button>
                      )}
                    </div>
                  </div>

                  {vpnState && vpnState.sites.length > 0 ? (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          gap: 10,
                          flexWrap: 'wrap',
                        }}
                      >
                        <span style={{ fontSize: 12, color: 'var(--text-secondary)', fontWeight: 500 }}>
                          Region
                        </span>
                        <div style={{ minWidth: 220 }}>
                          <Select
                            ariaLabel="Active VPN Region"
                            height={34}
                            value={vpnState.region}
                            options={buildVpnSelectOptions(vpnLocations, vpnState.region)}
                            onChange={(nextRegion) => {
                              if (nextRegion === vpnState.region || vpnBusy) return;
                              setVpnBusy(true);
                              Promise.resolve(onSwitchVpnRegion?.(nextRegion)).finally(() =>
                                setVpnBusy(false)
                              );
                            }}
                          />
                        </div>
                      </div>

                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                        <span style={{ fontSize: 12, color: 'var(--text-secondary)', marginRight: 2 }}>
                          Tunneled sites:
                        </span>
                        {vpnState.sites.map((siteKey) => {
                          const siteName =
                            (sitesQuery.data ?? []).find((s) => s.key === siteKey)?.name ?? siteKey;
                          return (
                            <button
                              key={siteKey}
                              type="button"
                              disabled={vpnBusy}
                              title={`Turn off VPN for ${siteName}`}
                              onClick={() => {
                                setVpnBusy(true);
                                Promise.resolve(onDisconnectVpnSite?.(siteKey)).finally(() =>
                                  setVpnBusy(false)
                                );
                              }}
                              className="pill-base pill-info"
                              style={{
                                border: 'none',
                                cursor: vpnBusy ? 'wait' : 'pointer',
                                padding: '4px 10px',
                                fontSize: 11.5,
                                fontWeight: 600,
                              }}
                            >
                              <span>{siteName}</span>
                              <X size={11} />
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  ) : (
                    <div style={{ fontSize: 12, color: 'var(--text-secondary)', lineHeight: 1.45 }}>
                      Inactive by default. Harbour prompts you to enable per-site VPN routing only
                      when a platform appears blocked on your network.
                    </div>
                  )}

                  {vpnState?.lastError && (
                    <div
                      className="pill-base pill-error"
                      style={{
                        borderRadius: 10,
                        padding: '6px 10px',
                        fontSize: 11.5,
                        whiteSpace: 'normal',
                      }}
                    >
                      {vpnState.lastError}
                    </div>
                  )}
                </div>
              </section>

              <section
                className="card-theme smooth-corners"
                style={{ ...cardSectionStyle, flex: 1 }}
              >
                <div style={sectionHeaderStyle}>
                  <div style={sectionTitleStyle}>External Player</div>
                  <div style={sectionSubtitleStyle}>
                    Choose the desktop player used when handing off video streams.
                  </div>
                </div>

                <div
                  style={{
                    display: 'grid',
                    gridTemplateColumns: 'minmax(185px, 0.8fr) minmax(220px, 1.2fr)',
                    gap: 12,
                  }}
                >
                  <div style={fieldLabelStyle}>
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

                  <div style={{ ...fieldLabelStyle, minWidth: 0 }}>
                    <label htmlFor="settings-player-path">Custom Executable Path (optional)</label>
                    <div style={{ display: 'flex', gap: 8 }}>
                      <input
                        id="settings-player-path"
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
                  </div>
                </div>
              </section>
            </div>
          </div>

          <section className="card-theme smooth-corners" style={cardSectionStyle}>
            <div style={sectionHeaderStyle}>
              <div style={sectionTitleStyle}>Sites & Sources</div>
              <div style={sectionSubtitleStyle}>
                Toggle sections to show or hide them in the sidebar and background checks. Click a
                row to customize individual sites.
              </div>
            </div>

            <div
              className="card-inset"
              style={{
                borderRadius: 16,
                overflow: 'hidden',
              }}
            >
              {groupedSites.map((group, idx) => {
                const sectionEnabled = !disabledCategoriesSet.has(group.key);
                const isExpanded = expandedSections.has(group.key);
                const groupEnabledCount = group.sites.filter(
                  (s) => !disabledSet.has(s.key.toLowerCase())
                ).length;

                const metaLabel = !sectionEnabled
                  ? `Off · ${group.sites.length} sites`
                  : groupEnabledCount === group.sites.length
                    ? `${group.sites.length} sites`
                    : `${groupEnabledCount} of ${group.sites.length} sites`;

                return (
                  <div
                    key={group.key}
                    style={{
                      borderTop: idx > 0 ? '1px solid var(--border-hairline)' : undefined,
                    }}
                  >
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 12,
                        padding: '11px 16px',
                      }}
                    >
                      <button
                        type="button"
                        aria-expanded={isExpanded}
                        onClick={() => handleToggleExpandSection(group.key)}
                        style={{
                          flex: 1,
                          minWidth: 0,
                          display: 'flex',
                          alignItems: 'center',
                          gap: 10,
                          background: 'transparent',
                          border: 'none',
                          padding: 0,
                          cursor: 'pointer',
                          textAlign: 'left',
                        }}
                      >
                        <ChevronRight
                          size={15}
                          style={{
                            color: 'var(--text-tertiary)',
                            flexShrink: 0,
                            transform: isExpanded ? 'rotate(90deg)' : 'rotate(0deg)',
                            transition: 'transform 160ms cubic-bezier(0.16, 1, 0.3, 1)',
                          }}
                        />
                        <span
                          style={{
                            fontSize: 13.5,
                            fontWeight: 600,
                            color: sectionEnabled ? 'var(--text-primary)' : 'var(--text-secondary)',
                          }}
                        >
                          {group.label}
                        </span>
                        <span
                          className="font-metric"
                          style={{
                            fontSize: 12,
                            color: 'var(--text-tertiary)',
                          }}
                        >
                          {metaLabel}
                        </span>
                      </button>

                      <Switch
                        checked={sectionEnabled}
                        ariaLabel={`Toggle ${group.label} section`}
                        onChange={(checked) => handleToggleSection(group.key, checked)}
                      />
                    </div>

                    {isExpanded && (
                      <div
                        style={{
                          display: 'flex',
                          flexWrap: 'wrap',
                          gap: 8,
                          padding: '2px 16px 14px 41px',
                          opacity: sectionEnabled ? 1 : 0.45,
                          transition: 'opacity 160ms ease',
                        }}
                      >
                        {group.sites.map((s) => {
                          const enabled = !disabledSet.has(s.key.toLowerCase());
                          return (
                            <button
                              key={s.key}
                              type="button"
                              disabled={!sectionEnabled}
                              aria-pressed={enabled}
                              className={enabled ? 'status-pill-success' : undefined}
                              title={
                                s.supportsCf
                                  ? `${s.name} (may require Cloudflare check)`
                                  : s.name
                              }
                              onClick={() => handleToggleSite(s.key, !enabled)}
                              style={{
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: 6,
                                height: 30,
                                padding: '0 11px',
                                borderRadius: 9999,
                                fontSize: 12.5,
                                fontWeight: enabled ? 600 : 500,
                                cursor: sectionEnabled ? 'pointer' : 'not-allowed',
                                ...(enabled
                                  ? {}
                                  : {
                                      backgroundColor: 'transparent',
                                      border: '1px dashed var(--border-hairline)',
                                      color: 'var(--text-muted)',
                                    }),
                                transition:
                                  'background-color 120ms ease, border-color 120ms ease, color 120ms ease',
                              }}
                            >
                              {enabled && <Check size={12.5} style={{ flexShrink: 0 }} />}
                              <span>{s.name}</span>
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </section>

          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(490px, 1fr))',
              gap: 16,
              alignItems: 'stretch',
            }}
          >
            <section className="card-theme smooth-corners" style={cardSectionStyle}>
              <div style={sectionHeaderStyle}>
                <div style={sectionTitleStyle}>Legacy Data Migration</div>
                <div style={sectionSubtitleStyle}>
                  Import bookmarks, favorite tags, history, Cloudflare sessions, and download queue
                  items from FetchJAV (<code style={inlineCodeStyle}>~/FetchJAV</code> or{' '}
                  <code style={inlineCodeStyle}>%APPDATA%/FetchJAV</code>) without modifying the
                  original files.
                </div>
              </div>

              <div
                style={{
                  marginTop: 'auto',
                  display: 'flex',
                  alignItems: 'center',
                  flexWrap: 'wrap',
                  gap: 12,
                }}
              >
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

            <section className="card-theme smooth-corners" style={cardSectionStyle}>
              <div style={sectionHeaderStyle}>
                <div style={sectionTitleStyle}>Updates</div>
                <div style={sectionSubtitleStyle}>
                  Current version:{' '}
                  <code style={inlineCodeStyle}>{appVersion ? `v${appVersion}` : '…'}</code>
                </div>
              </div>

              <div
                style={{
                  marginTop: 'auto',
                  display: 'flex',
                  alignItems: 'center',
                  flexWrap: 'wrap',
                  gap: 12,
                }}
              >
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
      </div>
    </form>

    {pendingNavTab &&
      createPortal(
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="unsaved-settings-title"
          onClick={() => {
            if (!saving) onCancelPendingNav();
          }}
          style={{
            position: 'fixed',
            inset: 0,
            zIndex: 'var(--z-confirm)' as unknown as number,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            padding: 24,
            backgroundColor: 'rgba(6, 8, 14, 0.56)',
            animation: 'harbour-backdrop-in 180ms ease-out both',
          }}
        >
          <div
            className="modal-surface smooth-corners app-no-drag"
            onClick={(e) => e.stopPropagation()}
            style={{
              width: '100%',
              maxWidth: 440,
              padding: '24px 24px 20px',
              display: 'flex',
              flexDirection: 'column',
              gap: 16,
              animation: 'harbour-modal-in 220ms cubic-bezier(0.16, 1, 0.3, 1) both',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'flex-start', gap: 12 }}>
              <div
                style={{
                  width: 36,
                  height: 36,
                  borderRadius: 10,
                  backgroundColor: 'rgba(245, 158, 11, 0.14)',
                  color: '#d97706',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  flexShrink: 0,
                }}
              >
                <AlertTriangle size={18} />
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                <h3
                  id="unsaved-settings-title"
                  style={{
                    margin: 0,
                    fontSize: 15.5,
                    fontWeight: 600,
                    color: 'var(--text-primary)',
                  }}
                >
                  Unsaved Changes
                </h3>
                <p
                  style={{
                    margin: 0,
                    fontSize: 13,
                    lineHeight: 1.5,
                    color: 'var(--text-secondary)',
                  }}
                >
                  You have unsaved changes in Settings. Save them before leaving, or discard your
                  changes?
                </p>
              </div>
            </div>

            {saveNotice?.isError && (
              <div className="pill-base pill-error" style={{ fontSize: 12, borderRadius: 12 }}>
                {saveNotice.text}
              </div>
            )}

            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'flex-end',
                gap: 8,
                flexWrap: 'wrap',
              }}
            >
              <button
                type="button"
                disabled={saving}
                onClick={onCancelPendingNav}
                className="btn-base btn-ghost"
                style={{ height: 36, padding: '0 14px', fontSize: 13, borderRadius: 9999 }}
              >
                Keep Editing
              </button>
              <button
                type="button"
                disabled={saving}
                onClick={handleDiscardAndLeave}
                className="btn-base btn-outline"
                style={{ height: 36, padding: '0 14px', fontSize: 13, borderRadius: 9999 }}
              >
                Discard
              </button>
              <button
                type="button"
                disabled={saving}
                onClick={() => void handleSaveAndLeave()}
                className="btn-base btn-primary"
                style={{ height: 36, padding: '0 16px', fontSize: 13, borderRadius: 9999 }}
              >
                <Save size={13.5} />
                <span>{saving ? 'Saving…' : 'Save & Leave'}</span>
              </button>
            </div>
          </div>
        </div>,
        document.body
      )}
    </>
  );
}

const cardSectionStyle: React.CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 16,
  padding: '20px 22px',
  borderRadius: 20,
  minWidth: 0,
};

const sectionHeaderStyle: React.CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 4,
};

const sectionTitleStyle: React.CSSProperties = {
  fontSize: 15,
  fontWeight: 600,
  color: 'var(--text-primary)',
};

const sectionSubtitleStyle: React.CSSProperties = {
  fontSize: 12.5,
  color: 'var(--text-secondary)',
  lineHeight: 1.5,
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
