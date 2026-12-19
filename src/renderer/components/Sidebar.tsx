import React from 'react';
import {
  Compass,
  Download,
  Film,
  Flame,
  Home,
  Images,
  Settings,
  Sparkles,
  Tv,
} from 'lucide-react';
import type { SiteCategory } from '../../shared/ipc';

export type NavTab =
  | 'home'
  | 'jav'
  | 'hentai'
  | 'albums'
  | 'desi'
  | 'classic'
  | 'extreme'
  | 'downloads'
  | 'settings';

const NAV_SECTIONS: Array<
  Array<{ id: NavTab; label: string; icon: React.ComponentType<{ size?: number; style?: React.CSSProperties }> }>
> = [
  [{ id: 'home', label: 'Home', icon: Home }],
  [
    { id: 'jav', label: 'Jav', icon: Compass },
    { id: 'hentai', label: 'Hentai', icon: Sparkles },
    { id: 'albums', label: 'Albums', icon: Images },
    { id: 'desi', label: 'Desi', icon: Tv },
    { id: 'classic', label: 'Classic', icon: Film },
    { id: 'extreme', label: 'Extreme', icon: Flame },
  ],
  [
    { id: 'downloads', label: 'Downloads', icon: Download },
    { id: 'settings', label: 'Settings', icon: Settings },
  ],
];

interface SidebarProps {
  activeTab: NavTab;
  isMac: boolean;
  disabledCategories?: ReadonlySet<SiteCategory>;
  onSelectTab: (id: NavTab) => void;
}

export const Sidebar = React.memo(function Sidebar({
  activeTab,
  isMac,
  disabledCategories,
  onSelectTab,
}: SidebarProps): React.ReactElement {
  const visibleSections = NAV_SECTIONS.map((group) =>
    group.filter((item) => !disabledCategories?.has(item.id as SiteCategory))
  ).filter((group) => group.length > 0);
  return (
    <div style={{ width: 74, flexShrink: 0, height: '100%', position: 'relative', zIndex: 60 }}>
      <aside
        className="app-sidebar"
        style={{
          position: 'fixed',
          top: 0,
          left: 0,
          bottom: 0,
          borderRadius: 0,
          display: 'flex',
          flexDirection: 'column',
          padding: '0 16px 16px',
          gap: 6,
          overflow: 'hidden',
          transition:
            'width 420ms cubic-bezier(0.22, 1, 0.36, 1), background-color 420ms cubic-bezier(0.22, 1, 0.36, 1), border-color 420ms cubic-bezier(0.22, 1, 0.36, 1)',
        }}
      >
        <div
          className="app-drag"
          style={{
            height: isMac ? 54 : 18,
            flexShrink: 0,
          }}
        />

        {visibleSections.map((group, groupIdx) => (
          <React.Fragment key={groupIdx}>
            {groupIdx > 0 && (
              <div
                style={{
                  height: 1,
                  margin: '4px 8px',
                  backgroundColor: 'var(--border-hairline)',
                  flexShrink: 0,
                }}
              />
            )}
            {group.map(({ id, label, icon: Icon }) => {
              const active = activeTab === id;
              return (
                <button
                  key={id}
                  type="button"
                  title={label}
                  onClick={() => onSelectTab(id)}
                  className={`tab-switcher-item app-no-drag ${active ? 'tab-switcher-active' : 'tab-switcher-inactive'}`}
                  style={{
                    justifyContent: 'flex-start',
                    gap: 12,
                    height: 42,
                    padding: '0 12px',
                    fontSize: 13.5,
                    fontWeight: active ? 600 : 500,
                    textAlign: 'left',
                    flexShrink: 0,
                    overflow: 'hidden',
                  }}
                >
                  <Icon size={18} style={{ flexShrink: 0 }} />
                  <span className="app-sidebar-label">{label}</span>
                </button>
              );
            })}
          </React.Fragment>
        ))}
      </aside>
    </div>
  );
});
