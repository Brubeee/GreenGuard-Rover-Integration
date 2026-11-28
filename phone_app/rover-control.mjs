const SERVICE_UUID = "6e400001-b5a3-f393-e0a9-e50e24dcca9e";
const COMMAND_UUID = "6e400002-b5a3-f393-e0a9-e50e24dcca9e";
const STATUS_UUID = "6e400003-b5a3-f393-e0a9-e50e24dcca9e";
const STATUS_READY_TO_START = 1 << 3;

const el = (id) => document.getElementById(id);
const ui = {
  field: el("field-picker"),
  fieldContext: el("rover-field-context"),
  bannerTitle: el("rover-banner-title"),
  bannerBody: el("rover-banner-body"),
  bannerTag: el("rover-banner-tag"),
  linkState: el("rover-link-state"),
  connect: el("rover-connect"),
  start: el("rover-start"),
  stop: el("rover-stop"),
  disconnect: el("rover-disconnect"),
  status: el("rover-status"),
  gps: el("rover-gps-status"),
};

let device = null;
let commandCharacteristic = null;
let statusCharacteristic = null;
let connected = false;
let roverState = 0;
let fieldSelected = false;
let roverInputsReady = false;

const stateNames = ["Stopped", "Pass 1", "Checking end gap", "Return pass", "Checking start gap", "Row complete", "Stopped for safety"];

function selectedFieldName() {
  if (!ui.field || !ui.field.value) return "";
  return ui.field.selectedOptions?.[0]?.textContent?.trim() || "Selected field";
}

function refreshField() {
  fieldSelected = Boolean(ui.field?.value);
  const name = selectedFieldName();
  ui.fieldContext.textContent = name ? `Selected field: ${name}` : "Choose a field before starting.";
  const stateCanStart = roverState === 0 || roverState === 5;
  ui.start.disabled = !connected || !fieldSelected || !roverInputsReady || !stateCanStart;
}

function setLink(ready, name = "GreenGuard Rover") {
  connected = ready;
  ui.connect.disabled = ready;
  ui.disconnect.hidden = !ready;
  ui.stop.disabled = !ready;
  ui.linkState.textContent = ready ? `Connected · ${name}` : "Disconnected";
  ui.bannerTitle.textContent = ready ? "Rover connected" : "Rover not connected";
  ui.bannerBody.textContent = ready
    ? "Start or stop a row pass here. The rover stops if its camera guidance or Bluetooth link is lost."
    : "Connect over Bluetooth to start or stop a row pass. Plant notes stay on this phone.";
  ui.bannerTag.textContent = ready ? "Ready" : "Bluetooth";
  if (!ready) {
    roverState = 0;
    roverInputsReady = false;
    ui.gps.textContent = "GPS: waiting for rover data.";
    ui.status.textContent = "Disconnected. The rover firmware stops the motors when this link is lost.";
  }
  refreshField();
}

function renderStatus(view) {
  if (view.byteLength < 16) return;
  const stateCode = view.getUint8(0);
  if (stateCode > 6) return;
  const flags = view.getUint8(1);
  const leftCm = view.getUint8(2);
  const rightCm = view.getUint8(3);
  const confidence = view.getUint8(4) * 4;
  const latitude = view.getInt32(5, true) / 100000;
  const longitude = view.getInt32(9, true) / 100000;
  const passes = view.getUint8(13);
  roverState = stateCode;
  roverInputsReady = Boolean(flags & STATUS_READY_TO_START);

  const stateName = stateNames[stateCode] || "Unknown state";
  if (stateCode === 5) {
    ui.status.textContent = roverInputsReady
      ? "Two passes complete. Move the rover to the next row, then press Start row."
      : "Two passes complete. Move the rover to the next row; Start will enable when camera guidance and both sensor readings are fresh.";
  } else if (stateCode === 6) {
    ui.status.textContent = "Safety fault latched. Check the camera and both ultrasonic sensors, switch rover power off and back on, then reconnect.";
  } else if ((stateCode === 0 || stateCode === 5) && !roverInputsReady) {
    ui.status.textContent = "Stopped. Waiting for fresh camera guidance and readings from both ultrasonic sensors before starting.";
  } else if (stateCode === 1 || stateCode === 3) {
    ui.status.textContent = `${stateName} · pass ${passes + 1} of 2 · path confidence ${confidence}/1000.`;
  } else if (stateCode === 2 || stateCode === 4) {
    ui.status.textContent = `${stateName} · checking the long no-plant gap.`;
  } else {
    ui.status.textContent = "Stopped. The motors are off.";
  }

  const leftText = leftCm === 255 ? "no echo" : `${leftCm} cm`;
  const rightText = rightCm === 255 ? "no echo" : `${rightCm} cm`;
  let gpsText = "GPS: no fix";
  if (flags & 1) gpsText = `GPS fix: ${latitude.toFixed(5)}, ${longitude.toFixed(5)}`;
  ui.gps.textContent = `${gpsText} · left US ${leftText} · right US ${rightText}`;
  refreshField();
}

async function sendCommand(value) {
  if (!commandCharacteristic) throw new Error("Connect to the rover first.");
  const packet = new Uint8Array([value]);
  if (commandCharacteristic.writeValueWithResponse) {
    await commandCharacteristic.writeValueWithResponse(packet);
  } else {
    await commandCharacteristic.writeValue(packet);
  }
}

async function connectRover() {
  if (!navigator.bluetooth) {
    ui.status.textContent = "This browser does not support Bluetooth control. Open this page in Chrome on the Android phone.";
    return;
  }
  if (!window.isSecureContext) {
    ui.status.textContent = "Bluetooth needs a secure page (HTTPS) or localhost.";
    return;
  }
  ui.connect.disabled = true;
  ui.status.textContent = "Choose GreenGuard Rover in the Bluetooth picker.";
  try {
    device = await navigator.bluetooth.requestDevice({
      filters: [{ name: "GreenGuard Rover" }],
      optionalServices: [SERVICE_UUID],
    });
    device.addEventListener("gattserverdisconnected", () => setLink(false));
    const server = await device.gatt.connect();
    const service = await server.getPrimaryService(SERVICE_UUID);
    commandCharacteristic = await service.getCharacteristic(COMMAND_UUID);
    statusCharacteristic = await service.getCharacteristic(STATUS_UUID);
    await statusCharacteristic.startNotifications();
    statusCharacteristic.addEventListener("characteristicvaluechanged", (event) => renderStatus(event.target.value));
    setLink(true, device.name || "GreenGuard Rover");
    const initial = await statusCharacteristic.readValue();
    renderStatus(initial);
  } catch (error) {
    setLink(false);
    ui.status.textContent = error?.message || "Bluetooth connection failed.";
    ui.connect.disabled = false;
  }
}

ui.connect.addEventListener("click", connectRover);
ui.start.addEventListener("click", async () => {
  if (!fieldSelected) return;
  try {
    await sendCommand(1);
    ui.status.textContent = "Start sent. The rover will move only when fresh camera and sensor readings are available.";
  } catch (error) { ui.status.textContent = error.message; }
});
ui.stop.addEventListener("click", async () => {
  try {
    await sendCommand(2);
    ui.status.textContent = "Stop sent.";
  } catch (error) { ui.status.textContent = error.message; }
});
ui.disconnect.addEventListener("click", () => device?.gatt?.disconnect());
ui.field.addEventListener("change", refreshField);
// The field notebook fills and selects this control asynchronously from IndexedDB.
// Watch option changes so Start reflects the loaded field even when the user
// never touches the picker.
const fieldObserver = new MutationObserver(refreshField);
fieldObserver.observe(ui.field, { childList: true, attributes: true, attributeFilter: ["disabled"] });
refreshField();
