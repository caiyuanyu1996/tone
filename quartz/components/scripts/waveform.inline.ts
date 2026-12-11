// Pitch-contour player for pronunciation drills.
// Enhances <audio data-wave>: decodes the mp3 lazily, runs an autocorrelation
// pitch (F0) tracker on the PCM, and draws a smooth pitch curve — the melody
// of speech — over a faint loudness envelope. Syllable/word units from the
// same-name .json sidecar sit statically on the time axis with IPA stress
// marks; while playing a glowing dot rides the curve. No letter animation:
// English rhythm is syllable-based and intonation lives in pitch, not in
// per-character motion. Pure vanilla JS, no dependencies.

interface TimingUnit {
  text: string
  start: number
  end: number
  stress?: "primary" | "secondary"
}

interface TimingManifest {
  text: string
  mode: "word" | "sentence"
  duration: number
  tone?: "falling" | "rising" | "fall-rise"
  units: TimingUnit[]
}

interface PitchPoint {
  t: number
  st: number // semitones relative to the clip median; NaN = unvoiced gap
  interpolated?: boolean // bridged across a consonant closure, drawn dashed
}

const MARK = "waveEnhanced"
const PITCH_SAMPLE_RATE = 16000
const FRAME_SIZE = 1024 // 64 ms at 16 kHz
const HOP_SIZE = 256 // 16 ms
const F0_MIN = 75
const F0_MAX = 400
const CLARITY = 0.3
const MAX_FILL_GAP = 12 // ~190 ms: consonant closures bridged, longer pauses stay open
const TOP_PAD = 10
const RAIL_H = 18 // bottom strip reserved for syllable number ticks
// One shared semitone window for every clip, calibrated across the whole
// corpus so contours can be compared visually instead of each curve being
// stretched to its own min/max. Values are st relative to the clip median.
const AXIS_ST_MIN = -11
const AXIS_ST_MAX = 11
const WARN_COLOR = "#e5484d"

interface UnitStats {
  start: number
  end: number
  head: number
  tail: number
  peak: number
  valley: number
  delta: number
  stress?: "primary" | "secondary"
}

interface GlideNote {
  t: number
  st: number
  text: string
  warn: boolean
}

let sharedCtx: AudioContext | null = null
const players: WavePlayer[] = []
// The one clip currently allowed to play (or still starting). A play() call
// stays pending for a tick on slow networks; tracking the requester (instead
// of reading audio.paused) is what prevents two cards overlapping on fast clicks.
let activePlayer: WavePlayer | null = null

function getAudioContext(): AudioContext {
  if (!sharedCtx) {
    const Ctx =
      window.AudioContext ??
      (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext
    sharedCtx = new Ctx()
  }
  return sharedCtx
}

// ---- Pitch tracking -------------------------------------------------------

function downsample(input: Float32Array, inRate: number, outRate: number): Float32Array {
  if (inRate === outRate) return input
  const ratio = inRate / outRate
  const out = new Float32Array(Math.floor(input.length / ratio))
  for (let i = 0; i < out.length; i++) {
    const start = Math.floor(i * ratio)
    const end = Math.min(input.length, Math.floor((i + 1) * ratio))
    let sum = 0
    for (let j = start; j < end; j++) sum += input[j]
    out[i] = sum / Math.max(1, end - start)
  }
  return out
}

function median3(values: number[]): number[] {
  const out = values.slice()
  for (let i = 1; i < values.length - 1; i++) {
    if (!Number.isFinite(values[i])) continue
    const triad = [values[i - 1], values[i], values[i + 1]]
      .filter(Number.isFinite)
      .sort((a, b) => a - b)
    if (triad.length >= 2) out[i] = triad[Math.floor(triad.length / 2)]
  }
  return out
}

// Weighted 5-tap low-pass on top of the median, so the teaching curve reads
// as a melody line instead of jittery measurements. NaN frames are skipped.
function smooth5(values: number[]): number[] {
  const weights = [1, 2, 3, 2, 1]
  const out = values.slice()
  for (let i = 2; i < values.length - 2; i++) {
    let num = 0
    let den = 0
    for (let k = -2; k <= 2; k++) {
      const v = values[i + k]
      if (Number.isFinite(v)) {
        num += v * weights[k + 2]
        den += weights[k + 2]
      }
    }
    if (den > 0) out[i] = num / den
  }
  return out
}

function trackPitch(channel: Float32Array, inRate: number): PitchPoint[] {
  const pcm = downsample(channel, inRate, PITCH_SAMPLE_RATE)
  const lagMin = Math.floor(PITCH_SAMPLE_RATE / F0_MAX)
  const lagMax = Math.min(Math.floor(PITCH_SAMPLE_RATE / F0_MIN), FRAME_SIZE - 1)
  const rawHz: (number | null)[] = []
  const times: number[] = []

  for (let start = 0; start + FRAME_SIZE < pcm.length; start += HOP_SIZE) {
    let energy = 0
    for (let i = 0; i < FRAME_SIZE; i++) energy += pcm[start + i] * pcm[start + i]
    const rms = Math.sqrt(energy / FRAME_SIZE)
    times.push((start + FRAME_SIZE / 2) / PITCH_SAMPLE_RATE)

    if (rms < 0.012) {
      rawHz.push(null)
      continue
    }

    let bestLag = 0
    let bestCorr = CLARITY
    let zeroEnergy = 0
    for (let i = 0; i < FRAME_SIZE; i++) zeroEnergy += pcm[start + i] * pcm[start + i]
    if (zeroEnergy === 0) {
      rawHz.push(null)
      continue
    }

    for (let lag = lagMin; lag <= lagMax; lag++) {
      let corr = 0
      const n = FRAME_SIZE - lag
      for (let i = 0; i < n; i++) corr += pcm[start + i] * pcm[start + i + lag]
      const norm = corr / Math.sqrt(zeroEnergy * zeroEnergy)
      if (norm > bestCorr) {
        bestCorr = norm
        bestLag = lag
      }
    }
    rawHz.push(bestLag > 0 ? PITCH_SAMPLE_RATE / bestLag : null)
  }

  // Despike octave/halving errors: a frame far outside its local voiced
  // neighborhood is almost always an autocorrelation octave slip, not pitch.
  for (let i = 0; i < rawHz.length; i++) {
    if (rawHz[i] === null) continue
    const neighbors: number[] = []
    for (let k = Math.max(0, i - 2); k <= Math.min(rawHz.length - 1, i + 2); k++) {
      if (k !== i && rawHz[k] !== null) neighbors.push(rawHz[k] as number)
    }
    if (neighbors.length < 2) continue
    const local = neighbors.sort((a, b) => a - b)[Math.floor(neighbors.length / 2)]
    const hz = rawHz[i] as number
    if (hz > local * 1.6 || hz < local * 0.625) rawHz[i] = null
  }

  const voiced = rawHz.filter((v): v is number => v !== null)
  if (voiced.length === 0) return times.map((t) => ({ t, st: NaN }))
  const sortedHz = voiced.slice().sort((a, b) => a - b)
  const medianHz = sortedHz[Math.floor(sortedHz.length / 2)]

  const hzFilled = rawHz.slice()
  const bridged = new Array<boolean>(rawHz.length).fill(false)
  // Interpolate unvoiced closures up to ~190 ms; longer pauses stay open and
  // are later hinted with a faint dotted bridge rather than a solid claim.
  let gapStart = -1
  for (let i = 0; i <= hzFilled.length; i++) {
    const isGap = i < hzFilled.length && hzFilled[i] === null
    if (isGap && gapStart === -1) gapStart = i
    if (!isGap && gapStart !== -1) {
      const gapLen = i - gapStart
      if (gapLen <= MAX_FILL_GAP && gapStart > 0 && i < hzFilled.length) {
        const left = hzFilled[gapStart - 1] as number
        const right = hzFilled[i] as number
        for (let k = gapStart; k < i; k++) {
          hzFilled[k] = left + ((right - left) * (k - gapStart + 1)) / (gapLen + 1)
          bridged[k] = true
        }
      }
      gapStart = -1
    }
  }

  const semi = hzFilled.map((hz) => (hz === null ? NaN : 12 * Math.log2(hz / medianHz)))
  const smoothed = smooth5(median3(semi))
  return times.map((t, i) => ({ t, st: smoothed[i], interpolated: bridged[i] && Number.isFinite(smoothed[i]) }))
}

// ---- Player ---------------------------------------------------------------

class WavePlayer {
  audio: HTMLAudioElement
  canvas: HTMLCanvasElement
  ctx: CanvasRenderingContext2D
  button: HTMLButtonElement
  timeLabel: HTMLDivElement
  toneBadge: HTMLDivElement
  unitsRow: HTMLDivElement
  unitEls: HTMLButtonElement[] = []
  manifest: TimingManifest | null = null

  envelope: number[] = []
  pitch: PitchPoint[] = []
  unitStats: UnitStats[] = []
  glideNotes: GlideNote[] = []
  nucBand: { start: number; end: number } | null = null
  raf = 0
  source: MediaElementAudioSourceNode | null = null
  wired = false
  activeUnit = -1
  compact = false
  playToken = 0

  constructor(audio: HTMLAudioElement, compactMode = false) {
    this.audio = audio
    this.compact = compactMode
    const wrapper = document.createElement("div")
    wrapper.className = compactMode ? "wave-player wave-compact" : "wave-player"

    this.button = document.createElement("button")
    this.button.type = "button"
    this.button.className = "wave-play"
    this.button.setAttribute("aria-label", audio.dataset.label || "Play")

    if (compactMode) {
      wrapper.append(this.button)
      audio.insertAdjacentElement("afterend", wrapper)
      audio.removeAttribute("controls")
      audio.classList.add("wave-source")
      this.button.addEventListener("click", () => this.toggle())
      audio.addEventListener("ended", () => {
        if (activePlayer === this) activePlayer = null
        this.playToken++
        this.button.classList.remove("is-playing")
        audio.currentTime = 0
      })
      audio.addEventListener("pause", () => this.button.classList.remove("is-playing"))
      audio.addEventListener("play", () => this.button.classList.add("is-playing"))

      // With one audio per card the whole card is the click target; cards that
      // carry two audios (isolated sound + key word) use their buttons directly.
      const card = audio.closest<HTMLElement>(".ipa-card, .pn-card")
      if (card && card.querySelectorAll('audio[data-wave="compact"]').length === 1) {
        card.tabIndex = 0
        card.setAttribute("role", "button")
        card.addEventListener("click", (event) => {
          if (event.target !== this.button) this.button.click()
        })
        card.addEventListener("keydown", (event) => {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault()
            this.button.click()
          }
        })
      }
      return
    }

    const track = document.createElement("div")
    track.className = "wave-track"

    this.toneBadge = document.createElement("div")
    this.toneBadge.className = "wave-tone"
    this.toneBadge.hidden = true

    this.unitsRow = document.createElement("div")
    this.unitsRow.className = "wave-units"

    this.canvas = document.createElement("canvas")
    this.canvas.className = "wave-canvas"

    this.timeLabel = document.createElement("div")
    this.timeLabel.className = "wave-time"

    track.append(this.toneBadge, this.unitsRow, this.canvas)
    wrapper.append(this.button, track, this.timeLabel)
    audio.insertAdjacentElement("afterend", wrapper)
    audio.removeAttribute("controls")
    audio.classList.add("wave-source")
    this.ctx = this.canvas.getContext("2d")!

    const src = audio.currentSrc || audio.src
    if (src) {
      fetch(src.replace(/\.mp3($|\?)/i, ".json$1"))
        .then((res) => (res.ok ? res.json() : Promise.reject(new Error("no sidecar"))))
        .then((manifest: TimingManifest) => {
          this.manifest = manifest
          this.buildUnits()
        })
        .catch(() => {
          /* plain player without timing sidecar */
        })
    }

    this.button.addEventListener("click", () => this.toggle())
    this.canvas.addEventListener("click", (event) => this.seekFromPointer(event.offsetX))
    audio.addEventListener("loadedmetadata", () => {
      this.timeLabel.textContent = this.formatTime(0)
      this.positionUnits()
    })
    audio.addEventListener("ended", () => {
      if (activePlayer === this) activePlayer = null
      this.button.classList.remove("is-playing")
      this.setActiveUnit(-1)
      cancelAnimationFrame(this.raf)
      this.draw()
    })
    audio.addEventListener("seeked", () => {
      this.timeLabel.textContent = this.formatTime(audio.currentTime)
      this.refreshUnitState()
      this.draw()
    })

    const resizeObserver = new ResizeObserver(() => {
      this.resizeCanvas()
      this.draw()
      this.positionUnits()
    })
    resizeObserver.observe(this.canvas)
    window.addEventListener("themechange", () => this.draw())

    // Idle metadata so unit positions can use the real clip duration.
    audio.preload = "metadata"

    this.resizeCanvas()
    this.drawIdleEnvelope()
  }

  private buildUnits() {
    if (!this.manifest) return
    this.unitsRow.innerHTML = ""
    this.unitEls = []
    for (const unit of this.manifest.units) {
      const el = document.createElement("button")
      el.type = "button"
      el.className = "wave-unit"
      if (unit.stress) el.classList.add(`stress-${unit.stress}`)
      el.textContent = (unit.stress === "primary" ? "ˈ" : unit.stress === "secondary" ? "ˌ" : "") + unit.text
      el.setAttribute("aria-label", `${unit.text}${unit.stress ? `, ${unit.stress} stress` : ""}`)
      el.addEventListener("click", () => {
        this.audio.currentTime = unit.start
        this.timeLabel.textContent = this.formatTime(unit.start)
        this.refreshUnitState()
        this.draw()
      })
      this.unitsRow.appendChild(el)
      this.unitEls.push(el)
    }
    this.positionUnits()
  }

  private positionUnits() {
    const duration = Number.isFinite(this.audio.duration)
      ? this.audio.duration
      : this.manifest?.duration ?? 0
    if (!duration || this.unitEls.length === 0 || !this.manifest) return
    this.manifest.units.forEach((unit, i) => {
      const midpoint = (unit.start + unit.end) / 2
      const pct = Math.min(97, Math.max(3, (midpoint / duration) * 100))
      this.unitEls[i].style.left = `${pct}%`
    })
  }

  private resizeCanvas() {
    const dpr = window.devicePixelRatio || 1
    const rect = this.canvas.getBoundingClientRect()
    this.canvas.width = Math.round(Math.max(1, rect.width) * dpr)
    this.canvas.height = Math.round(Math.max(1, rect.height) * dpr)
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  }

  private cssVar(name: string, fallback: string): string {
    return getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback
  }

  private drawIdleEnvelope() {
    const rect = this.canvas.getBoundingClientRect()
    const count = Math.max(28, Math.floor(rect.width / 8))
    this.envelope = Array.from({ length: count }, (_, i) => {
      const wave = Math.sin(i * 0.5) * 0.18 + Math.sin(i * 0.21 + 1.1) * 0.14
      return 0.1 + Math.abs(wave) + ((i * 29) % 11) / 11 * 0.08
    })
    this.draw()
  }

  private computeEnvelope(channel: Float32Array, buckets: number): number[] {
    const size = Math.max(1, Math.floor(channel.length / buckets))
    const peaks: number[] = []
    for (let b = 0; b < buckets; b++) {
      let sum = 0
      const start = b * size
      for (let i = start; i < Math.min(start + size, channel.length); i += 4) {
        sum += channel[i] * channel[i]
      }
      peaks.push(Math.sqrt(sum / (size / 4)))
    }
    const max = Math.max(...peaks, 0.001)
    return peaks.map((p) => Math.max(0.04, p / max))
  }

  private async ensureAnalysis() {
    if (this.source) return
    const ctx = getAudioContext()
    this.source = ctx.createMediaElementSource(this.audio)
    this.source.connect(ctx.destination)
    try {
      const response = await fetch(this.audio.currentSrc || this.audio.src)
      const buffer = await response.arrayBuffer()
      const decoded = await ctx.decodeAudioData(buffer)
      const channel = decoded.getChannelData(0)
      this.envelope = this.computeEnvelope(channel, Math.floor(this.canvas.getBoundingClientRect().width / 8))
      this.pitch = trackPitch(channel, decoded.sampleRate)
      if (this.manifest) {
        this.unitStats = this.measureUnits()
        if (this.manifest.tone) {
          const labels: Record<NonNullable<TimingManifest["tone"]>, string> = {
            falling: "Falling ↘",
            rising: "Rising ↗",
            "fall-rise": "Fall-rise ↘↗",
          }
          this.toneBadge.textContent = labels[this.manifest.tone]
          this.toneBadge.hidden = false
          this.buildGlideNotes()
        }
      }
      this.draw()
    } catch (error) {
      console.warn("pitch analysis failed", error)
    }
  }

  // Per-unit measured pitch landmarks (semitones vs clip median). The head and
  // tail average three voiced frames so a single jittery frame cannot flip the
  // sign of a teaching annotation.
  private measureUnits(): UnitStats[] {
    const avg = (arr: PitchPoint[]) => arr.reduce((s, p) => s + p.st, 0) / Math.max(1, arr.length)
    return (this.manifest?.units ?? []).map((u) => {
      const frames = this.pitch.filter((p) => Number.isFinite(p.st) && p.t >= u.start && p.t <= u.end)
      const head = avg(frames.slice(0, 3))
      const tail = avg(frames.slice(-3))
      return {
        start: u.start,
        end: u.end,
        stress: u.stress,
        head,
        tail,
        peak: Math.max(...frames.map((p) => p.st)),
        valley: Math.min(...frames.map((p) => p.st)),
        delta: tail - head,
      }
    })
  }

  private frameAt(target: number, nearest: "peak" | "valley" | "head" | "tail", stat: UnitStats): PitchPoint {
    const frames = this.pitch.filter((p) => Number.isFinite(p.st) && p.t >= stat.start && p.t <= stat.end)
    if (frames.length === 0) return { t: target, st: 0 }
    if (nearest === "peak") return frames.reduce((a, b) => (b.st > a.st ? b : a))
    if (nearest === "valley") return frames.reduce((a, b) => (b.st < a.st ? b : a))
    if (nearest === "head") return frames[0]
    return frames[frames.length - 1]
  }

  // Hand-authored tone stays the label; the measured F0 numbers are visual
  // evidence plus a QC guard. TTS yes/no rises often land inside the nucleus
  // (head -> peak) rather than at its endpoint, so each contour has its own
  // rule instead of one naive "end goes up" heuristic.
  private buildGlideNotes() {
    const tone = this.manifest?.tone
    const stats = this.unitStats
    if (!tone || stats.length === 0) return
    let nucIdx = stats.findIndex((u) => u.stress === "primary")
    if (nucIdx === -1) nucIdx = stats.length - 1
    const nuc = stats[nucIdx]
    this.nucBand = { start: nuc.start, end: nuc.end }
    const fmt = (v: number) => `${v >= 0 ? "+" : "−"}${Math.abs(v).toFixed(1)} st`
    const notes: GlideNote[] = []

    if (tone === "falling") {
      const ok = nuc.delta <= -3
      const f = this.frameAt(0, "tail", nuc)
      notes.push({ t: f.t, st: f.st, text: `↘ ${fmt(nuc.delta)}`, warn: !ok })
    } else if (tone === "rising") {
      const peakRise = nuc.peak - nuc.head
      const ok = peakRise >= 3.5 && nuc.delta >= -3.5
      const f = this.frameAt(0, "peak", nuc)
      notes.push({ t: f.t, st: f.st, text: `↗ ${fmt(peakRise)}`, warn: !ok })
    } else {
      const fallOk = nuc.delta <= -4
      const valleyFrame = this.frameAt(0, "valley", nuc)
      notes.push({ t: valleyFrame.t, st: valleyFrame.st, text: `↘ ${fmt(nuc.delta)}`, warn: !fallOk })
      const later = stats.slice(nucIdx + 1)
      const rebound = later.length
        ? later.reduce((best, u) => (u.head > best.head ? u : best), later[0])
        : null
      if (rebound) {
        const lift = rebound.head - nuc.valley
        const riseOk = lift >= 4
        const f = this.frameAt(0, "head", rebound)
        notes.push({ t: f.t, st: f.st, text: `↗ ${fmt(lift)}`, warn: !riseOk })
      }
    }
    this.glideNotes = notes
    if (notes.some((n) => n.warn)) {
      console.warn(`tone QC mismatch on ${this.audio.currentSrc}: authored "${tone}" disagrees with measured F0`, notes)
    }
  }

  // Invalidates any pending/active playback on this player, including a
  // play() promise that has not resolved yet.
  private async abortPlay() {
    this.playToken++
    if (activePlayer === this) activePlayer = null
    try {
      await this.audio.pause()
    } catch {
      /* pause() rejects the pending play() with AbortError, which is the goal */
    }
    this.button.classList.remove("is-playing")
  }

  private async toggle() {
    if (this.compact) {
      // This card already owns playback (playing or still loading): pause it.
      if (activePlayer === this) {
        await this.abortPlay()
        return
      }
      // Stop the previous owner before starting, even if it is still loading.
      if (activePlayer) await activePlayer.abortPlay()
      const token = ++this.playToken
      activePlayer = this
      try {
        await this.audio.play()
        // A newer click may have taken over while play() was in flight.
        if (token !== this.playToken || activePlayer !== this) {
          this.audio.pause().catch(() => {})
          return
        }
        this.button.classList.add("is-playing")
      } catch {
        if (activePlayer === this) activePlayer = null
        this.button.classList.remove("is-playing")
      }
      return
    }

    if (this.audio.paused) {
      for (const player of players) {
        if (player === this) continue
        if (player.compact) {
          await player.abortPlay()
        } else if (!player.audio.paused) {
          void player.audio.pause()
          player.button.classList.remove("is-playing")
          cancelAnimationFrame(player.raf)
          player.setActiveUnit(-1)
          player.draw()
        }
      }
      activePlayer = this
      const ctx = getAudioContext()
      if (ctx.state === "suspended") await ctx.resume()
      await this.ensureAnalysis()
      await this.audio.play()
      this.button.classList.add("is-playing")
      this.loop()
    } else {
      if (activePlayer === this) activePlayer = null
      await this.audio.pause()
      this.button.classList.remove("is-playing")
      cancelAnimationFrame(this.raf)
      this.draw()
    }
  }

  private seekFromPointer(offsetX: number) {
    if (!this.audio.duration) return
    const rect = this.canvas.getBoundingClientRect()
    this.audio.currentTime = Math.min(1, Math.max(0, offsetX / rect.width)) * this.audio.duration
    this.draw()
  }

  private setActiveUnit(index: number) {
    if (index === this.activeUnit) return
    this.activeUnit = index
    this.unitEls.forEach((el, i) => {
      el.classList.toggle("active", i === index)
      el.classList.toggle("played", index >= 0 && i < index)
    })
  }

  private refreshUnitState() {
    if (!this.manifest || this.unitEls.length === 0) return
    const t = this.audio.currentTime
    let index = -1
    this.manifest.units.forEach((unit, i) => {
      if (t >= unit.start && t < unit.end) index = i
    })
    this.setActiveUnit(index)
  }

  private loop = () => {
    this.draw()
    this.refreshUnitState()
    this.timeLabel.textContent = this.formatTime(this.audio.currentTime)
    this.raf = requestAnimationFrame(this.loop)
  }

  private pitchYAt(t: number): number | null {
    const rect = this.canvas.getBoundingClientRect()
    const span = AXIS_ST_MAX - AXIS_ST_MIN
    const plotH = rect.height - RAIL_H - TOP_PAD
    for (let i = 1; i < this.pitch.length; i++) {
      const a = this.pitch[i - 1]
      const b = this.pitch[i]
      if (t >= a.t && t <= b.t) {
        if (!Number.isFinite(a.st) || !Number.isFinite(b.st)) return null
        const ratio = (t - a.t) / Math.max(0.0001, b.t - a.t)
        const st = a.st + (b.st - a.st) * ratio
        const y = TOP_PAD + (1 - (st - AXIS_ST_MIN) / span) * plotH
        return Math.max(TOP_PAD + 2, Math.min(rect.height - RAIL_H - 2, y))
      }
    }
    return null
  }

  private strokeSmooth(points: { x: number; y: number }[]) {
    const { ctx } = this
    if (points.length === 0) return
    ctx.moveTo(points[0].x, points[0].y)
    if (points.length === 1) {
      ctx.lineTo(points[0].x + 0.01, points[0].y)
      return
    }
    for (let i = 1; i < points.length - 1; i++) {
      const midX = (points[i].x + points[i + 1].x) / 2
      const midY = (points[i].y + points[i + 1].y) / 2
      ctx.quadraticCurveTo(points[i].x, points[i].y, midX, midY)
    }
    const last = points[points.length - 1]
    ctx.lineTo(last.x, last.y)
  }

  private draw() {
    const { ctx, canvas, envelope, pitch } = this
    const rect = canvas.getBoundingClientRect()
    const width = rect.width
    const height = rect.height
    const plotBottom = height - RAIL_H
    ctx.clearRect(0, 0, width, height)

    const middle = TOP_PAD + (plotBottom - TOP_PAD) / 2
    const progress = this.audio.duration ? this.audio.currentTime / this.audio.duration : 0
    const playheadX = progress * width
    const lightgray = this.cssVar("--lightgray", "#d9dce1")
    const secondary = this.cssVar("--secondary", "#7b5cff")
    const tertiary = this.cssVar("--tertiary", "#30a46c")
    const duration = this.audio.duration || this.manifest?.duration || 0
    const xFor = (t: number) => (duration ? (t / duration) * width : 0)

    // Faint loudness envelope, context only — pitch is the protagonist.
    const barWidth = 2
    const gap = 6
    const usableBars = Math.floor(width / (barWidth + gap))
    ctx.fillStyle = lightgray
    ctx.globalAlpha = 0.22
    for (let i = 0; i < usableBars; i++) {
      const peak = envelope[Math.floor((i / usableBars) * envelope.length)] ?? 0.08
      const barHeight = Math.max(2, peak * (plotBottom - TOP_PAD - 6))
      const x = i * (barWidth + gap) + gap / 2
      ctx.fillRect(x, middle - barHeight / 2, barWidth, barHeight)
    }
    ctx.globalAlpha = 1

    // Syllable/word guides: dotted dividers plus a numbered tick rail so each
    // part of the curve can be mapped to syllable 1, 2, 3 … without letters.
    if (this.manifest && duration) {
      const units = this.manifest.units
      ctx.save()
      ctx.strokeStyle = lightgray
      ctx.fillStyle = lightgray
      ctx.lineWidth = 1
      ctx.setLineDash([2, 4])
      ctx.globalAlpha = 0.35
      ctx.beginPath()
      ctx.moveTo(0, plotBottom + 0.5)
      ctx.lineTo(width, plotBottom + 0.5)
      ctx.stroke()
      ctx.globalAlpha = 0.18
      for (const unit of units) {
        if (unit.start <= 0) continue
        const x = xFor(unit.start)
        ctx.beginPath()
        ctx.moveTo(x, TOP_PAD)
        ctx.lineTo(x, plotBottom)
        ctx.stroke()
      }
      ctx.setLineDash([])
      ctx.globalAlpha = 1
      ctx.textAlign = "center"
      ctx.textBaseline = "middle"
      units.forEach((unit, i) => {
        const x = xFor((unit.start + unit.end) / 2)
        const isPrimary = unit.stress === "primary"
        const isSecondary = unit.stress === "secondary"
        ctx.beginPath()
        ctx.moveTo(x, plotBottom)
        ctx.lineTo(x - 3.5, plotBottom + 5)
        ctx.lineTo(x + 3.5, plotBottom + 5)
        ctx.closePath()
        ctx.fillStyle = isPrimary ? tertiary : isSecondary ? secondary : lightgray
        ctx.globalAlpha = isPrimary || isSecondary ? 1 : 0.75
        ctx.fill()
        ctx.font = isPrimary
          ? "700 11px ui-monospace, monospace"
          : isSecondary
            ? "700 10px ui-monospace, monospace"
            : "10px ui-monospace, monospace"
        ctx.fillText(String(i + 1), x, height - 5)
      })
      ctx.restore()
    }

    // Nucleus band: shade the thought group's last stressed syllable so the
    // measured glide annotation and the curve region it describes stay tied.
    if (this.nucBand && duration) {
      ctx.save()
      ctx.fillStyle = tertiary
      ctx.globalAlpha = 0.08
      ctx.fillRect(xFor(this.nucBand.start), TOP_PAD, xFor(this.nucBand.end) - xFor(this.nucBand.start), plotBottom - TOP_PAD)
      ctx.restore()
    }

    // Pitch contour as a glowing semitone curve on one shared axis. Measured
    // frames are solid; frames bridged across consonant closures are dashed.
    // Long unvoiced pauses get a faint dotted hint so the eye keeps its place.
    if (duration && pitch.some((p) => Number.isFinite(p.st))) {
      const span = AXIS_ST_MAX - AXIS_ST_MIN
      const plotH = plotBottom - TOP_PAD
      const yFor = (st: number) => {
        const y = TOP_PAD + (1 - (st - AXIS_ST_MIN) / span) * plotH
        return Math.max(TOP_PAD + 2, Math.min(plotBottom - 2, y))
      }
      const xy = pitch.map((p) => ({ x: xFor(p.t), y: Number.isFinite(p.st) ? yFor(p.st) : NaN, p }))

      const strokeRun = (pts: typeof xy, dashed: boolean) => {
        if (pts.length === 0) return
        ctx.beginPath()
        this.strokeSmooth(pts.map((q) => ({ x: q.x, y: q.y })))
        ctx.lineWidth = 2.4
        ctx.lineJoin = "round"
        ctx.lineCap = "round"
        if (dashed) {
          ctx.setLineDash([4, 4])
          ctx.strokeStyle = tertiary
          ctx.globalAlpha = 0.55
          ctx.shadowBlur = 0
        } else {
          ctx.setLineDash([])
          ctx.strokeStyle = tertiary
          ctx.globalAlpha = 1
          ctx.shadowColor = tertiary
          ctx.shadowBlur = 8
        }
        ctx.stroke()
        ctx.setLineDash([])
        ctx.shadowBlur = 0
        ctx.globalAlpha = 1
      }

      // Dotted continuity hints across genuine pauses (long NaN stretches).
      ctx.save()
      ctx.strokeStyle = tertiary
      ctx.globalAlpha = 0.28
      ctx.lineWidth = 1.4
      ctx.setLineDash([1, 5])
      for (let i = 1; i < xy.length - 1; i++) {
        if (Number.isFinite(xy[i].y)) continue
        let l = i - 1
        while (l >= 0 && Number.isNaN(xy[l].y)) l--
        let r = i + 1
        while (r < xy.length && Number.isNaN(xy[r].y)) r++
        if (l >= 0 && r < xy.length) {
          ctx.beginPath()
          ctx.moveTo(xy[l].x, xy[l].y)
          ctx.lineTo(xy[r].x, xy[r].y)
          ctx.stroke()
        }
        i = r
      }
      ctx.restore()

      // Solid/dashed voiced runs; dash style switches mid-run at closures.
      let run: typeof xy = []
      let runBridged = false
      const flush = () => {
        if (run.length) strokeRun(run, runBridged)
        run = []
      }
      for (const q of xy) {
        if (Number.isNaN(q.y)) {
          flush()
          runBridged = false
          continue
        }
        const bridged = !!q.p.interpolated
        if (run.length && bridged !== runBridged) flush()
        runBridged = bridged
        run.push(q)
      }
      flush()

      // Measured glide chips. Green numbers agree with the authored tone
      // badge; a red chip means the F0 evidence disagrees — the QC canary
      // for batch-generated sentences.
      ctx.save()
      ctx.textAlign = "center"
      ctx.textBaseline = "middle"
      ctx.font = "700 10px ui-monospace, monospace"
      for (const note of this.glideNotes) {
        const nx = Math.max(34, Math.min(width - 34, xFor(note.t)))
        const ny = Math.max(TOP_PAD + 9, Math.min(plotBottom - 4, yFor(note.st) - 11))
        const w = ctx.measureText(note.text).width + 10
        ctx.globalAlpha = 0.78
        ctx.fillStyle = note.warn ? WARN_COLOR : "#11161c"
        ctx.beginPath()
        if (typeof ctx.roundRect === "function") {
          ctx.roundRect(nx - w / 2, ny - 8, w, 16, 8)
        } else {
          ctx.rect(nx - w / 2, ny - 8, w, 16)
        }
        ctx.fill()
        ctx.globalAlpha = 1
        ctx.fillStyle = note.warn ? "#ffffff" : tertiary
        ctx.fillText(note.text, nx, ny + 0.5)
      }
      ctx.restore()
    }

    if (duration) {
      // Hairline playhead, confined to the plot area.
      ctx.beginPath()
      ctx.moveTo(playheadX, 4)
      ctx.lineTo(playheadX, plotBottom)
      ctx.strokeStyle = secondary
      ctx.globalAlpha = 0.45
      ctx.lineWidth = 1
      ctx.stroke()
      ctx.globalAlpha = 1

      // Glowing dot rides the curve; dims and rests midline over unvoiced gaps.
      const curveY = this.pitchYAt(this.audio.currentTime)
      const dotY = curveY ?? middle
      ctx.beginPath()
      ctx.arc(playheadX, dotY, 4.5, 0, Math.PI * 2)
      ctx.fillStyle = "#ffffff"
      ctx.shadowColor = tertiary
      ctx.shadowBlur = curveY === null ? 4 : 12
      ctx.globalAlpha = curveY === null ? 0.55 : 1
      ctx.fill()
      ctx.shadowBlur = 0
      ctx.globalAlpha = 1
    }
  }

  private formatTime(seconds: number): string {
    if (!Number.isFinite(seconds)) return "0.0"
    const total = Number.isFinite(this.audio.duration)
      ? this.audio.duration
      : this.manifest?.duration ?? 0
    if (total === 0 || total < 10) return seconds.toFixed(1)
    const mins = Math.floor(seconds / 60)
    const secs = Math.floor(seconds % 60)
    return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`
  }
}

function enhanceAll() {
  // Quartz SPA navigation swaps the DOM; any player from the previous page is
  // detached and can no longer own playback.
  activePlayer = null
  document.querySelectorAll<HTMLAudioElement>(`audio[data-wave]:not([${MARK}])`).forEach((audio) => {
    audio.setAttribute(MARK, "")
    const compact = audio.getAttribute("data-wave") === "compact"
    players.push(new WavePlayer(audio, compact))
  })
}

document.addEventListener("nav", () => enhanceAll())
window.addCleanup?.(() => players.forEach((player) => cancelAnimationFrame(player.raf)))
enhanceAll()
