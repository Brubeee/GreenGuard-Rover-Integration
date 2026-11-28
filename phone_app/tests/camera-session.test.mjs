import test from "node:test";
import assert from "node:assert/strict";
import { CameraSession, mapCameraError } from "../camera-session.mjs";

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function makeTrack() {
  let stops = 0;
  const listeners = new Map();
  return {
    stop() { stops++; },
    addEventListener(type, listener) { listeners.set(type, listener); },
    get stops() { return stops; },
    end() { listeners.get("ended")?.(); },
  };
}

function makeStream(track = makeTrack()) {
  return { getTracks: () => [track], track };
}

function makeVideo(play = async () => {}) {
  return { srcObject: null, play };
}

test("unsupported camera API returns the gallery-recovery state without prompting", async () => {
  let requests = 0;
  const video = makeVideo();
  const session = new CameraSession({
    videoElement: video,
    getMediaDevices: () => undefined,
  });

  await assert.rejects(session.start(), (error) => mapCameraError(error) === "cameraUnavailable");
  assert.equal(requests, 0);
  assert.equal(video.srcObject, null);
  assert.equal(session.isActive, false);
});

test("permission, missing-device, busy-camera, and other API errors map to recovery messages", async () => {
  const cases = [
    ["NotAllowedError", "cameraPermissionDenied"],
    ["SecurityError", "cameraPermissionDenied"],
    ["NotFoundError", "cameraMissing"],
    ["OverconstrainedError", "cameraMissing"],
    ["NotReadableError", "cameraBusy"],
    ["UnknownError", "cameraStartFailure"],
  ];
  for (const [name, expected] of cases) {
    const session = new CameraSession({ getMediaDevices: () => ({
      async getUserMedia() { throw Object.assign(new Error(name), { name }); },
    }) });
    await assert.rejects(session.start(), (error) => mapCameraError(error) === expected, name);
    assert.equal(session.isActive, false, `${name} must leave no active stream`);
  }
});

test("user-started rear-camera stream previews and stops every track on close", async () => {
  const video = makeVideo();
  const stream = makeStream();
  let constraints;
  const session = new CameraSession({
    videoElement: video,
    getMediaDevices: () => ({ async getUserMedia(value) { constraints = value; return stream; } }),
  });

  const result = await session.start();
  assert.equal(result.stream, stream);
  assert.deepEqual(constraints, { audio: false, video: { facingMode: { ideal: "environment" } } });
  assert.equal(video.srcObject, stream);
  assert.equal(session.isActive, true);
  session.stop();
  assert.equal(stream.track.stops, 1);
  assert.equal(video.srcObject, null);
  assert.equal(session.isActive, false);
});

test("a stream arriving after close/cancel is stopped and never attached", async () => {
  const permission = deferred();
  const video = makeVideo();
  const stream = makeStream();
  const session = new CameraSession({
    videoElement: video,
    getMediaDevices: () => ({ getUserMedia: () => permission.promise }),
  });

  const opening = session.start();
  session.stop();
  permission.resolve(stream);

  await assert.rejects(opening, (error) => error.cancelled === true);
  assert.equal(stream.track.stops, 1);
  assert.equal(video.srcObject, null);
  assert.equal(session.isActive, false);
});

test("a newer request fences and stops the previous late stream", async () => {
  const firstPermission = deferred();
  const firstStream = makeStream();
  const secondStream = makeStream();
  const video = makeVideo();
  let requests = 0;
  const session = new CameraSession({
    videoElement: video,
    getMediaDevices: () => ({ getUserMedia: () => ++requests === 1 ? firstPermission.promise : Promise.resolve(secondStream) }),
  });

  const first = session.start();
  await session.start();
  firstPermission.resolve(firstStream);

  await assert.rejects(first, (error) => error.cancelled === true);
  assert.equal(firstStream.track.stops, 1);
  assert.equal(video.srcObject, secondStream);
  assert.equal(secondStream.track.stops, 0);
  session.stop();
  assert.equal(secondStream.track.stops, 1);
});

test("preview playback failure releases the stream and maps to a retryable start error", async () => {
  const stream = makeStream();
  const video = makeVideo(async () => { throw Object.assign(new Error("play blocked"), { name: "NotAllowedError" }); });
  let inactive = 0;
  const session = new CameraSession({
    videoElement: video,
    onInactive: () => { inactive++; },
    getMediaDevices: () => ({ async getUserMedia() { return stream; } }),
  });

  await assert.rejects(session.start(), (error) => mapCameraError(error) === "cameraStartFailure");
  assert.equal(stream.track.stops, 1);
  assert.equal(video.srcObject, null);
  assert.equal(session.isActive, false);
  assert.ok(inactive > 0);
});

test("late playback completion cannot detach or stop a replacement stream", async () => {
  const firstPlay = deferred();
  const firstStream = makeStream();
  const secondStream = makeStream();
  const firstActive = deferred();
  let requests = 0;
  let plays = 0;
  const video = makeVideo(() => ++plays === 1 ? firstPlay.promise : Promise.resolve());
  const session = new CameraSession({
    videoElement: video,
    onActive: (stream) => { if (stream === firstStream) firstActive.resolve(); },
    getMediaDevices: () => ({ async getUserMedia() { return ++requests === 1 ? firstStream : secondStream; } }),
  });

  const first = session.start();
  await firstActive.promise;
  await session.start();
  firstPlay.resolve();

  await assert.rejects(first, (error) => error.cancelled === true);
  assert.equal(firstStream.track.stops, 1);
  assert.equal(secondStream.track.stops, 0);
  assert.equal(video.srcObject, secondStream);
  session.stop();
});

test("an ended camera track closes only its own active session", async () => {
  const stream = makeStream();
  const video = makeVideo();
  const session = new CameraSession({
    videoElement: video,
    getMediaDevices: () => ({ async getUserMedia() { return stream; } }),
  });
  await session.start();
  stream.track.end();
  assert.equal(stream.track.stops, 1);
  assert.equal(video.srcObject, null);
  assert.equal(session.isActive, false);
});
