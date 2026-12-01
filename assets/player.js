const CONFIG_URL = new URL("video.json", window.parent.location.href).href;

    const API_HOST = "api.angelthump.com";
    const EDGES = {
      ams: "ams1.angelthump.com",
      fra: "fra1.angelthump.com",
      nyc: "nyc1.angelthump.com",
      sfo: "sfo1.angelthump.com",
      sgp: "sgp1.angelthump.com",
    };
    const REGIONS = [
      ["sfo", "San Francisco"],
      ["nyc", "New York"],
      ["ams", "Amsterdam"],
      ["fra", "Frankfurt"],
      ["sgp", "Singapore"],
    ];

    // Look for the live video every CHECK_MS while nothing plays (at most MAX_WAITING_CHECKS in a
    // row), and every CHECK_PLAYING_MS while it does, to pick up a restarted stream's new session.
    const CHECK_MS = 10000;
    const CHECK_PLAYING_MS = 60000;
    const STALL_MS = 20000;
    const MAX_WAITING_CHECKS = 30;

    const stage = document.getElementById("stage");
    const video = document.getElementById("player");
    const statusEl = document.getElementById("status");
    let player = null;
    let sessionId = null;
    let healthy = false;  // false after a failed load, a critical error or the end of the stream
    let played = false;
    let lastTime = 0;
    let lastProgress = 0;  // when the video last advanced, or was last loaded
    let lastCheck = 0;
    let checking = false;
    let waitingChecks = 0;
    window.currentRegion = "";

    // ---- Server menu ----------------------------------------------------
    const SERVER_ICON =
      "M160-160v-240h640v240H160ZM240-240h80v-80h-80v80ZM160-560v-240h640v240H160ZM240-640h80v-80h-80v80Z";

    class ServerMenu extends shaka.ui.SettingsMenu {
      constructor(parent, controls) {
        super(parent, controls, SERVER_ICON);
        this.button.classList.add("server-button");
        this.menu.classList.add("server-menu");

        this.items_ = new Map();
        for (const [region, label] of REGIONS) {
          const button = document.createElement("button");
          button.type = "button";
          const span = document.createElement("span");
          span.textContent = `${region.toUpperCase()} · ${label}`;
          button.appendChild(span);
          this.menu.appendChild(button);
          this.items_.set(region, { button });
          this.eventManager.listen(button, "click", () => this.choose_(region));
        }

        this.eventManager.listen(document, "server-changed", () => this.refresh_());
        this.updateLocalizedStrings();
        this.refresh_();
      }

      updateLocalizedStrings() {
        this.button.ariaLabel = "Server";
        this.nameSpan.textContent = "Server";
        this.backSpan.textContent = "Server";
        this.backButton.ariaLabel = "Back";
      }

      choose_(region) {
        window.playRegion(region);
        if (typeof this.controls.hideSettingsMenus === "function") {
          this.controls.hideSettingsMenus();
        }
      }

      refresh_() {
        const current = window.currentRegion;
        this.button.style.display = current ? "" : "none";
        for (const [region, { button }] of this.items_) {
          if (region === current) button.setAttribute("aria-selected", "true");
          else button.removeAttribute("aria-selected");
        }
        this.currentSelection.textContent = current ? current.toUpperCase() : "";
      }
    }

    ServerMenu.Factory = class {
      create(rootElement, controls) {
        return new ServerMenu(rootElement, controls);
      }
    };
    shaka.ui.OverflowMenu.registerElement("server", new ServerMenu.Factory());

    // ---- Video lookup ---------------------------------------------------
    async function loadChannel() {
      const res = await fetch(CONFIG_URL, { cache: "no-store" });
      if (!res.ok) throw new Error(`video.json returned ${res.status}`);
      const config = await res.json();
      const channel = String(config.channel || "").trim().toLowerCase();
      if (!/^[a-z0-9_]{1,32}$/.test(channel)) throw new Error("Bad channel in video.json");
      return channel;
    }

    async function findSessionId(channel) {
      const res = await fetch(
        `https://${API_HOST}/v3/streams?username=${encodeURIComponent(channel)}`
      );
      if (!res.ok) throw new Error(`Lookup returned ${res.status}`);
      const streams = await res.json();
      const stream = streams.find(
        (s) => s.type === "live" && s.user && String(s.user.username).toLowerCase() === channel
      );
      if (!stream) return null;
      const username = stream.user.username;
      return `${btoa(stream.createdAt + username)}_${username}`;
    }

    // ---- Playback --------------------------------------------------------
    function startPlayback() {
      video.play().catch(() => {
        video.muted = true;
        video.play().catch(() => {});
      });
    }

    function isPlaying() {
      if (!sessionId || !healthy || video.ended) return false;
      return video.paused || Date.now() - lastProgress < STALL_MS;
    }

    function waitingText() {
      return played ? "Reconnecting..." : "Checking for video...";
    }

    async function playRegion(region) {
      if (!sessionId || !EDGES[region]) return;
      window.currentRegion = region;
      localStorage.setItem("region", region);
      document.dispatchEvent(new Event("server-changed"));
      healthy = true;
      lastProgress = Date.now();

      const url = `https://${EDGES[region]}/hls/${sessionId}/index.m3u8`;
      try {
        await player.load(url);
        if (!player.isLive()) throw new Error("The session has ended");
        statusEl.textContent = "";
        startPlayback();
      } catch (err) {
        if (err && err.code === shaka.util.Error.Code.LOAD_INTERRUPTED) return; // switched again
        console.error("Load failed", err);
        healthy = false;
        statusEl.textContent = waitingText();
      }
    }
    window.playRegion = playRegion;

    function onTimeUpdate() {
      const t = video.currentTime;
      // Small forward steps are playback; a seek (e.g. to the live edge on load) is not.
      if (!video.seeking && t > lastTime && t - lastTime < 5) {
        lastProgress = Date.now();
        waitingChecks = 0;
        played = true;
      }
      lastTime = t;
    }

    // ---- Live check ------------------------------------------------------
    async function check() {
      const playing = isPlaying();
      if (checking || (playing && Date.now() - lastCheck < CHECK_PLAYING_MS)) return;
      if (!playing) {
        if (waitingChecks >= MAX_WAITING_CHECKS) {
          statusEl.textContent = "Video not found. Refresh to try again";
          return;
        }
        waitingChecks++;
        statusEl.textContent = waitingText();
      }
      checking = true;
      lastCheck = Date.now();
      try {
        let channel;
        let id;
        try {
          channel = await loadChannel();
        } catch {
          if (!playing) statusEl.textContent = "Couldn't read file.";
          return;
        }
        try {
          id = await findSessionId(channel);
        } catch {
          if (!playing) statusEl.textContent = "Couldn't reach host.";
          return;
        }
        if (!id || (playing && id === sessionId)) return;
        sessionId = id;
        const saved = localStorage.getItem("region");
        await playRegion(window.currentRegion || (EDGES[saved] ? saved : "sfo"));
      } finally {
        checking = false;
      }
    }

    // ---- Startup ---------------------------------------------------------
    async function main() {
      shaka.polyfill.installAll();
      if (!shaka.Player.isBrowserSupported()) {
        statusEl.textContent = "This browser can't play this video.";
        return;
      }

      player = new shaka.Player();
      await player.attach(video);

      const ui = new shaka.ui.Overlay(player, stage, video);
      ui.configure({
        castReceiverAppId: "07AEE832",
        controlPanelElements: [
          "play_pause", "mute", "volume", "time_and_duration", "spacer",
          "overflow_menu", "cast", "fullscreen"
        ],
        overflowMenuButtons: ["server"]
      });

      video.addEventListener("timeupdate", onTimeUpdate);
      video.addEventListener("ended", () => {
        healthy = false;
        check();
      });
      player.addEventListener("error", (e) => {
        console.error("Player error", e.detail);
        if (e.detail && e.detail.severity === shaka.util.Error.Severity.CRITICAL) {
          healthy = false;
          check();
        }
      });

      statusEl.textContent = "Checking for video...";
      check();
      setInterval(check, CHECK_MS);
    }

    window.addEventListener("DOMContentLoaded", main);
