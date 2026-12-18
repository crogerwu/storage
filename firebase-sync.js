// Google sign-in + invite-code shared space + Firestore sync of command-center
// state. Reuses Firebase project showcase-d37b9 and its existing rules:
// spaces/{sid}/items/{docId} (members), users/{uid}, invites/{code}.
// Live state: spaces/{sid}/items/storage-state {type:"storage-state"}.
// Private inventory (nodes/alerts/picks/files), primary source:
// inventory.enc.json in the public repo (AES-256-GCM ciphertext only,
// published by Muse's sync-inventory.py from the Space export), decrypted
// in-browser with the key from spaces/{sid}/items/storage-key
// {type:"storage-key", key:"<base64>"} (members-only by existing rules).
// Refreshed on every load / tab re-focus, so the PWA always matches the
// Muse Space without any manual import. Fallback:
// spaces/{sid}/items/storage-inventory {type:"storage-inventory", json:"..."}.
// The public data.json is an empty shell with no account names, figures or
// file names — real data only loads here, after login, for space members.
// Invite codes are never logged or recorded anywhere else.
//
// Accounts: each Google account (owner's A/B/C, family members) is its own
// Firebase uid and joins the shared space once via the invite code; after
// that, the session persists (browserLocalPersistence) and the space is
// restored automatically on load. Switching accounts always shows the
// Google account chooser (prompt:"select_account").
const firebaseConfig = {
  apiKey: "AIzaSyCrpjF8mFlvv2xFZPoA_WTrie7b-0NFeGA",
  authDomain: "showcase-d37b9.firebaseapp.com",
  projectId: "showcase-d37b9",
  storageBucket: "showcase-d37b9.firebasestorage.app",
  messagingSenderId: "81784845707",
  appId: "1:81784845707:web:3631a677d1649c60f32b8e"
};

const status = (msg) => { const el = document.getElementById("syncStatus"); if (el) el.textContent = msg; };
// Auth-bar state consumed by app.js renderAuthBar().
// state: "out" (signed out) | "needInvite" (signed in, not a member yet)
//        | "in" (signed in and in the shared space)
function setAuthState(state, email = "", inviteCode = "") {
  window.__storageAuth = { state, email, inviteCode };
  window.__storageUser = state === "out" ? null : window.__storageUser;
  window.dispatchEvent(new Event("storage-auth"));
}

try {
  const [appMod, authMod, fsMod] = await Promise.all([
    import("https://www.gstatic.com/firebasejs/10.14.1/firebase-app.js"),
    import("https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js"),
    import("https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js")
  ]);
  const app = appMod.initializeApp(firebaseConfig);
  const auth = authMod.getAuth(app);
  const db = fsMod.getFirestore(app);
  // Persist the session in localStorage so refresh / reopening the PWA
  // stays signed in (explicit, not left to SDK defaults).
  try { await authMod.setPersistence(auth, authMod.browserLocalPersistence); } catch {}
  let spaceId = null;
  let unsub = null;
  let unsubInv = null;
  let saveTimer = null;
  let entering = false;
  let encLoaded = false;   // encrypted inventory is authoritative once loaded
  let syncKeyB64 = null;   // memory only — never localStorage, never logged

  function newInviteCode() {
    const chars = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
    const buf = new Uint8Array(10);
    crypto.getRandomValues(buf);
    return Array.from(buf, (b) => chars[b % chars.length]).join("");
  }

  function subscribeState() {
    if (unsub) unsub();
    unsub = fsMod.onSnapshot(
      fsMod.doc(db, "spaces", spaceId, "items", "storage-state"),
      (snap) => {
        if (snap.exists() && snap.data().type === "storage-state" && window.__storageSetLive) {
          const { pickStatus, jobs, checkins, placements } = snap.data();
          window.__storageSetLive({ pickStatus: pickStatus || {}, jobs: jobs || [], checkins: checkins || {}, placements: placements || [] });
        }
      },
      () => {}
    );
    if (unsubInv) unsubInv();
    unsubInv = fsMod.onSnapshot(
      fsMod.doc(db, "spaces", spaceId, "items", "storage-inventory"),
      (snap) => {
        // Fallback only: once the encrypted export has loaded it is the
        // fresher source and must not be overwritten by this snapshot.
        if (encLoaded) return;
        if (snap.exists() && snap.data().type === "storage-inventory" && window.__storageSetInventory) {
          try { window.__storageSetInventory(JSON.parse(snap.data().json)); } catch {}
        }
      },
      () => {}
    );
  }

  const b64ToBytes = (b64) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));

  // Primary inventory path: members-only key doc + public ciphertext,
  // decrypted locally. Runs on entering the space and on tab re-focus,
  // so a Muse-side sync + push shows up here with no manual step.
  async function loadEncryptedInventory() {
    if (!spaceId || !auth.currentUser) return false;
    try {
      if (!syncKeyB64) {
        const keySnap = await fsMod.getDoc(fsMod.doc(db, "spaces", spaceId, "items", "storage-key"));
        if (!keySnap.exists() || keySnap.data().type !== "storage-key" || !keySnap.data().key) {
          window.__storageKeyState = "missing";
          window.dispatchEvent(new Event("storage-key"));
          return false;
        }
        syncKeyB64 = keySnap.data().key;
      }
      const res = await fetch("inventory.enc.json?t=" + Date.now(), { cache: "no-store" });
      if (!res.ok) return false;
      const enc = await res.json();
      const key = await crypto.subtle.importKey(
        "raw", b64ToBytes(syncKeyB64), { name: "AES-GCM" }, false, ["decrypt"]);
      const plain = await crypto.subtle.decrypt(
        { name: "AES-GCM", iv: b64ToBytes(enc.iv) }, key, b64ToBytes(enc.data));
      const inv = JSON.parse(new TextDecoder().decode(plain));
      if (!Array.isArray(inv.nodes)) return false;
      encLoaded = true;
      window.__storageKeyState = "ok";
      window.dispatchEvent(new Event("storage-key"));
      if (window.__storageSetInventory) window.__storageSetInventory(inv);
      return true;
    } catch {
      return false; // Firestore storage-inventory fallback stays in place
    }
  }
  window.__storageReloadInventory = loadEncryptedInventory;
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && spaceId) loadEncryptedInventory();
  });

  // One-time key seeding (Muse imports the setup file once while signed
  // in; see sync-inventory.py --setup). Members-only via rules.
  window.__storageSeedKey = async (keyB64) => {
    if (!spaceId || !auth.currentUser || !keyB64) return false;
    await fsMod.setDoc(fsMod.doc(db, "spaces", spaceId, "items", "storage-key"), {
      type: "storage-key",
      key: keyB64,
      updatedBy: auth.currentUser.email || "",
      updatedAt: fsMod.serverTimestamp()
    });
    syncKeyB64 = keyB64;
    return loadEncryptedInventory();
  };

  // Seed/refresh the private inventory (called when Muse drops the private
  // export into the upload inbox while signed in). Members-only via rules.
  window.__storageSeedInventory = async (inv) => {
    if (!spaceId || !auth.currentUser) return;
    await fsMod.setDoc(fsMod.doc(db, "spaces", spaceId, "items", "storage-inventory"), {
      type: "storage-inventory",
      json: JSON.stringify(inv),
      updatedBy: auth.currentUser.email || "",
      updatedAt: fsMod.serverTimestamp()
    });
  };

  // Debounced write of the whole live state doc.
  window.__storageSyncSave = (live) => {
    if (!spaceId || !auth.currentUser) return;
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      fsMod.setDoc(fsMod.doc(db, "spaces", spaceId, "items", "storage-state"), {
        type: "storage-state",
        pickStatus: live.pickStatus || {},
        jobs: live.jobs || [],
        checkins: live.checkins || {},
        placements: live.placements || [],
        updatedBy: auth.currentUser.email || "",
        updatedAt: fsMod.serverTimestamp()
      }).catch(() => {});
    }, 600);
  };

  // mode: "auto" (restore / join if a code is typed, else prompt for one),
  //       "join" (join with the typed code), "create" (explicit new space).
  // A signed-in account that is not a member yet is NEVER silently given a
  // new empty space — it is prompted to enter the invite code once.
  async function enterSpace(user, mode = "auto") {
    if (entering) return;
    entering = true;
    try {
      const profileRef = fsMod.doc(db, "users", user.uid);
      const profile = await fsMod.getDoc(profileRef);
      let inviteCode = "";
      const existingId = profile.exists() && (profile.data().storageSpaceId || profile.data().spaceId);
      let reused = false;
      if (existingId) {
        const space = await fsMod.getDoc(fsMod.doc(db, "spaces", existingId));
        if (space.exists() && (space.data().members || []).includes(user.uid)) {
          spaceId = existingId;
          inviteCode = space.data().inviteCode || "";
          reused = true;
          // Record the pointer only; never touch profile.inviteCode here,
          // it belongs to the existing shared space.
          if (!profile.data().storageSpaceId)
            await fsMod.setDoc(profileRef, { storageSpaceId: spaceId }, { merge: true });
        }
      }
      if (!reused) {
        const invite = document.getElementById("inviteCode").value.trim().toUpperCase();
        if (invite && mode !== "create") {
          const lookup = await fsMod.getDoc(fsMod.doc(db, "invites", invite));
          if (!lookup.exists()) throw new Error("invite-not-found");
          spaceId = lookup.data().spaceId;
          // Rules check users/{uid}.inviteCode when joining a space's members.
          await fsMod.setDoc(profileRef, { storageSpaceId: spaceId, inviteCode: invite, email: user.email || "" }, { merge: true });
          await fsMod.updateDoc(fsMod.doc(db, "spaces", spaceId), { members: fsMod.arrayUnion(user.uid) });
          inviteCode = invite;
        } else if (mode === "create") {
          const ref = fsMod.doc(fsMod.collection(db, "spaces"));
          spaceId = ref.id;
          inviteCode = newInviteCode();
          await fsMod.setDoc(ref, {
            members: [user.uid], createdBy: user.uid, inviteCode,
            app: "storage-command-center", createdAt: fsMod.serverTimestamp()
          });
          await fsMod.setDoc(fsMod.doc(db, "invites", inviteCode), { spaceId });
          await fsMod.setDoc(profileRef, { storageSpaceId: spaceId, inviteCode, email: user.email || "" }, { merge: true });
        } else {
          // Signed in but not a member: prompt for the invite code once.
          spaceId = null;
          window.__storageUser = user;
          setAuthState("needInvite", user.email || "");
          document.getElementById("inviteCode").focus();
          return;
        }
      }
      window.__storageUser = user;
      setAuthState("in", user.email || "", inviteCode);
      subscribeState();
      loadEncryptedInventory();
    } finally {
      entering = false;
    }
  }

  function googleProvider() {
    const provider = new authMod.GoogleAuthProvider();
    // Always offer the account chooser so A/B/C (and family) accounts can
    // actually be picked instead of silently reusing the last one.
    provider.setCustomParameters({ prompt: "select_account" });
    return provider;
  }

  async function signIn() {
    try {
      const cred = await authMod.signInWithPopup(auth, googleProvider());
      await enterSpace(cred.user, "auto");
    } catch (e) {
      if (e.code === "auth/popup-blocked" || e.code === "auth/operation-not-supported-in-this-environment") {
        // Installed-PWA / in-app browsers often block popups: use redirect.
        await authMod.signInWithRedirect(auth, googleProvider());
        return;
      }
      if (e.code !== "auth/popup-closed-by-user" && e.code !== "auth/cancelled-popup-request")
        status("Sign-in failed: " + (e.code || e.message));
    }
  }

  async function leaveSpace() {
    if (unsub) { unsub(); unsub = null; }
    if (unsubInv) { unsubInv(); unsubInv = null; }
    spaceId = null;
    encLoaded = false;
    syncKeyB64 = null;
    window.__storageKeyState = "";
    window.__storageUser = null;
    if (window.__storageResetData) await window.__storageResetData();
  }

  document.getElementById("loginBtn").addEventListener("click", signIn);
  document.getElementById("joinBtn").addEventListener("click", async () => {
    if (!auth.currentUser) { await signIn(); return; }
    try { await enterSpace(auth.currentUser, "join"); }
    catch (e) { status("Join failed: " + (e.code || e.message)); }
  });
  document.getElementById("createSpaceBtn").addEventListener("click", async () => {
    if (!auth.currentUser) { await signIn(); return; }
    try { await enterSpace(auth.currentUser, "create"); }
    catch (e) { status("Create failed: " + (e.code || e.message)); }
  });
  // Switch account: sign out, clear the previous account's data from the
  // screen, then sign in again with the account chooser. The shared space
  // itself is untouched; the new account joins it once via invite code.
  document.getElementById("switchBtn").addEventListener("click", async () => {
    await authMod.signOut(auth);
    await leaveSpace();
    setAuthState("out");
    await signIn();
  });
  document.getElementById("logoutBtn").addEventListener("click", async () => {
    await authMod.signOut(auth);
    location.reload(); // clear inventory/live state from memory too
  });

  // Complete a redirect sign-in (popup-blocked fallback) on load.
  try {
    const cred = await authMod.getRedirectResult(auth);
    if (cred?.user) await enterSpace(cred.user, "auto");
  } catch (e) {
    status("Sign-in failed: " + (e.code || e.message));
  }

  // Auto-restore: persisted session + space come back without any tap.
  authMod.onAuthStateChanged(auth, async (user) => {
    if (user) {
      if (!spaceId && window.__storageAuth?.state !== "needInvite") {
        try { await enterSpace(user, "auto"); }
        catch (e) { status("Sign-in failed: " + (e.code || e.message)); }
      }
    } else if (!entering) {
      setAuthState("out");
    }
  });
} catch (e) {
  // Offline or Firebase unreachable: app stays read-only from data.json.
}
