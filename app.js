
(() => {
  "use strict";

  // --------------------------------------------------
  // CONFIGURATION
  // --------------------------------------------------

  const BASE_URL = "https://ambu-lance.vercel.app";

  const API_URL = `${BASE_URL}/driver/emergencies`;
  const COMPLETE_API_URL = `${BASE_URL}/driver/emergency`;

  // Must match DRIVER_SECRET in your server environment.
  const DRIVER_KEY = "524ccbbbac0b40a7fd55397c381fe55c1aa3f65e681b11efd424b4ffd4bdc1b7";

  const POLLING_INTERVAL = 5000;

  const $ = id => document.getElementById(id);

  // --------------------------------------------------
  // APPLICATION STATE
  // --------------------------------------------------

  let emergencies = [];
  let loading = true;
  let ringing = false;
  let initialFetchDone = false;

  let requestInProgress = false;
  let seenRequests = new Set();
  let audioNeedsGesture = false;

  let activeEmergency = null;
  let driverLocation = null;
  let gpsAccuracy = null;
  let destination = null;

  let watchId = null;
  let accuracyTimeout = null;
  let bestPosition = null;
  let settled = false;

  let routeCoordinates = [];
  let roadDistance = null;
  let roadDuration = null;
  let nextInstruction = "";

  let routeRequestInProgress = false;
  let lastRouteOrigin = null;
  let lastRouteRequestTime = 0;

  let map = null;
  let driverMarker = null;
  let destinationMarker = null;
  let routeLine = null;

  let routeFitDone = false;
  let pollingTimer = null;

  let backgroundServiceActive = false;

  const notifiedEmergencyKeys = new Set();

  const audio = $("emergencyAudio");

  // --------------------------------------------------
  // TOAST
  // --------------------------------------------------

  function toast(message) {
    const el = $("toast");

    el.textContent = message;
    el.classList.remove("hidden");

    clearTimeout(toast.timer);

    toast.timer = setTimeout(() => {
      el.classList.add("hidden");
    }, 3500);
  }

  // --------------------------------------------------
  // EMERGENCY IDENTIFICATION
  // --------------------------------------------------

  function getEmergencyKey(item) {
    if (item.id !== undefined && item.id !== null) {
      return String(item.id);
    }

    return `${item.phone}|${item.location}|${item.created_at ?? ""}`;
  }

  // --------------------------------------------------
  // NATIVE NOTIFICATIONS
  // --------------------------------------------------

  function postNativeEmergencyAlert(item) {
    const bridge = window.WebToApk;

    if (!item || !bridge || typeof bridge.notify !== "function") {
      return false;
    }

    const key = getEmergencyKey(item);

    if (notifiedEmergencyKeys.has(key)) {
      return true;
    }

    const options = {
      title: "NEW AMBULANCE REQUEST",
      body: "An emergency request is waiting. Open the driver app to respond.",
      bigText: "A new ambulance request has been received. Open the Ambulance Driver app to view the pickup details and respond.",
      channel: "urgent",
      tag: "ambulance-emergency-" + key.slice(0, 80),
      sound: "/emergency-alert.mp3",
      openApp: true,
      color: "#B42318",
      actions: [
        {
          id: "open",
          label: "Open request"
        }
      ]
    };

    try {
      const posted = bridge.notify(JSON.stringify(options));

      if (posted) {
        notifiedEmergencyKeys.add(key);
      } else {
        console.warn("Native emergency notification was not accepted.");
      }

      return !!posted;

    } catch (error) {
      console.warn("Could not post native emergency notification:", error);
      return false;
    }
  }

  // --------------------------------------------------
  // ALARM
  // --------------------------------------------------

  function startAlarm(item) {
    if (item) {
      postNativeEmergencyAlert(item);
    }

    if (ringing) return;

    ringing = true;

    $("alarmContainer").classList.remove("hidden");

    audio.loop = true;
    audio.volume = 1;

    const playPromise = audio.play();

    if (playPromise && typeof playPromise.catch === "function") {
      playPromise.catch(() => {
        audioNeedsGesture = true;

        $("enableSoundButton").classList.remove("hidden");
      });
    }
  }

  function stopAlarm() {
    ringing = false;

    $("alarmContainer").classList.add("hidden");

    audio.pause();

    try {
      audio.currentTime = 0;
    } catch (e) {}
  }

  // --------------------------------------------------
  // BACKGROUND MONITORING
  // --------------------------------------------------

  function setBackgroundStatus(message) {
    const status = $("backgroundStatus");

    if (status) {
      status.textContent = message;
    }
  }

  function parseBridgeJson(value) {
    if (typeof value !== "string") {
      return value || {};
    }

    try {
      return JSON.parse(value);
    } catch (_) {
      return {};
    }
  }

  async function requestNativeNotificationPermission() {
    if (
      window.AppMint &&
      typeof AppMint.enableNotifications === "function"
    ) {
      const result = await AppMint.enableNotifications();

      return result && result.state === "granted";
    }

    const bridge = window.WebToApk;

    if (
      bridge &&
      typeof bridge.getNotificationPermission === "function"
    ) {
      const state = bridge.getNotificationPermission();

      if (state === "granted") return true;

      if (
        state === "default" &&
        window.Notification &&
        Notification.requestPermission
      ) {
        return (await Notification.requestPermission()) === "granted";
      }

      return false;
    }

    if (
      window.Notification &&
      Notification.requestPermission
    ) {
      return (await Notification.requestPermission()) === "granted";
    }

    return false;
  }

  function startNativeBackgroundService() {
    const bridge = window.WebToApk;

    if (
      !bridge ||
      typeof bridge.startBackgroundService !== "function"
    ) {
      return {
        ok: false,
        reason: "not_enabled"
      };
    }

    try {
      const raw = bridge.startBackgroundService(
        JSON.stringify({
          title: "Ambulance driver monitoring",
          text: "Checking for emergency requests",
          stopLabel: "Stop monitoring",
          keepAfterSwipe: false
        })
      );

      return parseBridgeJson(raw);

    } catch (error) {
      return {
        ok: false,
        reason: error && error.message
          ? error.message
          : "unknown_error"
      };
    }
  }

  async function enableBackgroundAlerts() {
    const button = $("enableBackgroundButton");

    button.disabled = true;
    button.textContent = "ENABLING...";

    const permissionPromise = requestNativeNotificationPermission();

    const serviceResult = startNativeBackgroundService();

    const notificationsGranted = await permissionPromise.catch(() => false);

    if (!serviceResult.ok) {
      const reason = serviceResult.reason || "unknown_error";

      if (reason === "not_enabled") {
        setBackgroundStatus(
          "This APK was not built with Keep running in background enabled. Rebuild it with that option switched on."
        );

      } else if (reason === "type_not_declared") {
        setBackgroundStatus(
          "The background service type was not selected in the APK build settings."
        );

      } else {
        setBackgroundStatus(
          "Android could not start background monitoring: " + reason
        );
      }

      toast("Background monitoring could not be started.");

      button.disabled = false;
      button.textContent = "RETRY BACKGROUND ALERTS";

      return;
    }

    backgroundServiceActive = true;

    if (!notificationsGranted) {
      setBackgroundStatus(
        "Background service started, but Android notifications are not enabled. Allow notifications in Android settings."
      );

      toast("Enable Android notifications to receive request alerts.");

    } else {
      setBackgroundStatus(
        "Background monitoring is active. The app checks for requests while it remains in the background."
      );

      toast("Background monitoring enabled.");
    }

    button.textContent = "BACKGROUND MONITORING ACTIVE";
    button.disabled = false;
  }

  function requestFullScreenAlertPermission() {
    const bridge = window.WebToApk;

    if (
      !bridge ||
      typeof bridge.canOpenAppAtTime !== "function" ||
      typeof bridge.requestOpenAppPermission !== "function"
    ) {
      toast(
        "Full-screen alerts require Reminders to be enabled in the APK build settings."
      );

      return;
    }

    if (bridge.canOpenAppAtTime() === "granted") {
      setBackgroundStatus(
        "Android allows full-screen emergency alerts for this app."
      );

      toast("Full-screen alert permission is already allowed.");

      return;
    }

    const opened = bridge.requestOpenAppPermission();

    if (opened) {
      setBackgroundStatus(
        "Allow full-screen notifications in Android settings, then return to this app."
      );

    } else {
      toast(
        "Open Android Settings > Apps > Ambulance > Notifications and allow full-screen notifications if available."
      );
    }
  }

  // --------------------------------------------------
  // BACKGROUND EVENTS
  // --------------------------------------------------

  window.addEventListener("appmint:background-service", event => {
    const detail = event.detail || {};

    if (detail.state === "running") {
      backgroundServiceActive = true;

      setBackgroundStatus(
        "Background monitoring is active. Android is keeping the monitoring service running."
      );

      $("enableBackgroundButton").textContent =
        "BACKGROUND MONITORING ACTIVE";

    } else if (
      detail.state === "stopped" ||
      detail.state === "failed" ||
      detail.state === "not_restarted"
    ) {
      backgroundServiceActive = false;

      setBackgroundStatus(
        "Background monitoring stopped: " +
        (detail.reason || detail.state)
      );

      $("enableBackgroundButton").textContent =
        "ENABLE BACKGROUND ALERTS";
    }
  });

  window.addEventListener("appmint:notification-action", event => {
    if (event.detail && event.detail.actionId === "open") {
      showDashboard();

      fetchEmergencies(true);
    }
  });

  // --------------------------------------------------
  // FETCH ACTIVE EMERGENCIES
  // POST /driver/emergencies
  // DRIVER SECRET SENT IN HEADER
  // --------------------------------------------------

  async function fetchEmergencies(showLoading = false) {
    if (requestInProgress) return;

    requestInProgress = true;

    if (showLoading) {
      loading = true;

      $("loadingContainer").classList.remove("hidden");

      $("refreshButton").disabled = true;
      $("refreshButton").textContent = "Loading...";
    }

    try {
      const response = await fetch(API_URL, {
        method: "POST",

        headers: {
          "Content-Type": "application/json",
          "Accept": "application/json",
          "X-Driver-Key": DRIVER_KEY
        }
      });

      const responseText = await response.text();

      let data;

      try {
        data = JSON.parse(responseText);
      } catch {
        throw new Error("The backend returned invalid JSON.");
      }

      if (!response.ok) {
        throw new Error(
          data.error ||
          data.message ||
          "Unable to retrieve emergency requests."
        );
      }

      if (!Array.isArray(data.emergencies)) {
        throw new Error("Invalid emergency data received from server.");
      }

      emergencies = data.emergencies;

      if (!initialFetchDone) {
        initialFetchDone = true;

        emergencies.forEach(item => {
          seenRequests.add(getEmergencyKey(item));
        });

        if (emergencies.length > 0) {
          startAlarm(emergencies[0]);
        }

      } else {
        const newRequests = [];

        emergencies.forEach(item => {
          const key = getEmergencyKey(item);

          if (!seenRequests.has(key)) {
            seenRequests.add(key);

            newRequests.push(item);

            console.log("New emergency request detected:", key);
          }
        });

        if (newRequests.length > 0) {
          newRequests.forEach(item => {
            postNativeEmergencyAlert(item);
          });

          startAlarm(newRequests[0]);
        }
      }

      $("fetchError").classList.add("hidden");

      renderEmergencies();

    } catch (error) {
      console.error("Emergency retrieval failed:", error);

      if (showLoading) {
        $("fetchError").textContent =
          error.message || "Could not retrieve emergency requests.";

        $("fetchError").classList.remove("hidden");
      }

    } finally {
      requestInProgress = false;

      if (showLoading) {
        loading = false;

        $("loadingContainer").classList.add("hidden");

        $("refreshButton").disabled = false;
        $("refreshButton").textContent = "Refresh Requests";
      }
    }
  }

  // --------------------------------------------------
  // RENDER EMERGENCIES
  // --------------------------------------------------

  function renderEmergencies() {
    const list = $("emergencyList");

    list.innerHTML = "";

    if (!emergencies.length) {
      list.innerHTML =
        '<p class="empty-text">No emergency requests available.</p>';

      return;
    }

    emergencies.forEach((item, index) => {
      const card = document.createElement("article");

      card.className = "card";

      const info = document.createElement("div");

      info.className = "card-information";

      const num = document.createElement("div");

      num.className = "request-number";
      num.textContent = `Emergency #${index + 1}`;

      const phone = document.createElement("div");

      phone.className = "phone";
      phone.textContent = item.phone ?? "";

      const coords = document.createElement("div");

      coords.className = "coordinates";
      coords.textContent = item.location ?? "";

      info.append(num, phone, coords);

      const button = document.createElement("button");

      button.className = "locate-button";
      button.textContent = "Locate";

      button.addEventListener("click", () => {
        locateEmergency(item);
      });

      card.append(info, button);

      list.append(card);
    });
  }

  // --------------------------------------------------
  // COORDINATES AND DISTANCE
  // --------------------------------------------------

  function parseCoordinates(value) {
    const parts = String(value || "").split(",");

    if (parts.length !== 2) return null;

    const latitude = Number(parts[0].trim());
    const longitude = Number(parts[1].trim());

    if (
      !Number.isFinite(latitude) ||
      !Number.isFinite(longitude) ||
      latitude < -90 ||
      latitude > 90 ||
      longitude < -180 ||
      longitude > 180
    ) {
      return null;
    }

    return {
      latitude,
      longitude
    };
  }

  function calculateDistance(a, b) {
    const radius = 6371000;

    const rad = d => d * Math.PI / 180;

    const latDiff = rad(b.latitude - a.latitude);
    const lonDiff = rad(b.longitude - a.longitude);

    const value =
      Math.sin(latDiff / 2) ** 2 +
      Math.cos(rad(a.latitude)) *
      Math.cos(rad(b.latitude)) *
      Math.sin(lonDiff / 2) ** 2;

    return radius * 2 * Math.atan2(
      Math.sqrt(value),
      Math.sqrt(1 - value)
    );
  }

  function formatDistance(distance) {
    return distance < 1000
      ? `${Math.round(distance)} m`
      : `${(distance / 1000).toFixed(2)} km`;
  }

  function formatDuration(seconds) {
    const minutes = Math.ceil(seconds / 60);

    if (minutes < 60) {
      return `${minutes} min`;
    }

    return `${Math.floor(minutes / 60)} hr ${minutes % 60} min`;
  }

  // --------------------------------------------------
  // ROAD INSTRUCTIONS
  // --------------------------------------------------

  function getInstruction(step) {
    const type = step.maneuver.type;
    const modifier = step.maneuver.modifier || "";

    const road = step.name
      ? ` onto ${step.name}`
      : "";

    if (type === "arrive") {
      return "You are approaching the destination";
    }

    if (type === "depart") {
      return `Head ${modifier || "straight"}${road}`;
    }

    if (type === "roundabout" || type === "rotary") {
      return `Enter the roundabout${road}`;
    }

    if (type === "merge") {
      return `Merge ${modifier}${road}`;
    }

    if (type === "fork") {
      return `Keep ${modifier}${road}`;
    }

    if (type === "continue" || type === "new name") {
      return `Continue${road}`;
    }

    if (type === "turn" || type === "end of road") {
      return `Turn ${modifier || "ahead"}${road}`;
    }

    return `Continue${road}`;
  }

  // --------------------------------------------------
  // DASHBOARD NAVIGATION
  // --------------------------------------------------

  function showDashboard() {
    stopTracking();

    $("navigationScreen").classList.add("hidden");

    $("dashboardScreen").classList.remove("hidden");

    setTimeout(() => {
      if (pollingTimer === null) {
        startPolling();
      }
    }, 0);
  }

  // --------------------------------------------------
  // LOCATE EMERGENCY
  // --------------------------------------------------

  function locateEmergency(item) {
    activeEmergency = item;

    destination = parseCoordinates(item.location);

    $("dashboardScreen").classList.add("hidden");

    $("navigationScreen").classList.remove("hidden");

    $("patientContact").textContent =
      `Patient contact: ${item.phone || ""}`;

    $("callButton").href = item.phone
      ? `tel:${item.phone}`
      : "#";

    $("routeMetrics").classList.add("hidden");

    $("routeError").classList.add("hidden");

    $("mapLoading").classList.remove("hidden");

    $("mapLoading").innerHTML =
      '<div class="spinner"></div>' +
      '<span>Acquiring accurate GPS location...</span>' +
      '<small>This may take a few seconds.</small>';

    if (!destination) {
      showLocationError("Invalid emergency coordinates.");

      return;
    }

    initDriverMap();

    startTracking();
  }

  // --------------------------------------------------
  // MAP INITIALISATION
  // --------------------------------------------------

  function initDriverMap() {
    if (!window.L) return;

    if (!map) {
      map = L.map("driverMap").setView(
        [destination.latitude, destination.longitude],
        14
      );

      L.tileLayer(
        "https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png",
        {
          maxZoom: 19,

          attribution:
            '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors'
        }
      ).addTo(map);

    } else {
      map.invalidateSize();

      map.setView(
        [destination.latitude, destination.longitude],
        14
      );
    }

    if (destinationMarker) {
      destinationMarker.remove();
    }

    destinationMarker = L.marker([
      destination.latitude,
      destination.longitude
    ])
      .addTo(map)
      .bindPopup(
        `Emergency Location<br>Contact: ${activeEmergency.phone || ""}`
      );

    if (driverMarker) {
      driverMarker.remove();

      driverMarker = null;
    }

    if (routeLine) {
      routeLine.remove();

      routeLine = null;
    }

    routeFitDone = false;
  }

  // --------------------------------------------------
  // LOCATION ERROR
  // --------------------------------------------------

  function showLocationError(message) {
    $("mapLoading").innerHTML =
      `<strong>Location unavailable</strong>` +
      `<span>${message}</span>` +
      `<button id="locationBackError" class="back-button">Go Back</button>`;

    $("locationBackError").addEventListener("click", showDashboard);
  }

  // --------------------------------------------------
  // DRIVER GPS TRACKING
  // --------------------------------------------------

  function startTracking() {
    if (!navigator.geolocation) {
      showLocationError(
        "This browser does not support location services."
      );

      return;
    }

    let active = true;

    settled = false;
    bestPosition = null;

    watchId = navigator.geolocation.watchPosition(
      position => {
        if (!active) return;

        const accuracy = position.coords.accuracy;

        if (accuracy == null) return;

        if (
          !bestPosition ||
          accuracy < bestPosition.coords.accuracy
        ) {
          bestPosition = position;
        }

        driverLocation = {
          latitude: position.coords.latitude,
          longitude: position.coords.longitude
        };

        gpsAccuracy = accuracy;

        updateDriverMarker();

        updateGpsStatus();

        if (accuracy <= 25 && !settled) {
          settled = true;

          clearTimeout(accuracyTimeout);

          $("mapLoading").classList.add("hidden");
        }

        requestRoadRoute();
      },

      error => {
        if (!active) return;

        const message =
          error.code === 1
            ? "Location permission is required."
            : error.code === 2
              ? "Unable to obtain a GPS position. Check that location services are enabled."
              : "Location request timed out.";

        if (!bestPosition) {
          showLocationError(message);
        }
      },

      {
        enableHighAccuracy: true,
        maximumAge: 0,
        timeout: 20000
      }
    );

    accuracyTimeout = setTimeout(() => {
      if (!active || settled) return;

      settled = true;

      if (bestPosition) {
        driverLocation = {
          latitude: bestPosition.coords.latitude,
          longitude: bestPosition.coords.longitude
        };

        gpsAccuracy = bestPosition.coords.accuracy;

        updateDriverMarker();

        updateGpsStatus();

        $("mapLoading").classList.add("hidden");

        requestRoadRoute();

      } else {
        showLocationError(
          "Unable to obtain a GPS position. Check that location services are enabled and try again."
        );
      }
    }, 20000);

    trackingCleanup = () => {
      active = false;
    };
  }

  let trackingCleanup = null;

  // --------------------------------------------------
  // STOP GPS TRACKING
  // --------------------------------------------------

  function stopTracking() {
    if (trackingCleanup) {
      trackingCleanup();

      trackingCleanup = null;
    }

    if (watchId !== null) {
      navigator.geolocation.clearWatch(watchId);

      watchId = null;
    }

    clearTimeout(accuracyTimeout);

    accuracyTimeout = null;

    if (map) {
      map.remove();

      map = null;

      driverMarker = null;
      destinationMarker = null;
      routeLine = null;
    }

    driverLocation = null;
    gpsAccuracy = null;
    destination = null;
    bestPosition = null;
    settled = false;

    routeFitDone = false;

    routeRequestInProgress = false;

    lastRouteOrigin = null;
    lastRouteRequestTime = 0;
  }

  // --------------------------------------------------
  // DRIVER MARKER
  // --------------------------------------------------

  function updateDriverMarker() {
    if (!map || !driverLocation) return;

    const latlng = [
      driverLocation.latitude,
      driverLocation.longitude
    ];

    if (!driverMarker) {
      driverMarker = L.marker(
        latlng,
        {
          title: "Ambulance"
        }
      )
        .addTo(map)
        .bindPopup("Ambulance — Current driver position");

    } else {
      driverMarker.setLatLng(latlng);
    }

    if (destinationMarker) {
      const bounds = L.latLngBounds([
        latlng,
        [
          destination.latitude,
          destination.longitude
        ]
      ]);

      map.fitBounds(bounds, {
        paddingTopLeft: [40, 40],
        paddingBottomRight: [40, 40],
        maxZoom: 16
      });
    }
  }

  // --------------------------------------------------
  // GPS STATUS
  // --------------------------------------------------

  function updateGpsStatus() {
    if (gpsAccuracy == null) return;

    $("gpsAccuracy").textContent =
      `GPS accuracy: approximately ${Math.round(gpsAccuracy)} metres`;

    $("gpsAccuracy").classList.remove("hidden");

    $("gpsWarning").classList.toggle(
      "hidden",
      gpsAccuracy <= 50
    );

    const directDistance =
      driverLocation && destination
        ? calculateDistance(driverLocation, destination)
        : null;

    $("arrivedMessage").classList.toggle(
      "hidden",
      !(
        directDistance !== null &&
        directDistance <= 50 &&
        gpsAccuracy <= 30
      )
    );
  }

  // --------------------------------------------------
  // ROAD ROUTING
  // --------------------------------------------------

  async function requestRoadRoute() {
    if (
      !driverLocation ||
      !destination ||
      routeRequestInProgress
    ) {
      return;
    }

    const now = Date.now();

    const previous = lastRouteOrigin;

    const moved = previous
      ? calculateDistance(previous, driverLocation)
      : Infinity;

    if (
      previous &&
      now - lastRouteRequestTime < 15000 &&
      moved < 30
    ) {
      return;
    }

    routeRequestInProgress = true;

    lastRouteOrigin = {
      ...driverLocation
    };

    lastRouteRequestTime = Date.now();

    $("routeLoading").classList.remove("hidden");

    try {
      const url =
        `https://router.project-osrm.org/route/v1/driving/` +
        `${driverLocation.longitude},${driverLocation.latitude};` +
        `${destination.longitude},${destination.latitude}` +
        `?overview=full&geometries=geojson&steps=true`;

      const response = await fetch(url);

      if (!response.ok) {
        throw new Error("Road routing service unavailable.");
      }

      const data = await response.json();

      if (
        data.code !== "Ok" ||
        !data.routes ||
        !data.routes.length
      ) {
        throw new Error(
          "No road route could be found to this destination."
        );
      }

      const route = data.routes[0];

      routeCoordinates = route.geometry.coordinates.map(
        ([longitude, latitude]) => [
          latitude,
          longitude
        ]
      );

      roadDistance = route.distance;
      roadDuration = route.duration;

      const steps = route.legs[0]?.steps ?? [];

      const nextStep =
        steps.find(step => step.maneuver.type !== "depart") ??
        steps[0];

      nextInstruction = nextStep
        ? getInstruction(nextStep)
        : "Follow the displayed route";

      $("roadDistance").textContent =
        formatDistance(roadDistance);

      $("roadEta").textContent =
        `Estimated travel time: ${formatDuration(roadDuration ?? 0)}`;

      $("nextInstruction").textContent = nextInstruction;

      $("routeMetrics").classList.remove("hidden");

      $("routeError").classList.add("hidden");

      if (map) {
        if (routeLine) {
          routeLine.remove();
        }

        routeLine = L.polyline(
          routeCoordinates,
          {
            color: "#00D084",
            weight: 5
          }
        ).addTo(map);

        const bounds = L.latLngBounds(routeCoordinates);

        if (driverLocation) {
          bounds.extend([
            driverLocation.latitude,
            driverLocation.longitude
          ]);
        }

        bounds.extend([
          destination.latitude,
          destination.longitude
        ]);

        if (!routeFitDone) {
          map.fitBounds(bounds, {
            padding: [45, 45]
          });

          routeFitDone = true;
        }
      }

    } catch (error) {
      console.error("Road routing error:", error);

      $("routeError").textContent =
        error.message || "Unable to calculate road route.";

      $("routeError").classList.remove("hidden");

    } finally {
      $("routeLoading").classList.add("hidden");

      routeRequestInProgress = false;
    }
  }

  // --------------------------------------------------
  // COMPLETE MISSION
  // DELETE /driver/emergency
  // DRIVER SECRET SENT IN HEADER
  // --------------------------------------------------
// --------------------------------------------------
// COMPLETE MISSION
// DELETE /driver/emergency
// DRIVER SECRET SENT IN HEADER
// --------------------------------------------------
// --------------------------------------------------
// COMPLETE MISSION
// DELETE /driver/emergency
// DRIVER SECRET SENT IN HEADER
// --------------------------------------------------

async function completeMission() {
    if (
        !activeEmergency?.phone ||
        !activeEmergency?.location
    ) {
        toast(
            "The emergency phone number or location is missing."
        );

        return;
    }

    const button = $("completeButton");

    button.disabled = true;
    button.textContent = "Completing...";

    try {
        const response = await fetch(COMPLETE_API_URL, {
            method: "DELETE",

            headers: {
                "Content-Type": "application/json",
                "Accept": "application/json",
                "X-Driver-Key": DRIVER_KEY
            },

            body: JSON.stringify({
                phone: activeEmergency.phone,
                location: activeEmergency.location
            })
        });

        const responseText = await response.text();

        let data;

        try {
            data = JSON.parse(responseText);
        } catch {
            throw new Error(
                "The server returned an invalid response."
            );
        }

        if (!response.ok) {
            throw new Error(
                data.error ||
                data.message ||
                "Failed to complete the mission."
            );
        }

        toast(
            data.message ||
            "The emergency request has been removed successfully."
        );

        activeEmergency = null;

        await fetchEmergencies(true);

        showDashboard();

    } catch (error) {
        console.error(
            "Mission completion failed:",
            error
        );

        toast(
            error.message ||
            "Unable to contact the server."
        );

    } finally {
        button.disabled = false;
        button.textContent = "Mission Complete";
    }
}
  // --------------------------------------------------
  // POLLING
  // --------------------------------------------------

  function startPolling() {
    if (pollingTimer !== null) return;

    fetchEmergencies(true);

    pollingTimer = setInterval(() => {
      fetchEmergencies(false);
    }, POLLING_INTERVAL);
  }

  // --------------------------------------------------
  // EVENT LISTENERS
  // --------------------------------------------------

  $("dismissButton").addEventListener(
    "click",
    stopAlarm
  );

  $("enableSoundButton").addEventListener(
    "click",
    async () => {
      try {
        await audio.play();

        audioNeedsGesture = false;

        $("enableSoundButton").classList.add("hidden");

      } catch (error) {
        toast("The browser could not start the alarm audio.");
      }
    }
  );

  $("refreshButton").addEventListener(
    "click",
    () => fetchEmergencies(true)
  );

  $("enableBackgroundButton").addEventListener(
    "click",
    enableBackgroundAlerts
  );

  $("fullScreenButton").addEventListener(
    "click",
    requestFullScreenAlertPermission
  );

  document.addEventListener(
    "visibilitychange",
    () => {
      if (!document.hidden) {
        fetchEmergencies(false);

        const bridge = window.WebToApk;

        if (
          bridge &&
          typeof bridge.isBackgroundServiceRunning === "function"
        ) {
          backgroundServiceActive =
            bridge.isBackgroundServiceRunning();

          if (backgroundServiceActive) {
            setBackgroundStatus(
              "Background monitoring is active."
            );
          }
        }
      }
    }
  );

  $("backButton").addEventListener(
    "click",
    () => {
      activeEmergency = null;

      showDashboard();
    }
  );

  $("callButton").addEventListener(
    "click",
    event => {
      if (
        !$("callButton").href ||
        $("callButton").getAttribute("href") === "#"
      ) {
        event.preventDefault();

        toast(
          "There is no contact number available for this emergency."
        );
      }
    }
  );

  $("completeButton").addEventListener(
    "click",
    () => {
      if (
        confirm(
          "Complete Mission?\n\n" +
          "Are you sure that this emergency has been attended to and should be removed from the requests list?"
        )
      ) {
        completeMission();
      }
    }
  );

  // --------------------------------------------------
  // START APPLICATION
  // --------------------------------------------------

  startPolling();

})();
