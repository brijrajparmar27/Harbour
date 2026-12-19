from dataclasses import dataclass, field
from typing import Any, Dict, List, Literal, Optional, Tuple
from urllib.parse import urlsplit

SiteKind = Literal["video", "album"]
SiteCategory = Literal["jav", "hentai", "classic", "albums", "desi", "extreme"]


@dataclass(frozen=True)
class SiteManifest:
    key: str
    name: str
    kind: SiteKind
    category: SiteCategory
    default_url: str
    mirrors: List[str]
    host_patterns: List[str]
    default_referer: str
    supports_cf: bool = False
    max_concurrent_jobs: int = 3
    max_concurrent_requests: int = 16
    request_delay_ms: int = 0
    aliases: List[str] = field(default_factory=list)

    def to_site_info(self) -> Dict[str, Any]:
        return {
            "key": self.key,
            "name": self.name,
            "defaultUrl": self.default_url,
            "kind": self.kind,
            "category": self.category,
            "mirrors": list(self.mirrors),
            "hostPatterns": list(self.host_patterns),
            "supportsCf": self.supports_cf,
            "maxConcurrentJobs": self.max_concurrent_jobs,
        }


SITE_MANIFESTS: Tuple[SiteManifest, ...] = (
    SiteManifest(
        key="jable",
        name="JableTV",
        kind="video",
        category="jav",
        default_url="https://jable.tv/latest-updates/",
        mirrors=["jable.tv", "fs1.app"],
        host_patterns=["jable", "fs1.app"],
        default_referer="https://jable.tv/",
        supports_cf=True,
        max_concurrent_jobs=3,
        max_concurrent_requests=16,
        request_delay_ms=0,
        aliases=["jabletv"],
    ),
    SiteManifest(
        key="missav",
        name="MissAV",
        kind="video",
        category="jav",
        default_url="https://missav.ai/en/today-hot",
        mirrors=["missav.ai", "missav.ws", "missav123.com", "missav.live"],
        host_patterns=["missav", "surrit.com"],
        default_referer="https://missav.ai/",
        supports_cf=True,
        max_concurrent_jobs=3,
        max_concurrent_requests=8,
        request_delay_ms=0,
    ),
    SiteManifest(
        key="supjav",
        name="SupJav",
        kind="video",
        category="jav",
        default_url="https://supjav.com/",
        mirrors=["supjav.com", "supjav.net", "supjav.org"],
        host_patterns=["supjav"],
        default_referer="https://supjav.com/",
        supports_cf=True,
        max_concurrent_jobs=3,
        max_concurrent_requests=16,
        request_delay_ms=0,
    ),
    SiteManifest(
        key="pigav",
        name="PigAV",
        kind="video",
        category="jav",
        default_url="https://pigav.com/api/v1/videos?sort=-hot",
        mirrors=["pigav.com"],
        host_patterns=["pigav.com", "pigav"],
        default_referer="https://pigav.com/",
        supports_cf=False,
        max_concurrent_jobs=3,
        max_concurrent_requests=16,
        request_delay_ms=0,
    ),
    SiteManifest(
        key="javbangers",
        name="JavBangers",
        kind="video",
        category="jav",
        default_url="https://www.javbangers.com/latest-updates/",
        mirrors=["www.javbangers.com", "javbangers.com"],
        host_patterns=["javbangers.com", "javbangers"],
        default_referer="https://www.javbangers.com/",
        supports_cf=False,
        max_concurrent_jobs=3,
        max_concurrent_requests=16,
        request_delay_ms=0,
    ),
    SiteManifest(
        key="hanime1",
        name="Hanime1",
        kind="video",
        category="hentai",
        default_url="https://hanime1.me/search?sort=%E6%9C%80%E6%96%B0%E4%B8%8A%E5%B8%82",
        mirrors=["hanime1.me"],
        host_patterns=["hanime1"],
        default_referer="https://hanime1.me/",
        supports_cf=True,
        max_concurrent_jobs=3,
        max_concurrent_requests=16,
        request_delay_ms=0,
    ),
    SiteManifest(
        key="hanimetv",
        name="HanimeTV",
        kind="video",
        category="hentai",
        default_url="https://hanime.tv/browse/newest",
        mirrors=["hanime.tv"],
        host_patterns=["hanime.tv", "hanimetv"],
        default_referer="https://hanime.tv/",
        supports_cf=False,
        max_concurrent_jobs=3,
        max_concurrent_requests=16,
        request_delay_ms=0,
        aliases=["hanime.tv"],
    ),
    SiteManifest(
        key="hentaimama",
        name="HentaiMama",
        kind="video",
        category="hentai",
        default_url="https://hentaimama.io/episodes/",
        mirrors=["hentaimama.io"],
        host_patterns=["hentaimama.io", "hentaimama"],
        default_referer="https://hentaimama.io/",
        supports_cf=False,
        max_concurrent_jobs=3,
        max_concurrent_requests=16,
        request_delay_ms=0,
    ),
    SiteManifest(
        key="tnaflix",
        name="TnaFlix",
        kind="video",
        category="classic",
        default_url="https://www.tnaflix.com/featured",
        mirrors=["www.tnaflix.com"],
        host_patterns=["tnaflix"],
        default_referer="https://www.tnaflix.com/",
        supports_cf=False,
        max_concurrent_jobs=3,
        max_concurrent_requests=16,
        request_delay_ms=0,
    ),
    SiteManifest(
        key="redtube",
        name="RedTube",
        kind="video",
        category="classic",
        default_url="https://www.redtube.net/",
        mirrors=["www.redtube.net", "www.redtube.com", "redtube.net", "redtube.com"],
        host_patterns=["redtube.net", "redtube.com", "redtube"],
        default_referer="https://www.redtube.net/",
        supports_cf=False,
        max_concurrent_jobs=3,
        max_concurrent_requests=16,
        request_delay_ms=0,
    ),
    SiteManifest(
        key="youporn",
        name="YouPorn",
        kind="video",
        category="classic",
        default_url="https://www.you-porn.com/",
        mirrors=["www.you-porn.com", "www.youporn.com", "you-porn.com", "youporn.com"],
        host_patterns=["you-porn.com", "youporn.com", "youporn"],
        default_referer="https://www.you-porn.com/",
        supports_cf=False,
        max_concurrent_jobs=3,
        max_concurrent_requests=16,
        request_delay_ms=0,
    ),
    SiteManifest(
        key="eporner",
        name="Eporner",
        kind="video",
        category="classic",
        default_url="https://www.eporner.com/api/v2/video/search/?query=&per_page=24&page=1&thumbsize=big&order=top-weekly&format=json",
        mirrors=["www.eporner.com", "eporner.com"],
        host_patterns=["eporner.com", "eporner"],
        default_referer="https://www.eporner.com/",
        supports_cf=False,
        max_concurrent_jobs=3,
        max_concurrent_requests=8,
        request_delay_ms=0,
    ),
    SiteManifest(
        key="spankbang",
        name="SpankBang",
        kind="video",
        category="classic",
        default_url="https://spankbang.com/trending_videos/",
        mirrors=["spankbang.com", "www.spankbang.com", "spankbang.party"],
        host_patterns=["spankbang.com", "spankbang.party", "spankbang"],
        default_referer="https://spankbang.com/",
        supports_cf=True,
        max_concurrent_jobs=2,
        max_concurrent_requests=4,
        request_delay_ms=500,
    ),
    SiteManifest(
        key="pornhub",
        name="Pornhub",
        kind="video",
        category="classic",
        default_url="https://www.pornhub.com/video",
        mirrors=["www.pornhub.com", "www.pornhub.org", "pornhub.com", "pornhub.org"],
        host_patterns=["pornhub.com", "pornhub.org", "pornhub"],
        default_referer="https://www.pornhub.com/",
        supports_cf=False,
        max_concurrent_jobs=3,
        max_concurrent_requests=12,
        request_delay_ms=0,
    ),
    SiteManifest(
        key="xhamster",
        name="xHamster",
        kind="video",
        category="classic",
        default_url="https://xhamster.com/",
        mirrors=["xhamster.com", "xhamster.desi", "xhamster19.com", "www.xhamster.com"],
        host_patterns=["xhamster"],
        default_referer="https://xhamster.com/",
        supports_cf=True,
        max_concurrent_jobs=2,
        max_concurrent_requests=6,
        request_delay_ms=250,
    ),
    SiteManifest(
        key="indiansexstories3",
        name="IndianSexStories3",
        kind="video",
        category="desi",
        default_url="https://www.indiansexstories3.com/videos/latest-updates/",
        mirrors=["www.indiansexstories3.com", "indiansexstories3.com"],
        host_patterns=["indiansexstories3.com", "indiansexstories3"],
        default_referer="https://www.indiansexstories3.com/",
        supports_cf=True,
        max_concurrent_jobs=3,
        max_concurrent_requests=8,
        request_delay_ms=0,
    ),
    SiteManifest(
        key="desitales2",
        name="DesiTales2",
        kind="video",
        category="desi",
        default_url="https://www.desitales2.com/videos/latest-updates/",
        mirrors=["www.desitales2.com", "desitales2.com"],
        host_patterns=["desitales2.com", "desitales2"],
        default_referer="https://www.desitales2.com/",
        supports_cf=True,
        max_concurrent_jobs=3,
        max_concurrent_requests=8,
        request_delay_ms=0,
    ),
    SiteManifest(
        key="masahub",
        name="MasaHub",
        kind="video",
        category="desi",
        default_url="https://masahub.fyi/",
        mirrors=["masahub.fyi", "www.masahub.fyi"],
        host_patterns=["masahub.fyi", "masahub"],
        default_referer="https://masahub.fyi/",
        supports_cf=True,
        max_concurrent_jobs=3,
        max_concurrent_requests=8,
        request_delay_ms=0,
    ),
    SiteManifest(
        key="fsiblog",
        name="FSIBlog",
        kind="video",
        category="desi",
        default_url="https://fsiblog.post.in/",
        mirrors=["fsiblog.post.in", "www.fsiblog.post.in"],
        host_patterns=["fsiblog.post.in", "fsiblog"],
        default_referer="https://fsiblog.post.in/",
        supports_cf=True,
        max_concurrent_jobs=3,
        max_concurrent_requests=8,
        request_delay_ms=0,
    ),
    SiteManifest(
        key="mydesi2",
        name="MyDesi2",
        kind="video",
        category="desi",
        default_url="https://www.mydesi2.net/",
        mirrors=["www.mydesi2.net", "mydesi2.net"],
        host_patterns=["mydesi2.net", "mydesi2"],
        default_referer="https://www.mydesi2.net/",
        supports_cf=True,
        max_concurrent_jobs=2,
        max_concurrent_requests=2,
        request_delay_ms=250,
    ),
    SiteManifest(
        key="leakvids",
        name="LeakVids",
        kind="video",
        category="desi",
        default_url="https://leakvids.me/",
        mirrors=["leakvids.me", "www.leakvids.me"],
        host_patterns=["leakvids.me", "leakvids"],
        default_referer="https://leakvids.me/",
        supports_cf=True,
        max_concurrent_jobs=3,
        max_concurrent_requests=6,
        request_delay_ms=200,
    ),
    SiteManifest(
        key="heavyr",
        name="Heavy-R",
        kind="video",
        category="extreme",
        default_url="https://www.heavy-r.com/videos/",
        mirrors=["www.heavy-r.com", "heavy-r.com"],
        host_patterns=["heavy-r.com", "heavy-r"],
        default_referer="https://www.heavy-r.com/",
        supports_cf=True,
        max_concurrent_jobs=2,
        max_concurrent_requests=6,
        request_delay_ms=200,
        aliases=["heavy-r"],
    ),
    SiteManifest(
        key="forcedcinema",
        name="ForcedCinema",
        kind="video",
        category="extreme",
        default_url="https://forcedcinema.net/",
        mirrors=["forcedcinema.net", "www.forcedcinema.net"],
        host_patterns=["forcedcinema.net", "forcedcinema"],
        default_referer="https://forcedcinema.net/",
        supports_cf=True,
        max_concurrent_jobs=2,
        max_concurrent_requests=6,
        request_delay_ms=200,
    ),
    SiteManifest(
        key="erome",
        name="Erome",
        kind="album",
        category="albums",
        default_url="https://www.erome.com/explore",
        mirrors=["www.erome.com", "erome.com"],
        host_patterns=["erome.com", "erome"],
        default_referer="https://www.erome.com/",
        supports_cf=True,
        max_concurrent_jobs=6,
        max_concurrent_requests=8,
        request_delay_ms=0,
    ),
    SiteManifest(
        key="coomer",
        name="Coomer",
        kind="album",
        category="albums",
        default_url="https://coomer.st/",
        mirrors=["coomer.st"],
        host_patterns=["coomer.st", "coomer.su", "coomer"],
        default_referer="https://coomer.st/",
        supports_cf=False,
        max_concurrent_jobs=2,
        max_concurrent_requests=3,
        request_delay_ms=400,
    ),
    SiteManifest(
        key="indiansexstories3_albums",
        name="IndianSexStories3 Photos",
        kind="album",
        category="albums",
        default_url="https://www.indiansexstories3.com/category/indian-sex-photos/",
        mirrors=["www.indiansexstories3.com", "indiansexstories3.com"],
        host_patterns=[],
        default_referer="https://www.indiansexstories3.com/",
        supports_cf=True,
        max_concurrent_jobs=3,
        max_concurrent_requests=8,
        request_delay_ms=0,
    ),
)

MANIFEST_BY_KEY: Dict[str, SiteManifest] = {m.key: m for m in SITE_MANIFESTS}

_ALIAS_MAP: Dict[str, str] = {}
for _m in SITE_MANIFESTS:
    _ALIAS_MAP[_m.key.lower()] = _m.key
    _ALIAS_MAP[_m.name.lower()] = _m.key
    for _alias in _m.aliases:
        _ALIAS_MAP[_alias.lower()] = _m.key

MIRRORS: Dict[str, List[str]] = {m.key: list(m.mirrors) for m in SITE_MANIFESTS}


def canonical_site_key(site: str) -> str:
    key = (site or "").strip().lower()
    if not key:
        return ""
    return _ALIAS_MAP.get(key, key)


def get_manifest(site: str) -> Optional[SiteManifest]:
    return MANIFEST_BY_KEY.get(canonical_site_key(site))


def site_key_from_host(host: str) -> str:
    h = (host or "").strip().lower().split(":", 1)[0]
    if not h:
        return ""
    for m in SITE_MANIFESTS:
        for pat in m.host_patterns:
            if pat.lower() in h:
                return m.key
    return ""


def site_key_from_url(url: str) -> str:
    host = (urlsplit(url or "").netloc or "").lower()
    return site_key_from_host(host)


def referer_for_site(site: str, target_url: str = "") -> str:
    manifest = get_manifest(site)
    if manifest is not None and manifest.default_referer:
        return manifest.default_referer
    if target_url:
        parsed = urlsplit(target_url)
        if parsed.scheme and parsed.netloc:
            return f"{parsed.scheme}://{parsed.netloc}/"
    return ""


def list_site_info() -> List[Dict[str, Any]]:
    return [m.to_site_info() for m in SITE_MANIFESTS]
