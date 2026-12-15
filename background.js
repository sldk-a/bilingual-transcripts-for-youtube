"use strict";

// Каждая запись содержит дорожки одного видео. Общая транзакция для всех вкладок.
function translations({ id, lang, cues, videoLang }) {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open("bilingual-transcripts", 1);
    open.onupgradeneeded = () => {
      open.result.createObjectStore("videos", { keyPath: "id" }).createIndex("recent", "used");
    };
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction("videos", "readwrite");
      const store = tx.objectStore("videos");
      let result = null;
      tx.oncomplete = () => { db.close(); resolve(result); };
      tx.onabort = () => { db.close(); reject(tx.error); };
      const get = store.get(id);
      get.onsuccess = () => {
        const video = get.result || { id, tracks: {} };
        if (cues) {
          video.tracks[lang] = cues;
          if (videoLang) video.videoLang = videoLang;
        } else {
          if (!get.result) return;
          result = { videoLang: video.videoLang, cues: video.tracks[lang] };
        }
        const keys = store.index("recent").getAllKeys();
        keys.onsuccess = () => {
          const others = keys.result.filter(key => key !== id);
          while (others.length >= 10) store.delete(others.shift());
          const last = store.index("recent").openKeyCursor(null, "prev");
          last.onsuccess = () => {
            video.used = Math.max(Date.now(), (last.result?.key || 0) + 1);
            store.put(video);
          };
        };
      };
    };
  });
}

browser.runtime.onMessage.addListener(message => {
  if (message?.type === "ytp-open-options") return browser.runtime.openOptionsPage().then(() => true);
  if (message?.type !== "ytp-track") return false;
  return translations(message).catch(error => {
    console.warn("[ytp] translation cache", error);
    return null;
  });
});
