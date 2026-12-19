import type { SiteInfo, SiteKind } from '../../shared/ipc';

export const DEFAULT_SITES: SiteInfo[] = [
  {
    key: 'jable',
    name: 'JableTV',
    defaultUrl: 'https://jable.tv/latest-updates/',
    kind: 'video',
    category: 'jav',
    mirrors: ['jable.tv', 'fs1.app'],
    hostPatterns: ['jable', 'fs1.app'],
    supportsCf: true,
    maxConcurrentJobs: 3,
  },
  {
    key: 'missav',
    name: 'MissAV',
    defaultUrl: 'https://missav.ai/en/today-hot',
    kind: 'video',
    category: 'jav',
    mirrors: ['missav.ai', 'missav.ws', 'missav123.com', 'missav.live'],
    hostPatterns: ['missav', 'surrit.com'],
    supportsCf: true,
    maxConcurrentJobs: 3,
  },
  {
    key: 'supjav',
    name: 'SupJav',
    defaultUrl: 'https://supjav.com/',
    kind: 'video',
    category: 'jav',
    mirrors: ['supjav.com', 'supjav.net', 'supjav.org'],
    hostPatterns: ['supjav'],
    supportsCf: true,
    maxConcurrentJobs: 3,
  },
  {
    key: 'pigav',
    name: 'PigAV',
    defaultUrl: 'https://pigav.com/api/v1/videos?sort=-hot',
    kind: 'video',
    category: 'jav',
    mirrors: ['pigav.com'],
    hostPatterns: ['pigav.com', 'pigav'],
    supportsCf: false,
    maxConcurrentJobs: 3,
  },
  {
    key: 'javbangers',
    name: 'JavBangers',
    defaultUrl: 'https://www.javbangers.com/latest-updates/',
    kind: 'video',
    category: 'jav',
    mirrors: ['www.javbangers.com', 'javbangers.com'],
    hostPatterns: ['javbangers.com', 'javbangers'],
    supportsCf: false,
    maxConcurrentJobs: 3,
  },
  {
    key: 'hanime1',
    name: 'Hanime1',
    defaultUrl: 'https://hanime1.me/search?sort=%E6%9C%80%E6%96%B0%E4%B8%8A%E5%B8%82',
    kind: 'video',
    category: 'hentai',
    mirrors: ['hanime1.me'],
    hostPatterns: ['hanime1'],
    supportsCf: true,
    maxConcurrentJobs: 3,
  },
  {
    key: 'hanimetv',
    name: 'HanimeTV',
    defaultUrl: 'https://hanime.tv/browse/newest',
    kind: 'video',
    category: 'hentai',
    mirrors: ['hanime.tv'],
    hostPatterns: ['hanime.tv', 'hanimetv'],
    supportsCf: false,
    maxConcurrentJobs: 3,
  },
  {
    key: 'hentaimama',
    name: 'HentaiMama',
    defaultUrl: 'https://hentaimama.io/episodes/',
    kind: 'video',
    category: 'hentai',
    mirrors: ['hentaimama.io'],
    hostPatterns: ['hentaimama.io', 'hentaimama'],
    supportsCf: false,
    maxConcurrentJobs: 3,
  },
  {
    key: 'tnaflix',
    name: 'TnaFlix',
    defaultUrl: 'https://www.tnaflix.com/featured',
    kind: 'video',
    category: 'classic',
    mirrors: ['www.tnaflix.com'],
    hostPatterns: ['tnaflix'],
    supportsCf: false,
    maxConcurrentJobs: 3,
  },
  {
    key: 'redtube',
    name: 'RedTube',
    defaultUrl: 'https://www.redtube.net/',
    kind: 'video',
    category: 'classic',
    mirrors: ['www.redtube.net', 'www.redtube.com', 'redtube.net', 'redtube.com'],
    hostPatterns: ['redtube.net', 'redtube.com', 'redtube'],
    supportsCf: false,
    maxConcurrentJobs: 3,
  },
  {
    key: 'youporn',
    name: 'YouPorn',
    defaultUrl: 'https://www.you-porn.com/',
    kind: 'video',
    category: 'classic',
    mirrors: ['www.you-porn.com', 'www.youporn.com', 'you-porn.com', 'youporn.com'],
    hostPatterns: ['you-porn.com', 'youporn.com', 'youporn'],
    supportsCf: false,
    maxConcurrentJobs: 3,
  },
  {
    key: 'eporner',
    name: 'Eporner',
    defaultUrl: 'https://www.eporner.com/api/v2/video/search/?query=&per_page=24&page=1&thumbsize=big&order=top-weekly&format=json',
    kind: 'video',
    category: 'classic',
    mirrors: ['www.eporner.com', 'eporner.com'],
    hostPatterns: ['eporner.com', 'eporner'],
    supportsCf: false,
    maxConcurrentJobs: 3,
  },
  {
    key: 'spankbang',
    name: 'SpankBang',
    defaultUrl: 'https://spankbang.com/trending_videos/',
    kind: 'video',
    category: 'classic',
    mirrors: ['spankbang.com', 'www.spankbang.com', 'spankbang.party'],
    hostPatterns: ['spankbang.com', 'spankbang.party', 'spankbang'],
    supportsCf: true,
    maxConcurrentJobs: 2,
  },
  {
    key: 'pornhub',
    name: 'Pornhub',
    defaultUrl: 'https://www.pornhub.com/video',
    kind: 'video',
    category: 'classic',
    mirrors: ['www.pornhub.com', 'www.pornhub.org', 'pornhub.com', 'pornhub.org'],
    hostPatterns: ['pornhub.com', 'pornhub.org', 'pornhub'],
    supportsCf: false,
    maxConcurrentJobs: 3,
  },
  {
    key: 'xhamster',
    name: 'xHamster',
    defaultUrl: 'https://xhamster.com/',
    kind: 'video',
    category: 'classic',
    mirrors: ['xhamster.com', 'xhamster.desi', 'xhamster19.com', 'www.xhamster.com'],
    hostPatterns: ['xhamster'],
    supportsCf: true,
    maxConcurrentJobs: 2,
  },
  {
    key: 'indiansexstories3',
    name: 'IndianSexStories3',
    defaultUrl: 'https://www.indiansexstories3.com/videos/latest-updates/',
    kind: 'video',
    category: 'desi',
    mirrors: ['www.indiansexstories3.com', 'indiansexstories3.com'],
    hostPatterns: ['indiansexstories3.com', 'indiansexstories3'],
    supportsCf: true,
    maxConcurrentJobs: 3,
  },
  {
    key: 'desitales2',
    name: 'DesiTales2',
    defaultUrl: 'https://www.desitales2.com/videos/latest-updates/',
    kind: 'video',
    category: 'desi',
    mirrors: ['www.desitales2.com', 'desitales2.com'],
    hostPatterns: ['desitales2.com', 'desitales2'],
    supportsCf: true,
    maxConcurrentJobs: 3,
  },
  {
    key: 'masahub',
    name: 'MasaHub',
    defaultUrl: 'https://masahub.fyi/',
    kind: 'video',
    category: 'desi',
    mirrors: ['masahub.fyi', 'www.masahub.fyi'],
    hostPatterns: ['masahub.fyi', 'masahub'],
    supportsCf: true,
    maxConcurrentJobs: 3,
  },
  {
    key: 'fsiblog',
    name: 'FSIBlog',
    defaultUrl: 'https://fsiblog.post.in/',
    kind: 'video',
    category: 'desi',
    mirrors: ['fsiblog.post.in', 'www.fsiblog.post.in'],
    hostPatterns: ['fsiblog.post.in', 'fsiblog'],
    supportsCf: true,
    maxConcurrentJobs: 3,
  },
  {
    key: 'mydesi2',
    name: 'MyDesi2',
    defaultUrl: 'https://www.mydesi2.net/',
    kind: 'video',
    category: 'desi',
    mirrors: ['www.mydesi2.net', 'mydesi2.net'],
    hostPatterns: ['mydesi2.net', 'mydesi2'],
    supportsCf: true,
    maxConcurrentJobs: 2,
  },
  {
    key: 'leakvids',
    name: 'LeakVids',
    defaultUrl: 'https://leakvids.me/',
    kind: 'video',
    category: 'desi',
    mirrors: ['leakvids.me', 'www.leakvids.me'],
    hostPatterns: ['leakvids.me', 'leakvids'],
    supportsCf: true,
    maxConcurrentJobs: 3,
  },
  {
    key: 'heavyr',
    name: 'Heavy-R',
    defaultUrl: 'https://www.heavy-r.com/videos/',
    kind: 'video',
    category: 'extreme',
    mirrors: ['www.heavy-r.com', 'heavy-r.com'],
    hostPatterns: ['heavy-r.com', 'heavy-r'],
    supportsCf: true,
    maxConcurrentJobs: 2,
  },
  {
    key: 'forcedcinema',
    name: 'ForcedCinema',
    defaultUrl: 'https://forcedcinema.net/',
    kind: 'video',
    category: 'extreme',
    mirrors: ['forcedcinema.net', 'www.forcedcinema.net'],
    hostPatterns: ['forcedcinema.net', 'forcedcinema'],
    supportsCf: true,
    maxConcurrentJobs: 2,
  },
  {
    key: 'erome',
    name: 'Erome',
    defaultUrl: 'https://www.erome.com/explore',
    kind: 'album',
    category: 'albums',
    mirrors: ['www.erome.com', 'erome.com'],
    hostPatterns: ['erome.com', 'erome'],
    supportsCf: true,
    maxConcurrentJobs: 6,
  },
  {
    key: 'coomer',
    name: 'Coomer',
    defaultUrl: 'https://coomer.st/',
    kind: 'album',
    category: 'albums',
    mirrors: ['coomer.st'],
    hostPatterns: ['coomer.st', 'coomer.su', 'coomer'],
    supportsCf: false,
    maxConcurrentJobs: 2,
  },
  {
    key: 'indiansexstories3_albums',
    name: 'IndianSexStories3 Photos',
    defaultUrl: 'https://www.indiansexstories3.com/category/indian-sex-photos/',
    kind: 'album',
    category: 'albums',
    mirrors: ['www.indiansexstories3.com', 'indiansexstories3.com'],
    hostPatterns: [],
    supportsCf: true,
    maxConcurrentJobs: 3,
  },
];

const SITE_ALIASES: Record<string, string> = {
  jabletv: 'jable',
  'hanime.tv': 'hanimetv',
  'heavy-r': 'heavyr',
};

export class SiteRegistryCache {
  private sites: SiteInfo[] = [...DEFAULT_SITES];
  private byKey = new Map<string, SiteInfo>();
  private byName = new Map<string, SiteInfo>();

  constructor(initialSites: SiteInfo[] = DEFAULT_SITES) {
    this.hydrate(initialSites);
  }

  hydrate(sites: SiteInfo[]): void {
    if (!Array.isArray(sites) || sites.length === 0) return;
    this.sites = sites.map((s) => ({ ...s }));
    this.byKey.clear();
    this.byName.clear();
    for (const site of this.sites) {
      this.byKey.set(site.key.toLowerCase(), site);
      this.byName.set(site.name.toLowerCase(), site);
    }
  }

  list(): SiteInfo[] {
    return this.sites.map((s) => ({ ...s }));
  }

  get(key: string): SiteInfo | undefined {
    const raw = (key || '').trim().toLowerCase();
    if (!raw) return undefined;
    const canonical = SITE_ALIASES[raw] ?? raw;
    return this.byKey.get(canonical);
  }

  getDefaultUrl(key: string): string | undefined {
    return this.get(key)?.defaultUrl;
  }

  getKind(keyOrName: string): SiteKind {
    const key = this.siteKeyFromName(keyOrName);
    return this.get(key)?.kind ?? 'video';
  }

  getMaxConcurrentJobs(keyOrName: string): number {
    const key = this.siteKeyFromName(keyOrName);
    return this.get(key)?.maxConcurrentJobs ?? 3;
  }

  siteKeyFromName(siteName: string): string {
    const s = (siteName || '').trim().toLowerCase();
    if (!s) return '';
    const aliased = SITE_ALIASES[s] ?? s;
    const direct = this.byKey.get(aliased) ?? this.byName.get(s);
    if (direct) return direct.key;

    for (const site of this.sites) {
      for (const pat of site.hostPatterns ?? []) {
        if (s.includes(pat.toLowerCase())) {
          return site.key;
        }
      }
      if (s.includes(site.key.toLowerCase()) || s.includes(site.name.toLowerCase())) {
        return site.key;
      }
    }
    return s;
  }

  siteKeyFromHost(host: string): string {
    const h = (host || '').trim().toLowerCase().split(':', 1)[0];
    if (!h) return '';
    for (const site of this.sites) {
      for (const mirror of site.mirrors ?? []) {
        const m = mirror.toLowerCase();
        if (h === m || h.endsWith(`.${m}`)) {
          return site.key;
        }
      }
      for (const pat of site.hostPatterns ?? []) {
        if (h.includes(pat.toLowerCase())) {
          return site.key;
        }
      }
    }
    return h;
  }

  siteKeyFromUrl(rawUrl: string): string {
    const trimmed = (rawUrl || '').trim();
    if (!trimmed) return '';
    try {
      const host = new URL(trimmed).hostname;
      const matched = this.siteKeyFromHost(host);
      if (this.byKey.has(matched)) return matched;
    } catch {
      // Fallback to substring scan below
    }
    const low = trimmed.toLowerCase();
    for (const site of this.sites) {
      for (const pat of site.hostPatterns ?? []) {
        if (low.includes(pat.toLowerCase())) {
          return site.key;
        }
      }
    }
    return '';
  }

  inferSiteName(rawUrl: string): string {
    const key = this.siteKeyFromUrl(rawUrl);
    return (key ? this.get(key)?.name : undefined) ?? 'Video';
  }
}

export const siteRegistry = new SiteRegistryCache();
