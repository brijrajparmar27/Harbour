"""Repeatable PyInstaller --onedir build script for the Harbour Python sidecar."""

import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path


def main() -> int:
    sidecar_dir = Path(__file__).resolve().parent
    repo_root = sidecar_dir.parent
    resources_dir = repo_root / "resources"
    out_sidecar_dir = resources_dir / "sidecar"
    out_ffmpeg_dir = resources_dir / "ffmpeg"
    entry_py = sidecar_dir / "main.py"

    pyinstaller_bin = Path(sys.executable).parent / (
        "pyinstaller.exe" if sys.platform == "win32" else "pyinstaller"
    )
    if not pyinstaller_bin.exists():
        found = shutil.which("pyinstaller")
        if not found:
            raise RuntimeError("pyinstaller not found in .venv or PATH")
        pyinstaller_bin = Path(found)

    with tempfile.TemporaryDirectory(prefix="harbour-pyinstaller-") as tmp:
        tmp_path = Path(tmp)
        dist_path = tmp_path / "dist"
        work_path = tmp_path / "work"
        spec_path = tmp_path / "spec"

        cmd = [
            str(pyinstaller_bin),
            "--onedir",
            "--noconfirm",
            "--clean",
            "--name",
            "fetchjav-sidecar",
            "--paths",
            str(sidecar_dir),
            "--collect-all",
            "curl_cffi",
            "--collect-data",
            "certifi",
            "--hidden-import",
            "Crypto.Cipher.AES",
            "--distpath",
            str(dist_path),
            "--workpath",
            str(work_path),
            "--specpath",
            str(spec_path),
            str(entry_py),
        ]
        print("[build_sidecar] Running:", " ".join(cmd), flush=True)
        subprocess.run(cmd, cwd=str(repo_root), check=True)

        built_dir = dist_path / "fetchjav-sidecar"
        if not built_dir.is_dir():
            raise RuntimeError(f"Expected PyInstaller --onedir output at {built_dir}")

        if out_sidecar_dir.exists():
            shutil.rmtree(out_sidecar_dir)
        shutil.copytree(built_dir, out_sidecar_dir, symlinks=True)
        print(f"[build_sidecar] Sidecar --onedir written to {out_sidecar_dir}", flush=True)

    # Ensure resources/ffmpeg contains ffmpeg binary for packaging
    out_ffmpeg_dir.mkdir(parents=True, exist_ok=True)
    ffmpeg_name = "ffmpeg.exe" if sys.platform == "win32" else "ffmpeg"
    target_ffmpeg = out_ffmpeg_dir / ffmpeg_name
    if not target_ffmpeg.exists():
        sys_ffmpeg = shutil.which("ffmpeg")
        if sys_ffmpeg and os.path.exists(sys_ffmpeg):
            shutil.copy2(sys_ffmpeg, target_ffmpeg)
            if sys.platform != "win32":
                os.chmod(target_ffmpeg, 0o755)
            print(f"[build_sidecar] Copied {sys_ffmpeg} -> {target_ffmpeg}", flush=True)
        else:
            print("[build_sidecar] Warning: system ffmpeg not found; resources/ffmpeg left empty", flush=True)

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
