import { app, net } from 'electron';
import type { UpdateAssetInfo, UpdateCheckResult } from '../../shared/ipc';

const GITHUB_OWNER = 'brijrajparmar27';
const GITHUB_REPO = 'Harbour';
const LATEST_RELEASE_API = `https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPO}/releases/latest`;
const CHECK_CACHE_TTL_MS = 30 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 10_000;

interface GitHubReleaseAsset {
  name?: string;
  browser_download_url?: string;
  size?: number;
}

interface GitHubLatestReleaseResponse {
  tag_name?: string;
  name?: string;
  html_url?: string;
  body?: string;
  published_at?: string;
  draft?: boolean;
  prerelease?: boolean;
  assets?: GitHubReleaseAsset[];
}

interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: string;
  normalized: string;
}

let cachedResult: UpdateCheckResult | null = null;

/**
 * Parses a version or tag string (e.g. "v0.2", "0.2.0", "v0.2.1-beta.1")
 * into comparable numeric parts, padding missing minor/patch parts to 0.
 */
export function parseSemver(raw: string): ParsedSemver | null {
  const cleaned = raw.trim().replace(/^v/i, '');
  if (!cleaned) return null;

  const dashIdx = cleaned.indexOf('-');
  const core = dashIdx >= 0 ? cleaned.slice(0, dashIdx) : cleaned;
  const prerelease = dashIdx >= 0 ? cleaned.slice(dashIdx + 1) : '';
  const parts = core.split('.');
  if (parts.length === 0 || parts.length > 3) return null;

  const nums = parts.map((p) => (/^\d+$/.test(p) ? Number(p) : NaN));
  if (nums.some((n) => Number.isNaN(n))) return null;

  const [major = 0, minor = 0, patch = 0] = nums;
  const normalized = `${major}.${minor}.${patch}${prerelease ? `-${prerelease}` : ''}`;
  return { major, minor, patch, prerelease, normalized };
}

/**
 * Returns > 0 if `a > b`, < 0 if `a < b`, or 0 if equal.
 */
export function compareSemver(aRaw: string, bRaw: string): number {
  const a = parseSemver(aRaw);
  const b = parseSemver(bRaw);
  if (!a || !b) return 0;

  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  if (a.patch !== b.patch) return a.patch - b.patch;

  if (!a.prerelease && b.prerelease) return 1;
  if (a.prerelease && !b.prerelease) return -1;
  if (a.prerelease === b.prerelease) return 0;
  return a.prerelease.localeCompare(b.prerelease);
}

function pickPlatformAsset(assets: GitHubReleaseAsset[] | undefined): UpdateAssetInfo | null {
  if (!assets || assets.length === 0) return null;

  const valid = assets.filter(
    (a): a is Required<Pick<GitHubReleaseAsset, 'name' | 'browser_download_url'>> & GitHubReleaseAsset =>
      Boolean(a.name && a.browser_download_url && !a.name.endsWith('.blockmap'))
  );
  if (valid.length === 0) return null;

  const arch = process.arch;
  const matchesArch = (name: string): boolean => {
    const lower = name.toLowerCase();
    if (arch === 'arm64') return lower.includes('arm64') || lower.includes('aarch64');
    if (arch === 'x64') return lower.includes('x64') || lower.includes('x86_64') || lower.includes('amd64');
    return true;
  };

  let chosen: (typeof valid)[number] | undefined;

  if (process.platform === 'darwin') {
    const dmgs = valid.filter((a) => a.name.toLowerCase().endsWith('.dmg'));
    const zips = valid.filter((a) => a.name.toLowerCase().endsWith('.zip'));
    chosen =
      dmgs.find((a) => matchesArch(a.name)) ??
      dmgs[0] ??
      zips.find((a) => matchesArch(a.name)) ??
      zips[0];
  } else if (process.platform === 'win32') {
    const exes = valid.filter((a) => a.name.toLowerCase().endsWith('.exe'));
    const zips = valid.filter((a) => a.name.toLowerCase().endsWith('.zip'));
    chosen =
      exes.find((a) => matchesArch(a.name)) ??
      exes[0] ??
      zips.find((a) => matchesArch(a.name)) ??
      zips[0];
  } else {
    const appImages = valid.filter((a) => a.name.toLowerCase().endsWith('.appimage'));
    const debs = valid.filter((a) => a.name.toLowerCase().endsWith('.deb'));
    chosen =
      appImages.find((a) => matchesArch(a.name)) ??
      appImages[0] ??
      debs.find((a) => matchesArch(a.name)) ??
      debs[0];
  }

  if (!chosen) return null;
  return {
    name: chosen.name,
    downloadUrl: chosen.browser_download_url,
    size: typeof chosen.size === 'number' ? chosen.size : 0,
  };
}

export async function checkForUpdates(options?: { force?: boolean }): Promise<UpdateCheckResult> {
  const currentVersion = app.getVersion();
  const force = Boolean(options?.force);

  if (
    !force &&
    cachedResult &&
    cachedResult.status !== 'error' &&
    Date.now() - cachedResult.checkedAt < CHECK_CACHE_TTL_MS
  ) {
    return cachedResult;
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  try {
    const response = await net.fetch(LATEST_RELEASE_API, {
      method: 'GET',
      signal: controller.signal,
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': `Harbour/${currentVersion}`,
      },
    });

    if (!response.ok) {
      throw new Error(`GitHub API returned HTTP ${response.status}`);
    }

    const data = (await response.json()) as GitHubLatestReleaseResponse;
    const tagName = data.tag_name?.trim() || null;
    const parsedLatest = tagName ? parseSemver(tagName) : null;

    if (!tagName || !parsedLatest) {
      throw new Error('Latest GitHub release does not contain a valid version tag.');
    }

    const isUpdateAvailable = compareSemver(parsedLatest.normalized, currentVersion) > 0;
    const result: UpdateCheckResult = {
      status: isUpdateAvailable ? 'update-available' : 'up-to-date',
      currentVersion,
      latestVersion: parsedLatest.normalized,
      tagName,
      releaseName: data.name?.trim() || tagName,
      releaseUrl: data.html_url?.trim() || `https://github.com/${GITHUB_OWNER}/${GITHUB_REPO}/releases`,
      releaseNotes: data.body?.trim() || null,
      publishedAt: data.published_at ?? null,
      asset: pickPlatformAsset(data.assets),
      checkedAt: Date.now(),
    };

    cachedResult = result;
    return result;
  } catch (err) {
    const message =
      err instanceof Error
        ? err.name === 'AbortError'
          ? 'Update check timed out.'
          : err.message
        : 'Failed to check for updates.';

    return {
      status: 'error',
      currentVersion,
      latestVersion: null,
      tagName: null,
      releaseName: null,
      releaseUrl: `https://github.com/${GITHUB_OWNER}/${GITHUB_REPO}/releases`,
      releaseNotes: null,
      publishedAt: null,
      asset: null,
      checkedAt: Date.now(),
      error: message,
    };
  } finally {
    clearTimeout(timeout);
  }
}
