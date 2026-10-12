// SPDX-License-Identifier: GPL-3.0-or-later

import {
  asciiBytes, findBytes, hexToBytes, readU16, readU32, startsWithBytes,
  u32ToBytes, writeU16, writeU32,
} from "../core/binary.js";
import { PatchError } from "../core/errors.js";
import { decodeThumbBlTarget, decodeThumbUnconditionalBranchTarget } from "../core/thumb.js";
import { PATCH_OPERATION_KIND, PATCH_REASON_CODE } from "../domain/constants.js";
import { GBA_ROM_BASE_ADDRESS } from "../domain/gba-constants.js";
import { stageNamedPatchWrite } from "../patch-engine/draft.js";
import { alignedPayloadSpan, ensureDirectPayloadRegion } from "./payload-placement.js";
import { KNOWN_SAVE_TYPES } from "./sram-data.js";

const SUPPORTED_LIBRARIES = new Set(KNOWN_SAVE_TYPES.filter((name) => (
  name.startsWith("FLASH") && !name.startsWith("FLASH1M")
)));
const READ_ID_LAYOUTS = [
  { marker: "90b593b06f46391d081c", delta: 0, head: "90b593b0", tail: "13b090bc02bc0847" },
  { marker: "034a101c08e000005555000eaa2a000e", delta: -0x20, head: "30b591b0", tail: "11b030bc02bc0847" },
  { marker: "11a9881a423811000988013b02321152", delta: -0x1c, head: "30b591b0", tail: "11b030bc02bc0847" },
].map((layout) => Object.fromEntries(Object.entries(layout).map(([key, value]) => (
  [key, typeof value === "string" ? hexToBytes(value) : value]
))));

// Always select the library's 39VF512 driver. On MX29L010/LE26FV10N1TS,
// select bank zero before returning the 39VF512 ID.
// The prefix, original epilogue and mapped ID are configured per hook.
const READ_ID_PAYLOAD = hexToBytes(
  "c046c0460e49884202d00e49884212d10d490a8806b400230b800c490c4a"
  + "aa230b7055231370b0230b70e0231b050020187006bc0a800748"
  + "11b030bc02bc0847c209000062130000080200045555000eaa2a000ebfd40000",
);
const PAYLOAD_EPILOGUE_OFFSET = 0x38;
const PAYLOAD_MAPPED_ID_OFFSET = 0x54;

function nativeFlashError(message, code = PATCH_REASON_CODE.INCOMPLETE_HOOK_SET) {
  return new PatchError(`Native 512K FLASH: ${message}`, { code, isRecoverable: true });
}

function romPointerOffset(bytes, pointer, size, thumb = false) {
  if (thumb && (pointer & 1) === 0) return null;
  const offset = pointer - GBA_ROM_BASE_ADDRESS - (thumb ? 1 : 0);
  return offset >= 0xc0 && offset % (thumb ? 2 : 4) === 0
    && offset + size <= bytes.length ? offset : null;
}

function findAll(bytes, marker) {
  const offsets = [];
  for (let offset = findBytes(bytes, marker); offset >= 0; offset = findBytes(bytes, marker, offset + 1)) {
    offsets.push(offset);
  }
  return offsets;
}

function compatibleSetup(bytes, tableOffset, hasByteProgram) {
  if (tableOffset % 4 !== 0) throw nativeFlashError("the chip setup table is not word-aligned.");
  const typeOffset = hasByteProgram ? 0x18 : 0x14;
  const candidates = [];
  for (let index = 0; index < 16; index += 1) {
    const pointerOffset = tableOffset + index * 4;
    if (pointerOffset + 4 > bytes.length) break;
    const setupOffset = romPointerOffset(bytes, readU32(bytes, pointerOffset), typeOffset + 24);
    if (setupOffset === null) throw nativeFlashError("invalid chip setup pointer.");
    const type = setupOffset + typeOffset;
    const id = readU16(bytes, type + 20);
    if ((id & 0xff) === 0) {
      const candidate = candidates[0];
      if (!candidate) throw nativeFlashError(
        "no 39VF512 chip driver was found.", PATCH_REASON_CODE.UNSUPPORTED_SAVE_TYPE,
      );
      return candidate;
    }
    if (id !== 0xd4bf) continue;
    if (readU32(bytes, type) !== 65536 || readU32(bytes, type + 4) !== 4096
        || readU16(bytes, type + 8) !== 12 || readU16(bytes, type + 10) !== 16) {
      throw nativeFlashError("the compatible chip driver has invalid save geometry.");
    }
    for (let field = 0; field < typeOffset - 4; field += 4) {
      if (romPointerOffset(bytes, readU32(bytes, setupOffset + field), 2, true) === null) {
        throw nativeFlashError("invalid chip driver function pointer.");
      }
    }
    const timingOffset = romPointerOffset(bytes, readU32(bytes, type - 4), 24);
    if (timingOffset === null) throw nativeFlashError("invalid chip timing pointer.");
    for (const phase of [1, 2, 3]) {
      const timing = timingOffset + phase * 6;
      if (readU16(bytes, timing) === 0 || readU16(bytes, timing + 2) !== 65469
          || readU16(bytes, timing + 4) !== 0x00c2) {
        throw nativeFlashError("the chip driver has unsupported timer settings.");
      }
    }
    candidates.push({ id, timingOffset });
  }
  throw nativeFlashError("the chip setup table has no terminator.");
}

function readIdHooks(bytes) {
  const hooks = new Map();
  for (const layout of READ_ID_LAYOUTS) {
    for (const markerOffset of findAll(bytes, layout.marker)) {
      const functionOffset = markerOffset + layout.delta;
      if (functionOffset < 0xc0 || functionOffset % 2 !== 0
          || !startsWithBytes(bytes, functionOffset, layout.head)) continue;
      const tailOffset = findBytes(bytes, layout.tail, markerOffset + layout.marker.length);
      if (tailOffset < 0 || tailOffset % 2 !== 0
          || tailOffset + layout.tail.length > functionOffset + 0x400) continue;
      const hookOffset = tailOffset - (tailOffset % 4);
      let prefix = 0x46c0;
      if (hookOffset !== tailOffset) {
        prefix = readU16(bytes, hookOffset);
        if (decodeThumbUnconditionalBranchTarget(prefix, hookOffset) === tailOffset) {
          prefix = 0x46c0;
        } else if ((prefix & 0xffc7) !== 0x1c00 && (prefix & 0xf807) !== 0x8800) {
          // Only relocate a PC-independent instruction that returns the ID in r0.
          continue;
        }
      }
      hooks.set(functionOffset, { functionOffset, hookOffset, prefix, epilogue: layout.tail });
    }
  }
  return hooks;
}

function hooksForSetupTable(bytes, tableOffset, hooks) {
  const matched = new Map();
  for (const literalOffset of findAll(bytes, u32ToBytes(GBA_ROM_BASE_ADDRESS + tableOffset))) {
    if (literalOffset % 4 !== 0) continue;
    for (let callOffset = Math.max(0xc0, literalOffset - 0x100); callOffset + 4 <= literalOffset; callOffset += 2) {
      const target = decodeThumbBlTarget(bytes, callOffset);
      if (hooks.has(target)) matched.set(target, hooks.get(target));
    }
  }
  if (matched.size > 1) throw nativeFlashError("could not identify one ReadFlashId routine for the chip setup table.");
  return [...matched.values()][0] ?? null;
}

export function patchNativeFlash512kBytes(input, sourceSaveType, placementExcludedRanges = []) {
  if (!SUPPORTED_LIBRARIES.has(sourceSaveType)) throw nativeFlashError(
    `${sourceSaveType} is not supported.`, PATCH_REASON_CODE.UNSUPPORTED_SAVE_TYPE,
  );
  const hooks = readIdHooks(input);
  const plans = new Map();
  const timings = new Set();
  const hasByteProgram = sourceSaveType === "FLASH512_V133";
  for (const stringOffset of findAll(input, asciiBytes(sourceSaveType))) {
    const tableOffset = stringOffset + (sourceSaveType.startsWith("FLASH512") ? 0x10 : 0x0c);
    const hook = hooksForSetupTable(input, tableOffset, hooks);
    if (!hook) continue;
    const setup = compatibleSetup(input, tableOffset, hasByteProgram);
    const previous = plans.get(hook.functionOffset);
    if (previous && previous.id !== setup.id) throw nativeFlashError("conflicting chip drivers share ReadFlashId.");
    plans.set(hook.functionOffset, { ...hook, id: setup.id });
    timings.add(setup.timingOffset);
  }
  if (!plans.size) throw nativeFlashError("no supported native FLASH library was found.");

  const rom = { bytes: new Uint8Array(input) };
  const operations = [];
  const warnings = [];
  const stride = alignedPayloadSpan(READ_ID_PAYLOAD.length);
  const span = stride * plans.size;
  const payloadBase = ensureDirectPayloadRegion(
    rom, operations, warnings, span, "Native 512K FLASH", placementExcludedRanges,
  );
  if (payloadBase === null) throw nativeFlashError(
    warnings.at(-1) || "the chip compatibility payload could not be placed.", PATCH_REASON_CODE.ROM_CAPACITY,
  );
  const write = (name, offset, replacement, kind, metadata = {}) => stageNamedPatchWrite(
    rom.bytes, operations, {
      idPrefix: "native-flash", component: "saveType", labelKey: "operation.saveType",
      name, offset, replacement, kind, metadata: { library: sourceSaveType, ...metadata },
    },
  );
  let payloadOffset = payloadBase;
  for (const plan of plans.values()) {
    const payload = new Uint8Array(READ_ID_PAYLOAD);
    writeU16(payload, 0, plan.prefix);
    payload.set(plan.epilogue, PAYLOAD_EPILOGUE_OFFSET);
    writeU32(payload, PAYLOAD_MAPPED_ID_OFFSET, plan.id);
    write("Native FLASH 1M chip compatibility", payloadOffset, payload, PATCH_OPERATION_KIND.PAYLOAD_INSTALL);
    const thunk = hexToBytes("004b184700000000");
    writeU32(thunk, 4, GBA_ROM_BASE_ADDRESS + payloadOffset + 1);
    write("Native FLASH ReadFlashId compatibility hook", plan.hookOffset, thunk, PATCH_OPERATION_KIND.HOOK_REPLACE);
    payloadOffset += stride;
  }
  // Macronix and Sanyo 1M chips allow up to two seconds for sector/chip erase.
  for (const timingOffset of timings) {
    for (const phase of [2, 3]) {
      const offset = timingOffset + phase * 6;
      if (readU16(rom.bytes, offset) >= 2000) continue;
      const replacement = new Uint8Array(2);
      writeU16(replacement, 0, 2000);
      write("Native FLASH erase timeout", offset, replacement, PATCH_OPERATION_KIND.LITERAL_REPLACE);
    }
  }
  return { bytes: rom.bytes, operations, warnings, reservedRanges: [[payloadBase, payloadBase + span]] };
}
