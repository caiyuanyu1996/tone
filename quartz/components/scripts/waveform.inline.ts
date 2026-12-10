// Waveform audio player: enhances <audio data-wave> elements with a canvas
// waveform, a moving glow playhead and click-to-seek. Framework-free Web Audio.
;(function () {
  const MARK = "waveEnhanced"
  const PLAY_SVG =
    '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path d="M8 5v14l11-7z" fill="currentColor"/></svg>'
  const PAUSE_SVG =
    '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path d="M7 5h4v14H7zM13 5h4v14h-4z" fill="currentColor"/></svg>'

  let sharedCtx = null
  let analyser = null
  let freq = null

  // roundRect is absent on older browsers.
  if (CanvasRenderingContext2D && !CanvasRenderingContext2D.prototype.roundRect) {
    CanvasRenderingContext2D.prototype.roundRect = function (x, y, w, h, r) {
      const radius = Math.min(r, w / 2, h / 2)
      this.moveTo(x + radius, y)
      this.arcTo(x + w, y, x + w, y + h, radius)
      this.arcTo(x + w, y + h, x, y + h, radius)
      this.arcTo(x, y + h, x, y, radius)
      this.arcTo(x, y, x + w, y, radius)
      this.closePath()
    }
  }

  function cssVar(name, fallback) {
    const value = getComputedStyle(document.documentElement).getPropertyValue(name).trim()
    return value || fallback
  }

  function formatTime(seconds) {
    if (!isFinite(seconds)) return "0:00"
    const m = Math.floor(seconds / 60)
    const s = Math.floor(seconds % 60)
    return m + ":" + String(s).padStart(2, "0")
  }

  function audioContext() {
    if (sharedCtx) return sharedCtx
    const Ctor = window.AudioContext || window.webkitAudioContext
    if (!Ctor) return null
    sharedCtx = new Ctor()
    analyser = sharedCtx.createAnalyser()
    analyser.fftSize = 256
    analyser.smoothingTimeConstant = 0.75
    freq = new Uint8Array(analyser.frequencyBinCount)
    analyser.connect(sharedCtx.destination)
    return sharedCtx
  }

  function makePlayer(audio) {
    audio.removeAttribute("controls")
    audio.preload = "none"
    audio.dataset[MARK] = "true"

    const wrap = document.createElement("div")
    wrap.className = "wave-player"

    const button = document.createElement("button")
    button.type = "button"
    button.className = "wave-play"
    button.setAttribute("aria-label", "Play")
    button.innerHTML = PLAY_SVG

    const canvas = document.createElement("canvas")
    canvas.className = "wave-canvas"
    canvas.setAttribute("role", "slider")
    canvas.setAttribute("aria-label", "Seek")

    const time = document.createElement("span")
    time.className = "wave-time"
    time.textContent = "0:00"

    audio.parentNode.insertBefore(wrap, audio)
    wrap.append(button, canvas, time)
    wrap.appendChild(audio)
    audio.classList.add("wave-source")

    const state = {
      peaks: null,
      source: null,
      raf: null,
      level: 0,
      width: 0,
      height: 0,
      barCount: 0,
    }

    function colors() {
      return {
        played: cssVar("--secondary", "#284b63"),
        glow: cssVar("--tertiary", "#587971"),
        rest: cssVar("--lightgray", "#e5e5e5"),
        dot: cssVar("--dark", "#2b2b2b"),
      }
    }

    function resizeCanvas() {
      const dpr = window.devicePixelRatio || 1
      const rect = canvas.getBoundingClientRect()
      const w = Math.max(1, rect.width)
      const h = Math.max(1, rect.height)
      canvas.width = Math.round(w * dpr)
      canvas.height = Math.round(h * dpr)
      const ctx = canvas.getContext("2d")
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
      state.width = w
      state.height = h
      state.barCount = Math.max(20, Math.floor(w / 4))
      draw()
    }

    // Reduce the decoded channel data to one normalized peak per bucket.
    function computePeaks(buffer) {
      const channel = buffer.getChannelData(0)
      const buckets = state.barCount
      const block = Math.floor(channel.length / buckets) || 1
      const peaks = new Array(buckets).fill(0)
      for (let i = 0; i < buckets; i++) {
        let sum = 0
        const start = i * block
        for (let j = 0; j < block; j++) {
          const v = channel[start + j] || 0
          sum += v * v
        }
        peaks[i] = Math.sqrt(sum / block)
      }
      const max = Math.max(...peaks, 0.01)
      // Square-root scale keeps quiet tails visible without flattening loud parts.
      return peaks.map((p) => Math.sqrt(p / max))
    }

    function draw() {
      const ctx = canvas.getContext("2d")
      const w = state.width
      const h = state.height
      if (!w || !h) return
      ctx.clearRect(0, 0, w, h)
      const c = colors()
      const gap = 2
      const barW = Math.max(1.5, w / state.barCount - gap)
      const mid = h / 2
      const progress = audio.duration ? audio.currentTime / audio.duration : 0
      const headIndex = Math.floor(progress * state.barCount)

      if (!state.peaks) {
        // Placeholder baseline before the file is decoded.
        ctx.fillStyle = c.rest
        ctx.fillRect(0, mid - 0.5, w, 1)
        return
      }

      for (let i = 0; i < state.barCount; i++) {
        const peak = state.peaks[i]
        const barH = Math.max(2, peak * (h - 6))
        const x = i * (barW + gap)
        const y = mid - barH / 2
        const isHead = i === headIndex
        const played = i <= headIndex
        let fill = played ? c.played : c.rest
        if (isHead) fill = c.glow
        ctx.fillStyle = fill
        const radius = Math.min(barW / 2, 1.5)
        ctx.beginPath()
        ctx.roundRect(x, y, barW, barH, radius)
        ctx.fill()

        if (isHead) {
          // Live loudness pushes the head bar taller, like a bouncing level meter.
          const live = Math.max(barH, barH + state.level * (h - barH) * 0.9)
          ctx.fillStyle = c.glow
          ctx.beginPath()
          ctx.roundRect(x, mid - live / 2, barW, live, radius)
          ctx.fill()
        }
      }

      // Travelling glow dot riding the waveform.
      const headX = progress * w
      const headPeak = state.peaks[Math.min(headIndex, state.barCount - 1)] || 0
      const headY = mid - (headPeak * (h - 6)) / 2 - 7 - state.level * 6
      ctx.save()
      ctx.shadowColor = c.glow
      ctx.shadowBlur = 8 + state.level * 12
      ctx.fillStyle = c.dot
      ctx.beginPath()
      ctx.arc(headX, Math.max(5, headY), 3.2, 0, Math.PI * 2)
      ctx.fill()
      ctx.restore()
    }

    function tick() {
      if (analyser && freq) {
        analyser.getByteFrequencyData(freq)
        let sum = 0
        // Low/mid bins carry speech energy.
        for (let i = 0; i < 48; i++) sum += freq[i]
        const target = sum / 48 / 255
        state.level += (target - state.level) * 0.35
      }
      time.textContent = formatTime(audio.currentTime) + " / " + formatTime(audio.duration)
      draw()
      if (!audio.paused && !audio.ended) {
        state.raf = requestAnimationFrame(tick)
      } else {
        state.raf = null
        state.level = 0
        button.innerHTML = PLAY_SVG
        button.setAttribute("aria-label", "Play")
        draw()
      }
    }

    async function ensureDecoded() {
      if (state.peaks) return
      const ctx = audioContext()
      const response = await fetch(audio.currentSrc || audio.src)
      const bytes = await response.arrayBuffer()
      if (!ctx) {
        audio.setAttribute("controls", "")
        return
      }
      const buffer = await ctx.decodeAudioData(bytes)
      state.peaks = computePeaks(buffer)
      if (!state.source) {
        state.source = ctx.createMediaElementSource(audio)
        state.source.connect(analyser)
      }
      draw()
    }

    button.addEventListener("click", async () => {
      const ctx = audioContext()
      try {
        await ensureDecoded()
        if (ctx && ctx.state === "suspended") await ctx.resume()
        if (audio.paused) {
          // Solo playback: pause every other enhanced player.
          document.querySelectorAll("audio[data-wave]").forEach((other) => {
            if (other !== audio && !other.paused) other.pause()
          })
          await audio.play()
          button.innerHTML = PAUSE_SVG
          button.setAttribute("aria-label", "Pause")
          cancelAnimationFrame(state.raf)
          state.raf = requestAnimationFrame(tick)
        } else {
          audio.pause()
        }
      } catch (err) {
        console.warn("waveform player failed", err)
        audio.setAttribute("controls", "")
      }
    })

    audio.addEventListener("ended", () => {
      audio.currentTime = 0
      cancelAnimationFrame(state.raf)
      state.raf = null
      state.level = 0
      button.innerHTML = PLAY_SVG
      time.textContent = "0:00 / " + formatTime(audio.duration)
      draw()
    })

    canvas.addEventListener("click", (event) => {
      if (!audio.duration) return
      const rect = canvas.getBoundingClientRect()
      const ratio = Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width))
      audio.currentTime = ratio * audio.duration
      draw()
    })

    const observer = new ResizeObserver(resizeCanvas)
    observer.observe(canvas)
    window.addEventListener("resize", resizeCanvas)
    window.addEventListener("themechange", draw)
    if (window.addCleanup) {
      window.addCleanup(() => {
        cancelAnimationFrame(state.raf)
        observer.disconnect()
      })
    }
    requestAnimationFrame(resizeCanvas)
  }

  function init() {
    document.querySelectorAll("audio[data-wave]").forEach((audio) => {
      if (!audio.dataset[MARK]) makePlayer(audio)
    })
  }

  window.addEventListener("nav", init)
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init)
  } else {
    init()
  }
})()
