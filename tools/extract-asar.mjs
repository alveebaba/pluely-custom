import fs from "node:fs";
import path from "node:path";

const [archivePath, outputPath] = process.argv.slice(2);

if (!archivePath || !outputPath) {
  console.error("Usage: node tools/extract-asar.mjs <archive.asar> <output-directory>");
  process.exit(1);
}

const input = path.resolve(archivePath);
const output = path.resolve(outputPath);
const unpackedRoot = `${input}.unpacked`;
const archive = fs.openSync(input, "r");

try {
  const sizePickle = Buffer.alloc(8);
  fs.readSync(archive, sizePickle, 0, sizePickle.length, 0);
  const headerSize = sizePickle.readUInt32LE(4);
  const headerPickle = Buffer.alloc(headerSize);
  fs.readSync(archive, headerPickle, 0, headerSize, 8);

  const jsonSize = headerPickle.readUInt32LE(4);
  const header = JSON.parse(
    headerPickle.subarray(8, 8 + jsonSize).toString("utf8"),
  );
  const dataOffset = 8 + headerSize;
  let extracted = 0;

  function extractTree(node, relativePath = "") {
    for (const [name, entry] of Object.entries(node.files ?? {})) {
      const childPath = relativePath ? path.join(relativePath, name) : name;

      // The packaged dependencies are not needed for source inspection and make
      // the extracted tree much larger. The original archive remains untouched.
      if (childPath === "node_modules" || childPath.startsWith(`node_modules${path.sep}`)) {
        continue;
      }

      const destination = path.join(output, childPath);
      if (entry.files) {
        fs.mkdirSync(destination, { recursive: true });
        extractTree(entry, childPath);
        continue;
      }

      fs.mkdirSync(path.dirname(destination), { recursive: true });

      if (entry.link) {
        const target = path.resolve(path.dirname(destination), entry.link);
        fs.symlinkSync(target, destination);
      } else if (entry.unpacked) {
        fs.copyFileSync(path.join(unpackedRoot, childPath), destination);
      } else {
        const size = Number(entry.size ?? 0);
        const contents = Buffer.alloc(size);
        if (size > 0) {
          fs.readSync(
            archive,
            contents,
            0,
            size,
            dataOffset + Number(entry.offset),
          );
        }
        fs.writeFileSync(destination, contents);
      }

      if (entry.executable && process.platform !== "win32") {
        fs.chmodSync(destination, 0o755);
      }
      extracted += 1;
    }
  }

  fs.mkdirSync(output, { recursive: true });
  extractTree(header);
  console.log(`Extracted ${extracted} non-dependency files to ${output}`);
} finally {
  fs.closeSync(archive);
}
