const CACHE_NAME = "greenguard-field-notebook-v26";
const SHELL = [
  "./",
  "./index.html",
  "./styles.css",
  "./app.js",
  "./rover-control.mjs",
  "./core.mjs",
  "./db.mjs",
  "./protocol.mjs",
  "./capture-workflow.mjs",
  "./capture-workflow-v3.mjs",
  "./capture-demo-v3.mjs",
  "./service-adapter.mjs",
  "./service-adapter-v3.mjs",
  "./service-adapter-web-bluetooth-v3.mjs",
  "./phone-ble-capture-bridge-v3.mjs",
  "./model-provider.mjs",
  "./plant-model.mjs",
  "./models/greenguard_best_classifier.onnx",
  "./models/metadata.json",
  "./vendor/onnxruntime-web/ort.min.mjs",
  "./vendor/onnxruntime-web/ort-wasm-simd-threaded.mjs",
  "./vendor/onnxruntime-web/ort-wasm-simd-threaded.wasm.part0",
  "./vendor/onnxruntime-web/ort-wasm-simd-threaded.wasm.part1",
  "./vendor/onnxruntime-web/ort-wasm-simd-threaded.wasm.part2",
  "./vendor/onnxruntime-web/ort-wasm-simd-threaded.wasm.part3",
  "./photo-normalize.mjs",
  "./protocol-v3.mjs",
  "./strings.mjs",
  "./draft-workflow.mjs",
  "./camera-session.mjs",
  "./manifest.webmanifest",
  "./icons/greenguard.svg",
  "./icons/greenguard-192.png",
  "./icons/greenguard-512.png",
];

self.addEventListener("install", (event) => {
  event.waitUntil(caches.open(CACHE_NAME).then(async (cache) => {
    await Promise.all(SHELL.map(async (path) => {
      // Bypass an older worker's exact-URL cache while it is still controlling
      // this page, then store the fresh response under the normal app URL.
      const url = new URL(path, self.location.href);
      url.searchParams.set("__precache", CACHE_NAME);
      const response = await fetch(url, { cache: "reload" });
      if (!response.ok) throw new Error(`Precache failed: ${path}`);
      await cache.put(path, response);
    }));
  }).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (event) => {
  event.waitUntil(caches.keys().then((names) => Promise.all(names.filter((name) => name.startsWith("greenguard-field-notebook-") && name !== CACHE_NAME).map((name) => caches.delete(name)))).then(() => self.clients.claim()));
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (request.mode === "navigate") {
    event.respondWith(fetch(request).catch(async () => (await caches.match("./index.html")) || (await caches.match("./"))));
    return;
  }
  event.respondWith(caches.match(request).then((cached) => cached || fetch(request).then((response) => {
    if (response.ok) caches.open(CACHE_NAME).then((cache) => cache.put(request, response.clone()));
    return response;
  })));
});
