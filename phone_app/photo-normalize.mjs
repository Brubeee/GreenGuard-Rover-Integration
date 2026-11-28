const DEFAULT_MESSAGES = Object.freeze({
  photoNotReady: "The camera image is not ready yet.",
  photoChooseSupported: "Choose a supported image file.",
  photoTooLarge: "Choose an image smaller than 25 MB.",
  photoOpenFailure: "The selected image could not be opened.",
  photoBrowserFailure: "The browser could not prepare this photo.",
});

/** Normalize a camera frame or image Blob to the notebook's metadata-free JPEG path. */
export async function normalizeImage(source, { message = (key) => DEFAULT_MESSAGES[key] ?? key } = {}) {
  let image;
  const VideoElement = globalThis.HTMLVideoElement;
  if (typeof VideoElement === "function" && source instanceof VideoElement) {
    if (!source.videoWidth || !source.videoHeight) throw new Error(message("photoNotReady"));
    image = source;
  } else {
    if (!(source instanceof Blob) || !source.type.startsWith("image/")) throw new Error(message("photoChooseSupported"));
    if (source.size > 25 * 1024 * 1024) throw new Error(message("photoTooLarge"));
    const browser = globalThis.window ?? globalThis;
    if (typeof browser.createImageBitmap === "function") {
      try { image = await browser.createImageBitmap(source, { imageOrientation: "from-image" }); }
      catch { image = await loadImage(source, message); }
    } else image = await loadImage(source, message);
  }
  const width = image.videoWidth || image.naturalWidth || image.width;
  const height = image.videoHeight || image.naturalHeight || image.height;
  if (!width || !height) throw new Error(message("photoOpenFailure"));
  const scale = Math.min(1, 1600 / Math.max(width, height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(width * scale));
  canvas.height = Math.max(1, Math.round(height * scale));
  const context = canvas.getContext("2d", { alpha: false });
  if (!context) throw new Error(message("photoBrowserFailure"));
  context.fillStyle = "#ffffff";
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.drawImage(image, 0, 0, canvas.width, canvas.height);
  image.close?.();
  return canvasToJpeg(canvas, message);
}

function canvasToJpeg(canvas, message) {
  return new Promise((resolve, reject) => canvas.toBlob(
    (blob) => blob ? resolve(blob) : reject(new Error(message("photoBrowserFailure"))),
    "image/jpeg",
    .88,
  ));
}

function loadImage(blob, message) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob);
    const image = new Image();
    image.onload = () => { URL.revokeObjectURL(url); resolve(image); };
    image.onerror = () => { URL.revokeObjectURL(url); reject(new Error(message("photoOpenFailure"))); };
    image.src = url;
  });
}
