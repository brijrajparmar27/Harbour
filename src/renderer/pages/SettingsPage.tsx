import React, { useEffect, useState } from 'react';
import { FolderOpen, RefreshCw, Save } from 'lucide-react';
import type { AppSettings, ExternalPlayerKind, LegacyImportResult, ProxyConfig } from '../../shared/ipc';
import { Select } from '../components/ui/Select';
import { Switch } from '../components/ui/Switch';

export function SettingsPage(): React.ReactElement {
  const [form, setForm] = useState<AppSettings | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveNotice, setSaveNotice] = useState<string | null>(null);
  const [importing, setImporting] = useState(false);
  const [importNotice, setImportNotice] = useState<string | null>(null);

  useEffect(() => {
    void window.api.getSettings().then((s) => setForm(s));
  }, []);

  if (!form) {
    return <div style={{ color: 'var(--text-secondary)', fontSize: 13.5 }}>Loading settings…</div>;
  }

  const updateField = <K extends keyof AppSettings>(key: K, value: AppSettings[K]) => {
    setForm((prev) => (prev ? { ...prev, [key]: value } : prev));
    setSaveNotice(null);
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setSaveNotice(null);
    try {
      const saved = await window.api.setSettings(form);
      setForm(saved);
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
        className="card-theme smooth-corners"
        style={{
          flexShrink: 0,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 12,
          padding: '10px 16px',
          borderRadius: 20,
        }}
      >
        <h2 style={{ margin: 0, fontSize: 15, fontWeight: 600, color: 'var(--text-primary)' }}>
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

      <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', paddingRight: 4, paddingBottom: 16 }}>
        <div
          style={{
            width: '100%',
            maxWidth: 860,
            margin: '0 auto',
            display: 'flex',
            flexDirection: 'column',
            gap: 16,
          }}
        >

        <section className="card-theme smooth-corners" style={cardStyle}>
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

        <section className="card-theme smooth-corners" style={cardStyle}>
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

        <section className="card-theme smooth-corners" style={cardStyle}>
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

        <section className="card-theme smooth-corners" style={cardStyle}>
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
        </div>
      </div>
    </form>
  );
}

const cardStyle: React.CSSProperties = {
  borderRadius: 28,
  padding: 24,
  display: 'flex',
  flexDirection: 'column',
  gap: 16,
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
