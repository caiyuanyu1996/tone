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
}

const MARK = "waveEnhanced"
const PITCH_SAMPLE_RATE = 16000
const FRAME_SIZE = 1024 // 64 ms at 16 kHz
const HOP_SIZE = 256 // 16 ms
const F0_MIN = 75
const F0_MAX = 400
const CLARITY = 0.3

let sharedCtx: AudioContext | null = null
const players: WavePlayer[] = []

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
    const triad = [values[i - 1], values[i], values[i + 1]].sort((a, b) => a - b)
    out[i] = triad[1]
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

  // Parabolic refinement happens implicitly through median smoothing next.
  const voiced = rawHz.filter((v): v is number => v !== null)
  if (voiced.length === 0) return times.map((t) => ({ t, st: NaN }))
  const sortedHz = voiced.slice().sort((a, b) => a - b)
  const medianHz = sortedHz[Math.floor(sortedHz.length / 2)]

  const hzFilled = rawHz.slice()
  // Interpolate short unvoiced gaps (consonant closures), keep long ones.
  let gapStart = -1
  for (let i = 0; i <= hzFilled.length; i++) {
    const isGap = i < hzFilled.length && hzFilled[i] === null
    if (isGap && gapStart === -1) gapStart = i
    if (!isGap && gapStart !== -1) {
      const gapLen = i - gapStart
      if (gapLen <= 4 && gapStart > 0 && i < hzFilled.length) {
        const left = hzFilled[gapStart - 1] as number
        const right = hzFilled[i] as number
        for (let k = gapStart; k < i; k++) hzFilled[k] = left + ((right - left) * (k - gapStart + 1)) / (gapLen + 1)
      }
      gapStart = -1
    }
  }

  const semi = hzFilled.map((hz) => (hz === null ? NaN : 12 * Math.log2(hz / medianHz)))
  const smoothed = median3(semi)
  return times.map((t, i) => ({ t, st: smoothed[i] }))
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
  pitchMin = 0
  pitchMax = 0
  raf = 0
  source: MediaElementAudioSourceNode | null = null
  wired = false
  activeUnit = -1

  constructor(audio: HTMLAudioElement) {
    this.audio = audio
    const wrapper = document.createElement("div")
    wrapper.className = "wave-player"

    this.button = document.createElement("button")
    this.button.type = "button"
    this.button.className = "wave-play"
    this.button.setAttribute("aria-label", "Play")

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
      const voicedSt = this.pitch.map((p) => p.st).filter(Number.isFinite)
      if (voicedSt.length) {
        this.pitchMin = Math.min(...voicedSt) - 1.5
        this.pitchMax = Math.max(...voicedSt) + 1.5
      }
      if (this.manifest?.tone) {
        const labels: Record<NonNullable<TimingManifest["tone"]>, string> = {
          falling: "Falling ↘",
          rising: "Rising ↗",
          "fall-rise": "Fall-rise ↘↗",
        }
        this.toneBadge.textContent = labels[this.manifest.tone]
        this.toneBadge.hidden = false
      }
      this.draw()
    } catch (error) {
      console.warn("pitch analysis failed", error)
    }
  }

  private async toggle() {
    if (this.audio.paused) {
      for (const player of players) {
        if (player !== this && !player.audio.paused) {
          void player.audio.pause()
          player.button.classList.remove("is-playing")
          cancelAnimationFrame(player.raf)
          player.setActiveUnit(-1)
          player.draw()
        }
      }
      const ctx = getAudioContext()
      if (ctx.state === "suspended") await ctx.resume()
      await this.ensureAnalysis()
      await this.audio.play()
      this.button.classList.add("is-playing")
      this.loop()
    } else {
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
    const span = Math.max(0.1, this.pitchMax - this.pitchMin)
    for (let i = 1; i < this.pitch.length; i++) {
      const a = this.pitch[i - 1]
      const b = this.pitch[i]
      if (t >= a.t && t <= b.t) {
        if (!Number.isFinite(a.st) || !Number.isFinite(b.st)) return null
        const ratio = (t - a.t) / Math.max(0.0001, b.t - a.t)
        const st = a.st + (b.st - a.st) * ratio
        const pad = 12
        return pad + (1 - (st - this.pitchMin) / span) * (rect.height - pad * 2)
      }
    }
    return null
  }

  private draw() {
    const { ctx, canvas, envelope, pitch } = this
    const rect = canvas.getBoundingClientRect()
    const width = rect.width
    const height = rect.height
    ctx.clearRect(0, 0, width, height)

    const middle = height / 2
    const progress = this.audio.duration ? this.audio.currentTime / this.audio.duration : 0
    const playheadX = progress * width
    const lightgray = this.cssVar("--lightgray", "#d9dce1")
    const secondary = this.cssVar("--secondary", "#7b5cff")
    const tertiary = this.cssVar("--tertiary", "#30a46c")

    // Faint loudness envelope, context only — pitch is the protagonist.
    const barWidth = 2
    const gap = 6
    const usableBars = Math.floor(width / (barWidth + gap))
    ctx.fillStyle = lightgray
    ctx.globalAlpha = 0.22
    for (let i = 0; i < usableBars; i++) {
      const peak = envelope[Math.floor((i / usableBars) * envelope.length)] ?? 0.08
      const barHeight = Math.max(2, peak * (height - 10))
      const x = i * (barWidth + gap) + gap / 2
      ctx.fillRect(x, middle - barHeight / 2, barWidth, barHeight)
    }
    ctx.globalAlpha = 1

    // Pitch contour as a glowing semitone curve, broken on unvoiced gaps.
    if (pitch.some((p) => Number.isFinite(p.st))) {
      const span = Math.max(0.1, this.pitchMax - this.pitchMin)
      const pad = 12
      const xFor = (t: number) => (this.audio.duration ? (t / this.audio.duration) * width : 0)
      const yFor = (st: number) => pad + (1 - (st - this.pitchMin) / span) * (height - pad * 2)

      ctx.beginPath()
      let pen = false
      for (const point of pitch) {
        if (!Number.isFinite(point.st)) {
          pen = false
          continue
        }
        const x = xFor(point.t)
        const y = yFor(point.st)
        if (!pen) {
          ctx.moveTo(x, y)
          pen = true
        } else {
          ctx.lineTo(x, y)
        }
      }
      ctx.lineWidth = 2.4
      ctx.lineJoin = "round"
      ctx.strokeStyle = tertiary
      ctx.shadowColor = tertiary
      ctx.shadowBlur = 8
      ctx.stroke()
      ctx.shadowBlur = 0
    }

    if (this.audio.duration) {
      // Hairline playhead.
      ctx.beginPath()
      ctx.moveTo(playheadX, 4)
      ctx.lineTo(playheadX, height - 4)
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
  document.querySelectorAll<HTMLAudioElement>(`audio[data-wave]:not([${MARK}])`).forEach((audio) => {
    audio.setAttribute(MARK, "")
    players.push(new WavePlayer(audio))
  })
}

document.addEventListener("nav", () => enhanceAll())
window.addCleanup?.(() => players.forEach((player) => cancelAnimationFrame(player.raf)))
enhanceAll()
