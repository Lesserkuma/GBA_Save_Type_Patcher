// SPDX-License-Identifier: GPL-3.0-or-later

import { crc32 } from "./crc32.js";
import { PatchError } from "./errors.js";
import { GBA_MAX_ROM_SIZE_BYTES } from "../domain/gba-constants.js";

function bpsError(message, code = "BPS_INVALID_PATCH") {
  return new PatchError(message, { code, stage: "prepatch" });
}

function readerFor(bytes) {
  return {
    offset: 4,
    end: bytes.length - 12,
    number() {
      let value = 0;
      let shift = 1;
      while (this.offset < this.end) {
        const byte = bytes[this.offset++];
        value += (byte & 0x7f) * shift;
        if (!Number.isSafeInteger(value)) throw bpsError("BPS number exceeds the supported range.");
        if (byte & 0x80) return value;
        shift *= 128;
        value += shift;
      }
      throw bpsError("BPS number is truncated.");
    },
  };
}

function parsePatch(bytes) {
  if (!(bytes instanceof Uint8Array)
      || bytes.length < 19
      || bytes[0] !== 0x42 || bytes[1] !== 0x50 || bytes[2] !== 0x53 || bytes[3] !== 0x31) {
    throw bpsError("Invalid BPS header.");
  }
  const footer = new DataView(bytes.buffer, bytes.byteOffset + bytes.length - 12, 12);
  const patchCrc32 = footer.getUint32(8, true);
  if (crc32(bytes.subarray(0, -4)) !== patchCrc32) {
    throw bpsError("BPS patch checksum does not match.", "BPS_PATCH_CHECKSUM_MISMATCH");
  }
  const reader = readerFor(bytes);
  const sourceSize = reader.number();
  const targetSize = reader.number();
  const metadataSize = reader.number();
  if (metadataSize > reader.end - reader.offset) throw bpsError("BPS metadata is truncated.");
  reader.offset += metadataSize;
  return {
    reader,
    metadata: {
      sourceSize,
      targetSize,
      sourceCrc32: footer.getUint32(0, true),
      targetCrc32: footer.getUint32(4, true),
      patchCrc32,
    },
  };
}

export function readBpsMetadata(bytes) {
  return parsePatch(bytes).metadata;
}

export function applyBpsPatch(source, patch, options = {}) {
  const { reader, metadata } = parsePatch(patch);
  if (!(source instanceof Uint8Array)
      || source.length !== metadata.sourceSize
      || crc32(source) !== metadata.sourceCrc32) {
    throw bpsError("ROM does not match the BPS source checksum or size.", "BPS_SOURCE_MISMATCH");
  }
  const maxTargetSize = options.maxTargetSize ?? GBA_MAX_ROM_SIZE_BYTES;
  if (!Number.isSafeInteger(maxTargetSize) || maxTargetSize < 0 || metadata.targetSize > maxTargetSize) {
    throw bpsError("BPS target exceeds the supported ROM size.");
  }
  const target = new Uint8Array(metadata.targetSize);
  let outputOffset = 0;
  let sourceOffset = 0;
  let targetOffset = 0;
  while (reader.offset < reader.end) {
    const action = reader.number();
    const kind = action % 4;
    const length = Math.floor(action / 4) + 1;
    if (length > target.length - outputOffset) throw bpsError("BPS action exceeds the target size.");
    if (kind === 0) {
      if (length > source.length - outputOffset) throw bpsError("BPS source read is outside the ROM.");
      target.set(source.subarray(outputOffset, outputOffset + length), outputOffset);
    } else if (kind === 1) {
      if (length > reader.end - reader.offset) throw bpsError("BPS literal data is truncated.");
      target.set(patch.subarray(reader.offset, reader.offset + length), outputOffset);
      reader.offset += length;
    } else {
      const encodedOffset = reader.number();
      const distance = Math.floor(encodedOffset / 2) * (encodedOffset % 2 ? -1 : 1);
      if (kind === 2) {
        sourceOffset += distance;
        if (!Number.isSafeInteger(sourceOffset) || sourceOffset < 0 || length > source.length - sourceOffset) {
          throw bpsError("BPS source copy is outside the ROM.");
        }
        target.set(source.subarray(sourceOffset, sourceOffset + length), outputOffset);
        sourceOffset += length;
      } else {
        targetOffset += distance;
        if (!Number.isSafeInteger(targetOffset) || targetOffset < 0 || targetOffset >= outputOffset) {
          throw bpsError("BPS target copy references unwritten data.");
        }
        for (let index = 0; index < length; index += 1) {
          target[outputOffset + index] = target[targetOffset++];
        }
      }
    }
    outputOffset += length;
  }
  if (outputOffset !== target.length) throw bpsError("BPS target data is incomplete.");
  if (crc32(target) !== metadata.targetCrc32) {
    throw bpsError("BPS target checksum does not match.", "BPS_TARGET_CHECKSUM_MISMATCH");
  }
  return target;
}
