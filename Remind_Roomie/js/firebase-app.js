import { auth, db } from "./firebase-config.js";
import { createHouseholdCloud } from "./firebase-household.js";
import { offerLegacyImport, syncAccountCalendar } from "./legacy-import.js";
import { onAuthStateChanged, signOut, updateProfile } from "https://www.gstatic.com/firebasejs/12.5.0/firebase-auth.js";
import { doc, getDoc, onSnapshot } from "https://www.gstatic.com/firebasejs/12.5.0/firebase-firestore.js";

// function reportError(error) {
//   console.error("Could not synchronize household data.", error);
function reportError(error) {
  console.group("FIREBASE PERMISSION DEBUG");
  console.error("Error code:", error.code);
  console.error("Error message:", error.message);
  console.error("Full error:", error);
  console.trace("Where the error was reported");
  console.groupEnd();
  let notice = document.getElementById("appStatus");
  if (!notice) {
    notice = document.createElement("p");
    notice.id = "appStatus";
    notice.className = "app-status";
    notice.setAttribute("role", "alert");
    document.body.prepend(notice);
  }
  notice.textContent = error.code === "permission-denied"
    ? "Access to your household was denied. Check your household membership and the deployed Firestore rules for this Firebase project, then reload."
    : "Household data could not be synchronized. Check your connection and reload to retry.";
}

function stopCloud() {
  window.roomieCloud?.stop.forEach(unsubscribe => unsubscribe());
  window.roomieCloud = null;
}

// Only the Settings page has a sign-out button, so other pages skip this
document.getElementById("signOutButton")?.addEventListener("click", async () => {
  try {
    await signOut(auth);
  } catch (error) {
    reportError(error);
  }
});

// The existing renderers wait for authentication before reading household state.
window.roomieHouseholdReady = new Promise(resolve => {
  let generation = 0;
  onAuthStateChanged(auth, async user => {
    const currentGeneration = ++generation;
    stopCloud();
    if (!user) {
      resolve(null);
      window.location.replace("login.html");
      return;
    }
    try {
      const profileRef = doc(db, "users", user.uid);
      const profileSnapshot = await getDoc(profileRef);
      if (currentGeneration !== generation) return;
      const profile = profileSnapshot.data();
      if (!profileSnapshot.exists() || typeof profile?.householdId !== "string" || !profile.householdId) {
        resolve(null);
        window.location.replace("login.html");
        return;
      }
      const householdSnapshot = await getDoc(doc(db, "households", profile.householdId));
      if (currentGeneration !== generation) return;
      if (!householdSnapshot.exists()) throw new Error("Your household could not be found.");

      const name = profile.displayName || user.displayName || "Roommate";
      if (user.displayName !== name) {
        updateProfile(user, { displayName: name }).catch(error => {
          console.warn("Could not synchronize the account display name.", error);
        });
      }
      const data = window.householdData;
      data.user = { name, initials: name.charAt(0).toUpperCase(), greeting: "Welcome back!" };
      data.family = [{ id: user.uid, name, role: "You", initials: data.user.initials }];
      data.tasks = [];
      data.calendar = { personal: [], housemates: [], shared: [] };
      const cloud = createHouseholdCloud(profile.householdId, user, reportError, householdSnapshot.data().createdBy);
      window.roomieCloud = cloud;
      cloud.stop.push(onSnapshot(profileRef, { includeMetadataChanges: true }, snapshot => {
        if (currentGeneration !== generation || snapshot.metadata.fromCache ||
            snapshot.data()?.householdId === cloud.householdId) return;
        generation++;
        stopCloud();
        resolve(null);
        window.location.replace("login.html");
      }, reportError));
      const accountName = document.getElementById("accountName");
      if (accountName) accountName.textContent = name;
      try {
        await syncAccountCalendar(window.roomieCloud);
      } catch (error) {
        reportError(error);
      }
      if (currentGeneration !== generation) return;
      offerLegacyImport(window.roomieCloud);
      resolve(window.roomieCloud);
    } catch (error) {
      if (currentGeneration !== generation) return;
      reportError(error);
      resolve(null);
    }
  }, error => {
    stopCloud();
    reportError(error);
    resolve(null);
  });
});

window.addEventListener("pagehide", event => {
  if (!event.persisted) stopCloud();
});
