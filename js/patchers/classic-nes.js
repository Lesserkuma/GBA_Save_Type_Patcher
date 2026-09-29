// SPDX-License-Identifier: GPL-3.0-or-later

import { applyBpsPatch, readBpsMetadata } from "../core/bps.js";
import { hexToBytes } from "../core/binary.js";
import { crc32 } from "../core/crc32.js";
import { PatchError } from "../core/errors.js";
import { PATCH_OPERATION_KIND } from "../domain/constants.js";
import { CLASSIC_NES_PATCHES } from "../generated/classic-nes-patches.js";
import { stageErasedRomExpansion, stageNamedPatchWrite } from "../patch-engine/draft.js";

const sourceSizes = new Set(CLASSIC_NES_PATCHES.map((patch) => patch.sourceSize));
const patchesBySource = new Map(CLASSIC_NES_PATCHES.map((patch) => [
  `${patch.sourceSize}:${patch.sourceCrc32}`, patch,
]));

function decodePatch(entry) {
  const bytes = hexToBytes(entry.hex);
  const metadata = readBpsMetadata(bytes);
  if (Object.entries(metadata).some(([key, value]) => entry[key] !== value)) {
    throw new PatchError("Classic NES prepatch does not match its manifest.", {
      code: "BPS_PREPATCH_MANIFEST_MISMATCH",
      stage: "prepatch",
      context: { sourceCrc32: entry.sourceCrc32 },
    });
  }
  return { bytes, metadata };
}

export function prepareClassicNesRom(inputBytes) {
  if (!(inputBytes instanceof Uint8Array)) throw new TypeError("Classic NES prepatch requires ROM bytes.");
  const entry = sourceSizes.has(inputBytes.length)
    ? patchesBySource.get(`${inputBytes.length}:${crc32(inputBytes)}`)
    : null;
  if (!entry) return { bytes: inputBytes, prepatch: null };

  const patch = decodePatch(entry);
  return { bytes: applyBpsPatch(inputBytes, patch.bytes), prepatch: patch.metadata };
}

export function applyClassicNesPrepatch(inputBytes) {
  const prepared = prepareClassicNesRom(inputBytes);
  if (!prepared.prepatch) return { ...prepared, operations: [] };

  const target = prepared.bytes;
  const metadata = prepared.prepatch;
  const rom = { bytes: inputBytes.slice() };
  const operations = [];
  if (target.length > rom.bytes.length) {
    stageErasedRomExpansion(rom, operations, {
      id: "classic-nes-expand",
      component: "classicNes",
      newLength: target.length,
      metadata,
    });
  }
  stageNamedPatchWrite(rom.bytes, operations, {
    idPrefix: "classic-nes-bps",
    kind: PATCH_OPERATION_KIND.BPS_PREPATCH,
    component: "classicNes",
    offset: 0,
    replacement: target,
    labelKey: "operation.bpsPrepatch",
    name: "Classic NES prepatch",
    allowOverlap: true,
    metadata,
  });
  return { bytes: rom.bytes, operations, prepatch: { ...metadata, status: "patched" } };
}
