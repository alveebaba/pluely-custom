const fs = require("fs");
const path = require("path");
const { appDataDirectory } = require("../core/app-identity");

const PROFILE_FILES = ["resume.md", "stories.md", "job-description.md", "instructions.md"];

function developmentProfileDir() {
  return path.resolve(__dirname, "../../../profile");
}

function targetProfileDir({ app, env = process.env } = {}) {
  if (env.LOCALAPPDATA) {
    return path.join(appDataDirectory({ platform: 'win32', env }), "profile");
  }
  const userData = app && app.getPath("userData");
  if (!userData) throw new Error("Windows application data directory is unavailable");
  return path.join(userData, "profile");
}

function ensureProfileDirectory({ app, fsImpl = fs, env = process.env } = {}) {
  if (!app || !app.isPackaged) {
    return developmentProfileDir();
  }

  const destination = targetProfileDir({ app, env });
  const templates = path.join(process.resourcesPath, "profile");
  fsImpl.mkdirSync(destination, { recursive: true });
  for (const filename of PROFILE_FILES) {
    const target = path.join(destination, filename);
    if (!fsImpl.existsSync(target)) {
      fsImpl.copyFileSync(path.join(templates, filename), target);
    }
  }
  return destination;
}

module.exports = {
  PROFILE_FILES,
  developmentProfileDir,
  ensureProfileDirectory,
  targetProfileDir,
};
