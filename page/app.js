const DEFAULTS = {
  enabled: true,
  mode: "checkpoint",
  maxTurns: 85,
  keepRecentTurns: 30,
  handoffKeepTurns: 12,
  providers: ["xingchiapi"],
  hostPatterns: ["xingchiapi.com"],
  rotateCacheKey: true,
  maxDigestChars: 18000,
  logCompactions: true,
}

const KNOWN_PROVIDER_HOSTS = {
  xingchiapi: ["xingchiapi.com"],
}

const MIN_SAVE_INTERVAL_MS = 1150
const INPUT_DEBOUNCE_MS = 650

let knownProviders = []
let currentMaxDigestChars = DEFAULTS.maxDigestChars
let lastSaveAt = 0
let saveTimer = null
let saveInFlight = false
let pendingReason = ""
let pendingNormalize = false
let lastSavedSerialized = ""
let toastTimer = null
let badgeTimer = null

function parseList(str, fallback = null) {
  const seen = new Set()
  const arr = []
  String(str || "")
    .split(/[,，\n]+/)
    .map((s) => s.trim())
    .filter(Boolean)
    .forEach((item) => {
      const key = item.toLowerCase()
      if (!seen.has(key)) {
        seen.add(key)
        arr.push(item)
      }
    })
  return arr.length || fallback === null ? arr : fallback
}

function normalizeHostPattern(raw) {
  let s = String(raw || "").trim().toLowerCase()
  if (!s) return ""
  s = s.replace(/^https?:\/\//, "")
  s = s.replace(/[/?#].*$/, "")
  s = s.replace(/^\*\./, "")
  return s.trim()
}

function isDomainLike(str) {
  const s = normalizeHostPattern(str)
  if (!s || /\s/.test(s)) return false
  const host = s.split(":")[0]
  return /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/i.test(host)
}

function extractProviderHosts(provider) {
  if (!provider || typeof provider !== "object") return []
  const hosts = []
  const push = (val) => {
    const h = normalizeHostPattern(val)
    if (h && !hosts.includes(h)) hosts.push(h)
  }

  const candidates = [
    provider.origin,
    provider.host,
    provider.hostname,
    provider.url,
    provider.baseUrl,
    provider.baseURL,
    provider.responses,
    provider.chat,
    provider.anthropic,
    provider.gemini,
    provider.website,
  ]
  for (let i = 0; i < candidates.length; i++) {
    if (typeof candidates[i] === "string" && candidates[i].trim()) {
      push(candidates[i])
    }
  }

  if (typeof provider.name === "string" && isDomainLike(provider.name)) {
    push(provider.name)
  }

  const pid = typeof provider.id === "string" ? provider.id.trim().toLowerCase() : ""
  if (pid && isDomainLike(pid)) {
    push(pid)
  }
  if (pid && KNOWN_PROVIDER_HOSTS[pid]) {
    KNOWN_PROVIDER_HOSTS[pid].forEach(push)
  }

  return hosts
}

function syncHostsForProviderToggle(provider, selectedNow, activeProviderIds) {
  const hosts = extractProviderHosts(provider)
  if (!hosts.length) return
  const hostsInput = document.getElementById("hosts-input")
  const currentHosts = parseList(hostsInput.value)
  const currentNorm = new Set(currentHosts.map(normalizeHostPattern).filter(Boolean))

  if (selectedNow) {
    hosts.forEach((h) => {
      if (!currentNorm.has(h)) {
        currentHosts.push(h)
        currentNorm.add(h)
      }
    })
    hostsInput.value = currentHosts.join(", ")
    return
  }

  const stillCovered = new Set()
  knownProviders.forEach((item) => {
    if (!item || !item.id) return
    const idLower = item.id.trim().toLowerCase()
    if (!activeProviderIds.has("*") && !activeProviderIds.has(idLower)) return
    extractProviderHosts(item).forEach((h) => stillCovered.add(h))
  })

  const toRemove = new Set(hosts.filter((h) => !stillCovered.has(h)))
  if (!toRemove.size) return
  const nextHosts = currentHosts.filter((item) => !toRemove.has(normalizeHostPattern(item)))
  hostsInput.value = nextHosts.join(", ")
}

function setBadgeState(kind, text, autoResetMs = 0) {
  const badge = document.getElementById("autosave-badge")
  if (!badge) return
  if (badgeTimer) {
    clearTimeout(badgeTimer)
    badgeTimer = null
  }
  badge.textContent = text
  badge.className = kind ? `autosave-badge is-${kind}` : "autosave-badge"
  if (autoResetMs > 0) {
    badgeTimer = setTimeout(() => {
      badge.textContent = "更改自动保存"
      badge.className = "autosave-badge"
      badgeTimer = null
    }, autoResetMs)
  }
}

function syncModeUI() {
  const enabled = document.getElementById("enabled-toggle").checked
  const pill = document.getElementById("status-pill")
  pill.textContent = enabled ? "已启用" : "已暂停"
  pill.className = enabled ? "pill pill-on" : "pill pill-off"

  const selectedRadio = document.querySelector('input[name="mode"]:checked')
  const mode = selectedRadio ? selectedRadio.value : "checkpoint"
  document.querySelectorAll(".mode-card").forEach((card) => {
    card.classList.toggle("active", card.dataset.mode === mode)
  })
  document.getElementById("keep-checkpoint-wrap").hidden = mode !== "checkpoint"
  document.getElementById("keep-handoff-wrap").hidden = mode !== "handoff"

  const maxTurns = Math.max(20, Math.min(98, parseInt(document.getElementById("max-turns").value, 10) || 85))
  const keepTurns = Math.max(4, Math.min(maxTurns - 5, parseInt(document.getElementById("keep-recent").value, 10) || 30))
  const stride = Math.max(5, maxTurns - keepTurns)
  document.getElementById("stride-hint").textContent =
    `步长预览：每超过 ${maxTurns} 轮时，自动将前 ${stride} 轮折叠为摘要，原样保留最近 ${keepTurns}+ 轮完整上下文（该前缀在后续 ${stride} 轮内保持固定以命中缓存）。`
}

function renderProviderChips() {
  const box = document.getElementById("provider-chips")
  box.innerHTML = ""
  if (!knownProviders.length) return
  const active = new Set(parseList(document.getElementById("providers-input").value).map((x) => x.toLowerCase()))
  knownProviders.forEach((p) => {
    if (!p || !p.id) return
    const btn = document.createElement("button")
    btn.type = "button"
    const pidLower = p.id.trim().toLowerCase()
    const isSel = active.has("*") || active.has(pidLower)
    const knownHosts = extractProviderHosts(p)
    btn.className = isSel ? "chip selected" : "chip"
    btn.textContent = p.name && p.name !== p.id ? `${p.name} (${p.id})` : p.id
    btn.title = knownHosts.length
      ? `点击立即切换生效（同时同步域名 ${knownHosts.join(", ")}）`
      : "点击立即切换生效（按供应商 ID 匹配，无需填域名）"
    btn.addEventListener("click", () => {
      const currentList = parseList(document.getElementById("providers-input").value)
      const hadWildcard = currentList.some((x) => x === "*")
      let nextList
      let selectedNow
      if (hadWildcard) {
        nextList = knownProviders
          .map((item) => (item && typeof item.id === "string" ? item.id.trim() : ""))
          .filter((id) => id && id.toLowerCase() !== pidLower)
        selectedNow = false
      } else {
        const exists = currentList.some((x) => x.toLowerCase() === pidLower)
        if (exists) {
          nextList = currentList.filter((x) => x.toLowerCase() !== pidLower)
          selectedNow = false
        } else {
          nextList = currentList.concat([p.id])
          selectedNow = true
        }
      }
      document.getElementById("providers-input").value = nextList.join(", ")
      const activeAfter = new Set(nextList.map((x) => x.toLowerCase()))
      syncHostsForProviderToggle(p, selectedNow, activeAfter)
      renderProviderChips()
      scheduleSave({
        immediate: true,
        reason: selectedNow ? `已启用 ${p.id}` : `已移除 ${p.id}`,
      })
    })
    box.appendChild(btn)
  })
}

function fillForm(raw) {
  const o = { ...DEFAULTS, ...(raw && typeof raw === "object" ? raw : {}) }
  const mode = o.mode === "handoff" ? "handoff" : "checkpoint"
  document.getElementById("enabled-toggle").checked = o.enabled !== false && o.mode !== "paused"
  const radio = document.querySelector(`input[name="mode"][value="${mode}"]`)
  if (radio) radio.checked = true
  document.getElementById("max-turns").value = o.maxTurns
  document.getElementById("keep-recent").value = o.keepRecentTurns
  document.getElementById("handoff-keep").value = o.handoffKeepTurns
  document.getElementById("rotate-cache-key").checked = o.rotateCacheKey !== false
  document.getElementById("log-compactions").checked = o.logCompactions !== false
  const parsedDigest = parseInt(String(o.maxDigestChars ?? ""), 10)
  currentMaxDigestChars = Number.isFinite(parsedDigest)
    ? Math.max(2000, Math.min(60000, parsedDigest))
    : DEFAULTS.maxDigestChars
  document.getElementById("providers-input").value = (Array.isArray(o.providers) ? o.providers : DEFAULTS.providers).join(", ")
  document.getElementById("hosts-input").value = (Array.isArray(o.hostPatterns) ? o.hostPatterns : DEFAULTS.hostPatterns).join(", ")
  syncModeUI()
  renderProviderChips()
}

function collectForm() {
  const enabled = document.getElementById("enabled-toggle").checked
  const selectedRadio = document.querySelector('input[name="mode"]:checked')
  const mode = selectedRadio ? selectedRadio.value : "checkpoint"
  const maxTurns = Math.max(20, Math.min(98, parseInt(document.getElementById("max-turns").value, 10) || 85))
  const keepRecentTurns = Math.max(4, Math.min(maxTurns - 5, parseInt(document.getElementById("keep-recent").value, 10) || 30))
  const handoffKeepTurns = Math.max(4, Math.min(maxTurns - 5, parseInt(document.getElementById("handoff-keep").value, 10) || 12))
  const providers = parseList(document.getElementById("providers-input").value)
  const rawHosts = parseList(document.getElementById("hosts-input").value)
  const hostPatterns = []
  rawHosts.forEach((item) => {
    const normalized = normalizeHostPattern(item)
    if (normalized && !hostPatterns.includes(normalized)) hostPatterns.push(normalized)
  })
  return {
    enabled,
    mode,
    maxTurns,
    keepRecentTurns,
    handoffKeepTurns,
    providers,
    hostPatterns,
    rotateCacheKey: document.getElementById("rotate-cache-key").checked,
    maxDigestChars: currentMaxDigestChars,
    logCompactions: document.getElementById("log-compactions").checked,
  }
}

function showToast(msg, kind = "ok", durationMs = 2600) {
  const el = document.getElementById("save-toast")
  if (toastTimer) {
    clearTimeout(toastTimer)
    toastTimer = null
  }
  el.textContent = msg
  el.className = kind === "error" ? "toast toast-error" : kind === "pending" ? "toast toast-pending" : "toast"
  if (durationMs > 0) {
    toastTimer = setTimeout(() => {
      if (el.textContent === msg) {
        el.textContent = ""
        el.className = "toast"
      }
      toastTimer = null
    }, durationMs)
  }
}

function isRateLimitError(err) {
  const msg = String((err && err.message) || err || "")
  return /429|once a second|too many/i.test(msg)
}

async function flushSave() {
  if (saveTimer) {
    clearTimeout(saveTimer)
    saveTimer = null
  }
  if (saveInFlight) return

  const next = collectForm()
  const serialized = JSON.stringify(next)
  const reason = pendingReason
  const shouldNormalize = pendingNormalize
  pendingReason = ""
  pendingNormalize = false

  if (shouldNormalize) {
    fillForm(next)
  }

  if (serialized === lastSavedSerialized) {
    if (shouldNormalize) {
      const msg = reason === "reset" ? "已是默认设置" : "当前配置已生效（无需重复保存）"
      showToast(msg)
      setBadgeState("saved", "已自动保存 ✓", 2400)
    }
    return
  }

  if (typeof magpie === "undefined" || !magpie.options) {
    lastSavedSerialized = serialized
    showToast(reason && reason !== "manual" && reason !== "reset" ? `预览已更新（${reason}）` : "预览已更新")
    setBadgeState("saved", "已更新 ✓", 2400)
    return
  }

  saveInFlight = true
  let shouldRetryAfter = false
  setBadgeState("saving", "正在同步…")
  showToast("正在同步配置…", "pending", 0)
  try {
    await magpie.options.set(next)
    lastSaveAt = Date.now()
    lastSavedSerialized = serialized
    const dirtyWhileInFlight = JSON.stringify(collectForm()) !== serialized
    if (!dirtyWhileInFlight) {
      const emptyScope = next.providers.length === 0 && next.hostPatterns.length === 0
      let okMsg
      if (emptyScope) {
        okMsg = "已自动保存（当前未配置任何供应商或域名，守护暂不匹配请求）"
      } else if (reason === "manual") {
        okMsg = "已保存，下一个请求起立即生效"
      } else if (reason === "reset") {
        okMsg = "已恢复默认设置，下一个请求起立即生效"
      } else if (reason) {
        okMsg = `已自动保存（${reason}），下一个请求起立即生效`
      } else {
        okMsg = "已自动保存，下一个请求起立即生效"
      }
      showToast(okMsg, "ok", 3000)
      setBadgeState("saved", "已自动保存 ✓", 2600)
    }
    shouldRetryAfter = true
  } catch (err) {
    if (isRateLimitError(err)) {
      lastSaveAt = Date.now()
      if (!pendingReason) pendingReason = reason
      pendingNormalize = pendingNormalize || shouldNormalize
      setBadgeState("saving", "等待同步…")
      showToast("操作较快，即将自动同步…", "pending", 0)
      saveTimer = setTimeout(flushSave, MIN_SAVE_INTERVAL_MS)
    } else {
      const detail = String((err && err.message) || err || "未知错误")
      setBadgeState("error", "保存失败")
      showToast(`保存失败：${detail}（可点击“保存配置”重试）`, "error", 5000)
    }
  } finally {
    saveInFlight = false
    if (!saveTimer && (JSON.stringify(collectForm()) !== serialized || (shouldRetryAfter && pendingNormalize))) {
      scheduleSave({ immediate: true })
    }
  }
}

function scheduleSave({ immediate = false, reason = "", normalize = false } = {}) {
  if (reason) pendingReason = reason
  if (normalize) pendingNormalize = true

  const currentSerialized = JSON.stringify(collectForm())
  if (currentSerialized === lastSavedSerialized) {
    if (!pendingNormalize) {
      if (saveTimer) {
        clearTimeout(saveTimer)
        saveTimer = null
      }
      setBadgeState("", "更改自动保存")
      const toastEl = document.getElementById("save-toast")
      if (toastEl && toastEl.className.indexOf("toast-pending") >= 0) {
        showToast("", "ok", 0)
      }
      return
    }
    if (!saveInFlight) {
      flushSave()
      return
    }
  }

  if (saveInFlight) {
    setBadgeState("saving", "等待同步…")
    if (immediate) showToast("操作较快，即将自动同步…", "pending", 0)
    return
  }

  if (saveTimer) {
    clearTimeout(saveTimer)
    saveTimer = null
  }

  const elapsed = Date.now() - lastSaveAt
  const cooldown = Math.max(0, MIN_SAVE_INTERVAL_MS - elapsed)
  const delay = immediate ? cooldown : Math.max(cooldown, INPUT_DEBOUNCE_MS)

  if (delay <= 0) {
    flushSave()
  } else {
    setBadgeState("saving", "等待同步…")
    if (immediate) showToast("操作较快，即将自动同步…", "pending", 0)
    saveTimer = setTimeout(flushSave, delay)
  }
}

async function init() {
  if (typeof magpie !== "undefined") {
    await magpie.ready
    try {
      const list = await magpie.read("providers:list")
      if (Array.isArray(list)) knownProviders = list
    } catch {}
    try {
      const saved = await magpie.options.get()
      fillForm(saved)
    } catch {
      fillForm(DEFAULTS)
    }
    if (typeof magpie.onVisibility === "function") {
      magpie.onVisibility((visible) => {
        if (!visible && JSON.stringify(collectForm()) !== lastSavedSerialized) {
          scheduleSave({ immediate: true })
        }
      })
    }
  } else {
    fillForm(DEFAULTS)
  }
  lastSavedSerialized = JSON.stringify(collectForm())

  document.getElementById("enabled-toggle").addEventListener("change", () => {
    syncModeUI()
    scheduleSave({
      immediate: true,
      reason: document.getElementById("enabled-toggle").checked ? "已启用守护" : "已暂停守护",
    })
  })
  document.querySelectorAll('input[name="mode"]').forEach((r) =>
    r.addEventListener("change", () => {
      syncModeUI()
      scheduleSave({ immediate: true, reason: "已切换策略" })
    })
  )
  document.getElementById("rotate-cache-key").addEventListener("change", () => {
    scheduleSave({ immediate: true })
  })
  document.getElementById("log-compactions").addEventListener("change", () => {
    scheduleSave({ immediate: true })
  })

  document.getElementById("max-turns").addEventListener("input", () => {
    syncModeUI()
    scheduleSave({ immediate: false })
  })
  document.getElementById("keep-recent").addEventListener("input", () => {
    syncModeUI()
    scheduleSave({ immediate: false })
  })
  document.getElementById("handoff-keep").addEventListener("input", () => {
    scheduleSave({ immediate: false })
  })
  document.getElementById("providers-input").addEventListener("input", () => {
    renderProviderChips()
    scheduleSave({ immediate: false })
  })
  document.getElementById("hosts-input").addEventListener("input", () => {
    scheduleSave({ immediate: false })
  })

  ;["max-turns", "keep-recent", "handoff-keep", "providers-input", "hosts-input"].forEach((id) => {
    document.getElementById(id).addEventListener("blur", () => {
      if (JSON.stringify(collectForm()) !== lastSavedSerialized) {
        scheduleSave({ immediate: true })
      }
    })
  })

  document.getElementById("save-btn").addEventListener("click", () => {
    scheduleSave({ immediate: true, reason: "manual", normalize: true })
  })

  document.getElementById("reset-btn").addEventListener("click", () => {
    fillForm(DEFAULTS)
    scheduleSave({ immediate: true, reason: "reset", normalize: true })
  })
}

init()
