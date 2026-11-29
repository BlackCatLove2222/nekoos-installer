// Fastboot protocol client over WebUSB, for the nekoOS web installer.
//
// An original implementation written against the AOSP fastboot protocol
// description (platform/system/core fastboot README / fastboot_protocol
// .txt) and following the design of the fastboot.js project (used by the
// GrapheneOS web installer): the device is picked with a WebUSB filter on
// the fastboot interface (class 0xFF, subclass 0x42, protocol 0x03 — ADB
// is protocol 0x01), commands are short ASCII strings, and every response
// is a single packet of at most 64 bytes whose first four bytes are
// "OKAY", "FAIL", "DATA" or "INFO".
//
// Flashing follows the same flow as desktop fastboot: resolve the A/B
// slot suffix for slotted partitions, ask the bootloader for
// max-download-size, then for each split of the image (see sparse.js):
// "download:%08x" -> data phase -> "flash:<partition>".

import * as Sparse from "./sparse.js";

export const FASTBOOT_USB_CLASS = 0xff;
export const FASTBOOT_USB_SUBCLASS = 0x42;
export const FASTBOOT_USB_PROTOCOL = 0x03;

const BULK_CHUNK_SIZE = 1024 * 1024; // per transferOut call during data phase
const DEFAULT_MAX_DOWNLOAD_SIZE = 512 * 1024 * 1024; // when getvar is absent
const GETVAR_TIMEOUT_MS = 10000;

export class FastbootError extends Error {
  constructor(status, message) {
    super(`Bootloader replied with ${status}: ${message}`);
    this.status = status;
    this.bootloaderMessage = message;
    this.name = "FastbootError";
  }
}

// Show the browser's USB picker, filtered to fastboot interfaces, and
// return the chosen USBDevice. Throws if the user cancels.
export async function requestFastbootDevice() {
  return navigator.usb.requestDevice({
    filters: [
      {
        classCode: FASTBOOT_USB_CLASS,
        subclassCode: FASTBOOT_USB_SUBCLASS,
        protocolCode: FASTBOOT_USB_PROTOCOL,
      },
    ],
  });
}

export class FastbootDevice {
  // device: a WebUSB USBDevice (e.g. from requestFastbootDevice()).
  constructor(device) {
    this.device = device;
    this.interfaceNumber = null;
    this.epIn = null;
    this.epOut = null;
    // Optional callbacks, assigned by the UI:
    this.onInfo = null; // (text) => void — bootloader INFO lines
    this.onWarn = null; // (partition) => void — logical-partition warning
  }

  get isConnected() {
    return this.device !== null && this.epIn !== null;
  }

  async connect() {
    const dev = this.device;
    if (!dev.opened) await dev.open();
    if (dev.configuration === null) await dev.selectConfiguration(1);

    let iface = null;
    let alt = null;
    for (const candidate of dev.configuration.interfaces) {
      const a =
        candidate.alternate ||
        (candidate.alternates && candidate.alternates[0]);
      if (
        a &&
        a.interfaceClass === FASTBOOT_USB_CLASS &&
        a.interfaceSubclass === FASTBOOT_USB_SUBCLASS &&
        a.interfaceProtocol === FASTBOOT_USB_PROTOCOL
      ) {
        iface = candidate;
        alt = a;
        break;
      }
    }
    if (!iface) throw new Error("fastboot interface not found on this device");

    let epIn = null;
    let epOut = null;
    for (const ep of alt.endpoints) {
      if (ep.type !== "bulk") continue;
      if (ep.direction === "in" && epIn === null) epIn = ep.endpointNumber;
      if (ep.direction === "out" && epOut === null) epOut = ep.endpointNumber;
    }
    if (epIn === null || epOut === null) {
      throw new Error("fastboot interface is missing bulk endpoints");
    }

    await dev.claimInterface(iface.interfaceNumber);
    this.interfaceNumber = iface.interfaceNumber;
    this.epIn = epIn;
    this.epOut = epOut;
  }

  async disconnect() {
    try {
      if (this.interfaceNumber !== null) {
        await this.device.releaseInterface(this.interfaceNumber);
      }
    } catch { /* already gone */ }
    try {
      await this.device.close();
    } catch { /* already gone */ }
    this.interfaceNumber = null;
    this.epIn = null;
    this.epOut = null;
  }

  // Read response packets until a non-INFO packet arrives. Returns
  // { text, dataSize }: text is the OKAY payload; dataSize is the DATA
  // payload (8 hex digits) when the bootloader asks for a data phase.
  async _readResponse() {
    for (;;) {
      const res = await this.device.transferIn(this.epIn, 64);
      if (!res.data || res.data.byteLength === 0) {
        throw new Error("empty response from bootloader");
      }
      const resp = new TextDecoder().decode(res.data);
      const status = resp.substring(0, 4);
      const message = resp.substring(4);
      if (status === "INFO") {
        if (this.onInfo) this.onInfo(message);
        continue;
      }
      if (status === "OKAY") return { text: message, dataSize: null };
      if (status === "DATA") return { text: "", dataSize: message };
      throw new FastbootError(status, message);
    }
  }

  // Send one command and return its final response. Throws FastbootError
  // on FAIL (and on any unexpected status).
  async runCommand(command) {
    if (command.length > 64) {
      throw new RangeError("fastboot command is longer than 64 bytes");
    }
    await this.device.transferOut(
      this.epOut,
      new TextEncoder().encode(command)
    );
    return this._readResponse();
  }

  // Read a bootloader variable. Returns undefined when the variable does
  // not exist — some bootloaders answer FAIL for that despite the spec
  // saying they should return an empty OKAY (normalized here, as in
  // fastboot.js). getvar gets a timeout because a hung getvar otherwise
  // blocks the whole flow; note that a timed-out read can leave a stale
  // packet queued, so the connection should be considered broken then.
  async getVariable(name) {
    let timer = null;
    try {
      const resp = await Promise.race([
        this.runCommand(`getvar:${name}`),
        new Promise((_, reject) => {
          timer = setTimeout(
            () => reject(new Error(`getvar:${name} timed out`)),
            GETVAR_TIMEOUT_MS
          );
        }),
      ]);
      const value = resp.text.trim();
      return value === "" ? undefined : value;
    } catch (error) {
      if (error instanceof FastbootError && error.status === "FAIL") {
        return undefined;
      }
      throw error;
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  }

  async getMaxDownloadSize() {
    const value = await this.getVariable("max-download-size");
    if (value) {
      const parsed = parseInt(value, 16);
      if (Number.isFinite(parsed) && parsed > 0) return parsed;
    }
    return DEFAULT_MAX_DOWNLOAD_SIZE;
  }

  // One download data phase for a prepared split (see sparse.js), then
  // the caller issues the flash command.
  async _downloadSplit(split, onProgress) {
    const hex = split.size.toString(16).padStart(8, "0");
    if (hex.length !== 8) {
      throw new FastbootError("FAIL", `transfer size overflow: ${split.size}`);
    }
    const resp = await this.runCommand(`download:${hex}`);
    if (resp.dataSize === null) {
      throw new FastbootError(
        "FAIL",
        `unexpected response to download command: ${resp.text}`
      );
    }
    const wanted = parseInt(resp.dataSize, 16);
    if (wanted !== split.size) {
      throw new FastbootError(
        "FAIL",
        `bootloader wants ${wanted} bytes but the split has ${split.size}`
      );
    }
    let sent = 0;
    for await (const piece of split.stream()) {
      let offset = 0;
      while (offset < piece.byteLength) {
        const n = Math.min(BULK_CHUNK_SIZE, piece.byteLength - offset);
        await this.device.transferOut(
          this.epOut,
          piece.subarray(offset, offset + n)
        );
        offset += n;
        sent += n;
        if (onProgress) onProgress(sent / split.size);
      }
    }
    const done = await this._readResponse();
    if (done.dataSize !== null) {
      throw new FastbootError("FAIL", "unexpected DATA response after download");
    }
  }

  // Flash a Blob (raw or sparse image) to a partition. Slotted partitions
  // resolve to the current slot, exactly like desktop fastboot. Logical
  // (dynamic) partitions normally require fastbootd; if the bootloader
  // reports the target as logical we warn via onWarn but still try, and
  // the bootloader's own FAIL will surface if it cannot do it.
  // onProgress receives 0..1 across the whole image (by expanded bytes).
  // Returns the resolved partition name that was flashed.
  async flashBlob(partition, blob, onProgress = () => {}) {
    let target = partition;
    if ((await this.getVariable(`has-slot:${partition}`)) === "yes") {
      const slot = await this.getVariable("current-slot");
      if (slot) target = `${partition}_${slot}`;
    }
    if (
      (await this.getVariable(`is-logical:${target}`)) === "yes" &&
      this.onWarn
    ) {
      this.onWarn(target);
    }

    const maxDownloadSize = await this.getMaxDownloadSize();
    const totalRaw = await Sparse.imageRawSize(blob);
    let sentRaw = 0;
    for await (const split of Sparse.splitImage(blob, maxDownloadSize)) {
      await this._downloadSplit(split, (frac) => {
        onProgress(
          totalRaw > 0 ? (sentRaw + frac * split.rawBytes) / totalRaw : frac
        );
      });
      await this.runCommand(`flash:${target}`);
      sentRaw += split.rawBytes;
    }
    onProgress(1);
    return target;
  }

  async setActive(slot) {
    await this.runCommand(`set_active:${slot}`);
  }

  // reboot("") -> Android, reboot("bootloader") -> back to the bootloader.
  async reboot(target = "") {
    await this.runCommand(target ? `reboot-${target}` : "reboot");
  }
}
