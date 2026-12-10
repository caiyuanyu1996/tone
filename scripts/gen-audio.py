"""Generate neural-voice mp3 files plus per-letter timing sidecars for the
Tone notes site.

Outputs, for every item, into ../content/pronunciation/audio/:
  <slug>.mp3   British English neural speech (rate slowed 10%)
  <slug>.json  {"text", "tokens": [{"ch", "start", "end"}, ...]}

Word-level boundaries come from edge-tts; letters inside a word split its
time span evenly, so every letter lands on the same horizontal time axis the
waveform player uses. Spaces become silent gap tokens.

Usage:  python scripts/gen-audio.py
Proxy:  honors HTTPS_PROXY / HTTP_PROXY environment variables automatically.
"""

import asyncio
import json
import pathlib

import edge_tts

VOICE = "en-GB-SoniaNeural"
RATE = "-10%"
TICKS_PER_SECOND = 10_000_000

ITEMS = [
    ("record-noun", "a record"),
    ("record-verb", "to record"),
    ("photograph", "photograph"),
    ("photography", "photography"),
    ("photographic", "photographic"),
]

# IPA stress marks pinned to character offsets inside the spoken text.
#   primary   -> ˈ (the one strong syllable)
#   secondary -> ˌ (weaker secondary stress, e.g. photographic)
# a ˈrecord | to reˈcord | ˈphotograph | phoˈtography | ˌphotoˈgraphic
STRESS: dict[str, dict[int, str]] = {
    "record-noun": {2: "primary"},
    "record-verb": {5: "primary"},
    "photograph": {0: "primary"},
    "photography": {3: "primary"},
    "photographic": {0: "secondary", 5: "primary"},
}

OUT_DIR = pathlib.Path(__file__).resolve().parent.parent / "content" / "pronunciation" / "audio"


def build_tokens(text: str, boundaries: list[dict], stress: dict[int, str] | None = None) -> list[dict]:
    """Split word spans into evenly timed letter tokens with space gaps."""
    stress = stress or {}
    tokens = []
    char_pos = 0
    for event in boundaries:
        word = event["text"]
        start = event["offset"] / TICKS_PER_SECOND
        end = (event["offset"] + event["duration"]) / TICKS_PER_SECOND

        # Silent gap before this word becomes a whitespace token.
        idx = text.find(word, char_pos)
        if idx > char_pos:
            gap = text[char_pos:idx]
            gap_start = tokens[-1]["end"] if tokens else 0.0
            tokens.append({"ch": gap, "start": round(gap_start, 3), "end": round(start, 3)})
            char_pos = idx

        letters = list(word)
        step = (end - start) / len(letters)
        for i, ch in enumerate(letters):
            token = {
                "ch": ch,
                "start": round(start + i * step, 3),
                "end": round(start + (i + 1) * step, 3),
            }
            if char_pos + i in stress:
                token["stress"] = stress[char_pos + i]
            tokens.append(token)
        char_pos += len(word)

    if char_pos < len(text):
        gap_start = tokens[-1]["end"] if tokens else 0.0
        tokens.append({"ch": text[char_pos:], "start": round(gap_start, 3), "end": round(gap_start, 3)})
    return tokens


async def generate(slug: str, text: str) -> None:
    communicate = edge_tts.Communicate(text, VOICE, rate=RATE, boundary="WordBoundary")
    mp3_path = OUT_DIR / f"{slug}.mp3"
    boundaries = []
    with open(mp3_path, "wb") as audio:
        async for chunk in communicate.stream():
            if chunk["type"] == "audio":
                audio.write(chunk["data"])
            elif chunk["type"] == "WordBoundary":
                boundaries.append(
                    {"offset": chunk["offset"], "duration": chunk["duration"], "text": chunk["text"]}
                )

    tokens = build_tokens(text, boundaries, STRESS.get(slug, {}))
    manifest = {"text": text, "duration": round(tokens[-1]["end"], 3) if tokens else 0.0, "tokens": tokens}
    with open(OUT_DIR / f"{slug}.json", "w", encoding="utf-8") as manifest_file:
        json.dump(manifest, manifest_file, ensure_ascii=False, indent=1)
    print(f"{slug}: {len(tokens)} tokens, {manifest['duration']}s")


async def main() -> None:
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    for slug, text in ITEMS:
        await generate(slug, text)


if __name__ == "__main__":
    asyncio.run(main())
