#!/usr/bin/env node

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const BLOCK_SIZE = 4 * 1024 * 1024;
const IO_CHUNK_SIZE = 1024 * 1024;
const UINT32_MAX = 0xffffffff;

function printUsage(stream = process.stderr) {
  stream.write(
    "Usage: node tools/repack-asar.mjs [--verify] [--add <archive-path>]... <original.asar> <overlay-root> <output.asar>\n" +
      "\n" +
      "The overlay root mirrors paths inside the archive. Existing archive files\n" +
      "are replaced automatically when the matching overlay file exists. New files\n" +
      "are included only when named by a repeatable --add option; unrelated overlay\n" +
      "files are ignored. Added files are always packed. The original archive and\n" +
      "its .unpacked directory are opened read-only. Output paths must not exist.\n" +
      "\n" +
      "Repacking always reparses the staged output and byte-compares every overlay.\n" +
      "--verify additionally rehashes every output file and validates all offsets,\n" +
      "sizes, and 4 MiB SHA-256 integrity blocks before publishing the output.\n",
  );
}

function parseArguments(argv) {
  let verify = false;
  const additions = [];
  const positional = [];

  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--verify") {
      verify = true;
    } else if (argument === "--add") {
      const value = argv[index + 1];
      if (!value) {
        throw new Error("--add requires a relative archive path.");
      }
      additions.push(value);
      index += 1;
    } else if (argument.startsWith("--add=")) {
      const value = argument.slice("--add=".length);
      if (!value) {
        throw new Error("--add requires a relative archive path.");
      }
      additions.push(value);
    } else if (argument === "--help" || argument === "-h") {
      printUsage(process.stdout);
      return null;
    } else if (argument.startsWith("-")) {
      throw new Error(`Unknown option: ${argument}`);
    } else {
      positional.push(argument);
    }
  }

  if (positional.length !== 3) {
    printUsage();
    throw new Error("Expected an original ASAR, an overlay root, and an output ASAR.");
  }

  return {
    verify,
    additions,
    inputPath: path.resolve(positional[0]),
    overlayRoot: path.resolve(positional[1]),
    outputPath: path.resolve(positional[2]),
  };
}

function comparablePath(value) {
  const resolved = path.resolve(value);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function isWithin(root, candidate) {
  const relative = path.relative(path.resolve(root), path.resolve(candidate));
  return (
    relative === "" ||
    (relative !== ".." &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative))
  );
}

function toSafeInteger(value, label) {
  const number =
    typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
  if (!Number.isSafeInteger(number) || number < 0) {
    throw new Error(`${label} is not a safe non-negative integer.`);
  }
  return number;
}

function readExactly(fd, buffer, position, label) {
  let offset = 0;
  while (offset < buffer.length) {
    const bytesRead = fs.readSync(
      fd,
      buffer,
      offset,
      buffer.length - offset,
      position + offset,
    );
    if (bytesRead === 0) {
      throw new Error(`Unexpected end of file while reading ${label}.`);
    }
    offset += bytesRead;
  }
}

function writeExactly(fd, buffer, position, label) {
  let offset = 0;
  while (offset < buffer.length) {
    const bytesWritten = fs.writeSync(
      fd,
      buffer,
      offset,
      buffer.length - offset,
      position + offset,
    );
    if (bytesWritten === 0) {
      throw new Error(`Could not finish writing ${label}.`);
    }
    offset += bytesWritten;
  }
}

function parseArchive(archivePath) {
  const fd = fs.openSync(archivePath, "r");
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      throw new Error(`${archivePath} is not a regular file.`);
    }
    if (stat.size < 16) {
      throw new Error(`${archivePath} is too small to be an ASAR archive.`);
    }

    const sizePickle = Buffer.alloc(8);
    readExactly(fd, sizePickle, 0, "the ASAR size pickle");
    if (sizePickle.readUInt32LE(0) !== 4) {
      throw new Error("The ASAR size pickle is invalid.");
    }

    const headerSize = sizePickle.readUInt32LE(4);
    if (headerSize < 8 || 8 + headerSize > stat.size) {
      throw new Error("The ASAR header size is outside the archive.");
    }

    const headerPickle = Buffer.alloc(headerSize);
    readExactly(fd, headerPickle, 8, "the ASAR header pickle");
    if (headerPickle.readUInt32LE(0) !== headerSize - 4) {
      throw new Error("The Chromium Pickle payload length is invalid.");
    }

    const jsonSize = headerPickle.readUInt32LE(4);
    if (jsonSize > headerSize - 8) {
      throw new Error("The ASAR JSON header length is invalid.");
    }

    let header;
    try {
      header = JSON.parse(
        headerPickle.subarray(8, 8 + jsonSize).toString("utf8"),
      );
    } catch (error) {
      throw new Error(`The ASAR JSON header could not be parsed: ${error.message}`);
    }
    if (!header || typeof header !== "object" || !header.files) {
      throw new Error("The ASAR header has no files tree.");
    }

    return {
      archivePath,
      fd,
      fileSize: stat.size,
      header,
      headerSize,
      dataOffset: 8 + headerSize,
    };
  } catch (error) {
    fs.closeSync(fd);
    throw error;
  }
}

function closeArchive(archive) {
  if (archive && archive.fd !== null) {
    fs.closeSync(archive.fd);
    archive.fd = null;
  }
}

function createHeaderPickle(header) {
  const json = Buffer.from(JSON.stringify(header), "utf8");
  const unpaddedPayloadSize = 4 + json.length;
  const payloadSize = Math.ceil(unpaddedPayloadSize / 4) * 4;
  if (payloadSize > UINT32_MAX) {
    throw new Error("The rebuilt ASAR header is too large for Chromium Pickle.");
  }

  const pickle = Buffer.alloc(4 + payloadSize);
  pickle.writeUInt32LE(payloadSize, 0);
  pickle.writeUInt32LE(json.length, 4);
  json.copy(pickle, 8);
  return pickle;
}

function createSizePickle(headerSize) {
  if (!Number.isInteger(headerSize) || headerSize < 0 || headerSize > UINT32_MAX) {
    throw new Error("The rebuilt ASAR header length cannot be serialized.");
  }
  const pickle = Buffer.alloc(8);
  pickle.writeUInt32LE(4, 0);
  pickle.writeUInt32LE(headerSize, 4);
  return pickle;
}

function validateEntryName(name, parentPath) {
  if (
    !name ||
    name === "." ||
    name === ".." ||
    name.includes("/") ||
    name.includes("\\") ||
    name.includes("\0")
  ) {
    throw new Error(
      `Unsafe ASAR entry name ${JSON.stringify(name)} under ${parentPath || "<root>"}.`,
    );
  }
}

function flattenPairedHeaders(originalHeader, outputHeader) {
  const records = [];
  let directoryCount = 0;

  function visit(originalNode, outputNode, parentPath = "") {
    if (
      !originalNode.files ||
      typeof originalNode.files !== "object" ||
      !outputNode.files ||
      typeof outputNode.files !== "object"
    ) {
      throw new Error(`Invalid files tree at ${parentPath || "<root>"}.`);
    }

    for (const [name, originalEntry] of Object.entries(originalNode.files)) {
      validateEntryName(name, parentPath);
      const relativePath = parentPath ? `${parentPath}/${name}` : name;
      const outputEntry = outputNode.files[name];
      if (!outputEntry || typeof outputEntry !== "object") {
        throw new Error(`The cloned ASAR header lost ${relativePath}.`);
      }

      if (originalEntry.files) {
        directoryCount += 1;
        visit(originalEntry, outputEntry, relativePath);
      } else {
        records.push({
          relativePath,
          originalEntry,
          outputEntry,
          isLink: typeof originalEntry.link === "string",
          isUnpacked: originalEntry.unpacked === true,
          overlay: null,
          source: null,
        });
      }
    }
  }

  visit(originalHeader, outputHeader);
  return { records, directoryCount };
}

function flattenHeader(header) {
  return flattenPairedHeaders(header, header);
}

function archivePathKey(relativePath) {
  return process.platform === "win32"
    ? relativePath.toLowerCase()
    : relativePath;
}

function normalizeArchiveRelativePath(value, label = "archive path") {
  if (typeof value !== "string" || value.length === 0 || value.includes("\0")) {
    throw new Error(`${label} must be a non-empty relative path.`);
  }
  const normalized = value.replaceAll("\\", "/");
  if (
    normalized.startsWith("/") ||
    /^[A-Za-z]:\//.test(normalized) ||
    normalized.endsWith("/")
  ) {
    throw new Error(`${label} must name a file inside the archive: ${value}`);
  }
  const segments = normalized.split("/");
  for (let index = 0; index < segments.length; index += 1) {
    validateEntryName(segments[index], segments.slice(0, index).join("/"));
  }
  return segments.join("/");
}

function nativeArchivePath(root, relativePath) {
  const candidate = path.resolve(root, ...relativePath.split("/"));
  if (!isWithin(root, candidate)) {
    throw new Error(`Archive path escapes its root: ${relativePath}`);
  }
  return candidate;
}

function createFileSource(filePath, label) {
  const stat = fs.lstatSync(filePath);
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error(`${label} is not a regular file: ${filePath}`);
  }
  return {
    kind: "file",
    filePath,
    label,
    size: toSafeInteger(stat.size, `Size of ${label}`),
    mode: stat.mode,
  };
}

function createArchiveSource(archive, entry, relativePath) {
  const size = toSafeInteger(entry.size, `Size of ${relativePath}`);
  const offset = toSafeInteger(entry.offset, `Offset of ${relativePath}`);
  const position = archive.dataOffset + offset;
  if (!Number.isSafeInteger(position) || position + size > archive.fileSize) {
    throw new Error(`Packed data for ${relativePath} is outside the original ASAR.`);
  }
  return {
    kind: "archive",
    fd: archive.fd,
    filePath: archive.archivePath,
    label: relativePath,
    position,
    size,
  };
}

function withOpenSource(source, callback) {
  if (source.kind === "archive") {
    return callback(source.fd, source.position);
  }

  const fd = fs.openSync(source.filePath, "r");
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size !== source.size) {
      throw new Error(`${source.label} changed while the archive was being rebuilt.`);
    }
    return callback(fd, 0);
  } finally {
    fs.closeSync(fd);
  }
}

function computeIntegrity(source) {
  const wholeHash = crypto.createHash("sha256");
  const blocks = [];
  const buffer = Buffer.allocUnsafe(IO_CHUNK_SIZE);

  withOpenSource(source, (fd, sourceStart) => {
    let consumed = 0;
    while (consumed < source.size) {
      const blockLength = Math.min(BLOCK_SIZE, source.size - consumed);
      const blockHash = crypto.createHash("sha256");
      let blockConsumed = 0;

      while (blockConsumed < blockLength) {
        const requested = Math.min(
          buffer.length,
          blockLength - blockConsumed,
        );
        const bytesRead = fs.readSync(
          fd,
          buffer,
          0,
          requested,
          sourceStart + consumed + blockConsumed,
        );
        if (bytesRead === 0) {
          throw new Error(`Unexpected end of file while hashing ${source.label}.`);
        }
        const chunk = buffer.subarray(0, bytesRead);
        wholeHash.update(chunk);
        blockHash.update(chunk);
        blockConsumed += bytesRead;
      }

      blocks.push(blockHash.digest("hex"));
      consumed += blockLength;
    }
  });

  return {
    algorithm: "SHA256",
    hash: wholeHash.digest("hex"),
    blockSize: BLOCK_SIZE,
    blocks,
  };
}

function copySourceToDescriptor(source, destinationFd, destinationStart) {
  const buffer = Buffer.allocUnsafe(IO_CHUNK_SIZE);
  withOpenSource(source, (sourceFd, sourceStart) => {
    let copied = 0;
    while (copied < source.size) {
      const requested = Math.min(buffer.length, source.size - copied);
      const bytesRead = fs.readSync(
        sourceFd,
        buffer,
        0,
        requested,
        sourceStart + copied,
      );
      if (bytesRead === 0) {
        throw new Error(`Unexpected end of file while copying ${source.label}.`);
      }
      writeExactly(
        destinationFd,
        buffer.subarray(0, bytesRead),
        destinationStart + copied,
        source.label,
      );
      copied += bytesRead;
    }
  });
}

function copySourceToFile(source, destination, executable) {
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  const fd = fs.openSync(destination, "wx", 0o644);
  try {
    copySourceToDescriptor(source, fd, 0);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }

  if (process.platform !== "win32") {
    let mode = source.mode == null ? 0o644 : source.mode & 0o777;
    if (executable) mode |= 0o111;
    fs.chmodSync(destination, mode);
  }
}

function compareSources(left, right, relativePath) {
  if (left.size !== right.size) {
    throw new Error(`Overlay byte check failed for ${relativePath}: size mismatch.`);
  }

  const leftBuffer = Buffer.allocUnsafe(IO_CHUNK_SIZE);
  const rightBuffer = Buffer.allocUnsafe(IO_CHUNK_SIZE);
  withOpenSource(left, (leftFd, leftStart) => {
    withOpenSource(right, (rightFd, rightStart) => {
      let compared = 0;
      while (compared < left.size) {
        const requested = Math.min(leftBuffer.length, left.size - compared);
        const leftRead = fs.readSync(
          leftFd,
          leftBuffer,
          0,
          requested,
          leftStart + compared,
        );
        const rightRead = fs.readSync(
          rightFd,
          rightBuffer,
          0,
          requested,
          rightStart + compared,
        );
        if (leftRead !== requested || rightRead !== requested) {
          throw new Error(
            `Overlay byte check failed for ${relativePath}: unexpected end of file.`,
          );
        }
        if (
          !leftBuffer
            .subarray(0, requested)
            .equals(rightBuffer.subarray(0, requested))
        ) {
          throw new Error(
            `Overlay byte check failed for ${relativePath} at byte ${compared}.`,
          );
        }
        compared += requested;
      }
    });
  });
}

function assertIntegrity(entry, actual, relativePath) {
  const expected = entry.integrity;
  if (
    !expected ||
    expected.algorithm !== "SHA256" ||
    expected.blockSize !== BLOCK_SIZE ||
    expected.hash !== actual.hash ||
    !Array.isArray(expected.blocks) ||
    expected.blocks.length !== actual.blocks.length ||
    expected.blocks.some((hash, index) => hash !== actual.blocks[index])
  ) {
    throw new Error(`SHA-256 integrity verification failed for ${relativePath}.`);
  }
}

function overlayFileAt(root, relativePath, { required = false } = {}) {
  const absolutePath = nativeArchivePath(root, relativePath);
  if (!fs.existsSync(absolutePath)) {
    if (required) {
      throw new Error(`Added overlay file does not exist: ${relativePath}`);
    }
    return null;
  }

  const stat = fs.lstatSync(absolutePath);
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error(`Overlay path is not a regular file: ${relativePath}`);
  }
  return {
    relativePath,
    absolutePath,
    size: toSafeInteger(stat.size, `Size of ${absolutePath}`),
  };
}

function insertAddedEntry(outputHeader, relativePath) {
  const segments = relativePath.split("/");
  const fileName = segments.pop();
  let node = outputHeader;
  let parentPath = "";

  for (const segment of segments) {
    const existing = node.files[segment];
    parentPath = parentPath ? `${parentPath}/${segment}` : segment;
    if (existing) {
      if (!existing.files || typeof existing.files !== "object") {
        throw new Error(
          `Added file collides with an existing ASAR file at ${parentPath}.`,
        );
      }
      node = existing;
    } else {
      const directory = { files: {} };
      node.files[segment] = directory;
      node = directory;
    }
  }

  if (Object.prototype.hasOwnProperty.call(node.files, fileName)) {
    throw new Error(
      `--add path already exists in the ASAR; it is overlaid automatically: ${relativePath}`,
    );
  }
  const entry = {};
  node.files[fileName] = entry;
  return entry;
}

function buildPlan(inputArchive, overlayRoot, requestedAdditions) {
  const outputHeader = JSON.parse(JSON.stringify(inputArchive.header));
  const { records: originalRecords } = flattenPairedHeaders(
    inputArchive.header,
    outputHeader,
  );

  const originalByPath = new Map();
  let replacementCount = 0;
  for (const record of originalRecords) {
    const key = archivePathKey(record.relativePath);
    if (originalByPath.has(key)) {
      throw new Error(
        `Archive contains case-ambiguous paths: ${record.relativePath}`,
      );
    }
    originalByPath.set(key, record);

    const overlay = overlayFileAt(overlayRoot, record.relativePath);
    if (overlay) {
      if (record.isLink) {
        throw new Error(
          `Overlay file cannot replace the preserved ASAR link: ${record.relativePath}`,
        );
      }
      record.overlay = overlay;
      replacementCount += 1;
    }
  }

  const additionsByPath = new Map();
  for (const requestedPath of requestedAdditions) {
    const relativePath = normalizeArchiveRelativePath(
      requestedPath,
      "--add path",
    );
    const key = archivePathKey(relativePath);
    if (additionsByPath.has(key)) {
      throw new Error(`Duplicate --add path: ${relativePath}`);
    }
    if (originalByPath.has(key)) {
      throw new Error(
        `--add path already exists in the ASAR; it is overlaid automatically: ${relativePath}`,
      );
    }

    const overlay = overlayFileAt(overlayRoot, relativePath, { required: true });
    insertAddedEntry(outputHeader, relativePath);
    additionsByPath.set(key, { relativePath, overlay });
  }

  const { records: headerRecords, directoryCount } = flattenHeader(outputHeader);
  const records = headerRecords.map((headerRecord) => {
    const key = archivePathKey(headerRecord.relativePath);
    const originalRecord = originalByPath.get(key);
    if (originalRecord) {
      return {
        ...originalRecord,
        outputEntry: headerRecord.outputEntry,
        isAdded: false,
      };
    }

    const addition = additionsByPath.get(key);
    if (!addition) {
      throw new Error(
        `Unexpected file appeared in the rebuilt header: ${headerRecord.relativePath}`,
      );
    }
    return {
      ...headerRecord,
      originalEntry: null,
      outputEntry: headerRecord.outputEntry,
      isLink: false,
      isUnpacked: false,
      isAdded: true,
      overlay: addition.overlay,
      source: null,
    };
  });

  const inputUnpackedRoot = `${inputArchive.archivePath}.unpacked`;
  let packedOffset = 0n;
  let packedCount = 0;
  let unpackedCount = 0;
  let linkCount = 0;

  for (const record of records) {
    if (record.isLink) {
      linkCount += 1;
      continue;
    }

    if (record.isAdded) {
      record.source = createFileSource(
        record.overlay.absolutePath,
        `added overlay ${record.relativePath}`,
      );
    } else if (record.overlay) {
      record.source = createFileSource(
        record.overlay.absolutePath,
        `overlay ${record.relativePath}`,
      );
    } else if (record.isUnpacked) {
      record.source = createFileSource(
        nativeArchivePath(inputUnpackedRoot, record.relativePath),
        `original unpacked file ${record.relativePath}`,
      );
    } else {
      record.source = createArchiveSource(
        inputArchive,
        record.originalEntry,
        record.relativePath,
      );
    }

    record.outputEntry.size = record.source.size;
    record.outputEntry.integrity = computeIntegrity(record.source);

    if (record.isUnpacked) {
      unpackedCount += 1;
    } else {
      if (packedOffset > BigInt(Number.MAX_SAFE_INTEGER)) {
        throw new Error("The rebuilt ASAR data offset exceeds JavaScript's safe range.");
      }
      record.outputEntry.offset = packedOffset.toString();
      packedOffset += BigInt(record.source.size);
      packedCount += 1;
    }
  }

  if (packedOffset > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error("The rebuilt ASAR is too large for safe file positioning.");
  }

  return {
    outputHeader,
    records,
    directoryCount,
    overlayCount: replacementCount + additionsByPath.size,
    replacementCount,
    addedCount: additionsByPath.size,
    packedCount,
    unpackedCount,
    linkCount,
    packedSize: Number(packedOffset),
  };
}

function uniqueTemporaryPath(outputPath) {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const suffix = crypto.randomBytes(6).toString("hex");
    const candidate = `${outputPath}.tmp-${process.pid}-${suffix}`;
    if (!fs.existsSync(candidate) && !fs.existsSync(`${candidate}.unpacked`)) {
      return candidate;
    }
  }
  throw new Error("Could not reserve a temporary output path.");
}

function writeStagedArchive(plan, temporaryPath) {
  const headerPickle = createHeaderPickle(plan.outputHeader);
  const sizePickle = createSizePickle(headerPickle.length);
  const dataOffset = sizePickle.length + headerPickle.length;
  const temporaryUnpackedRoot = `${temporaryPath}.unpacked`;

  const outputFd = fs.openSync(temporaryPath, "wx", 0o644);
  try {
    writeExactly(outputFd, sizePickle, 0, "the ASAR size pickle");
    writeExactly(
      outputFd,
      headerPickle,
      sizePickle.length,
      "the ASAR header pickle",
    );

    for (const record of plan.records) {
      if (record.isLink || record.isUnpacked) continue;
      const offset = toSafeInteger(
        record.outputEntry.offset,
        `Output offset of ${record.relativePath}`,
      );
      copySourceToDescriptor(
        record.source,
        outputFd,
        dataOffset + offset,
      );
    }
    fs.ftruncateSync(outputFd, dataOffset + plan.packedSize);
    fs.fsyncSync(outputFd);
  } finally {
    fs.closeSync(outputFd);
  }

  if (plan.unpackedCount > 0) {
    fs.mkdirSync(temporaryUnpackedRoot, { recursive: false });
    for (const record of plan.records) {
      if (!record.isUnpacked || record.isLink) continue;
      copySourceToFile(
        record.source,
        nativeArchivePath(temporaryUnpackedRoot, record.relativePath),
        record.outputEntry.executable === true,
      );
    }
  }

  return { dataOffset, temporaryUnpackedRoot };
}

function createOutputSource(archive, record) {
  if (record.isUnpacked) {
    return createFileSource(
      nativeArchivePath(`${archive.archivePath}.unpacked`, record.relativePath),
      `rebuilt unpacked file ${record.relativePath}`,
    );
  }
  return createArchiveSource(
    archive,
    record.originalEntry,
    record.relativePath,
  );
}

function verifyStagedArchive(temporaryPath, plan, verifyAll) {
  const rebuilt = parseArchive(temporaryPath);
  try {
    if (JSON.stringify(rebuilt.header) !== JSON.stringify(plan.outputHeader)) {
      throw new Error("The staged ASAR header differs from the planned header.");
    }

    const { records: rebuiltRecords } = flattenHeader(rebuilt.header);
    if (rebuiltRecords.length !== plan.records.length) {
      throw new Error("The staged ASAR file count changed during serialization.");
    }

    const rebuiltByPath = new Map(
      rebuiltRecords.map((record) => [archivePathKey(record.relativePath), record]),
    );
    let packedOffset = 0n;
    for (const record of rebuiltRecords) {
      if (record.isLink || record.isUnpacked) continue;
      const actualOffset = BigInt(
        toSafeInteger(
          record.originalEntry.offset,
          `Staged offset of ${record.relativePath}`,
        ),
      );
      if (actualOffset !== packedOffset) {
        throw new Error(`Packed offsets are not contiguous at ${record.relativePath}.`);
      }
      packedOffset += BigInt(
        toSafeInteger(record.originalEntry.size, `Size of ${record.relativePath}`),
      );
    }

    const expectedArchiveSize = BigInt(rebuilt.dataOffset) + packedOffset;
    const actualArchiveSize = fs.statSync(temporaryPath, { bigint: true }).size;
    if (actualArchiveSize !== expectedArchiveSize) {
      throw new Error("The staged ASAR has trailing or missing packed data.");
    }

    let integrityChecks = 0;
    const verifiedIntegrity = new Set();
    if (verifyAll) {
      for (const record of rebuiltRecords) {
        if (record.isLink) continue;
        const source = createOutputSource(rebuilt, record);
        if (source.size !== record.originalEntry.size) {
          throw new Error(`Size verification failed for ${record.relativePath}.`);
        }
        assertIntegrity(
          record.originalEntry,
          computeIntegrity(source),
          record.relativePath,
        );
        verifiedIntegrity.add(archivePathKey(record.relativePath));
        integrityChecks += 1;
      }
    }

    let overlayChecks = 0;
    for (const plannedRecord of plan.records) {
      if (!plannedRecord.overlay) continue;
      const rebuiltRecord = rebuiltByPath.get(
        archivePathKey(plannedRecord.relativePath),
      );
      if (!rebuiltRecord || rebuiltRecord.isLink) {
        throw new Error(
          `Overlay target is missing after repack: ${plannedRecord.relativePath}`,
        );
      }

      const overlaySource = createFileSource(
        plannedRecord.overlay.absolutePath,
        `overlay ${plannedRecord.relativePath}`,
      );
      const rebuiltSource = createOutputSource(rebuilt, rebuiltRecord);
      compareSources(overlaySource, rebuiltSource, plannedRecord.relativePath);

      const key = archivePathKey(plannedRecord.relativePath);
      if (!verifiedIntegrity.has(key)) {
        assertIntegrity(
          rebuiltRecord.originalEntry,
          computeIntegrity(rebuiltSource),
          rebuiltRecord.relativePath,
        );
      }
      overlayChecks += 1;
    }

    return { integrityChecks, overlayChecks };
  } finally {
    closeArchive(rebuilt);
  }
}

function removeTemporaryPath(temporaryPath) {
  if (!temporaryPath || !fs.existsSync(temporaryPath)) return;
  const stat = fs.lstatSync(temporaryPath);
  if (stat.isDirectory() && !stat.isSymbolicLink()) {
    fs.rmSync(temporaryPath, { recursive: true, force: true });
  } else {
    fs.unlinkSync(temporaryPath);
  }
}

function publishStagedArchive(temporaryPath, outputPath, hasUnpackedFiles) {
  const temporaryUnpacked = `${temporaryPath}.unpacked`;
  const outputUnpacked = `${outputPath}.unpacked`;
  let unpackedPublished = false;

  if (fs.existsSync(outputPath)) {
    throw new Error(`Refusing to overwrite existing output: ${outputPath}`);
  }
  if (hasUnpackedFiles && fs.existsSync(outputUnpacked)) {
    throw new Error(`Refusing to overwrite existing output: ${outputUnpacked}`);
  }

  try {
    if (hasUnpackedFiles) {
      fs.renameSync(temporaryUnpacked, outputUnpacked);
      unpackedPublished = true;
    }
    fs.renameSync(temporaryPath, outputPath);
  } catch (error) {
    if (unpackedPublished && fs.existsSync(outputUnpacked)) {
      removeTemporaryPath(outputUnpacked);
    }
    throw error;
  }
}

function main() {
  const options = parseArguments(process.argv.slice(2));
  if (!options) return;

  if (!fs.existsSync(options.inputPath)) {
    throw new Error(`Original ASAR does not exist: ${options.inputPath}`);
  }
  if (!fs.existsSync(options.overlayRoot)) {
    throw new Error(`Overlay root does not exist: ${options.overlayRoot}`);
  }
  if (!fs.statSync(options.overlayRoot).isDirectory()) {
    throw new Error(`Overlay root is not a directory: ${options.overlayRoot}`);
  }
  if (comparablePath(options.inputPath) === comparablePath(options.outputPath)) {
    throw new Error("The output ASAR must not be the original ASAR.");
  }
  if (fs.existsSync(options.outputPath)) {
    throw new Error(`Refusing to overwrite existing output: ${options.outputPath}`);
  }

  const inputRealPath = fs.realpathSync(options.inputPath);
  const overlayRealRoot = fs.realpathSync(options.overlayRoot);
  if (comparablePath(inputRealPath) === comparablePath(options.outputPath)) {
    throw new Error("The output ASAR resolves to the original ASAR.");
  }

  fs.mkdirSync(path.dirname(options.outputPath), { recursive: true });
  const temporaryPath = uniqueTemporaryPath(options.outputPath);
  let inputArchive = null;

  try {
    inputArchive = parseArchive(inputRealPath);
    const plan = buildPlan(
      inputArchive,
      overlayRealRoot,
      options.additions,
    );
    const outputUnpacked = `${options.outputPath}.unpacked`;
    if (plan.unpackedCount > 0 && fs.existsSync(outputUnpacked)) {
      throw new Error(`Refusing to overwrite existing output: ${outputUnpacked}`);
    }

    writeStagedArchive(plan, temporaryPath);
    const verification = verifyStagedArchive(
      temporaryPath,
      plan,
      options.verify,
    );
    publishStagedArchive(
      temporaryPath,
      options.outputPath,
      plan.unpackedCount > 0,
    );

    const outputSize = fs.statSync(options.outputPath).size;
    console.log(
      `Repacked ${plan.records.length} files and ${plan.directoryCount} directories ` +
        `(${plan.packedCount} packed, ${plan.unpackedCount} unpacked, ${plan.linkCount} links).`,
    );
    console.log(
      `Applied ${plan.replacementCount} replacement overlay(s) and added ${plan.addedCount} packed file(s).`,
    );
    console.log(`Wrote ${options.outputPath} (${outputSize} bytes).`);
    if (plan.unpackedCount > 0) {
      console.log(`Wrote unpacked payloads to ${outputUnpacked}.`);
    }
    console.log(
      `Verification: reparsed output and byte-checked ${verification.overlayChecks} overlay file(s)` +
        (options.verify
          ? `; validated SHA-256 integrity for ${verification.integrityChecks} file(s).`
          : "."),
    );
  } finally {
    closeArchive(inputArchive);
    removeTemporaryPath(temporaryPath);
    removeTemporaryPath(`${temporaryPath}.unpacked`);
  }
}

try {
  main();
} catch (error) {
  console.error(`repack-asar: ${error.message}`);
  process.exitCode = 1;
}
