// Google sign-in + invite-code shared space + Firestore sync of command-center
// state. Reuses Firebase project showcase-d37b9 and its existing rules:
// spaces/{sid}/items/{docId} (members), users/{uid}, invites/{code}.
// Live state: spaces/{sid}/items/storage-state {type:"storage-state"}.
// Private inventory (nodes/alerts/picks/files):
// spaces/{sid}/items/storage-inventory {type:"storage-inventory", json:"..."}.
// The public data.json is an empty shell with no account names, figures or
// file names — real data only loads here, after login, for space members.
// Invite codes are never logged or recorded anywhere else.
const firebaseConfig = {
  apiKey: "AIzaSyCrpjF8mFlvv2xFZPoA_WTrie7b-0NFeGA",
  authDomain: "showcase-d37b9.firebaseapp.com",
  projectId: "showcase-d37b9",
  storageBucket: "showcase-d37b9.firebasestorage.app",
  messagingSenderId: "81784845707",
  appId: "1:81784845707:web:3631a677d1649c60f32b8e"
};

const status = (msg) => { const el = document.getElementById("syncStatus"); if (el) el.textContent = msg; };

try {
  const [appMod, authMod, fsMod] = await Promise.all([
    import("https://www.gstatic.com/firebasejs/10.14.1/firebase-app.js"),
    import("https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js"),
    import("https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js")
  ]);
  const app = appMod.initializeApp(firebaseConfig);
  const auth = authMod.getAuth(app);
  const db = fsMod.getFirestore(app);
  let spaceId = null;
  let unsub = null;
  let unsubInv = null;
  let saveTimer = null;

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
        if (snap.exists() && snap.data().type === "storage-inventory" && window.__storageSetInventory) {
          try { window.__storageSetInventory(JSON.parse(snap.data().json)); } catch {}
        }
      },
      () => {}
    );
  }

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

  async function enterSpace(user) {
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
      if (invite) {
        const lookup = await fsMod.getDoc(fsMod.doc(db, "invites", invite));
        if (!lookup.exists()) throw new Error("invite-not-found");
        spaceId = lookup.data().spaceId;
        // Rules check users/{uid}.inviteCode when joining a space's members.
        await fsMod.setDoc(profileRef, { storageSpaceId: spaceId, inviteCode: invite, email: user.email || "" }, { merge: true });
        await fsMod.updateDoc(fsMod.doc(db, "spaces", spaceId), { members: fsMod.arrayUnion(user.uid) });
        inviteCode = invite;
      } else {
        const ref = fsMod.doc(fsMod.collection(db, "spaces"));
        spaceId = ref.id;
        inviteCode = newInviteCode();
        await fsMod.setDoc(ref, {
          members: [user.uid], createdBy: user.uid, inviteCode,
          app: "storage-command-center", createdAt: fsMod.serverTimestamp()
        });
        await fsMod.setDoc(fsMod.doc(db, "invites", inviteCode), { spaceId });
        await fsMod.setDoc(profileRef, { storageSpaceId: spaceId, inviteCode, email: user.email || "" }, { merge: true });
      }
    }
    window.__storageUser = user;
    status("✓ " + (user.email || "") + " · Invite / 邀請碼: " + inviteCode);
    document.getElementById("loginBtn").textContent = "⏻";
    subscribeState();
  }

  document.getElementById("loginBtn").addEventListener("click", async () => {
    if (auth.currentUser && spaceId) { await authMod.signOut(auth); location.reload(); return; }
    try {
      const cred = await authMod.signInWithPopup(auth, new authMod.GoogleAuthProvider());
      await enterSpace(cred.user);
    } catch (e) {
      status("Sign-in failed: " + (e.code || e.message));
    }
  });

  authMod.onAuthStateChanged(auth, async (user) => {
    if (user && !spaceId) {
      const profile = await fsMod.getDoc(fsMod.doc(db, "users", user.uid));
      if (profile.exists() && (profile.data().storageSpaceId || profile.data().spaceId)) await enterSpace(user);
    }
  });
} catch (e) {
  // Offline or Firebase unreachable: app stays read-only from data.json.
}
