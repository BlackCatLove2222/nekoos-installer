// Android sparse image support for the nekoOS web installer.
//
// Build outputs (super.img, system.img, ...) are usually Android sparse
// images. A bootloader's fastboot staging buffer is limited
// (getvar:max-download-size), so a large image cannot be sent as one raw
// download — and a raw expansion does not help either, because the staging
// limit applies to whatever is downloaded, expanded or not.
//
// The approach here mirrors AOSP fastboot and fastboot.js: the image stays
// sparse end to end. A sparse file that fits the limit is streamed as-is;
// a larger one is re-serialized into a sequence of smaller, individually
// valid sparse images ("splits"), each within the limit. The bootloader
// writes successive sparse splits of one image at increasing offsets, so
// flashing the splits in order reproduces the full image — the same
// mechanism desktop `fastboot flash` relies on for factory images.
//
// All readers work on Blob/File slices, so multi-GB images are never held
// in memory. Functions exported for the installer UI and tests:
//   isSparse(blob)          -> boolean
//   parseSparse(blob)       -> header + chunk index (validates structure)
//   imageRawSize(blob)      -> expanded size for sparse, file size for raw
//   expandSparse(blob)      -> async generator of raw (expanded) bytes
//   splitImage(blob, limit) -> async generator of splits:
//       { size, rawBytes, stream() } where stream() yields the split's
//       bytes (a complete sparse image, or the raw file itself when the
//       input is raw and fits). For raw input larger than the limit, the
//       raw data is wrapped into sparse splits of RAW chunks.

export const SPARSE_MAGIC = 0xed26ff3a;

const FILE_HEADER_SIZE = 28;
const CHUNK_HEADER_SIZE = 12;

export const CHUNK_TYPE_RAW = 0xcac1;
export const CHUNK_TYPE_FILL = 0xcac2;
export const CHUNK_TYPE_DONTCARE = 0xcac3;
export const CHUNK_TYPE_CRC32 = 0xcac4;

const SLICE_SIZE = 4 * 1024 * 1024; // file read window while streaming
const CONVERSION_BLOCK_SIZE = 4096; // block size when wrapping raw -> sparse

export async function isSparse(blob) {
  if (blob.size < 4) return false;
  const buf = await blob.slice(0, 4).arrayBuffer();
  return new DataView(buf).getUint32(0, true) === SPARSE_MAGIC;
}

// Parse and validate the chunk index of a sparse image. Only chunk headers
// are read, never the payload data.
// Returns { blockSize, totalBlocks, totalChunks, rawSize, chunks } where
// each chunk is { type, blocks, dataOffset, dataSize, fillValue }.
export async function parseSparse(blob) {
  if (blob.size < FILE_HEADER_SIZE) {
    throw new Error("file too small to be a sparse image");
  }
  const hdr = new DataView(await blob.slice(0, FILE_HEADER_SIZE).arrayBuffer());
  if (hdr.getUint32(0, true) !== SPARSE_MAGIC) {
    throw new Error("not a sparse image (bad magic)");
  }
  const major = hdr.getUint16(4, true);
  if (major !== 1) throw new Error(`unsupported sparse major version ${major}`);
  const fileHdrSz = hdr.getUint16(8, true);
  const chunkHdrSz = hdr.getUint16(10, true);
  const blockSize = hdr.getUint32(12, true);
  const totalBlocks = hdr.getUint32(16, true);
  const totalChunks = hdr.getUint32(20, true);
  if (fileHdrSz < FILE_HEADER_SIZE) throw new Error("sparse file header too small");
  if (chunkHdrSz < CHUNK_HEADER_SIZE) throw new Error("sparse chunk header too small");
  if (blockSize === 0) throw new Error("sparse block size is 0");

  const chunks = [];
  let offset = fileHdrSz;
  let blocksSeen = 0;
  for (let i = 0; i < totalChunks; i++) {
    if (offset + CHUNK_HEADER_SIZE > blob.size) {
      throw new Error("sparse image truncated at chunk header");
    }
    const ch = new DataView(
      await blob.slice(offset, offset + CHUNK_HEADER_SIZE).arrayBuffer()
    );
    const type = ch.getUint16(0, true);
    const blocks = ch.getUint32(4, true);
    const totalSz = ch.getUint32(8, true);
    if (totalSz < chunkHdrSz || offset + totalSz > blob.size) {
      throw new Error("sparse chunk size out of bounds");
    }
    const dataOffset = offset + chunkHdrSz;
    const dataSize = totalSz - chunkHdrSz;
    let fillValue = 0;
    if (type === CHUNK_TYPE_RAW) {
      if (dataSize !== blocks * blockSize) {
        throw new Error("sparse RAW chunk size mismatch");
      }
    } else if (type === CHUNK_TYPE_FILL || type === CHUNK_TYPE_CRC32) {
      if (dataSize < 4) throw new Error("sparse FILL/CRC chunk too small");
      fillValue = new DataView(
        await blob.slice(dataOffset, dataOffset + 4).arrayBuffer()
      ).getUint32(0, true);
    } else if (type === CHUNK_TYPE_DONTCARE) {
      if (dataSize !== 0) throw new Error("sparse DONTCARE chunk has data");
    } else {
      throw new Error(`unknown sparse chunk type 0x${type.toString(16)}`);
    }
    chunks.push({ type, blocks, dataOffset, dataSize, fillValue });
    // A CRC32 chunk describes preceding data; like simg2img it contributes
    // no output blocks of its own.
    if (type !== CHUNK_TYPE_CRC32) blocksSeen += blocks;
    offset += totalSz;
  }
  if (blocksSeen !== totalBlocks) {
    throw new Error(
      `sparse block count mismatch: header says ${totalBlocks}, chunks add up to ${blocksSeen}`
    );
  }
  return {
    blockSize,
    totalBlocks,
    totalChunks,
    rawSize: totalBlocks * blockSize,
    chunks,
  };
}

// Size of the image as written to the partition: expanded size for sparse
// input, plain file size for raw input.
export async function imageRawSize(blob) {
  if (await isSparse(blob)) return (await parseSparse(blob)).rawSize;
  return blob.size;
}

async function* fileSlices(blob, offset, length) {
  let pos = offset;
  const end = offset + length;
  while (pos < end) {
    const n = Math.min(SLICE_SIZE, end - pos);
    yield new Uint8Array(await blob.slice(pos, pos + n).arrayBuffer());
    pos += n;
  }
}

function filledBuffer(value, bytes) {
  const buf = new Uint8Array(bytes);
  const view = new DataView(buf.buffer);
  for (let i = 0; i + 4 <= bytes; i += 4) view.setUint32(i, value, true);
  return buf;
}

// Yield the raw (expanded) bytes of a sparse image, chunk by chunk.
export async function* expandSparse(blob) {
  const parsed = await parseSparse(blob);
  for (const chunk of parsed.chunks) {
    const outBytes = chunk.blocks * parsed.blockSize;
    if (chunk.type === CHUNK_TYPE_RAW) {
      yield* fileSlices(blob, chunk.dataOffset, outBytes);
    } else if (chunk.type === CHUNK_TYPE_FILL) {
      let remaining = outBytes;
      const buf = filledBuffer(chunk.fillValue, Math.min(remaining, SLICE_SIZE));
      while (remaining > 0) {
        const n = Math.min(remaining, buf.length);
        yield n === buf.length ? buf : buf.subarray(0, n);
        remaining -= n;
      }
    } else if (chunk.type === CHUNK_TYPE_DONTCARE) {
      let remaining = outBytes;
      const buf = new Uint8Array(Math.min(remaining, SLICE_SIZE));
      while (remaining > 0) {
        const n = Math.min(remaining, buf.length);
        yield n === buf.length ? buf : buf.subarray(0, n);
        remaining -= n;
      }
    }
    // CRC32 chunks produce no output.
  }
}

function sparseFileHeader(blockSize, totalBlocks, totalChunks) {
  const buf = new Uint8Array(FILE_HEADER_SIZE);
  const view = new DataView(buf.buffer);
  view.setUint32(0, SPARSE_MAGIC, true);
  view.setUint16(4, 1, true); // major version
  view.setUint16(6, 0, true); // minor version
  view.setUint16(8, FILE_HEADER_SIZE, true);
  view.setUint16(10, CHUNK_HEADER_SIZE, true);
  view.setUint32(12, blockSize, true);
  view.setUint32(16, totalBlocks, true);
  view.setUint32(20, totalChunks, true);
  view.setUint32(24, 0, true); // image checksum: unused by bootloaders
  return buf;
}

function sparseChunkHeader(type, blocks, totalSz) {
  const buf = new Uint8Array(CHUNK_HEADER_SIZE);
  const view = new DataView(buf.buffer);
  view.setUint16(0, type, true);
  view.setUint16(2, 0, true); // reserved
  view.setUint32(4, blocks, true);
  view.setUint32(8, totalSz, true);
  return buf;
}

// Yield downloadable splits of an image, each split at most maxSize bytes.
// See the file header comment for the strategy. Splits must be consumed
// (stream() drained) in order; flashing code does exactly that.
export async function* splitImage(blob, maxSize) {
  if (maxSize < FILE_HEADER_SIZE + CHUNK_HEADER_SIZE + 1) {
    throw new Error("max download size is too small to split images");
  }

  if (!(await isSparse(blob))) {
    if (blob.size <= maxSize) {
      // Raw and small enough: send the file itself.
      yield {
        size: blob.size,
        rawBytes: blob.size,
        stream: () => fileSlices(blob, 0, blob.size),
      };
      return;
    }
    // Raw and too large: wrap block-aligned runs of the file into sparse
    // splits containing a single RAW chunk each. The final block is
    // zero-padded to a full block (build images are block-aligned in
    // practice; desktop fastboot pads the same way when converting).
    const blk = CONVERSION_BLOCK_SIZE;
    const totalBlocks = Math.ceil(blob.size / blk);
    const perSplit = Math.floor(
      (maxSize - FILE_HEADER_SIZE - CHUNK_HEADER_SIZE) / blk
    );
    if (perSplit < 1) {
      throw new Error("max download size is too small to split a raw image");
    }
    let block = 0;
    while (block < totalBlocks) {
      const n = Math.min(perSplit, totalBlocks - block);
      const dataStart = block * blk;
      const dataLen = Math.min(n * blk, blob.size - dataStart);
      const padLen = n * blk - dataLen;
      const size = FILE_HEADER_SIZE + CHUNK_HEADER_SIZE + n * blk;
      yield {
        size,
        rawBytes: n * blk,
        stream: async function* () {
          yield sparseFileHeader(blk, n, 1);
          yield sparseChunkHeader(
            CHUNK_TYPE_RAW,
            n,
            CHUNK_HEADER_SIZE + n * blk
          );
          yield* fileSlices(blob, dataStart, dataLen);
          if (padLen > 0) yield new Uint8Array(padLen);
        },
      };
      block += n;
    }
    return;
  }

  const parsed = await parseSparse(blob);
  if (blob.size <= maxSize) {
    // Sparse and small enough: send the file itself, untouched.
    yield {
      size: blob.size,
      rawBytes: parsed.rawSize,
      stream: () => fileSlices(blob, 0, blob.size),
    };
    return;
  }

  // Sparse and too large: repack the chunk list into splits. Chunks are
  // packed greedily and subdivided at block granularity when a single
  // chunk exceeds a split. CRC32 chunks are dropped (they describe the
  // whole image and cannot be reproduced per split; bootloaders ignore
  // them when flashing).
  const work = parsed.chunks.filter((c) => c.type !== CHUNK_TYPE_CRC32);
  const chunkDataSize = (c, blocks) =>
    c.type === CHUNK_TYPE_RAW
      ? blocks * parsed.blockSize
      : c.type === CHUNK_TYPE_FILL
        ? 4
        : 0;

  let ci = 0;      // index into work
  let consumed = 0; // blocks already taken from work[ci]
  while (ci < work.length) {
    const pieces = []; // { type, blocks, srcOffset, fillValue }
    let fileSize = FILE_HEADER_SIZE;
    let rawBlocks = 0;
    while (ci < work.length) {
      const c = work[ci];
      const remaining = c.blocks - consumed;
      let blocks = remaining;
      let cost = CHUNK_HEADER_SIZE + chunkDataSize(c, blocks);
      if (fileSize + cost > maxSize) {
        if (c.type !== CHUNK_TYPE_RAW) break; // fixed-size cost: close split
        const avail = maxSize - fileSize - CHUNK_HEADER_SIZE;
        blocks = Math.floor(avail / parsed.blockSize);
        if (blocks <= 0) break; // split is full
        cost = CHUNK_HEADER_SIZE + blocks * parsed.blockSize;
      }
      if (blocks <= 0) break;
      pieces.push({
        type: c.type,
        blocks,
        srcOffset:
          c.type === CHUNK_TYPE_RAW
            ? c.dataOffset + consumed * parsed.blockSize
            : 0,
        fillValue: c.fillValue,
      });
      fileSize += cost;
      rawBlocks += blocks;
      consumed += blocks;
      if (consumed >= c.blocks) {
        ci++;
        consumed = 0;
      }
    }
    if (pieces.length === 0) {
      throw new Error("max download size is too small to split this sparse image");
    }
    const splitSize = fileSize;
    const splitBlocks = rawBlocks;
    yield {
      size: splitSize,
      rawBytes: splitBlocks * parsed.blockSize,
      stream: async function* () {
        yield sparseFileHeader(parsed.blockSize, splitBlocks, pieces.length);
        for (const piece of pieces) {
          const dataLen =
            piece.type === CHUNK_TYPE_RAW
              ? piece.blocks * parsed.blockSize
              : piece.type === CHUNK_TYPE_FILL
                ? 4
                : 0;
          yield sparseChunkHeader(
            piece.type,
            piece.blocks,
            CHUNK_HEADER_SIZE + dataLen
          );
          if (piece.type === CHUNK_TYPE_RAW) {
            yield* fileSlices(blob, piece.srcOffset, dataLen);
          } else if (piece.type === CHUNK_TYPE_FILL) {
            const v = new Uint8Array(4);
            new DataView(v.buffer).setUint32(0, piece.fillValue, true);
            yield v;
          }
        }
      },
    };
  }
}
