// Canvas waveform player with karaoke-style letter alignment.
// Enhances <audio data-wave> elements: lazy decodes the mp3 to draw a real
// waveform, moves a glowing playhead while playing, and when a same-name .json
// sidecar exists it lays the spoken letters on the same time axis so each
// letter pops exactly when it is heard. Pure vanilla JS, no dependencies.

interface TimingToken {
  ch: string
  start: number
  end: number
  stress?: "primary" | "secondary"
}

interface TimingManifest {
  text: string
  duration: number
  tokens: TimingToken[]
}

const MARK = "waveEnhanced"
const FFT_SIZE = 256

let sharedCtx: AudioContext | null = null
let sharedAnalyser: AnalyserNode | null = null
let frequencyData: Uint8Array | null = null
const players: WavePlayer[] = []

function getAudioGraph() {
  if (!sharedCtx) {
    const Ctx = window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext
    sharedCtx = new Ctx()
    sharedAnalyser = sharedCtx.createAnalyser()
    sharedAnalyser.fftSize = FFT_SIZE
    sharedAnalyser.smoothingTimeConstant = 0.72
    frequencyData = new Uint8Array(sharedAnalyser.frequencyBinCount)
    sharedAnalyser.connect(sharedCtx.destination)
  }
  return { ctx: sharedCtx, analyser: sharedAnalyser!, bins: frequencyData! }
}

class WavePlayer {
  audio: HTMLAudioElement
  canvas: HTMLCanvasElement
  ctx: CanvasRenderingContext2D
  button: HTMLButtonElement
  timeLabel: HTMLDivElement
  lettersRow: HTMLDivElement | null = null
  letterEls: HTMLButtonElement[] = []
  timing: TimingManifest | null = null

  peaks: number[] = []
  raf = 0
  source: MediaElementAudioSourceNode | null = null
  wired = false
  activeLetter = -1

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

    this.lettersRow = document.createElement("div")
    this.lettersRow.className = "wave-letters"
    this.lettersRow.hidden = true

    this.canvas = document.createElement("canvas")
    this.canvas.className = "wave-canvas"

    this.timeLabel = document.createElement("div")
    this.timeLabel.className = "wave-time"

    track.append(this.lettersRow, this.canvas)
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
          this.timing = manifest
          this.buildLetters()
        })
        .catch(() => {
          /* word-only player without letter alignment */
        })
    }

    this.button.addEventListener("click", () => this.toggle())
    this.canvas.addEventListener("click", (event) => this.seekFromPointer(event.offsetX))
    audio.addEventListener("loadedmetadata", () => {
      this.timeLabel.textContent = this.formatTime(0)
      this.positionLetters()
    })
    audio.addEventListener("ended", () => {
      this.button.classList.remove("is-playing")
      this.setActiveLetter(-1)
      cancelAnimationFrame(this.raf)
      this.draw()
    })
    audio.addEventListener("timeupdate", () => {
      if (audio.paused) {
        this.timeLabel.textContent = this.formatTime(audio.currentTime)
        this.refreshLetterState()
        this.draw()
      }
    })
    audio.addEventListener("seeked", () => {
      this.timeLabel.textContent = this.formatTime(audio.currentTime)
      this.refreshLetterState()
      this.draw()
    })

    const resizeObserver = new ResizeObserver(() => {
      this.resizeCanvas()
      this.draw()
      this.positionLetters()
    })
    resizeObserver.observe(this.canvas)
    window.addEventListener("themechange", () => this.draw())

    // Lazily fetch metadata on idle so letter positions use the real mp3
    // duration (the sidecar only covers speech, not the TTS silence tail)
    // without downloading the whole clip before the user presses play.
    audio.preload = "metadata"

    this.resizeCanvas()
    this.drawIdleBars()
  }

  private buildLetters() {
    if (!this.lettersRow || !this.timing) return
    this.lettersRow.innerHTML = ""
    this.letterEls = []
    for (const token of this.timing.tokens) {
      if (token.ch.trim() === "") continue
      const letter = document.createElement("button")
      letter.type = "button"
      letter.className = "wave-letter"
      if (token.stress) letter.classList.add(`stress-${token.stress}`)
      letter.textContent = token.ch
      letter.setAttribute(
        "aria-label",
        `${token.ch}${token.stress === "primary" ? ", primary stress" : token.stress === "secondary" ? ", secondary stress" : ""}`,
      )
      letter.addEventListener("click", () => {
        this.audio.currentTime = token.start
        this.timeLabel.textContent = this.formatTime(token.start)
        this.refreshLetterState()
        this.draw()
      })
      this.lettersRow.appendChild(letter)
      this.letterEls.push(letter)
    }
    this.lettersRow.hidden = false
    this.positionLetters()
  }

  private positionLetters() {
    // preload="none" keeps audio.duration at NaN until first play, so fall
    // back to the sidecar duration from the word-boundary manifest.
    const duration = Number.isFinite(this.audio.duration)
      ? this.audio.duration
      : this.timing?.duration ?? 0
    if (!duration || this.letterEls.length === 0) return
    let letterIndex = 0
    for (const token of this.timing!.tokens) {
      if (token.ch.trim() === "") continue
      const el = this.letterEls[letterIndex++]
      const midpoint = (token.start + token.end) / 2
      const pct = Math.min(97, Math.max(3, (midpoint / duration) * 100))
      el.style.left = `${pct}%`
    }
  }

  private resizeCanvas() {
    const dpr = window.devicePixelRatio || 1
    const rect = this.canvas.getBoundingClientRect()
    const width = Math.max(1, rect.width)
    const height = Math.max(1, rect.height)
    this.canvas.width = Math.round(width * dpr)
    this.canvas.height = Math.round(height * dpr)
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  }

  private cssVar(name: string, fallback: string): string {
    return getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback
  }

  private drawIdleBars() {
    const rect = this.canvas.getBoundingClientRect()
    const barCount = Math.max(24, Math.floor(rect.width / 7))
    this.peaks = Array.from({ length: barCount }, (_, i) => {
      const wave = Math.sin(i * 0.55) * 0.22 + Math.sin(i * 0.19 + 1.3) * 0.18
      return 0.16 + Math.abs(wave) + ((i * 37) % 13) / 13 * 0.12
    })
    this.draw()
  }

  private async ensureWaveform() {
    if (this.peaks.length > 0 && this.source) return
    try {
      const { ctx, analyser } = getAudioGraph()
      if (!this.wired) {
        this.source = ctx.createMediaElementSource(this.audio)
        this.source.connect(analyser)
        this.wired = true
      }
      const response = await fetch(this.audio.currentSrc || this.audio.src)
      const buffer = await response.arrayBuffer()
      const decoded = await ctx.decodeAudioData(buffer)
      this.peaks = this.computePeaks(decoded, 96)
      this.draw()
    } catch (error) {
      // Offline or decoding blocked: keep the placeholder bars.
      console.warn("waveform decode failed", error)
    }
  }

  private computePeaks(audioBuffer: AudioBuffer, bucketCount: number): number[] {
    const channel = audioBuffer.getChannelData(0)
    const bucketSize = Math.max(1, Math.floor(channel.length / bucketCount))
    const peaks: number[] = []
    for (let bucket = 0; bucket < bucketCount; bucket++) {
      let sum = 0
      const start = bucket * bucketSize
      for (let i = start; i < Math.min(start + bucketSize, channel.length); i += 4) {
        sum += channel[i] * channel[i]
      }
      peaks.push(Math.sqrt(sum / (bucketSize / 4)))
    }
    const max = Math.max(...peaks, 0.001)
    return peaks.map((peak) => Math.max(0.06, peak / max))
  }

  private async toggle() {
    if (this.audio.paused) {
      for (const player of players) {
        if (player !== this && !player.audio.paused) {
          void player.audio.pause()
          player.button.classList.remove("is-playing")
          cancelAnimationFrame(player.raf)
          player.draw()
        }
      }
      const { ctx } = getAudioGraph()
      if (ctx.state === "suspended") await ctx.resume()
      await this.ensureWaveform()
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
    const ratio = Math.min(1, Math.max(0, offsetX / rect.width))
    this.audio.currentTime = ratio * this.audio.duration
    this.refreshLetterState()
    this.draw()
  }

  private setActiveLetter(index: number) {
    if (index === this.activeLetter) return
    this.activeLetter = index
    this.letterEls.forEach((el, i) => {
      el.classList.toggle("active", i === index)
      el.classList.toggle("played", index >= 0 && i < index)
    })
  }

  private refreshLetterState() {
    if (!this.timing || this.letterEls.length === 0) return
    const t = this.audio.currentTime
    let letterIndex = -1
    let counter = 0
    for (const token of this.timing.tokens) {
      if (token.ch.trim() === "") continue
      if (t >= token.start && t < token.end) letterIndex = counter
      if (t >= token.end) letterIndex = counter
      counter++
    }
    this.setActiveLetter(letterIndex)
  }

  private loop = () => {
    this.draw()
    this.refreshLetterState()
    this.timeLabel.textContent = this.formatTime(this.audio.currentTime)
    this.raf = requestAnimationFrame(this.loop)
  }

  private draw() {
    const { ctx, canvas, peaks } = this
    const rect = canvas.getBoundingClientRect()
    const width = rect.width
    const height = rect.height
    ctx.clearRect(0, 0, width, height)

    const middle = height / 2
    const barWidth = 3
    const gap = 3
    const usableBars = Math.floor(width / (barWidth + gap))
    const progress = this.audio.duration ? this.audio.currentTime / this.audio.duration : 0
    const playheadX = progress * width

    let energy = 0
    if (!this.audio.paused && sharedAnalyser && frequencyData) {
      sharedAnalyser.getByteFrequencyData(frequencyData)
      let lowEnergy = 0
      for (let i = 2; i < 24; i++) lowEnergy += frequencyData[i]
      energy = lowEnergy / 22 / 255
    }

    const secondary = this.cssVar("--secondary", "#7b5cff")
    const tertiary = this.cssVar("--tertiary", "#30a46c")
    const lightgray = this.cssVar("--lightgray", "#d9dce1")

    for (let i = 0; i < usableBars; i++) {
      const peak = peaks[Math.floor((i / usableBars) * peaks.length)] ?? 0.1
      const isCurrentBar = Math.abs(i * (barWidth + gap) - playheadX) < barWidth + gap
      const boost = isCurrentBar && !this.audio.paused ? energy * 0.55 : 0
      const barHeight = Math.max(3, (peak + boost) * (height - 8))
      const x = i * (barWidth + gap) + gap / 2
      const played = x <= playheadX
      ctx.fillStyle = isCurrentBar ? tertiary : played ? secondary : lightgray
      ctx.globalAlpha = played || isCurrentBar ? 0.95 : 0.55
      this.roundedRect(ctx, x, middle - barHeight / 2, barWidth, barHeight, 1.5)
      ctx.fill()
    }
    ctx.globalAlpha = 1

    if (this.audio.duration) {
      const dotRadius = 4.5
      const dotY = middle - Math.min(middle - 8, energy * (height * 0.32))
      ctx.beginPath()
      ctx.arc(playheadX, dotY, dotRadius, 0, Math.PI * 2)
      ctx.fillStyle = "#ffffff"
      ctx.shadowColor = tertiary
      ctx.shadowBlur = this.audio.paused ? 6 : 12
      ctx.fill()
      ctx.shadowBlur = 0
    }
  }

  private roundedRect(
    context: CanvasRenderingContext2D,
    x: number,
    y: number,
    w: number,
    h: number,
    r: number,
  ) {
    const radius = Math.min(r, w / 2, h / 2)
    context.beginPath()
    context.moveTo(x + radius, y)
    context.arcTo(x + w, y, x + w, y + h, radius)
    context.arcTo(x + w, y + h, x, y + h, radius)
    context.arcTo(x, y + h, x, y, radius)
    context.arcTo(x, y, x + w, y, radius)
    context.closePath()
  }

  private formatTime(seconds: number): string {
    if (!Number.isFinite(seconds)) return "00:00"
    const total = Number.isFinite(this.audio.duration)
      ? this.audio.duration
      : this.timing?.duration ?? 0
    // These clips are only ~1s long: show tenths instead of an always-00:00.
    if (total > 0 && total < 10) return seconds.toFixed(1)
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
