"use strict";

/* global ExtensionAPI, ChromeUtils, Services */

// Partie privilégiée : tourne dans le processus parent avec les droits du navigateur,
// seul endroit où l'on peut activer/désactiver une autre extension (AddonManager)
// et voir les onglets de tous les espaces (browser.tabs ne voit que l'espace affiché).

var { AddonManager } = ChromeUtils.importESModule(
  "resource://gre/modules/AddonManager.sys.mjs"
);
var { PrivateBrowsingUtils } = ChromeUtils.importESModule(
  "resource://gre/modules/PrivateBrowsingUtils.sys.mjs"
);
var { clearInterval, setInterval, setTimeout } = ChromeUtils.importESModule(
  "resource://gre/modules/Timer.sys.mjs"
);

// Zen y écrit l'uuid de l'espace actif à chaque changement d'espace.
const ACTIVE_SPACE_PREF = "zen.workspaces.active";
// Au-delà, on lit les espaces sans attendre la fin de l'initialisation de Zen.
const READY_TIMEOUT_MS = 10000;
// Un onglet pas consulté depuis ce délai est déchargé.
const UNLOAD_AFTER_MS = 30 * 60 * 1000;
const UNLOAD_CHECK_MS = 5 * 60 * 1000;

async function setEnabled(id, enabled) {
  const addon = await AddonManager.getAddonByID(id);
  if (!addon) {
    return;
  }
  if (enabled && addon.userDisabled) {
    await addon.enable();
  } else if (!enabled && !addon.userDisabled) {
    await addon.disable();
  }
}

function activeSpace() {
  return Services.prefs.getStringPref(ACTIVE_SPACE_PREF, "");
}

// Une fenêtre privée n'a pas d'espaces : on prend la première fenêtre qui en a.
function firstSpaces(wins) {
  for (const win of wins) {
    const spaces = win.gZenWorkspaces?.getWorkspaces?.();
    if (spaces?.length) {
      return spaces;
    }
  }
  return null;
}

async function readSpaces() {
  const wins = [...Services.wm.getEnumerator("navigator:browser")];
  let spaces = firstSpaces(wins);
  if (!spaces) {
    // Au démarrage, la liste reste vide tant que Zen n'a pas fini de s'initialiser.
    await Promise.all(
      wins.map(win =>
        Promise.race([
          win.gZenWorkspaces?.promiseInitialized,
          new Promise(resolve => setTimeout(resolve, READY_TIMEOUT_MS)),
        ]).catch(() => {})
      )
    );
    spaces = firstSpaces(wins);
  }
  return spaces ?? [];
}

function isInCall(browser) {
  const { webrtcUI } = ChromeUtils.importESModule(
    "resource:///modules/webrtcUI.sys.mjs"
  );
  return (
    webrtcUI.browserHasStreams(browser) ||
    browser.browsingContext?.currentWindowGlobal?.hasActivePeerConnections()
  );
}

// onglet → dernière fois qu'on l'a vu utilisé en arrière-plan. Le délai repart de là :
// une vidéo ou une musique qu'on vient d'arrêter ne perd pas aussitôt sa position.
const lastBusy = new WeakMap();

function isBusy(tab) {
  return (
    tab.soundPlaying || tab.pictureinpicture || isInCall(tab.linkedBrowser)
  );
}

function canUnload(tab, limit) {
  if (
    tab.closing ||
    // Vide si l'onglet est déjà déchargé, ou pas encore chargé depuis le démarrage.
    !tab.linkedPanel ||
    tab.selected ||
    tab.undiscardable ||
    tab.hasAttribute("zen-empty-tab") ||
    // Affiché sans être sélectionné : vue scindée, aperçu Glance.
    tab.linkedBrowser.zenModeActive
  ) {
    return false;
  }
  if (isBusy(tab)) {
    lastBusy.set(tab, Date.now());
    return false;
  }
  return Math.max(tab.lastAccessed, lastBusy.get(tab) ?? 0) < limit;
}

async function unloadIdleTabs() {
  const limit = Date.now() - UNLOAD_AFTER_MS;
  const unloads = [];
  for (const win of Services.wm.getEnumerator("navigator:browser")) {
    if (PrivateBrowsingUtils.isWindowPrivate(win)) {
      continue;
    }
    const { gBrowser, gZenWorkspaces } = win;
    // gBrowser.tabs se limite à l'espace affiché, allStoredTabs les contient tous.
    for (const tab of gZenWorkspaces.allStoredTabs) {
      if (canUnload(tab, limit)) {
        unloads.push(
          gBrowser.prepareDiscardBrowser(tab).then(() => {
            // L'onglet a pu être rouvert ou fermé pendant l'attente.
            if (canUnload(tab, limit)) {
              // Sans forceDiscard, une page qui demande confirmation avant de se fermer reste chargée.
              gBrowser.discardBrowser(tab, { renderDiscarded: true });
            }
          })
        );
      }
    }
  }
  await Promise.all(unloads);
}

this.zenSpaceAddons = class extends ExtensionAPI {
  // id d'extension → uuids des espaces où elle est active
  rules = {};
  // extensions qu'on a prises en charge, rendues actives si on cesse de les gérer
  managed = new Set();
  // un changement à la fois : des bascules rapides d'espace ne se chevauchent pas
  queue = Promise.resolve();
  // dernière erreur en appliquant les règles, affichée par checkHealth()
  lastError = null;
  // dernière erreur en déchargeant les onglets, affichée par checkHealth()
  unloadError = null;

  onShutdown(isAppShutdown) {
    clearInterval(this.unloadTimer);
    if (this.observer) {
      Services.prefs.removeObserver(ACTIVE_SPACE_PREF, this.observer);
    }
    if (isAppShutdown) {
      return;
    }
    // Cette extension est désactivée ou désinstallée : on ne laisse rien désactivé derrière nous.
    for (const id of this.managed) {
      setEnabled(id, true).catch(console.error);
    }
  }

  apply(released = []) {
    this.queue = this.queue
      .then(async () => {
        for (const id of released) {
          await setEnabled(id, true);
        }
        const space = activeSpace();
        for (const [id, spaces] of Object.entries(this.rules)) {
          await setEnabled(id, spaces.includes(space));
        }
        this.lastError = null;
      })
      .catch(e => {
        this.lastError = e;
        console.error("[zen-space-addons]", e);
      });
    return this.queue;
  }

  getAPI(context) {
    const api = this;
    return {
      zenSpaceAddons: {
        async getSpaces() {
          const spaces = await readSpaces();
          return spaces.map(s => ({ uuid: s.uuid, name: s.name }));
        },

        async getActiveSpace() {
          return activeSpace();
        },

        async setRules(rules) {
          const next = { ...rules };
          delete next[context.extension.id];
          const released = [...api.managed].filter(id => !(id in next));
          api.managed = new Set(Object.keys(next));
          api.rules = next;
          // Une seule fois par instance, même si la page des réglages appelle aussi l'API.
          if (!api.observer) {
            api.observer = () => api.apply();
            Services.prefs.addObserver(ACTIVE_SPACE_PREF, api.observer);
          }
          await api.apply(released);
        },

        async startUnloading() {
          api.unloadTimer ??= setInterval(async () => {
            try {
              await unloadIdleTabs();
              api.unloadError = null;
            } catch (e) {
              api.unloadError = e;
              console.error("[zen-space-addons]", e);
            }
          }, UNLOAD_CHECK_MS);
        },

        // Vérifie les détails internes de Zen dont dépend l'extension (voir le README).
        async checkHealth() {
          const problems = [];
          const prefExists =
            Services.prefs.getPrefType(ACTIVE_SPACE_PREF) ===
            Services.prefs.PREF_STRING;
          if (!prefExists) {
            problems.push(
              `Zen n'écrit plus l'espace actif dans le réglage ${ACTIVE_SPACE_PREF} : changer d'espace n'active ni ne désactive plus rien.`
            );
          }

          // Sans fenêtre ouverte, on ne peut pas savoir si les espaces sont lisibles.
          const win = Services.wm.getMostRecentWindow("navigator:browser");
          if (win) {
            if (!Array.isArray(win.gZenWorkspaces?.allStoredTabs)) {
              problems.push(
                "gZenWorkspaces.allStoredTabs ne renvoie plus les onglets de tous les espaces : les onglets inactifs ne sont plus déchargés."
              );
            }
            let spaces = [];
            try {
              spaces = await readSpaces();
            } catch (e) {
              console.error("[zen-space-addons]", e);
            }
            const valid =
              spaces.length &&
              spaces.every(
                s => typeof s?.uuid === "string" && typeof s?.name === "string"
              );
            if (!valid) {
              problems.push(
                "gZenWorkspaces.getWorkspaces() ne renvoie plus la liste des espaces : la grille ne peut plus les afficher."
              );
            } else if (
              prefExists &&
              !spaces.some(s => s.uuid === activeSpace())
            ) {
              problems.push(
                `Le réglage ${ACTIVE_SPACE_PREF} ne contient plus l'uuid de l'espace actif : les règles risquent de s'appliquer au mauvais espace.`
              );
            }
          }

          if (api.lastError) {
            problems.push(
              `Erreur en appliquant les règles : ${api.lastError.message ?? api.lastError}`
            );
          }
          if (api.unloadError) {
            problems.push(
              `Erreur en déchargeant les onglets inactifs : ${api.unloadError.message ?? api.unloadError}`
            );
          }
          return problems;
        },
      },
    };
  }
};
