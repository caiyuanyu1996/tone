# -*- coding: utf-8 -*-
"""
Fetch canonical isolated IPA recordings from Wikimedia Commons and emit
content/phonetics/audio/<slug>.iso.mp3 for the 48-phoneme chart.

- Single symbols: one Commons ogg, transcoded to mono 24 kHz mp3.
- Diphthongs ("glide"): two vowel recordings joined with a short crossfade.
- Traditional cluster symbols ("cluster"): two consonant recordings concatenated.

Runs on GitHub-hosted ubuntu (the workflow apt-installs ffmpeg when absent).
Fails loudly per item so a renamed Commons file never silently ships a missing clip.
"""

from __future__ import annotations

import pathlib
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request

CONTENT_DIR = pathlib.Path(__file__).resolve().parent.parent / "content"
OUT_DIR = CONTENT_DIR / "phonetics" / "audio"
COMMONS = "https://commons.wikimedia.org/wiki/Special:FilePath/"
UA = "tone-caiyuanyu-edu/1.0 (personal pronunciation learning site; https://tone.caiyuanyu.cc)"

# slug -> (mode, [Commons ogg filenames in order])
MANIFEST: dict[str, tuple[str, list[str]]] = {
    # ---- 12 monophthongs ----
    "ph-iy": ("single", ["Close_front_unrounded_vowel.ogg"]),
    "ph-ih": ("single", ["Near-close_near-front_unrounded_vowel.ogg"]),
    "ph-eh": ("single", ["Open-mid_front_unrounded_vowel.ogg"]),
    "ph-ae": ("single", ["Near-open_front_unrounded_vowel.ogg"]),
    "ph-aa": ("single", ["Open_back_unrounded_vowel.ogg"]),
    "ph-o": ("single", ["Open_back_rounded_vowel.ogg"]),
    "ph-ao": ("single", ["Open-mid_back_rounded_vowel.ogg"]),
    "ph-uh": ("single", ["Near-close_near-back_rounded_vowel.ogg"]),
    "ph-uw": ("single", ["Close_back_rounded_vowel.ogg"]),
    "ph-ah": ("single", ["Open-mid_back_unrounded_vowel.ogg"]),
    "ph-er": ("single", ["Open-mid_central_unrounded_vowel.ogg"]),
    "ph-schwa": ("single", ["Schwa.ogg"]),
    # ---- 8 diphthongs: two vowel qualities crossfaded ----
    "ph-ei": ("glide", ["Close-mid_front_unrounded_vowel.ogg", "Close_front_unrounded_vowel.ogg"]),
    "ph-ai": ("glide", ["Open_front_unrounded_vowel.ogg", "Near-close_near-front_unrounded_vowel.ogg"]),
    "ph-oy": ("glide", ["Open-mid_back_rounded_vowel.ogg", "Near-close_near-front_unrounded_vowel.ogg"]),
    "ph-goat": ("glide", ["Schwa.ogg", "Close_back_rounded_vowel.ogg"]),
    "ph-now": ("glide", ["Open_front_unrounded_vowel.ogg", "Near-close_near-back_rounded_vowel.ogg"]),
    "ph-near": ("glide", ["Near-close_near-front_unrounded_vowel.ogg", "Schwa.ogg"]),
    "ph-hair": ("glide", ["Open-mid_front_unrounded_vowel.ogg", "Schwa.ogg"]),
    "ph-tour": ("glide", ["Near-close_near-back_rounded_vowel.ogg", "Schwa.ogg"]),
    # ---- 24 single consonants ----
    "ph-p": ("single", ["Voiceless_bilabial_plosive.ogg"]),
    "ph-b": ("single", ["Voiced_bilabial_plosive.ogg"]),
    "ph-t": ("single", ["Voiceless_alveolar_plosive.ogg"]),
    "ph-d": ("single", ["Voiced_alveolar_plosive.ogg"]),
    "ph-k": ("single", ["Voiceless_velar_plosive.ogg"]),
    "ph-g": ("single", ["Voiced_velar_plosive.ogg"]),
    "ph-f": ("single", ["Voiceless_labiodental_fricative.ogg"]),
    "ph-v": ("single", ["Voiced_labiodental_fricative.ogg"]),
    "ph-th": ("single", ["Voiceless_dental_fricative.ogg"]),
    "ph-dh": ("single", ["Voiced_dental_fricative.ogg"]),
    "ph-s": ("single", ["Voiceless_alveolar_sibilant.ogg"]),
    "ph-z": ("single", ["Voiced_alveolar_sibilant.ogg"]),
    "ph-sh": ("single", ["Voiceless_postalveolar_fricative.ogg"]),
    "ph-zh": ("single", ["Voiced_postalveolar_fricative.ogg"]),
    "ph-h": ("single", ["Voiceless_glottal_fricative.ogg"]),
    "ph-ch": ("single", ["Voiceless_postalveolar_affricate.ogg"]),
    "ph-j": ("single", ["Voiced_postalveolar_affricate.ogg"]),
    "ph-m": ("single", ["Bilabial_nasal.ogg"]),
    "ph-n": ("single", ["Alveolar_nasal.ogg"]),
    "ph-ng": ("single", ["Velar_nasal.ogg"]),
    "ph-l": ("single", ["Alveolar_lateral_approximant.ogg"]),
    "ph-r": ("single", ["Postalveolar_approximant.ogg"]),
    "ph-w": ("single", ["Voiced_labio-velar_approximant.ogg"]),
    "ph-y": ("single", ["Palatal_approximant.ogg"]),
    # ---- 4 traditional cluster symbols: tight concatenation ----
    "ph-ts": ("cluster", ["Voiceless_alveolar_plosive.ogg", "Voiceless_alveolar_sibilant.ogg"]),
    "ph-dz": ("cluster", ["Voiced_alveolar_plosive.ogg", "Voiced_alveolar_sibilant.ogg"]),
    "ph-tr": ("cluster", ["Voiceless_alveolar_plosive.ogg", "Postalveolar_approximant.ogg"]),
    "ph-dr": ("cluster", ["Voiced_alveolar_plosive.ogg", "Postalveolar_approximant.ogg"]),
}

LAME = ["-ac", "1", "-ar", "24000", "-codec:a", "libmp3lame", "-q:a", "5"]


def need_tools() -> None:
    for tool in ("ffmpeg", "ffprobe"):
        if shutil.which(tool) is None:
            print(f"FATAL: {tool} not found on PATH", file=sys.stderr)
            sys.exit(2)


def download(name: str, dest: pathlib.Path) -> None:
    url = COMMONS + urllib.parse.quote(name)
    last_error: Exception | None = None
    for attempt in range(1, 4):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": UA})
            with urllib.request.urlopen(req, timeout=60) as resp, open(dest, "wb") as fh:
                shutil.copyfileobj(resp, fh)
            if dest.stat().st_size > 1000:
                return
            raise RuntimeError(f"suspiciously small download: {dest.stat().st_size} bytes")
        except (urllib.error.URLError, urllib.error.HTTPError, RuntimeError, TimeoutError) as exc:
            last_error = exc
            time.sleep(3 * attempt)
    raise RuntimeError(f"download failed for {name}: {last_error}")


def run(cmd: list[str]) -> None:
    proc = subprocess.run(cmd, capture_output=True, text=True)
    if proc.returncode != 0:
        raise RuntimeError(f"command failed: {' '.join(cmd)}\n{proc.stderr[-800:]}")


def to_mp3(src: pathlib.Path, dst: pathlib.Path) -> None:
    run(["ffmpeg", "-y", "-loglevel", "error", "-i", str(src), *LAME, str(dst)])


def duration(path: pathlib.Path) -> float:
    proc = subprocess.run(
        ["ffprobe", "-v", "error", "-show_entries", "format=duration",
         "-of", "default=noprint_wrappers=1:nokey=1", str(path)],
        capture_output=True, text=True,
    )
    return float(proc.stdout.strip())


def build(slug: str, mode: str, parts: list[str], work: pathlib.Path) -> None:
    out = OUT_DIR / f"{slug}.iso.mp3"
    if out.exists():
        try:
            old = duration(out)
            if 0.3 <= old <= 4.0:
                print(f"SKIP {slug:12s} (existing {old:4.2f}s)")
                return
        except ValueError:
            pass
    local_parts: list[pathlib.Path] = []
    for i, name in enumerate(parts):
        ogg = work / f"{slug}-{i}.ogg"
        download(name, ogg)
        mp3 = work / f"{slug}-{i}.mp3"
        to_mp3(ogg, mp3)
        local_parts.append(mp3)
        time.sleep(0.6)  # be polite to Commons

    if mode == "single":
        shutil.copyfile(local_parts[0], out)
    elif mode == "glide":
        # Overlap ~0.22 s with triangular fades so the two qualities melt into one syllable.
        run(["ffmpeg", "-y", "-loglevel", "error", "-i", str(local_parts[0]), "-i", str(local_parts[1]),
             "-filter_complex", "acrossfade=d=0.22:c1=tri:c2=tri", *LAME, str(out)])
    elif mode == "cluster":
        # Source consonant oggs run ~2 s each; trim every part to 1.0 s first so
        # the tight 0.05 s overlap stays well inside the duration ceiling while
        # the release remains audible and the pair reads as one cluster.
        run(["ffmpeg", "-y", "-loglevel", "error", "-i", str(local_parts[0]), "-i", str(local_parts[1]),
             "-filter_complex",
             "[0:a]atrim=0:1.0,asetpts=PTS-STARTPTS[a0];"
             "[1:a]atrim=0:1.0,asetpts=PTS-STARTPTS[a1];"
             "[a0][a1]acrossfade=d=0.05:c1=tri:c2=tri", *LAME, str(out)])
    else:
        raise RuntimeError(f"unknown mode {mode}")

    dur = duration(out)
    if not 0.3 <= dur <= 4.0:
        raise RuntimeError(f"{slug}: duration out of range ({dur:.2f}s)")
    print(f"OK {slug:12s} {mode:8s} {dur:4.2f}s  -> {out.name}")


def main() -> None:
    need_tools()
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    assert len(MANIFEST) == 48, f"manifest must cover 48 slugs, has {len(MANIFEST)}"
    failures: list[tuple[str, str]] = []
    with tempfile.TemporaryDirectory(prefix="iso-") as tmp:
        work = pathlib.Path(tmp)
        for slug, (mode, parts) in MANIFEST.items():
            try:
                build(slug, mode, parts, work)
            except Exception as exc:  # noqa: BLE001 - keep going, report at end
                failures.append((slug, str(exc)))
                print(f"FAIL {slug}: {exc}", file=sys.stderr)
    if failures:
        print("\nFAILED ISOLATED ITEMS:", file=sys.stderr)
        for slug, msg in failures:
            print(f"  {slug}: {msg}", file=sys.stderr)
        sys.exit(1)
    print(f"\nAll {len(MANIFEST)} isolated clips built into {OUT_DIR}")


if __name__ == "__main__":
    main()
