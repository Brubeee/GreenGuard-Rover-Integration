const DEFAULT_CONSTRAINTS = {
  audio: false,
  video: { facingMode: { ideal: "environment" } },
};

function cancelledError() {
  const error = new Error("Camera request was cancelled.");
  error.name = "AbortError";
  error.cancelled = true;
  return error;
}

export function mapCameraError(error) {
  if (!error) return "cameraStartFailure";
  if (error.code === "cameraUnavailable") return "cameraUnavailable";
  if (error.name === "NotAllowedError" || error.name === "SecurityError") return "cameraPermissionDenied";
  if (error.name === "NotFoundError" || error.name === "OverconstrainedError") return "cameraMissing";
  if (error.name === "NotReadableError") return "cameraBusy";
  return "cameraStartFailure";
}

export function stopStreamTracks(stream) {
  let tracks;
  try {
    tracks = typeof stream?.getTracks === "function" ? stream.getTracks() : [];
  } catch {
    return;
  }

  for (const track of tracks) {
    try { track?.stop?.(); } catch { /* Stop the remaining tracks even if one fails. */ }
  }
}

/** Owns one user-started manual camera stream and fences late permission results. */
export class CameraSession {
  constructor({
    videoElement = null,
    onActive = null,
    onInactive = null,
    getMediaDevices = () => globalThis.navigator?.mediaDevices,
    constraints = DEFAULT_CONSTRAINTS,
  } = {}) {
    this.videoElement = videoElement;
    this.onActive = onActive;
    this.onInactive = onInactive;
    this.getMediaDevices = getMediaDevices;
    this.constraints = constraints;
    this.stream = null;
    this.sessionToken = 0;
    this.isStarting = false;
  }

  get isActive() {
    return Boolean(this.stream);
  }

  _video() {
    return typeof this.videoElement === "function" ? this.videoElement() : this.videoElement;
  }

  _detach(stream) {
    const video = this._video();
    if (video && video.srcObject === stream) video.srcObject = null;
  }

  _releaseCurrent({ notify = true } = {}) {
    const active = this.stream;
    this.stream = null;
    if (active) {
      this._detach(active);
      stopStreamTracks(active);
    }
    if (notify) this.onInactive?.();
  }

  async start({ constraints = this.constraints } = {}) {
    const token = ++this.sessionToken;
    this.isStarting = true;
    this._releaseCurrent();

    let mediaDevices;
    try { mediaDevices = this.getMediaDevices?.(); }
    catch { mediaDevices = null; }
    if (!mediaDevices || typeof mediaDevices.getUserMedia !== "function") {
      this.isStarting = false;
      this.onInactive?.();
      const error = new Error("Camera capture is unavailable in this browser or page.");
      error.code = "cameraUnavailable";
      throw error;
    }

    let stream;
    try {
      stream = await mediaDevices.getUserMedia(constraints);
    } catch (error) {
      if (token !== this.sessionToken) throw cancelledError();
      this.isStarting = false;
      this._releaseCurrent();
      throw error;
    }

    if (token !== this.sessionToken) {
      stopStreamTracks(stream);
      throw cancelledError();
    }

    this.stream = stream;
    const video = this._video();
    if (video) video.srcObject = stream;
    try {
      this.onActive?.(stream);
      for (const track of stream.getTracks?.() ?? []) {
        track.addEventListener?.("ended", () => {
          if (this.sessionToken === token && this.stream === stream) this.stop();
        }, { once: true });
      }
    } catch (error) {
      if (token === this.sessionToken && this.stream === stream) {
        this._releaseCurrent();
        this.isStarting = false;
      }
      throw error;
    }

    try {
      if (video && typeof video.play === "function") await video.play();
    } catch (playError) {
      if (token !== this.sessionToken) throw cancelledError();
      if (this.stream === stream) this._releaseCurrent();
      this.isStarting = false;
      const error = new Error(playError?.message || "Camera preview playback failed.");
      error.name = "CameraPlayError";
      error.cause = playError;
      throw error;
    }

    if (token !== this.sessionToken) throw cancelledError();

    this.isStarting = false;
    return { stream };
  }

  stop() {
    this.sessionToken++;
    this.isStarting = false;
    this._releaseCurrent();
  }
}
