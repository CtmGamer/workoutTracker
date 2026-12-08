(function (global) {
  const HISTORY_KEY = 'pushup_tracker_session_history';
  const DELETED_KEY = 'pushup_tracker_deleted_ids';
  const LAST_SYNC_KEY = 'pushup_tracker_last_sync';
  const SYNC_URL_KEY = 'pushup_tracker_sync_url';
  const GIST_TOKEN_KEY = 'pushup_tracker_gist_token';
  const GIST_ID_KEY = 'pushup_tracker_gist_id';
  const GIST_FILENAME = 'workout-tracker-sync.json';

  function readJson(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch (e) {
      return fallback;
    }
  }

  function writeJson(key, val) {
    try {
      localStorage.setItem(key, JSON.stringify(val));
    } catch (e) {
      console.error('localStorage write failed:', e);
    }
  }

  function getSessions() {
    const arr = readJson(HISTORY_KEY, []);
    return Array.isArray(arr) ? arr : [];
  }

  function getDeletedIds() {
    const obj = readJson(DELETED_KEY, {});
    return (obj && typeof obj === 'object' && !Array.isArray(obj)) ? obj : {};
  }

  function saveState(sessions, deletedIds) {
    writeJson(HISTORY_KEY, sessions);
    writeJson(DELETED_KEY, deletedIds);
  }

  function addSession(sessionEntry) {
    const sessions = getSessions();
    const deletedIds = getDeletedIds();
    const entry = {
      ...sessionEntry,
      updatedAt: sessionEntry.updatedAt || Date.now()
    };
    if (deletedIds[entry.id]) {
      delete deletedIds[entry.id];
    }
    sessions.unshift(entry);
    saveState(sessions, deletedIds);
    return entry;
  }

  function deleteSessionById(sessionId) {
    const sessions = getSessions();
    const deletedIds = getDeletedIds();
    const filtered = sessions.filter(s => s.id !== sessionId);
    deletedIds[sessionId] = Date.now();
    saveState(filtered, deletedIds);
    return filtered;
  }

  function clearAllSessions() {
    const sessions = getSessions();
    const deletedIds = getDeletedIds();
    const now = Date.now();
    sessions.forEach(s => {
      if (s && s.id) {
        deletedIds[s.id] = now;
      }
    });
    saveState([], deletedIds);
  }

  /**
   * Tombstone-aware CRDT merge between local and remote states.
   */
  function mergeStates(localState, remoteState) {
    const localSessions = Array.isArray(localState.sessions) ? localState.sessions : [];
    const remoteSessions = Array.isArray(remoteState.sessions) ? remoteState.sessions : [];
    const localDeleted = (localState.deletedIds && typeof localState.deletedIds === 'object') ? localState.deletedIds : {};
    const remoteDeleted = (remoteState.deletedIds && typeof remoteState.deletedIds === 'object') ? remoteState.deletedIds : {};

    const mergedDeleted = { ...localDeleted };
    Object.keys(remoteDeleted).forEach(id => {
      const rTs = Number(remoteDeleted[id] || 0);
      const lTs = Number(mergedDeleted[id] || 0);
      if (rTs > lTs) mergedDeleted[id] = rTs;
    });

    const sessionMap = new Map();
    const ingest = (s) => {
      if (!s || !s.id) return;
      const existing = sessionMap.get(s.id);
      const sUpdated = Number(s.updatedAt || s.endTimestamp || s.startTimestamp || 0);
      if (!existing) {
        sessionMap.set(s.id, { ...s, updatedAt: sUpdated });
      } else {
        const eUpdated = Number(existing.updatedAt || existing.endTimestamp || existing.startTimestamp || 0);
        if (sUpdated > eUpdated) {
          sessionMap.set(s.id, { ...s, updatedAt: sUpdated });
        }
      }
    };

    localSessions.forEach(ingest);
    remoteSessions.forEach(ingest);

    const mergedSessions = [];
    sessionMap.forEach((s, id) => {
      const delTs = mergedDeleted[id];
      const sUpdated = Number(s.updatedAt || s.endTimestamp || s.startTimestamp || 0);
      if (delTs && delTs >= sUpdated) {
        return;
      }
      mergedSessions.push(s);
    });

    mergedSessions.sort((a, b) => {
      const tB = Number(b.startTimestamp || b.endTimestamp || 0);
      const tA = Number(a.startTimestamp || a.endTimestamp || 0);
      return tB - tA;
    });

    const localIds = new Set(localSessions.map(s => s.id));
    const mergedIds = new Set(mergedSessions.map(s => s.id));
    let added = 0;
    let removed = 0;
    mergedIds.forEach(id => { if (!localIds.has(id)) added++; });
    localIds.forEach(id => { if (!mergedIds.has(id)) removed++; });

    return {
      sessions: mergedSessions,
      deletedIds: mergedDeleted,
      stats: {
        added,
        removed,
        total: mergedSessions.length
      }
    };
  }

  // --- GitHub Secret Gist Sync ---
  function getGistConfig() {
    return {
      token: (localStorage.getItem(GIST_TOKEN_KEY) || '').trim(),
      gistId: (localStorage.getItem(GIST_ID_KEY) || '').trim()
    };
  }

  function setGistConfig(token, gistId) {
    if (token !== undefined) {
      const t = (token || '').trim();
      if (t) localStorage.setItem(GIST_TOKEN_KEY, t);
      else localStorage.removeItem(GIST_TOKEN_KEY);
    }
    if (gistId !== undefined) {
      const id = (gistId || '').trim();
      if (id) localStorage.setItem(GIST_ID_KEY, id);
      else localStorage.removeItem(GIST_ID_KEY);
    }
  }

  async function githubRequest(path, token, options = {}) {
    const res = await fetch(`https://api.github.com${path}`, {
      ...options,
      cache: 'no-store',
      headers: {
        'Accept': 'application/vnd.github+json',
        'Authorization': `Bearer ${token}`,
        'Content-Type': 'application/json',
        ...(options.headers || {})
      }
    });
    if (!res.ok) {
      let msg = `GitHub HTTP ${res.status}`;
      try {
        const errJson = await res.json();
        if (errJson && errJson.message) msg = errJson.message;
      } catch (e) {}
      throw new Error(msg);
    }
    return res.json();
  }

  async function syncWithGist(customToken, customGistId) {
    const saved = getGistConfig();
    const token = (customToken !== undefined ? customToken : saved.token).trim();
    let gistId = (customGistId !== undefined ? customGistId : saved.gistId).trim();

    if (!token) {
      throw new Error('Please paste your GitHub Personal Access Token (with "gist" permission).');
    }

    const localPayload = {
      sessions: getSessions(),
      deletedIds: getDeletedIds()
    };

    // Auto-discover existing secret gist if gistId is blank
    if (!gistId) {
      const list = await githubRequest('/gists?per_page=50', token);
      const found = Array.isArray(list)
        ? list.find(g => g.files && g.files[GIST_FILENAME])
        : null;
      if (found) {
        gistId = found.id;
      }
    }

    // Create a new secret gist if none exists yet
    if (!gistId) {
      const created = await githubRequest('/gists', token, {
        method: 'POST',
        body: JSON.stringify({
          description: 'workoutTracker Sync Data',
          public: false,
          files: {
            [GIST_FILENAME]: {
              content: JSON.stringify(localPayload, null, 2)
            }
          }
        })
      });
      setGistConfig(token, created.id);
      localStorage.setItem(LAST_SYNC_KEY, String(Date.now()));
      return {
        added: 0,
        removed: 0,
        total: localPayload.sessions.length,
        gistId: created.id
      };
    }

    // Fetch remote gist, merge with tombstones, and push merged state back
    const gist = await githubRequest(`/gists/${encodeURIComponent(gistId)}`, token);
    let remotePayload = { sessions: [], deletedIds: {} };
    const fileObj = gist.files && gist.files[GIST_FILENAME];
    if (fileObj && fileObj.content) {
      try {
        const parsed = JSON.parse(fileObj.content);
        if (parsed && typeof parsed === 'object') {
          remotePayload = {
            sessions: Array.isArray(parsed.sessions) ? parsed.sessions : [],
            deletedIds: (parsed.deletedIds && typeof parsed.deletedIds === 'object') ? parsed.deletedIds : {}
          };
        }
      } catch (e) {}
    }

    const merged = mergeStates(localPayload, remotePayload);
    const mergedBody = {
      sessions: merged.sessions,
      deletedIds: merged.deletedIds
    };

    await githubRequest(`/gists/${encodeURIComponent(gistId)}`, token, {
      method: 'PATCH',
      body: JSON.stringify({
        files: {
          [GIST_FILENAME]: {
            content: JSON.stringify(mergedBody, null, 2)
          }
        }
      })
    });

    setGistConfig(token, gistId);
    saveState(merged.sessions, merged.deletedIds);
    localStorage.setItem(LAST_SYNC_KEY, String(Date.now()));

    return {
      ...merged.stats,
      gistId
    };
  }

  // --- Local Server Fallback Sync ---
  function getSyncBaseUrl() {
    const saved = localStorage.getItem(SYNC_URL_KEY);
    if (saved && saved.trim()) return saved.trim().replace(/\/+$/, '');
    if (window.location.protocol.startsWith('http')) {
      return window.location.origin;
    }
    return '';
  }

  function setSyncBaseUrl(url) {
    if (!url || !url.trim()) {
      localStorage.removeItem(SYNC_URL_KEY);
    } else {
      localStorage.setItem(SYNC_URL_KEY, url.trim().replace(/\/+$/, ''));
    }
  }

  async function syncWithServer(customUrl) {
    const baseUrl = customUrl ? customUrl.trim().replace(/\/+$/, '') : getSyncBaseUrl();
    if (!baseUrl) {
      throw new Error('No sync server URL configured.');
    }

    const localPayload = {
      sessions: getSessions(),
      deletedIds: getDeletedIds()
    };

    const res = await fetch(`${baseUrl}/api/sync`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(localPayload)
    });

    if (!res.ok) {
      throw new Error(`Server returned HTTP ${res.status}`);
    }

    const remoteMerged = await res.json();
    const finalMerged = mergeStates(localPayload, remoteMerged);
    saveState(finalMerged.sessions, finalMerged.deletedIds);
    localStorage.setItem(LAST_SYNC_KEY, String(Date.now()));

    return finalMerged.stats;
  }

  async function smartSync() {
    const gistCfg = getGistConfig();
    if (gistCfg.token) {
      return syncWithGist();
    }
    return syncWithServer();
  }

  function getLastSyncTime() {
    const raw = localStorage.getItem(LAST_SYNC_KEY);
    return raw ? Number(raw) : null;
  }

  function exportSyncBundle() {
    return {
      version: 2,
      exportedAt: Date.now(),
      sessions: getSessions(),
      deletedIds: getDeletedIds()
    };
  }

  function importSyncBundle(bundle) {
    let remoteState;
    if (Array.isArray(bundle)) {
      remoteState = { sessions: bundle, deletedIds: {} };
    } else if (bundle && Array.isArray(bundle.sessions)) {
      remoteState = { sessions: bundle.sessions, deletedIds: bundle.deletedIds || {} };
    } else {
      throw new Error('Invalid sync bundle format');
    }

    const localState = {
      sessions: getSessions(),
      deletedIds: getDeletedIds()
    };
    const merged = mergeStates(localState, remoteState);
    saveState(merged.sessions, merged.deletedIds);
    return merged.stats;
  }

  global.WorkoutSync = {
    HISTORY_KEY,
    DELETED_KEY,
    getSessions,
    getDeletedIds,
    addSession,
    deleteSessionById,
    clearAllSessions,
    mergeStates,
    getGistConfig,
    setGistConfig,
    syncWithGist,
    getSyncBaseUrl,
    setSyncBaseUrl,
    syncWithServer,
    smartSync,
    getLastSyncTime,
    exportSyncBundle,
    importSyncBundle
  };
})(window);
