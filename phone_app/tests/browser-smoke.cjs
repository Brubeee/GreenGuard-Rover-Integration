// Runs against the actual local app and runtime in a desktop Chromium browser.
// It does not emulate Android Bluetooth, camera, or physical hardware.
const { chromium } = require("playwright");
(async () => {
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.goto("http://127.0.0.1:8768/tests/browser-tests.html");
  await page.waitForFunction(() => document.querySelector("#summary")?.textContent.includes("Temporary test database removed"), null, {timeout: 60000});
  const result = await page.locator("#results").innerText();
  const failed = await page.locator('#results [data-state="fail"]').count();
  const passed = await page.locator('#results [data-state="pass"]').count();
  if (failed || !passed) throw new Error("Browser storage tests: " + result);
  await page.goto("http://127.0.0.1:8768/");
  await page.waitForSelector("#home-add-button");
  const modelResult = await page.evaluate(async () => {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 224;
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#548a32"; ctx.fillRect(0, 0, 224, 224);
    const photoBlob = await new Promise(resolve => canvas.toBlob(resolve, "image/png"));
    const { classifySelectedPlant } = await import("./plant-model.mjs");
    const plants = ["apple","blueberry","cherry","maize","grape","orange","peach","bell_pepper","potato","raspberry","soybean","squash","strawberry","tomato"];
    for (const plantId of plants) {
      try { return await classifySelectedPlant({ photoBlob, plantId }); }
      catch (error) { if (!error.message.includes("strongest result does not match")) throw error; }
    }
    throw new Error("No model output matched a supported plant");
  });
  if (modelResult.task !== "whole-image-classification" || !(modelResult.confidence > 0 && modelResult.confidence <= 1)) throw new Error("Invalid browser model output");
  if (errors.length) throw new Error("Browser errors: " + errors.join("; "));
  console.log(`Browser storage checks passed: ${passed}; actual model inference passed`);
  await browser.close();
})().catch(error => { console.error(error); process.exit(1); });
