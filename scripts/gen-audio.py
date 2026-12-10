"""Generate neural-voice mp3 files plus timing sidecars for the Tone notes site.

Outputs, for every item, into ../content/pronunciation/audio/:
  <slug>.mp3   British English neural speech (rate slowed 10%)
  <slug>.json  sidecar consumed by the canvas pitch player

Sidecar schema (v2 — syllable/word units, not letters):
  {
    "text": ..., "mode": "word" | "sentence", "duration": seconds,
    "units": [{"text", "start", "end", "stress": null|"primary"|"secondary"}]
  }

Word mode: units are syllables, hand-syllabified in PLANS, sharing each
edge-tts word span weighted by spelling length. Sentence mode: units are
words, straight from WordBoundary events, with the nucleus word flagged.

Compact plan syntax (preferred for new entries):
  "'" prefix = primary stress, "," prefix = secondary stress
  "·" (or "-") separates syllables; spaces separate spoken words
  word:     "a re·'cord"      -> a | re | ˈcord
  word:     "pho·'tog·ra·phy"
  sentence: "The housing is 'waterproof"

Usage:
  python scripts/gen-audio.py            # regenerate every ITEM
  python scripts/gen-audio.py record-noun  # regenerate one slug only
Proxy:  honors HTTPS_PROXY / HTTP_PROXY environment variables automatically.
"""

import asyncio
import json
import pathlib
import sys

import edge_tts

VOICE = "en-GB-SoniaNeural"
RATE = "-10%"
TICKS_PER_SECOND = 10_000_000


def parse_token(token: str) -> tuple[str, str | None]:
    """'cord -> (cord, primary); ,pho -> (pho, secondary); plain -> None."""
    if token.startswith("'"):
        return token[1:], "primary"
    if token.startswith(","):
        return token[1:], "secondary"
    return token, None


def coerce_plan(mode: str, plan: list | str) -> list:
    """Accept both the verbose tuple form and the compact string syntax."""
    if isinstance(plan, list):
        return plan
    if mode == "word":
        return [
            [parse_token(syllable) for syllable in word.replace("-", "·").split("·")]
            for word in plan.split()
        ]
    return [parse_token(word) for word in plan.split()]


# (slug, spoken text, mode, plan, tone)
# word plan:     one entry per spoken word; each word is a list of
#                (syllable spelling, stress) tuples.
# sentence plan: list of (word spelling, stress) tuples in spoken order.
# tone: authored intonation label shown as the player badge (the measured
# F0 curve remains the visual evidence; TTS terminal glides are too subtle
# and speaker-specific to classify reliably from heuristics).
ITEMS = [
    (
        "record-noun",
        "a record",
        "word",
        [[("a", None)], [("re", "primary"), ("cord", None)]],
        None,
    ),
    (
        "record-verb",
        "to record",
        "word",
        [[("to", None)], [("re", None), ("cord", "primary")]],
        None,
    ),
    (
        "photograph",
        "photograph",
        "word",
        [[("pho", "primary"), ("to", None), ("graph", None)]],
        None,
    ),
    (
        "photography",
        "photography",
        "word",
        [[("pho", None), ("tog", "primary"), ("ra", None), ("phy", None)]],
        None,
    ),
    (
        "photographic",
        "photographic",
        "word",
        [[("pho", "secondary"), ("to", None), ("graph", "primary"), ("ic", None)]],
        None,
    ),
    (
        "into-falling",
        "The housing is waterproof.",
        "sentence",
        [("The", None), ("housing", None), ("is", None), ("waterproof", "primary")],
        "falling",
    ),
    (
        "into-rising",
        "The housing is waterproof?",
        "sentence",
        [("The", None), ("housing", None), ("is", None), ("waterproof", "primary")],
        "rising",
    ),
    (
        "into-fallrise",
        "It's waterproof, but...",
        "sentence",
        [("It's", None), ("waterproof", "primary"), ("but", None)],
        "fall-rise",
    ),
]

OUT_DIR = pathlib.Path(__file__).resolve().parent.parent / "content" / "pronunciation" / "audio"


def word_units(boundary: dict, syllables: list[tuple[str, str | None]]) -> list[dict]:
    """Split one word's time span into weighted syllable units."""
    start = boundary["offset"] / TICKS_PER_SECOND
    end = (boundary["offset"] + boundary["duration"]) / TICKS_PER_SECOND
    weights = [max(1, len(spelling)) for spelling, _ in syllables]
    total_weight = sum(weights)
    units = []
    cursor = start
    for i, (spelling, stress) in enumerate(syllables):
        if i == len(syllables) - 1:
            unit_end = end  # absorb rounding remainder in the final syllable
        else:
            unit_end = cursor + (end - start) * weights[i] / total_weight
        unit = {"text": spelling, "start": round(cursor, 3), "end": round(unit_end, 3)}
        if stress:
            unit["stress"] = stress
        units.append(unit)
        cursor = unit_end
    return units


def build_units(mode: str, plan: list, boundaries: list[dict]) -> list[dict]:
    if mode == "word":
        units = []
        for event, syllables in zip(boundaries, plan):
            units.extend(word_units(event, syllables))
        return units

    # Sentence mode: one unit per spoken word.
    units = []
    for event, (_, stress) in zip(boundaries, plan):
        start = event["offset"] / TICKS_PER_SECOND
        end = (event["offset"] + event["duration"]) / TICKS_PER_SECOND
        unit = {"text": event["text"], "start": round(start, 3), "end": round(end, 3)}
        if stress:
            unit["stress"] = stress
        units.append(unit)
    return units


async def generate(slug: str, text: str, mode: str, plan: list, tone: str | None) -> None:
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

    if len(boundaries) != len(plan):
        raise RuntimeError(
            f"{slug}: boundary/plan mismatch ({len(boundaries)} spoken words vs plan {len(plan)}): "
            f"{[b['text'] for b in boundaries]}"
        )

    units = build_units(mode, plan, boundaries)
    manifest = {
        "text": text,
        "mode": mode,
        "duration": round(units[-1]["end"], 3) if units else 0.0,
        "units": units,
    }
    if tone:
        manifest["tone"] = tone
    with open(OUT_DIR / f"{slug}.json", "w", encoding="utf-8") as manifest_file:
        json.dump(manifest, manifest_file, ensure_ascii=False, indent=1)
    print(f"{slug} ({mode}): {len(units)} units, {manifest['duration']}s")


async def main() -> None:
    only = set(sys.argv[1:])
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    for slug, text, mode, raw_plan, tone in ITEMS:
        if only and slug not in only:
            continue
        await generate(slug, text, mode, coerce_plan(mode, raw_plan), tone)


if __name__ == "__main__":
    asyncio.run(main())
