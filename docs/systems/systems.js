/* POH Reader · Systems (v1.1.6)
 * Shows a "Systems" button only when the open manual is a PC-12 NGX (Report 02406)
 * or PC-12 NG (Report 02277) POH, gates it behind PRO, opens a sheet with the
 * available systems and shows the chosen one full screen.
 *
 * API (unchanged from 1.1.5):
 *   POHSystems.configure({ isPro: () => <bool>, showPaywall: () => <open paywall> });
 *   POHSystems.setManual(textOrPagesArray);   // after a manual's text is available
 *   POHSystems.clearManual();                 // when the manual is closed / switched
 *   POHSystems.refresh();                     // after a purchase / restore
 */
(function () {
  "use strict";

  const SYSTEMS = [
    { id: "electrical", title: "Electrical", file: "systems/electrical.html", variants: ["NGX", "NG"], icon: "⚡",
      sub: "Overhead power panel, buses, bus tie, load shedding, CAS", count: 10 },
    { id: "engine", title: "Engine Start", file: "systems/engine.html", variants: ["NGX"], icon: '<svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9.5"/><circle cx="12" cy="12" r="2.2" fill="currentColor"/><path d="M12 9.8C11 7 12.5 4.5 14.8 3.4M14.2 12.3c2.9-.6 5.1 1.2 5.8 3.6M10.4 13.6c-1.4 2.6-4.3 3.2-6.6 2.3M13.3 10.2c2-2.2 4.9-2.3 6.6-.9M11.2 14.1c.9 2.8-.7 5.3-3 6.3M9.8 11.5c-2.9.4-5-1.5-5.6-3.9"/></svg>',
      sub: "Start sequence, PFD engine window, hot / hung start, dry motoring", count: 8 },
    { id: "propeller", title: "Propeller", file: "systems/propeller.html", variants: ["NGX"], icon: "✣",
      sub: "Blade angles, feather, beta and reverse, feather inhibit", count: 10 }
  ];

  let cfg = { isPro: () => false, showPaywall: () => {}, onEvent: () => {} };
  let variant = null;   // "NGX" | "NG" | null
  let btn = null, overlay = null, sheet = null, mountEl = null;

  // ---------- detection ----------
  function detect(input) {
    const text = Array.isArray(input) ? input.join("\n") : String(input || "");
    if (!text) return null;
    const count = re => (text.match(re) || []).length;
    const ngx = count(/\b02406\b/g);
    const ng = count(/\b02277\b/g);
    if (!/PC-?12/i.test(text)) return null;
    if (ngx >= 3 && ngx >= ng) return "NGX";
    if (ng >= 3) return "NG";
    return null;
  }

  // ---------- styles ----------
  function injectCss() {
    if (document.getElementById("pohsys-css")) return;
    const st = document.createElement("style");
    st.id = "pohsys-css";
    st.textContent = `
      .pohsys-btn { position: fixed; right: max(16px, env(safe-area-inset-right)); bottom: calc(88px + env(safe-area-inset-bottom));
        z-index: 9000; display: none; align-items: center; gap: 6px; padding: 11px 16px; border-radius: 999px; border: 0;
        font: 600 15px -apple-system, system-ui, sans-serif; color: #fff; background: #1F5FA8; box-shadow: 0 6px 18px rgba(0,0,0,.25); cursor: pointer; }
      .pohsys-btn.mounted { position: static; box-shadow: none; }
      .pohsys-btn .pro { font-size: 10px; font-weight: 700; letter-spacing: .06em; padding: 2px 6px; border-radius: 4px; background: rgba(255,255,255,.22); }
      .pohsys-scrim { position: fixed; inset: 0; z-index: 9500; background: rgba(0,0,0,.35); opacity: 0; transition: opacity .2s; }
      .pohsys-scrim.on { opacity: 1; }
      .pohsys-sheet { position: fixed; left: 0; right: 0; bottom: 0; z-index: 9501; max-height: 80vh; overflow: auto;
        background: #F4F5F7; color: #111; border-radius: 18px 18px 0 0; box-shadow: 0 -10px 30px rgba(0,0,0,.25);
        padding: 8px max(16px, env(safe-area-inset-right)) calc(18px + env(safe-area-inset-bottom)) max(16px, env(safe-area-inset-left));
        transform: translateY(100%); transition: transform .25s ease; font-family: -apple-system, system-ui, sans-serif; }
      .pohsys-sheet.on { transform: none; }
      @media (min-width: 700px) { .pohsys-sheet { left: 50%; right: auto; width: 560px; margin-left: -280px; } }
      .pohsys-grab { width: 40px; height: 5px; border-radius: 3px; background: rgba(0,0,0,.2); margin: 4px auto 10px; }
      .pohsys-head { display: flex; align-items: baseline; justify-content: space-between; margin: 0 2px 12px; }
      .pohsys-head b { font-size: 19px; }
      .pohsys-head button { border: 0; background: none; color: #1F5FA8; font: 600 16px -apple-system, system-ui, sans-serif; cursor: pointer; }
      .pohsys-card { display: flex; gap: 12px; align-items: center; width: 100%; text-align: left; cursor: pointer;
        background: #fff; border: 1px solid rgba(0,0,0,.08); border-radius: 14px; padding: 14px; margin-bottom: 10px; color: inherit; font: inherit; }
      .pohsys-card:active { transform: scale(.99); }
      .pohsys-ic { flex: 0 0 44px; height: 44px; border-radius: 12px; background: #0E1A26; color: #F2B544; display: grid; place-items: center; font-size: 22px; }
      .pohsys-txt { flex: 1; min-width: 0; }
      .pohsys-txt b { display: block; font-size: 16px; }
      .pohsys-txt span { display: block; font-size: 13px; color: #5B6570; margin-top: 2px; line-height: 1.3; }
      .pohsys-chev { color: #9AA3AB; font-size: 22px; }
      .pohsys-foot { font-size: 12px; color: #6B747D; margin: 6px 4px 0; line-height: 1.4; }
      .pohsys-ov { position: fixed; inset: 0; z-index: 10000; display: flex; flex-direction: column; background: #F4F5F7; }
      .pohsys-bar { display: flex; align-items: center; justify-content: space-between; gap: 12px;
        padding: calc(10px + env(safe-area-inset-top)) max(16px, env(safe-area-inset-right)) 10px max(16px, env(safe-area-inset-left));
        background: #fff; border-bottom: 1px solid rgba(0,0,0,.12); font: 600 16px -apple-system, system-ui, sans-serif; color: #111; }
      .pohsys-bar button { border: 0; background: none; font: 600 16px -apple-system, system-ui, sans-serif; color: #1F5FA8; padding: 6px 2px; cursor: pointer; }
      .pohsys-bar .back { min-width: 64px; text-align: left; }
      .pohsys-bar .ttl { flex: 1; text-align: center; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .pohsys-bar .done { min-width: 64px; text-align: right; }
      .pohsys-ov iframe { flex: 1; width: 100%; border: 0; background: transparent; }
      @media (prefers-color-scheme: dark) {
        .pohsys-sheet { background: #1C1F23; color: #F1F3F5; }
        .pohsys-grab { background: rgba(255,255,255,.25); }
        .pohsys-card { background: #2A2D31; border-color: rgba(255,255,255,.08); }
        .pohsys-txt span, .pohsys-foot { color: #A7B0B8; }
        .pohsys-head button, .pohsys-bar button { color: #6FA8E8; }
        .pohsys-ov { background: #14171A; }
        .pohsys-bar { background: #1C1F23; color: #F1F3F5; border-bottom-color: rgba(255,255,255,.12); }
      }`;
    document.head.appendChild(st);
  }

  // ---------- button ----------
  function ensureButton() {
    if (btn) return;
    injectCss();
    btn = document.createElement("button");
    btn.type = "button";
    btn.className = "pohsys-btn";
    btn.innerHTML = `<span>Systems</span><span class="pro">PRO</span>`;
    btn.addEventListener("click", onButton);
    (mountEl || document.body).appendChild(btn);
    if (mountEl) btn.classList.add("mounted");
  }

  function available() {
    return variant ? SYSTEMS.filter(s => s.variants.includes(variant)) : [];
  }

  function updateButton() {
    ensureButton();
    const list = available();
    btn.style.display = list.length ? "inline-flex" : "none";
    btn.querySelector(".pro").style.display = cfg.isPro() ? "none" : "";
    if (!list.length) { closeSheet(); closeOverlay(); }
  }

  function onButton() {
    cfg.onEvent("systems_button", { variant });
    if (!cfg.isPro()) { cfg.onEvent("systems_paywall", { variant }); cfg.showPaywall(); return; }
    const list = available();
    if (list.length === 1) { open(list[0].id); return; }
    openSheet();
  }

  // ---------- sheet with cards ----------
  let scrim = null;
  function openSheet() {
    closeSheet();
    injectCss();
    const list = available();
    scrim = document.createElement("div");
    scrim.className = "pohsys-scrim";
    scrim.addEventListener("click", closeSheet);
    sheet = document.createElement("div");
    sheet.className = "pohsys-sheet";
    sheet.setAttribute("role", "dialog");
    sheet.setAttribute("aria-label", `PC-12 ${variant} Systems`);
    sheet.innerHTML = `<div class="pohsys-grab"></div>
      <div class="pohsys-head"><b>PC-12 ${variant} Systems</b><button type="button">Close</button></div>
      ${list.map(s => `<button type="button" class="pohsys-card" data-id="${s.id}">
        <span class="pohsys-ic" aria-hidden="true">${s.icon}</span>
        <span class="pohsys-txt"><b>${s.title}</b><span>${s.sub}</span></span>
        <span class="pohsys-chev" aria-hidden="true">›</span></button>`).join("")}
      <p class="pohsys-foot">Study aid built from the POH. Always use the official POH/AFM.</p>`;
    sheet.querySelector(".pohsys-head button").addEventListener("click", closeSheet);
    sheet.querySelectorAll(".pohsys-card").forEach(c => c.addEventListener("click", () => { closeSheet(); open(c.dataset.id, true); }));
    document.body.appendChild(scrim);
    document.body.appendChild(sheet);
    requestAnimationFrame(() => { scrim.classList.add("on"); sheet.classList.add("on"); });
  }
  function closeSheet() {
    if (sheet) { sheet.remove(); sheet = null; }
    if (scrim) { scrim.remove(); scrim = null; }
  }

  // ---------- overlay ----------
  let prevOverflow = "";
  function open(id, fromSheet) {
    const sys = SYSTEMS.find(s => s.id === id);
    if (!sys || !variant || !sys.variants.includes(variant)) return;
    if (!cfg.isPro()) { cfg.showPaywall(); return; }
    closeOverlay();
    injectCss();
    const many = available().length > 1;
    overlay = document.createElement("div");
    overlay.className = "pohsys-ov";
    overlay.setAttribute("role", "dialog");
    overlay.setAttribute("aria-label", `PC-12 ${variant} ${sys.title}`);
    const bar = document.createElement("div");
    bar.className = "pohsys-bar";
    bar.innerHTML = `<button type="button" class="back">${many ? "‹ Systems" : ""}</button><span class="ttl">${variant} · ${sys.title}</span><button type="button" class="done">Done</button>`;
    bar.querySelector(".done").addEventListener("click", closeOverlay);
    const back = bar.querySelector(".back");
    if (many) back.addEventListener("click", () => { closeOverlay(); openSheet(); }); else back.style.visibility = "hidden";
    const fr = document.createElement("iframe");
    fr.title = `PC-12 ${variant} ${sys.title}`;
    fr.src = `${sys.file}?app=1&v=${variant.toLowerCase()}`;
    overlay.appendChild(bar);
    overlay.appendChild(fr);
    document.body.appendChild(overlay);
    prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    cfg.onEvent("systems_open", { id, variant });
  }

  function closeOverlay() {
    if (!overlay) return;
    overlay.remove();
    overlay = null;
    document.body.style.overflow = prevOverflow;
  }
  document.addEventListener("keydown", e => { if (e.key === "Escape") { closeSheet(); closeOverlay(); } });

  // ---------- public API ----------
  window.POHSystems = {
    configure(o) { cfg = Object.assign(cfg, o || {}); if (btn) updateButton(); },
    mount(el) { mountEl = el; if (btn) { el.appendChild(btn); btn.classList.add("mounted"); } },
    setManual(textOrPages) { variant = detect(textOrPages); updateButton(); return variant; },
    clearManual() { variant = null; updateButton(); },
    refresh() { if (btn) updateButton(); },
    open, close: closeOverlay, menu: openSheet, detect,
    get variant() { return variant; }
  };
})();
