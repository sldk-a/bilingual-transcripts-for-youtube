(function () {
  "use strict";

  const YTP = window.YTP;
  const root = document.getElementById("root");
  let data;
  let box;
  let saveTimer;
  function persist(immediate) {
    clearTimeout(saveTimer);
    const save = () => {
      saveTimer = null;
      YTP.save(data);
    };
    if (immediate) save();
    else saveTimer = setTimeout(save, 200);
  }

  function notifyTabs() {
    try {
      browser.tabs.query({ url: "https://www.youtube.com/*" }).then((tabs) => {
        tabs.forEach((tab) => {
          browser.tabs.sendMessage(tab.id, { type: "ytp-reload" }).catch(() => {});
        });
      }).catch(() => {});
    } catch (e) {}
  }

  function build() {
    YTP.setUILang(data.uiLang || "auto");
    document.getElementById("status").textContent = YTP.t("Изменения сохраняются автоматически.");
    const author = document.querySelector(".options-brand p, .popup-brand small");
    if (author) author.textContent = YTP.t("Автор: sldk");
    if (box && box.parentNode) box.remove();
    box = YTP.buildSettings(
      () => data,
      (mut, immediate) => {
        mut(data);
        /* Цвета и прочие дискретные изменения пишем сразу: popup может
           закрыться раньше, чем отработает отложенное сохранение. */
        persist(Boolean(immediate));
      },
      () => {
        persist(true);
        notifyTabs();
      },
      () => build()
    );
    box.hidden = false;
    const closeBtn = box.querySelector(".ytp-actions .ytp-btn:last-child");
    if (closeBtn) {
      closeBtn.textContent = YTP.t("Закрыть");
      closeBtn.addEventListener("click", () => window.close());
    }
    root.appendChild(box);
    YTP.localizeDom(document.body);
  }

  YTP.load().then(settings => {
    data = settings;
    build();
  });
  window.addEventListener("pagehide", () => {
    if (saveTimer) persist(true);
  });
  YTP.onExternalChange(next => {
    if (saveTimer || YTP.same(next, data)) return;
    data = next;
    build();
  });
})();
