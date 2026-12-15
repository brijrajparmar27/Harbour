import React, { useEffect, useState } from 'react';
import { FolderOpen, RefreshCw, Save } from 'lucide-react';
import type { AppSettings, ExternalPlayerKind, LegacyImportResult, ProxyConfig } from '../../shared/ipc';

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
    return <div style={{ color: '#9ca3af', fontSize: 13 }}>Loading settings…</div>;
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
        display: 'flex',
        flexDirection: 'column',
        gap: 16,
        maxWidth: 720,
        overflowY: 'auto',
        paddingRight: 8,
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
        <h2 style={{ margin: 0, fontSize: 16, fontWeight: 600 }}>Settings</h2>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          {saveNotice && <span style={{ fontSize: 12.5, color: '#10b981' }}>{saveNotice}</span>}
          <button type="submit" disabled={saving} style={primaryBtnStyle}>
            <Save size={14} />
            <span>{saving ? 'Saving…' : 'Save Settings'}</span>
          </button>
        </div>
      </div>

      <section style={cardStyle}>
        <div style={sectionTitleStyle}>Downloads & Remux</div>

        <label style={fieldLabelStyle}>
          <span>Download Directory</span>
          <div style={{ display: 'flex', gap: 8 }}>
            <input
              type="text"
              value={form.destDir}
              onChange={(e) => updateField('destDir', e.target.value)}
              style={inputStyle}
            />
            <button type="button" onClick={() => void handlePickDownloadDir()} style={secondaryBtnStyle}>
              <FolderOpen size={14} />
              <span>Browse</span>
            </button>
          </div>
        </label>

        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 12 }}>
          <label style={fieldLabelStyle}>
            <span>Max Concurrent Jobs (1–6)</span>
            <input
              type="number"
              min={1}
              max={6}
              value={form.maxConcurrentDownloads}
              onChange={(e) => updateField('maxConcurrentDownloads', Number(e.target.value))}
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
              style={inputStyle}
            />
          </label>

          <label style={fieldLabelStyle}>
            <span>Preferred Resolution</span>
            <select
              value={form.resolutionPref}
              onChange={(e) => updateField('resolutionPref', e.target.value)}
              style={inputStyle}
            >
              <option value="best">Best Available</option>
              <option value="1080p">1080p</option>
              <option value="720p">720p</option>
              <option value="480p">480p</option>
              <option value="lowest">Lowest</option>
            </select>
          </label>
        </div>

        <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, color: '#cbd5e1', cursor: 'pointer' }}>
          <input
            type="checkbox"
            checked={form.faststart}
            onChange={(e) => updateField('faststart', e.target.checked)}
          />
          <span>Enable MP4 faststart (`-movflags +faststart` on FFmpeg remux)</span>
        </label>
      </section>

      <section style={cardStyle}>
        <div style={sectionTitleStyle}>Network & Proxy</div>

        <div style={{ display: 'grid', gridTemplateColumns: '180px 1fr', gap: 12 }}>
          <label style={fieldLabelStyle}>
            <span>Proxy Mode</span>
            <select
              value={form.proxyMode ?? 'none'}
              onChange={(e) => updateField('proxyMode', e.target.value as ProxyConfig['mode'])}
              style={inputStyle}
            >
              <option value="none">Direct (None)</option>
              <option value="system">System Proxy</option>
              <option value="custom">Custom URL</option>
            </select>
          </label>

          <label style={fieldLabelStyle}>
            <span>Proxy URL</span>
            <input
              type="text"
              disabled={(form.proxyMode ?? 'none') !== 'custom'}
              placeholder="http://127.0.0.1:7890 or socks5://127.0.0.1:1080"
              value={form.proxyUrl ?? ''}
              onChange={(e) => updateField('proxyUrl', e.target.value)}
              style={{
                ...inputStyle,
                opacity: (form.proxyMode ?? 'none') === 'custom' ? 1 : 0.5,
              }}
            />
          </label>
        </div>
      </section>

      <section style={cardStyle}>
        <div style={sectionTitleStyle}>External Player</div>

        <div style={{ display: 'grid', gridTemplateColumns: '180px 1fr', gap: 12 }}>
          <label style={fieldLabelStyle}>
            <span>Player</span>
            <select
              value={form.externalPlayer ?? 'auto'}
              onChange={(e) => updateField('externalPlayer', e.target.value as ExternalPlayerKind)}
              style={inputStyle}
            >
              <option value="auto">Auto-detect (mpv / IINA / VLC)</option>
              <option value="mpv">mpv</option>
              <option value="iina">IINA (macOS)</option>
              <option value="vlc">VLC</option>
              <option value="custom">Custom Path</option>
            </select>
          </label>

          <label style={fieldLabelStyle}>
            <span>Custom Executable Path (optional)</span>
            <div style={{ display: 'flex', gap: 8 }}>
              <input
                type="text"
                placeholder="/Applications/mpv.app/Contents/MacOS/mpv"
                value={form.externalPlayerPath ?? ''}
                onChange={(e) => updateField('externalPlayerPath', e.target.value)}
                style={inputStyle}
              />
              <button type="button" onClick={() => void handlePickPlayerExe()} style={secondaryBtnStyle}>
                <FolderOpen size={14} />
                <span>Pick</span>
              </button>
            </div>
          </label>
        </div>
      </section>

      <section style={cardStyle}>
        <div style={sectionTitleStyle}>Legacy Data Migration</div>
        <div style={{ fontSize: 12.5, color: '#9ca3af', lineHeight: 1.5 }}>
          Import bookmarks, favorite tags, history, Cloudflare sessions, and download queue items from
          FetchJAV (`~/FetchJAV` or `%APPDATA%/FetchJAV`) without modifying the original files.
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
          <button
            type="button"
            disabled={importing}
            onClick={() => void handleImportLegacy()}
            style={secondaryBtnStyle}
          >
            <RefreshCw size={14} />
            <span>{importing ? 'Importing…' : 'Re-import Legacy Data'}</span>
          </button>
          {importNotice && <span style={{ fontSize: 12.5, color: '#93c5fd' }}>{importNotice}</span>}
        </div>
      </section>
    </form>
  );
}

const cardStyle: React.CSSProperties = {
  background: '#13161e',
  border: '1px solid #202534',
  borderRadius: 10,
  padding: 16,
  display: 'flex',
  flexDirection: 'column',
  gap: 12,
};

const sectionTitleStyle: React.CSSProperties = {
  fontSize: 13.5,
  fontWeight: 600,
  color: '#e5e7eb',
};

const fieldLabelStyle: React.CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 6,
  fontSize: 12,
  color: '#9ca3af',
};

const inputStyle: React.CSSProperties = {
  flex: 1,
  minWidth: 0,
  padding: '8px 10px',
  borderRadius: 7,
  border: '1px solid #262c3d',
  background: '#0f1115',
  color: '#f3f4f6',
  fontSize: 13,
  outline: 'none',
};

const primaryBtnStyle: React.CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 6,
  padding: '8px 14px',
  borderRadius: 7,
  border: 'none',
  background: '#2563eb',
  color: '#fff',
  fontSize: 13,
  fontWeight: 600,
  cursor: 'pointer',
};

const secondaryBtnStyle: React.CSSProperties = {
  display: 'flex',
  alignItems: 'center',
  gap: 6,
  padding: '8px 12px',
  borderRadius: 7,
  border: '1px solid #262c3d',
  background: '#161922',
  color: '#e5e7eb',
  fontSize: 12.5,
  fontWeight: 500,
  cursor: 'pointer',
};
