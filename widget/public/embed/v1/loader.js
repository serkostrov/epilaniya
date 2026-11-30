(() => {
  "use strict";
  const script = document.currentScript;
  if (!script || document.querySelector("[data-epilaniya-widget]")) return;
  const widgetId = script.dataset.widget,
    scriptUrl = new URL(script.src),
    widgetPath = scriptUrl.pathname
      .replace(/\/embed\/v1\/loader\.js$/, "")
      .replace(/\/$/, ""),
    base = scriptUrl.origin,
    widgetBase = base + widgetPath,
    api = script.dataset.api || base,
    branchId = /^\d{1,30}$/.test(script.dataset.branch || "")
      ? script.dataset.branch
      : undefined;
  if (!/^[\w-]{3,80}$/.test(widgetId || "")) return;
  const landingQuery = new URLSearchParams(location.search);
  const attribution = {};
  for (const [query, field] of Object.entries({
    utm_source: "utmSource",
    utm_medium: "utmMedium",
    utm_campaign: "utmCampaign",
    utm_content: "utmContent",
    utm_term: "utmTerm",
  })) {
    const value = landingQuery.get(query);
    if (value !== null) attribution[field] = value;
  }
  const host = document.createElement("div");
  host.dataset.epilaniyaWidget = "";
  document.body.append(host);
  const root = host.attachShadow({ mode: "open" });
  root.innerHTML = `<style>:host{all:initial}button{font:600 13px/1.4 system-ui;cursor:pointer}.launch{position:fixed;left:24px;bottom:24px;width:96px;height:96px;border-radius:50%;border:1px solid #aed5e8;background:#cdecfe;color:#173e52;box-shadow:0 8px 28px #163b4c26;z-index:2147483000}.launch:focus-visible,.close:focus-visible{outline:none;border-color:#4b97b8}@media(forced-colors:active){.launch:focus-visible,.close:focus-visible{outline:1px solid Highlight;outline-offset:-1px}}dialog{position:fixed;inset:0 auto 0 0;margin:0;padding:0;width:min(560px,100vw);max-width:100vw;height:100dvh;max-height:100dvh;border:0;background:white;box-shadow:16px 0 70px #173e5226}dialog::backdrop{background:#152c3b66}iframe{height:100%;width:100%;border:0}.loading{padding:32px;font:16px system-ui}.close{position:absolute;right:16px;top:14px;width:40px;height:40px;background:white;border:1px solid #dfe8ee;border-radius:50%;color:#24353e}button:disabled{opacity:.6}</style><button class="launch" aria-haspopup="dialog" aria-label="Онлайн-запись">Онлайн-<br>запись</button><dialog aria-label="Онлайн-запись"><p class="loading" role="status">Загрузка…</p><button class="close" aria-label="Закрыть запись">×</button></dialog>`;
  const launch = root.querySelector(".launch"),
    dialog = root.querySelector("dialog"),
    close = root.querySelector(".close"),
    loading = root.querySelector(".loading");
  let frame,
    frameReady = false,
    bootstrap,
    bootstrapController,
    opening = 0;
  const hide = () => {
    opening++;
    bootstrapController?.abort();
    dialog.close();
    launch.focus();
  };
  close.onclick = hide;
  dialog.addEventListener("click", (e) => {
    if (e.target === dialog) {
      const r = dialog.getBoundingClientRect();
      if (e.clientX > r.right || e.clientY > r.bottom) hide();
    }
  });
  window.addEventListener("message", (e) => {
    if (!frame || e.source !== frame.contentWindow || e.origin !== base) return;
    if (e.data?.type === "epilaniya:ready" && e.data.refreshSession === true) {
      if (e.data.widgetId !== widgetId || e.data.api !== api || e.data.parentOrigin !== location.origin || !dialog.open || bootstrapController) return;
      frameReady = true;
      void launch.onclick();
      return;
    }
    if (e.data?.type === "epilaniya:ready") {
      frameReady = true;
      initializeFrame();
    }
    if (e.data?.type === "epilaniya:close") hide();
  });
  function initializeFrame() {
    if (!frameReady || !bootstrap || !dialog.open) return;
    frame.hidden = false;
    loading.hidden = true;
    close.hidden = true;
    frame.contentWindow.postMessage(
      {
        type: "epilaniya:init",
        widgetId,
        api,
        session: bootstrap.session,
        parentOrigin: location.origin,
        attribution,
        branchId,
      },
      base,
    );
    frame.focus();
  }
  function ensureFrame() {
    if (frame) return;
    frame = document.createElement("iframe");
    frame.hidden = true;
    frame.title = "Форма онлайн-записи";
    frame.src = widgetBase + "/#" + encodeURIComponent(location.origin);
    frame.setAttribute(
      "sandbox",
      "allow-scripts allow-same-origin allow-forms allow-popups",
    );
    dialog.insertBefore(frame, close);
  }
  launch.onclick = async () => {
    const current = ++opening;
    bootstrapController?.abort();
    bootstrap = null;
    const controller = new AbortController();
    bootstrapController = controller;
    if (!dialog.open) dialog.showModal();
    if (frame) frame.hidden = true;
    loading.hidden = false;
    close.hidden = false;
    loading.textContent = "Загрузка…";
    try {
      const bootstrapRequest = fetch(
        `${api}/public/booking/${widgetId}/bootstrap`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}",
          credentials: "omit",
          cache: "no-store",
          signal: controller.signal,
        },
      );
      // Download the iframe concurrently with the authorized bootstrap request.
      ensureFrame();
      const response = await bootstrapRequest;
      const result = await response.json().catch(() => null);
      if (current !== opening || !dialog.open) return;
      if (!result || typeof result !== "object")
        throw Error("Сервис записи вернул некорректный ответ");
      if (!response.ok)
        throw Error(result.error?.message || "Запись временно недоступна");
      if (
        result.config?.id !== widgetId || result.config.frameOrigin !== base ||
        typeof result.session !== "string"
      )
        throw Error("Адрес виджета не совпадает с настройкой");
      bootstrap = result;
      initializeFrame();
    } catch (error) {
      if (current !== opening || error.name === "AbortError") return;
      loading.textContent =
        (error instanceof TypeError
          ? "Не удалось подключиться к сервису записи."
          : error.message) + " Закройте форму и попробуйте снова.";
    } finally {
      if (current === opening) bootstrapController = undefined;
    }
  };
})();
