#!/usr/bin/env node

import { existsSync, mkdirSync, readFileSync, copyFileSync, rmSync, writeFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { homedir } from "node:os";

const repoRoot = process.env.APP_RELEASE_REPO_ROOT
  ? resolve(process.env.APP_RELEASE_REPO_ROOT)
  : process.cwd();
const defaultDerivedRoot = process.env.APP_RELEASE_DERIVED_ROOT ?? "/tmp/sil-app-release";

function usage() {
  console.log(`Usage:
  app-release --config apps/stacks/release/ios.json --mode validate
  app-release --config apps/stacks/release/ios.json --mode screenshots --output ~/Desktop/stacks-shots
  app-release --config apps/stacks/release/ios.json --mode all

Modes:
  preflight            Report what can run and what upload/distribution config is missing.
  validate             Run the app's configured validation command.
  verify               Alias for validate.
  screenshots          Build simulator app and capture configured screenshots.
  site-screenshots     Capture configured screenshots into site/public/screenshots/apps.
  promo-video          Build simulator/app preview videos.
  promo-videos         Alias for promo-video.
  videos               Alias for promo-video.
  archive              Create an archive and optional IPA/PKG/APP export.
  package              macOS only. Wrap the exported app in a .pkg or .dmg.
  notarize             macOS only. Submit with notarytool and staple the ticket.
  upload-build         Upload a configured IPA (iOS) or PKG (macOS) with xcrun altool.
  prepare-metadata     Export repo-owned metadata JSON to Fastlane Deliver format.
  upload-metadata      Upload metadata with Fastlane Deliver.
  prepare-screenshots  Copy screenshots into a Fastlane Deliver-compatible folder.
  upload-screenshots   Run fastlane deliver for screenshots only.
  distribute           Upload build and screenshots. On macOS Developer ID: package and notarize.
  all                  validate, screenshots, archive, prepare-screenshots.

Flags:
  --config <path>      Required JSON config path.
  --mode <mode>        Default: all.
  --output <path>      Override screenshots/video output directory.
  --skip-validate      Skip validation in all mode.
  --upload            In all mode, also upload build and screenshots.
  --dry-run           Print commands without running side-effect commands.
`);
}

function parseArgs(argv) {
  const args = {
    mode: "all",
    upload: false,
    dryRun: false,
    skipValidate: false
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    switch (arg) {
    case "--help":
    case "-h":
      args.help = true;
      break;
    case "--config":
      args.config = argv[++index];
      break;
    case "--mode":
      args.mode = argv[++index];
      break;
    case "--output":
      args.output = argv[++index];
      break;
    case "--upload":
      args.upload = true;
      break;
    case "--dry-run":
      args.dryRun = true;
      break;
    case "--skip-validate":
      args.skipValidate = true;
      break;
    default:
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return args;
}

function loadConfig(configPath) {
  const absolutePath = pathFromRepo(configPath);
  const config = JSON.parse(readFileSync(absolutePath, "utf8"));
  config.__path = absolutePath;
  config.__dir = dirname(absolutePath);
  return config;
}

function pathFromRepo(value) {
  return isAbsolute(value) ? value : resolve(repoRoot, value);
}

function expandPath(value) {
  if (!value) { return value; }
  if (value === "~") { return homedir(); }
  if (value.startsWith("~/")) { return join(homedir(), value.slice(2)); }
  return isAbsolute(value) ? value : resolve(repoRoot, value);
}

function shellQuote(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}

function commandString(command, args) {
  return [command, ...args.map(shellQuote)].join(" ");
}

// Keeps secrets passed as command arguments (notarytool app-specific passwords)
// out of the echoed command line. `options.redact` is opt-in, so commands that
// never handle secrets print exactly as before.
function redactSecrets(text, secrets) {
  let output = text;
  for (const secret of secrets ?? []) {
    if (!secret) { continue; }
    output = output.replaceAll(String(secret), "***");
  }
  return output;
}

function run(command, args = [], options = {}) {
  const cwd = options.cwd ?? repoRoot;
  const env = { ...process.env, ...(options.env ?? {}) };
  console.log(`\n$ ${redactSecrets(commandString(command, args), options.redact)}`);
  if (options.dryRun) {
    return { stdout: "", stderr: "", status: 0 };
  }

  const result = spawnSync(command, args, {
    cwd,
    env,
    encoding: "utf8",
    stdio: options.capture ? "pipe" : "inherit"
  });

  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0 && !options.allowFailure) {
    throw new Error(`${command} exited with status ${result.status}`);
  }
  return result;
}

function runShell(script, options = {}) {
  run("/bin/bash", ["-lc", script], options);
}

function requireFields(config, fields) {
  for (const field of fields) {
    if (config[field] == null || config[field] === "") {
      throw new Error(`Missing required config field: ${field}`);
    }
  }
}

function iosDir(config) {
  return pathFromRepo(config.iosDir ?? `apps/${config.app}/ios`);
}

function projectPath(config) {
  return pathFromRepo(config.project);
}

function derivedPath(config, name) {
  return resolve(defaultDerivedRoot, config.app, name);
}

function appProductName(config) {
  return config.productName ?? config.scheme;
}

function platformFor(config) {
  const platform = String(config.platform ?? "ios").toLowerCase();
  return platform === "macos" || platform === "mac" ? "macos" : "ios";
}

// Distribution method for the exported artifact. Mirrors the `method` key of the
// export options plist. `app-store-connect` is the default, so configs that never
// set it keep the current App Store behavior.
function archiveMethod(config) {
  const method = String(config.archive?.method ?? "app-store-connect").toLowerCase();
  return method === "developer-id" || method === "developer_id" || method === "developerid"
    ? "developer-id"
    : "app-store-connect";
}

function isMacosDeveloperId(config) {
  return platformFor(config) === "macos" && archiveMethod(config) === "developer-id";
}

function simulatorAppPath(config) {
  return join(derivedPath(config, "screenshots-derived-data"), "Build/Products/Debug-iphonesimulator", `${appProductName(config)}.app`);
}

function runValidation(config, args) {
  const validation = config.validation ?? {};
  if (validation.command) {
    runShell(validation.command, { cwd: pathFromRepo(validation.cwd ?? "."), dryRun: args.dryRun });
    return;
  }

  const script = validation.script ?? `apps/${config.app}/ios/scripts/validate-local.sh`;
  run(pathFromRepo(script), [], { cwd: repoRoot, dryRun: args.dryRun });
}

function preflight(config, args) {
  const exportOptions = config.archive?.exportOptionsPlist ? pathFromRepo(config.archive.exportOptionsPlist) : null;
  const platform = platformFor(config);
  const artifact = uploadArtifactPath(config);
  const appleId = config.upload?.appleId ?? config.appleId;
  const apiKeyEnv = config.upload?.apiKeyEnv ?? "APP_STORE_CONNECT_API_KEY_ID";
  const apiIssuerEnv = config.upload?.apiIssuerEnv ?? "APP_STORE_CONNECT_API_ISSUER_ID";

  const rows = [
    ["app", config.app],
    ["platform", platform],
    ["scheme", config.scheme],
    ["bundleId", config.bundleId],
    ["project", existsSync(projectPath(config)) ? "ok" : `missing: ${projectPath(config)}`],
    ["validation", config.validation?.command ? "custom command" : (config.validation?.script ?? "default")],
    ["screenshots.outputDir", screenshotOutputDir(config, args)],
    ["siteScreenshots.outputDir", siteScreenshotOutputDir(config)],
    ["promoVideo.outputDir", promoVideoOutputDir(config, args)],
    ["screenshots.enabledScenarios", String((config.screenshots?.scenarios ?? []).filter((scenario) => scenario.enabled !== false).length)],
    ["screenshots.jobsPerDevice", String(countScreenshotJobsPerDevice(config))],
    ["screenshots.budgetPerDevice", String(config.screenshots?.scenarioBudgetPerDevice ?? "not set")],
    ["archive.exportOptionsPlist", exportOptions ? (existsSync(exportOptions) ? `ok: ${exportOptions}` : `missing: ${exportOptions}`) : "missing"],
    ...(platform === "macos" ? [
      ["archive.method", archiveMethod(config)],
      ["archive.package.format", packageFormat(config)],
      ["archive.package.path", packagedArtifactPath(config) ?? "not configured"],
      ["notarization.target", notarizationTargetPath(config)],
      ["notarization.auth", notarizationCredentialRequirements(config, "notarize").length === 0 ? "ok" : "missing"]
    ] : []),
    [platform === "macos" ? "upload.artifactPath" : "upload.ipaPath", artifact],
    ["upload.appleId", appleId ? String(appleId) : "missing"],
    [apiKeyEnv, process.env[apiKeyEnv] ? "set" : "missing"],
    [apiIssuerEnv, process.env[apiIssuerEnv] ? "set" : "missing"],
    ["fastlane", commandExists("fastlane") ? "available" : "missing"]
  ];

  for (const [key, value] of rows) {
    console.log(`${key}: ${value}`);
  }

  printRequirementSummary(config, args);

  const canDistribute = requirementsForMode(config, args, "distribute").length === 0;
  const canRunLocalValidation = requirementsForMode(config, args, "validate").length === 0;
  const canTakeScreenshots = requirementsForMode(config, args, "screenshots").length === 0;
  console.log(`canRunLocalValidation: ${canRunLocalValidation ? "yes" : "no"}`);
  console.log(`canTakeScreenshots: ${canTakeScreenshots ? "yes" : "no"}`);
  console.log(`canDistribute: ${canDistribute ? "yes" : "no"}`);
}

function commandExists(command) {
  const result = spawnSync("/bin/bash", ["-lc", `command -v ${shellQuote(command)}`], {
    cwd: repoRoot,
    encoding: "utf8",
    stdio: "pipe"
  });
  return result.status === 0;
}

function addIssue(issues, module, type, message) {
  issues.push({ module, type, message });
}

function checkFields(issues, module, config, fields) {
  for (const field of fields) {
    if (config[field] == null || config[field] === "") {
      addIssue(issues, module, "config", `Missing required config field: ${field}`);
    }
  }
}

function checkCommand(issues, module, command, hint) {
  if (!commandExists(command)) {
    addIssue(issues, module, "dependency", `Missing command: ${command}${hint ? ` (${hint})` : ""}`);
  }
}

function checkPath(issues, module, label, value) {
  if (!value || !existsSync(value)) {
    addIssue(issues, module, "file", `${label} not found: ${value ?? "not configured"}`);
  }
}

// notarytool and stapler ship inside Xcode instead of on PATH, so they are
// resolved through xcrun rather than `command -v`.
function xcrunToolExists(tool) {
  const result = spawnSync("/usr/bin/xcrun", ["--find", tool], {
    cwd: repoRoot,
    encoding: "utf8",
    stdio: "pipe"
  });
  return result.status === 0;
}

function checkXcrunTool(issues, module, tool, hint) {
  if (!xcrunToolExists(tool)) {
    addIssue(issues, module, "dependency", `Missing xcrun tool: ${tool}${hint ? ` (${hint})` : ""}`);
  }
}

function validationRequirements(config) {
  const issues = [];
  const module = "validate";
  const validation = config.validation ?? {};
  if (validation.command) {
    checkCommand(issues, module, "/bin/bash");
    return issues;
  }

  const script = pathFromRepo(validation.script ?? `apps/${config.app}/ios/scripts/validate-local.sh`);
  checkPath(issues, module, "validation script", script);
  return issues;
}

function xcodeProjectRequirements(config, module, needsBundleId = false) {
  const issues = [];
  checkFields(issues, module, config, needsBundleId
    ? ["app", "scheme", "project", "bundleId"]
    : ["app", "scheme", "project"]);
  if (config.project) {
    checkPath(issues, module, "Xcode project", projectPath(config));
  }
  if (platformFor(config) === "macos") {
    checkCommand(issues, module, "xcodebuild", "install Xcode command line tools");
    return issues;
  }
  checkPath(issues, module, "iOS directory", iosDir(config));
  checkCommand(issues, module, "xcodegen", "install with: brew install xcodegen");
  checkCommand(issues, module, "xcodebuild", "install Xcode command line tools");
  return issues;
}

function screenshotRequirements(config, module = "screenshots") {
  const issues = xcodeProjectRequirements(config, module, true);
  if (!config.screenshots) {
    addIssue(issues, module, "config", "Missing screenshots config.");
  }
  if (platformFor(config) === "macos") {
    checkCommand(issues, module, "screencapture", "built into macOS");
    return issues;
  }
  checkCommand(issues, module, "xcrun", "install Xcode command line tools");
  return issues;
}

function promoVideoRequirements(config) {
  const module = "promo-video";
  const issues = screenshotRequirements(config, module);
  checkCommand(issues, module, "ffmpeg", "install with: brew install ffmpeg");
  const screenshots = config.screenshots ?? {};
  try {
    const promo = promoVideoConfig(config);
    const segments = promo.recordings?.length ? [] : promoSegments(config, screenshots);
    const recordings = promo.recordings ?? [];
    if (
      segments.some((segment) => ["title", "card", "cta", "image"].includes(segment.type))
      || recordings.some((recording) => recording.cursor?.enabled !== false && (recording.cursor || recording.clicks?.length))
    ) {
      checkCommand(issues, module, "magick", "install with: brew install imagemagick");
    }
  } catch (error) {
    addIssue(issues, module, "config", error.message);
  }
  return issues;
}

function archiveRequirements(config) {
  const module = "archive";
  const issues = xcodeProjectRequirements(config, module);
  if (config.archive?.exportOptionsPlist) {
    checkPath(issues, module, "archive.exportOptionsPlist", pathFromRepo(config.archive.exportOptionsPlist));
  }
  return issues;
}

function uploadBuildRequirements(config, args) {
  const module = "upload-build";
  const issues = [];
  const upload = config.upload ?? {};
  checkFields(issues, module, config, ["bundleId"]);
  checkCommand(issues, module, "xcrun", "install Xcode command line tools");
  const apiKeyEnv = upload.apiKeyEnv ?? "APP_STORE_CONNECT_API_KEY_ID";
  const apiIssuerEnv = upload.apiIssuerEnv ?? "APP_STORE_CONNECT_API_ISSUER_ID";
  if (!process.env[apiKeyEnv]) {
    addIssue(issues, module, "config", `Missing environment variable: ${apiKeyEnv}`);
  }
  if (!process.env[apiIssuerEnv]) {
    addIssue(issues, module, "config", `Missing environment variable: ${apiIssuerEnv}`);
  }
  if (isMacosDeveloperId(config)) {
    addIssue(issues, module, "config", "upload-build needs archive.method app-store-connect; Developer ID builds are distributed with notarize.");
  }
  const artifact = uploadArtifactPath(config);
  if (!args.dryRun) {
    checkPath(issues, module, uploadArtifactLabel(config), artifact);
  }
  return issues;
}

function packageRequirements(config, args, options = {}) {
  const module = "package";
  const issues = [];
  const format = packageFormat(config);
  if (format === "none") { return issues; }
  if (platformFor(config) !== "macos") {
    addIssue(issues, module, "config", "archive.package is only supported for platform macos.");
    return issues;
  }
  if (format === "pkg") {
    checkCommand(issues, module, "productbuild", "install Xcode command line tools");
  } else if (format === "dmg") {
    checkCommand(issues, module, "hdiutil", "built into macOS");
  } else {
    addIssue(issues, module, "config", `Unknown archive.package.format: ${format}`);
  }
  if (!args.dryRun && !options.sourceWillBeGenerated) {
    checkPath(issues, module, "package source", packageSourcePath(config));
  }
  return issues;
}

function notarizationCredentialRequirements(config, module) {
  const issues = [];
  const notarization = config.notarization ?? {};
  if (notarization.keychainProfile) { return issues; }

  if (notarization.apiKeyPath) {
    const apiKeyEnv = notarization.apiKeyEnv ?? "APP_STORE_CONNECT_API_KEY_ID";
    const apiIssuerEnv = notarization.apiIssuerEnv ?? "APP_STORE_CONNECT_API_ISSUER_ID";
    checkPath(issues, module, "notarization.apiKeyPath", expandPath(notarization.apiKeyPath));
    if (!process.env[apiKeyEnv]) {
      addIssue(issues, module, "config", `Missing environment variable: ${apiKeyEnv}`);
    }
    if (!process.env[apiIssuerEnv]) {
      addIssue(issues, module, "config", `Missing environment variable: ${apiIssuerEnv}`);
    }
    return issues;
  }

  const passwordEnv = notarization.passwordEnv ?? "APP_RELEASE_NOTARY_PASSWORD";
  if (!notarization.appleId || !notarization.teamId || !process.env[passwordEnv]) {
    addIssue(issues, module, "config", notarizationCredentialsError(passwordEnv));
  }
  return issues;
}

function notarizeRequirements(config, args, options = {}) {
  const module = "notarize";
  const issues = [];
  if (platformFor(config) !== "macos") {
    addIssue(issues, module, "config", "notarize is only supported for platform macos.");
    return issues;
  }
  checkCommand(issues, module, "xcrun", "install Xcode command line tools");
  checkXcrunTool(issues, module, "notarytool", "included with Xcode 13 and later");
  checkXcrunTool(issues, module, "stapler", "included with Xcode command line tools");
  if (notarizationTargetPath(config).endsWith(".app")) {
    checkCommand(issues, module, "ditto", "built into macOS");
  }
  issues.push(...notarizationCredentialRequirements(config, module));
  if (!args.dryRun && !options.artifactWillBeGenerated) {
    checkPath(issues, module, "notarization artifact", notarizationTargetPath(config));
  }
  return issues;
}

function metadataRequirements(config, module = "prepare-metadata") {
  const issues = [];
  const sourceDir = metadataSourceDir(config);
  checkPath(issues, module, "metadata source directory", sourceDir);
  for (const locale of metadataLocales(config)) {
    checkPath(issues, module, `metadata JSON for ${locale}`, join(sourceDir, `${locale}.json`));
  }
  return issues;
}

function uploadMetadataRequirements(config) {
  const module = "upload-metadata";
  const issues = metadataRequirements(config, module);
  checkFields(issues, module, config, ["bundleId"]);
  if (!(config.upload?.appleId ?? config.appleId ?? config.appStoreId)) {
    addIssue(issues, module, "config", "Missing upload.appleId, appleId, or appStoreId in config.");
  }
  checkCommand(issues, module, "fastlane", "install with: brew install fastlane or gem install fastlane");
  return issues;
}

function prepareScreenshotsRequirements(config, args, module = "prepare-screenshots", options = {}) {
  const issues = [];
  if (!config.screenshots) {
    addIssue(issues, module, "config", "Missing screenshots config.");
    return issues;
  }
  if (options.sourceWillBeGenerated) {
    return issues;
  }
  const sourceDir = screenshotOutputDir(config, args);
  checkPath(issues, module, "screenshot output directory", sourceDir);
  return issues;
}

function uploadScreenshotsRequirements(config, args, options = {}) {
  const module = "upload-screenshots";
  const issues = prepareScreenshotsRequirements(config, args, module, options);
  checkFields(issues, module, config, ["bundleId"]);
  if (!(config.upload?.appleId ?? config.appleId)) {
    addIssue(issues, module, "config", "Missing upload.appleId or appleId in config.");
  }
  checkCommand(issues, module, "fastlane", "install with: brew install fastlane or gem install fastlane");
  return issues;
}

function dedupeIssues(issues) {
  const seen = new Set();
  return issues.filter((issue) => {
    const key = `${issue.module}|${issue.type}|${issue.message}`;
    if (seen.has(key)) { return false; }
    seen.add(key);
    return true;
  });
}

function requirementsForMode(config, args, mode) {
  switch (mode) {
  case "validate":
  case "verify":
    return validationRequirements(config);
  case "screenshots":
    return screenshotRequirements(config);
  case "site-screenshots":
    return screenshotRequirements(config, "site-screenshots");
  case "promo-video":
  case "promo-videos":
  case "videos":
    return promoVideoRequirements(config);
  case "archive":
    return archiveRequirements(config);
  case "package":
    return packageRequirements(config, args);
  case "notarize":
    return notarizeRequirements(config, args);
  case "upload-build":
    return uploadBuildRequirements(config, args);
  case "prepare-metadata":
    return metadataRequirements(config);
  case "upload-metadata":
    return uploadMetadataRequirements(config);
  case "prepare-screenshots":
    return prepareScreenshotsRequirements(config, args);
  case "upload-screenshots":
    return uploadScreenshotsRequirements(config, args);
  case "distribute":
    if (isMacosDeveloperId(config)) {
      return dedupeIssues([
        ...packageRequirements(config, args),
        ...notarizeRequirements(config, args, { artifactWillBeGenerated: packageFormat(config) !== "none" })
      ]);
    }
    return dedupeIssues([
      ...uploadBuildRequirements(config, args),
      ...uploadMetadataRequirements(config),
      ...uploadScreenshotsRequirements(config, args)
    ]);
  case "all":
    return dedupeIssues([
      ...(args.skipValidate ? [] : validationRequirements(config)),
      ...screenshotRequirements(config),
      ...archiveRequirements(config),
      ...metadataRequirements(config),
      ...prepareScreenshotsRequirements(config, args, "prepare-screenshots", { sourceWillBeGenerated: true }),
      ...(args.upload ? (isMacosDeveloperId(config) ? [
        ...packageRequirements(config, args, { sourceWillBeGenerated: true }),
        ...notarizeRequirements(config, args, { artifactWillBeGenerated: true })
      ] : [
        ...uploadBuildRequirements(config, args),
        ...uploadMetadataRequirements(config),
        ...uploadScreenshotsRequirements(config, args, { sourceWillBeGenerated: true })
      ]) : [])
    ]);
  default:
    return [];
  }
}

function assertModeRequirements(config, args, mode) {
  const issues = requirementsForMode(config, args, mode);
  if (issues.length === 0) { return; }

  console.error(`\n${mode} cannot run. Fix these requirements first:`);
  for (const issue of issues) {
    console.error(`- [${issue.module}] ${issue.type}: ${issue.message}`);
  }
  throw new Error(`Missing ${issues.length} requirement${issues.length === 1 ? "" : "s"} for ${mode}.`);
}

function printRequirementSummary(config, args) {
  const modes = [
    "validate",
    "screenshots",
    "promo-video",
    "archive",
    ...(platformFor(config) === "macos" ? ["package", "notarize"] : []),
    "prepare-metadata",
    "prepare-screenshots",
    "upload-build",
    "upload-metadata",
    "upload-screenshots"
  ];

  console.log("\nModule requirements:");
  for (const mode of modes) {
    const issues = requirementsForMode(config, args, mode);
    if (issues.length === 0) {
      console.log(`${mode}: ok`);
      continue;
    }
    console.log(`${mode}: missing ${issues.length}`);
    for (const issue of issues) {
      console.log(`  - ${issue.type}: ${issue.message}`);
    }
  }
}

function runXcodegen(config, args) {
  run("xcodegen", ["generate"], { cwd: iosDir(config), dryRun: args.dryRun });
}

function buildSimulatorApp(config, args, device) {
  runXcodegen(config, args);
  const destination = device.udidForBuild ? `platform=iOS Simulator,id=${device.udidForBuild}` : `platform=iOS Simulator,OS=${device.os},name=${device.name}`;
  const quietBuild = config.screenshots?.quietBuild ?? true;
  run("xcodebuild", [
    "build",
    ...(quietBuild ? ["-quiet"] : []),
    "-project", projectPath(config),
    "-scheme", config.scheme,
    "-configuration", config.screenshots?.configuration ?? "Debug",
    "-destination", destination,
    "-derivedDataPath", derivedPath(config, "screenshots-derived-data")
  ], { cwd: iosDir(config), dryRun: args.dryRun });
}

function listSimulators(args) {
  const result = run("xcrun", ["simctl", "list", "devices", "available", "--json"], { capture: true, dryRun: args.dryRun });
  if (args.dryRun) { return []; }
  return JSON.parse(result.stdout).devices;
}

function listDeviceTypes(args) {
  const result = run("xcrun", ["simctl", "list", "devicetypes", "--json"], { capture: true, dryRun: args.dryRun });
  if (args.dryRun) { return []; }
  return JSON.parse(result.stdout).devicetypes;
}

function listRuntimes(args) {
  const result = run("xcrun", ["simctl", "list", "runtimes", "available", "--json"], { capture: true, dryRun: args.dryRun });
  if (args.dryRun) { return []; }
  return JSON.parse(result.stdout).runtimes;
}

function findSimulator(device, args) {
  if (args.dryRun) { return device.udid ?? "DRY-RUN-SIMULATOR"; }
  if (device.udid) { return device.udid; }
  const devicesByRuntime = listSimulators(args);
  for (const [runtime, devices] of Object.entries(devicesByRuntime)) {
    if (!runtime.includes(`iOS-${device.os.replaceAll(".", "-")}`)) { continue; }
    const match = devices.find((candidate) => candidate.name === device.name);
    if (match) { return match.udid; }
  }
  if (device.createIfMissing !== false) {
    return createSimulator(device, args);
  }
  throw new Error(`No available simulator found for ${device.name} iOS ${device.os}. Boot it/create it in Xcode or set devices[].udid.`);
}

function createSimulator(device, args) {
  const deviceType = listDeviceTypes(args).find((candidate) => candidate.name === device.name);
  if (!deviceType) {
    throw new Error(`No simulator device type found for ${device.name}.`);
  }

  const runtime = listRuntimes(args).find((candidate) => candidate.version === device.os && candidate.isAvailable);
  if (!runtime) {
    throw new Error(`No available simulator runtime found for iOS ${device.os}.`);
  }

  const name = device.simulatorName ?? `${device.name} ${device.os} App Release`;
  const result = run("xcrun", ["simctl", "create", name, deviceType.identifier, runtime.identifier], { capture: true, dryRun: args.dryRun });
  return result.stdout.trim();
}

function bootSimulator(udid, args) {
  run("xcrun", ["simctl", "boot", udid], { dryRun: args.dryRun, capture: true, allowFailure: true });
  run("xcrun", ["simctl", "bootstatus", udid, "-b"], { dryRun: args.dryRun });
}

function setStatusBar(udid, statusBar, args) {
  if (!statusBar) { return; }
  const pairs = Object.entries(statusBar).flatMap(([key, value]) => [`--${key}`, String(value)]);
  run("xcrun", ["simctl", "status_bar", udid, "override", ...pairs], { dryRun: args.dryRun });
}

function resetStatusBar(udid, statusBar, args) {
  if (!statusBar) { return; }
  run("xcrun", ["simctl", "status_bar", udid, "clear"], { dryRun: args.dryRun });
}

function eraseSimulator(udid, shouldErase, args) {
  if (!shouldErase) { return; }
  run("xcrun", ["simctl", "shutdown", udid], { dryRun: args.dryRun, capture: true, allowFailure: true });
  run("xcrun", ["simctl", "erase", udid], { dryRun: args.dryRun });
}

function scenarioLaunchArgs(config, locale, scenario) {
  const baseArgs = config.screenshots?.baseLaunchArgs ?? ["--ui-testing"];
  const scenarioArgs = scenario.launchArgs ?? [];
  return [...baseArgs, ...scenarioArgs].map((value) => (
    String(value)
      .replaceAll("{locale}", locale.id ?? locale)
      .replaceAll("{app}", config.app)
  ));
}

function expandTemplate(value, context) {
  return String(value)
    .replaceAll("{locale}", context.locale)
    .replaceAll("{appLanguage}", context.appLanguage ?? context.locale)
    .replaceAll("{app}", context.app)
    .replaceAll("{colorMode}", context.colorMode.id)
    .replaceAll("{scenario}", context.scenario.id)
    .replaceAll("{level}", context.level == null ? "" : String(context.level))
    .replaceAll("{device}", context.device.displayType ?? context.device.name?.replaceAll(" ", "-") ?? "")
    .replaceAll("{deviceName}", context.device.name ?? context.device.displayType ?? "")
    .replaceAll("{deviceSlug}", slug(context.device.name ?? context.device.displayType ?? ""));
}

function expandLaunchArgs(config, locale, scenario, colorMode, level) {
  const context = {
    app: config.app,
    locale: locale.id,
    appLanguage: locale.appLanguage,
    scenario,
    colorMode,
    level,
    device: {}
  };
  return scenarioLaunchArgs(config, locale, scenario)
    .concat(colorMode.launchArgs ?? [])
    .concat(level == null ? [] : (scenario.levelLaunchArgs ?? ["--level", "{level}"]))
    .map((value) => expandTemplate(value, context))
    .filter((value) => value !== "");
}

function mergedUserDefaults(...groups) {
  return Object.assign({}, ...groups.filter(Boolean));
}

function expandObjectTemplate(object, context) {
  return Object.fromEntries(Object.entries(object ?? {}).map(([key, value]) => [
    expandTemplate(key, context),
    expandTemplate(value, context)
  ]));
}

function simctlChildEnv(env) {
  return Object.fromEntries(Object.entries(env ?? {}).map(([key, value]) => [
    key.startsWith("SIMCTL_CHILD_") ? key : `SIMCTL_CHILD_${key}`,
    String(value)
  ]));
}

function applyUserDefaults(udid, bundleId, defaults, args) {
  for (const [key, value] of Object.entries(defaults ?? {})) {
    const valueArgs = typeof value === "boolean"
      ? ["-bool", value ? "true" : "false"]
      : typeof value === "number"
        ? ["-int", String(value)]
        : ["-string", String(value)];
    run("xcrun", ["simctl", "spawn", udid, "defaults", "write", bundleId, key, ...valueArgs], { dryRun: args.dryRun });
  }
}

function clearUserDefaults(udid, bundleId, keys, args) {
  for (const key of keys) {
    run("xcrun", ["simctl", "spawn", udid, "defaults", "delete", bundleId, key], { dryRun: args.dryRun, capture: true, allowFailure: true });
  }
}

function normalizeLocales(locales) {
  return locales.map((locale) => {
    if (typeof locale === "string") {
      return { id: locale, appLanguage: locale };
    }
    return {
      id: locale.id,
      appLanguage: locale.appLanguage ?? locale.id
    };
  });
}

function screenshotOutputDir(config, args) {
  const baseDir = expandPath(args.output ?? config.screenshots?.outputDir ?? `artifacts/screenshots/${config.app}`);
  return join(baseDir, "screenshots", releaseVersion(config));
}

function siteScreenshotOutputDir(config) {
  return join(repoRoot, "site/public/screenshots/apps", config.app);
}

function promoVideoLayout(config) {
  const promo = promoVideoConfig(config);
  return promo.outputLayout ?? promo.layout ?? "default";
}

function promoVideoConfig(config) {
  return config.promoVideo ?? config.videos ?? {};
}

function promoVideoOutputDir(config, args, device = null) {
  const promo = promoVideoConfig(config);
  const baseDir = expandPath(args.output ?? promo.outputDir ?? `artifacts/videos/${config.app}`);
  if (promoVideoLayout(config) === "app-previews") {
    const deviceSlug = device ? slug(device.name ?? device.displayType ?? "device") : "{device}";
    return join(baseDir, releaseVersion(config), deviceSlug);
  }
  return join(baseDir, "videos", releaseVersion(config));
}

function promoVideoTargetPath(config, args, device) {
  const promo = promoVideoConfig(config);
  const deviceSlug = slug(device.name ?? device.displayType ?? "device");
  const outputDir = promoVideoOutputDir(config, args, device);
  if (promoVideoLayout(config) === "app-previews") {
    const locale = promo.locale ?? promo.defaultLocale ?? "en-US";
    return join(outputDir, `${config.app}-${deviceSlug}-preview-${locale}.mp4`);
  }
  return join(outputDir, `${config.app}-10s-promo-${deviceSlug}.mp4`);
}

function releaseVersion(config) {
  if (config.releaseVersion) { return String(config.releaseVersion); }

  const projectYml = join(iosDir(config), "project.yml");
  if (existsSync(projectYml)) {
    const match = readFileSync(projectYml, "utf8").match(/MARKETING_VERSION:\s*"?([^"\n]+)"?/);
    if (match) { return match[1].trim(); }
  }

  return "unversioned";
}

function slug(value) {
  return String(value)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

function countScreenshotJobsPerDevice(config) {
  const screenshots = config.screenshots ?? {};
  const locales = normalizeLocales(screenshots.locales?.length ? screenshots.locales : ["en-US"]);
  const colorModes = screenshots.colorModes?.length ? screenshots.colorModes : [{ id: "default" }];
  const scenarios = (screenshots.scenarios ?? []).filter((scenario) => scenario.enabled !== false);
  return scenarios.reduce((total, scenario) => {
    const scenarioLocales = normalizeLocales(scenario.locales?.length ? scenario.locales : locales);
    const scenarioColorModes = scenario.colorModes?.length
      ? colorModes.filter((colorMode) => scenario.colorModes.includes(colorMode.id))
      : colorModes;
    const levels = scenario.levels?.length ? scenario.levels : [null];
    return total + scenarioLocales.length * scenarioColorModes.length * levels.length;
  }, 0);
}

function captureScreenshots(config, args, options = {}) {
  if (platformFor(config) === "macos") {
    return captureScreenshotsMacos(config, args, options);
  }
  requireFields(config, ["app", "scheme", "project", "bundleId"]);
  const screenshots = config.screenshots;
  if (!screenshots) {
    throw new Error("Missing screenshots config.");
  }

  const outputDir = options.outputDir ?? screenshotOutputDir(config, args);
  const locales = normalizeLocales(screenshots.locales?.length ? screenshots.locales : ["en-US"]);
  const devices = screenshots.devices?.length ? screenshots.devices : [{ name: "iPhone 16", os: "18.1", displayType: "APP_IPHONE_65" }];
  const colorModes = screenshots.colorModes?.length ? screenshots.colorModes : [{ id: "default" }];
  const scenarios = (screenshots.scenarios?.length ? screenshots.scenarios : [{ id: "home", filename: "01-home.png" }])
    .filter((scenario) => scenario.enabled !== false);
  const budget = screenshots.scenarioBudgetPerDevice;
  const jobsPerDevice = countScreenshotJobsPerDevice(config);
  if (budget != null && jobsPerDevice > budget) {
    throw new Error(`Screenshot config has ${jobsPerDevice} jobs per device, over budget ${budget}.`);
  }

  if (!args.dryRun && options.cleanOutputDir) {
    rmSync(outputDir, { recursive: true, force: true });
  }

  if (!args.dryRun) {
    mkdirSync(outputDir, { recursive: true });
  }

  for (const device of devices) {
    const udid = findSimulator(device, args);
    device.udidForBuild = udid;
    buildSimulatorApp(config, args, device);
    eraseSimulator(udid, screenshots.eraseBeforeCapture ?? false, args);
    bootSimulator(udid, args);
    setStatusBar(udid, screenshots.statusBar, args);
    run("xcrun", ["simctl", "install", udid, simulatorAppPath(config)], { dryRun: args.dryRun });

    for (let index = 0; index < scenarios.length; index += 1) {
      const scenario = scenarios[index];
      const scenarioLocales = normalizeLocales(scenario.locales?.length ? scenario.locales : locales);
      const scenarioColorModes = scenario.colorModes?.length
        ? colorModes.filter((colorMode) => scenario.colorModes.includes(colorMode.id))
        : colorModes;

      for (const locale of scenarioLocales) {
        for (const colorMode of scenarioColorModes) {
          const levels = scenario.levels?.length ? scenario.levels : [null];
          for (const level of levels) {
            const context = { app: config.app, locale: locale.id, appLanguage: locale.appLanguage, colorMode, scenario, level, device };
            const defaults = mergedUserDefaults(screenshots.userDefaults, colorMode.userDefaults, scenario.userDefaults);
            const defaultKeys = Object.keys(defaults);
            clearUserDefaults(udid, config.bundleId, defaultKeys, args);
            applyUserDefaults(udid, config.bundleId, defaults, args);
            const launchEnv = simctlChildEnv(expandObjectTemplate({
              ...screenshots.env,
              ...colorMode.env,
              ...scenario.env
            }, context));

            const launchArgs = expandLaunchArgs(config, locale, scenario, colorMode, level);
            run("xcrun", [
              "simctl", "launch", "--terminate-running-process", udid, config.bundleId, ...launchArgs
            ], { dryRun: args.dryRun, env: launchEnv });

            const waitSeconds = scenario.waitSeconds ?? screenshots.defaultWaitSeconds ?? 2;
            if (!args.dryRun && waitSeconds > 0) {
              Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, waitSeconds * 1000);
            }

            const filenameTemplate = scenario.filename ?? `${String(index + 1).padStart(2, "0")}-{scenario}{level}-{colorMode}.png`;
            const filename = expandTemplate(filenameTemplate, context).replace(/--+/g, "-");
            const targetDir = join(outputDir, slug(device.name ?? device.displayType ?? "device"));
            if (!args.dryRun) {
              mkdirSync(targetDir, { recursive: true });
            }
            run("xcrun", ["simctl", "io", udid, "screenshot", join(targetDir, filename)], { dryRun: args.dryRun });
          }
        }
      }
    }

    resetStatusBar(udid, screenshots.statusBar, args);
  }

  console.log(`\nScreenshots written to ${outputDir}`);
}

const MACOS_WINDOW_ID_SWIFT = `import Foundation
import CoreGraphics

let pid = Int32(CommandLine.arguments.dropFirst().first ?? "") ?? 0
let expectedTitle = CommandLine.arguments.dropFirst(2).first
guard let info = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else { exit(1) }
for w in info {
  let owner = w[kCGWindowOwnerPID as String] as? Int32 ?? 0
  if owner != pid { continue }
  let layer = w[kCGWindowLayer as String] as? Int ?? 0
  if layer != 0 { continue }
  if let expectedTitle {
    let title = w[kCGWindowName as String] as? String
    if title != expectedTitle { continue }
  }
  let bounds = w[kCGWindowBounds as String] as? [String: Any] ?? [:]
  let width = bounds["Width"] as? Double ?? 0
  let height = bounds["Height"] as? Double ?? 0
  if width < 300 || height < 240 { continue }
  if let wid = w[kCGWindowNumber as String] as? Int { print(wid); exit(0) }
}
exit(1)
`;

function macosAppPath(config) {
  return join(derivedPath(config, "screenshots-derived-data"), "Build/Products/Debug", `${appProductName(config)}.app`);
}

function macosExecutablePath(config, args) {
  const app = macosAppPath(config);
  const fallback = join(app, "Contents/MacOS", appProductName(config));
  if (args?.dryRun) { return fallback; }
  const result = spawnSync("/usr/libexec/PlistBuddy", ["-c", "Print CFBundleExecutable", join(app, "Contents/Info.plist")], { encoding: "utf8" });
  const executable = result.status === 0 ? result.stdout.trim() : null;
  return executable ? join(app, "Contents/MacOS", executable) : fallback;
}

// Extra `KEY=VALUE` xcodebuild settings from `screenshots.buildSettings`. Capturing
// macOS screenshots needs an app that launches straight from disk, which on a machine
// with no signing identity in the keychain means CODE_SIGNING_ALLOWED=NO.
function screenshotBuildSettingArgs(config) {
  const settings = config.screenshots?.buildSettings;
  if (!settings) { return []; }
  return Object.entries(settings).map(([key, value]) => `${key}=${value}`);
}

function buildMacosApp(config, args) {
  const quietBuild = config.screenshots?.quietBuild ?? true;
  run("xcodebuild", [
    "build",
    ...(quietBuild ? ["-quiet"] : []),
    "-project", projectPath(config),
    "-scheme", config.scheme,
    "-configuration", config.screenshots?.configuration ?? "Debug",
    "-destination", "platform=macOS",
    "-derivedDataPath", derivedPath(config, "screenshots-derived-data"),
    ...screenshotBuildSettingArgs(config)
  ], { dryRun: args.dryRun });
}

// PIDs currently running a given app executable, newest last.
function macosRunningPids(executable) {
  const result = spawnSync("/usr/bin/pgrep", ["-f", executable], { encoding: "utf8" });
  if (result.status !== 0) { return []; }
  return result.stdout.split("\n").map((line) => Number(line.trim())).filter(Boolean);
}

// Launch through LaunchServices rather than exec'ing the binary. Spawning the
// executable directly leaves the process running without ever creating a window on
// some machines, so window capture then times out. `open` always gives the app a
// proper GUI session; the trade-off is that it returns its own pid, so the app's
// real pid has to be resolved by diffing the running set.
function launchMacosApp(config, args, launchEnv, launchArgs) {
  const appPath = macosAppPath(config);
  const executable = macosExecutablePath(config, args);
  const openArgs = ["-n"];
  for (const [key, value] of Object.entries(launchEnv ?? {})) {
    openArgs.push("--env", `${key}=${value}`);
  }
  openArgs.push(appPath);
  if (launchArgs?.length) { openArgs.push("--args", ...launchArgs); }

  if (args.dryRun) {
    run("open", openArgs, { dryRun: true });
    return 0;
  }

  const before = new Set(macosRunningPids(executable));
  run("open", openArgs, { capture: true });

  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    const fresh = macosRunningPids(executable).filter((pid) => !before.has(pid));
    if (fresh.length) { return fresh[fresh.length - 1]; }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250);
  }
  throw new Error(`Could not launch macOS app: ${appPath}`);
}

function quitMacosApp(config, args, pid) {
  if (!pid) { return; }
  if (args.dryRun) {
    run("kill", [String(pid)], { dryRun: true, allowFailure: true });
    return;
  }
  run("kill", [String(pid)], { allowFailure: true, capture: true });
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 800);
}

function ensureMacosWindowIdHelper(config, args) {
  const binDir = derivedPath(config, "bin");
  const sourcePath = join(binDir, "window-id.swift");
  const binaryPath = join(binDir, "window-id");
  if (args.dryRun) {
    run("swiftc", ["-module-cache-path", join(derivedPath(config, "swift-module-cache")), "-O", "-framework", "CoreGraphics", "-o", binaryPath, sourcePath], { dryRun: true });
    return binaryPath;
  }
  mkdirSync(binDir, { recursive: true });
  writeFileSync(sourcePath, MACOS_WINDOW_ID_SWIFT);
  run("swiftc", ["-module-cache-path", join(derivedPath(config, "swift-module-cache")), "-O", "-framework", "CoreGraphics", "-o", binaryPath, sourcePath], { cwd: binDir });
  return binaryPath;
}

function macosWindowId(config, args, pid, timeoutSeconds = 15, title = null) {
  const binary = ensureMacosWindowIdHelper(config, args);
  if (args.dryRun) { return "DRY-RUN-WINDOW"; }
  const deadline = Date.now() + timeoutSeconds * 1000;
  const start = Date.now();
  while (Date.now() < deadline) {
    const helperArgs = title && Date.now() - start < 2500 ? [String(pid), title] : [String(pid)];
    const result = spawnSync(binary, helperArgs, { encoding: "utf8" });
    if (result.status === 0) {
      const id = result.stdout.trim().split("\n")[0];
      if (id) { return id; }
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
  }
  throw new Error(`No on-screen window found for ${config.app} (pid ${pid}) within ${timeoutSeconds}s.`);
}

function normalizeMacosScreenshot(config, args, filePath, colorMode) {
  const size = config.screenshots?.macosOutputSize ?? { width: 2560, height: 1600 };
  const width = Number(size.width ?? 2560);
  const height = Number(size.height ?? 1600);
  const background = colorMode?.id === "dark"
    ? (config.screenshots?.macosDarkBackground ?? "#111315")
    : (config.screenshots?.macosLightBackground ?? "#f5f5f7");
  const tempPath = `${filePath}.normalized.png`;

  run("magick", [
    "-size", `${width}x${height}`,
    `xc:${background}`,
    "(",
    filePath,
    "-resize", `${width}x${height}`,
    ")",
    "-gravity", "center",
    "-composite",
    tempPath
  ], { dryRun: args.dryRun });
  if (!args.dryRun) {
    copyFileSync(tempPath, filePath);
    rmSync(tempPath, { force: true });
  }
}

function assertNonBlankScreenshot(filePath) {
  const result = spawnSync("sips", ["-g", "pixelWidth", "-g", "pixelHeight", filePath], {
    encoding: "utf8"
  });
  if (result.status !== 0) {
    throw new Error(`Could not inspect screenshot: ${filePath}`);
  }
  const width = Number(result.stdout.match(/pixelWidth:\s*(\d+)/)?.[1] ?? 0);
  const height = Number(result.stdout.match(/pixelHeight:\s*(\d+)/)?.[1] ?? 0);
  const bytes = statSync(filePath).size;
  if (width < 300 || height < 240 || bytes < 50000) {
    throw new Error(`Blank or near-blank screenshot captured: ${filePath}`);
  }
}

function captureScreenshotsMacos(config, args, options = {}) {
  requireFields(config, ["app", "scheme", "project", "bundleId"]);
  const screenshots = config.screenshots;
  if (!screenshots) {
    throw new Error("Missing screenshots config.");
  }

  const outputDir = options.outputDir ?? screenshotOutputDir(config, args);
  const locales = normalizeLocales(screenshots.locales?.length ? screenshots.locales : ["en-US"]);
  const devices = screenshots.devices?.length ? screenshots.devices : [{ name: "mac", displayType: "mac" }];
  const colorModes = screenshots.colorModes?.length ? screenshots.colorModes : [{ id: "default" }];
  const scenarios = (screenshots.scenarios?.length ? screenshots.scenarios : [{ id: "home", filename: "01-home.png" }])
    .filter((scenario) => scenario.enabled !== false);
  const budget = screenshots.scenarioBudgetPerDevice;
  const jobsPerDevice = countScreenshotJobsPerDevice(config);
  if (budget != null && jobsPerDevice > budget) {
    throw new Error(`Screenshot config has ${jobsPerDevice} jobs per device, over budget ${budget}.`);
  }

  if (!args.dryRun && options.cleanOutputDir) {
    rmSync(outputDir, { recursive: true, force: true });
  }
  if (!args.dryRun) {
    mkdirSync(outputDir, { recursive: true });
  }

  buildMacosApp(config, args);

  for (const device of devices) {
    for (let index = 0; index < scenarios.length; index += 1) {
      const scenario = scenarios[index];
      const scenarioLocales = normalizeLocales(scenario.locales?.length ? scenario.locales : locales);
      const scenarioColorModes = scenario.colorModes?.length
        ? colorModes.filter((colorMode) => scenario.colorModes.includes(colorMode.id))
        : colorModes;

      for (const locale of scenarioLocales) {
        for (const colorMode of scenarioColorModes) {
          const levels = scenario.levels?.length ? scenario.levels : [null];
          for (const level of levels) {
            const context = { app: config.app, locale: locale.id, appLanguage: locale.appLanguage, colorMode, scenario, level, device };
            const launchEnv = expandObjectTemplate({
              ...screenshots.env,
              ...colorMode.env,
              ...scenario.env
            }, context);
            const launchArgs = expandLaunchArgs(config, locale, scenario, colorMode, level);

            const pid = launchMacosApp(config, args, launchEnv, launchArgs);
            const waitSeconds = scenario.waitSeconds ?? screenshots.defaultWaitSeconds ?? 2;
            if (!args.dryRun && waitSeconds > 0) {
              Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, waitSeconds * 1000);
            }
            const windowTitle = scenario.windowTitle ?? screenshots.macosWindowTitle ?? null;
            const windowId = macosWindowId(config, args, pid, screenshots.windowAppearTimeoutSeconds ?? 15, windowTitle);

            const filenameTemplate = scenario.filename ?? `${String(index + 1).padStart(2, "0")}-{scenario}{level}-{colorMode}.png`;
            const filename = expandTemplate(filenameTemplate, context).replace(/--+/g, "-");
            const targetDir = join(outputDir, slug(device.name ?? device.displayType ?? "mac"));
            const targetPath = join(targetDir, filename);
            if (!args.dryRun) {
              mkdirSync(targetDir, { recursive: true });
            }
            run("screencapture", ["-l", windowId, "-o", "-x", targetPath], { dryRun: args.dryRun });
            if (screenshots.normalizeMacosScreenshots !== false) {
              normalizeMacosScreenshot(config, args, targetPath, colorMode);
            }
            if (!args.dryRun && screenshots.rejectBlankScreenshots !== false) {
              assertNonBlankScreenshot(targetPath);
            }

            quitMacosApp(config, args, pid);
          }
        }
      }
    }
  }

  console.log(`\nScreenshots written to ${outputDir}`);
}

function firstEnabledScenario(screenshots, scenarioId) {
  const scenarios = (screenshots.scenarios?.length ? screenshots.scenarios : [{ id: "home", filename: "01-home.png" }])
    .filter((scenario) => scenario.enabled !== false);
  if (scenarioId) {
    const match = scenarios.find((scenario) => scenario.id === scenarioId);
    if (!match) {
      throw new Error(`Promo video scenario not found: ${scenarioId}`);
    }
    return match;
  }
  return scenarios.find((scenario) => scenario.id.includes("progress"))
    ?? scenarios.find((scenario) => scenario.id.includes("level"))
    ?? scenarios[0];
}

function firstMatchingColorMode(screenshots, scenario, colorModeId) {
  const colorModes = screenshots.colorModes?.length ? screenshots.colorModes : [{ id: "default" }];
  const allowed = scenario.colorModes?.length
    ? colorModes.filter((colorMode) => scenario.colorModes.includes(colorMode.id))
    : colorModes;
  if (colorModeId) {
    const match = allowed.find((colorMode) => colorMode.id === colorModeId);
    if (!match) {
      throw new Error(`Promo video color mode not available for ${scenario.id}: ${colorModeId}`);
    }
    return match;
  }
  return allowed.find((colorMode) => colorMode.id === "light") ?? allowed[0];
}

function firstMatchingLocale(screenshots, scenario, localeId) {
  const defaultLocales = normalizeLocales(screenshots.locales?.length ? screenshots.locales : ["en-US"]);
  const locales = normalizeLocales(scenario.locales?.length ? scenario.locales : defaultLocales);
  if (localeId) {
    const match = locales.find((locale) => locale.id === localeId || locale.appLanguage === localeId);
    if (!match) {
      throw new Error(`Promo video locale not available for ${scenario.id}: ${localeId}`);
    }
    return match;
  }
  return locales.find((locale) => locale.appLanguage === "en" || locale.id.startsWith("en")) ?? locales[0];
}

function waitMilliseconds(milliseconds) {
  if (milliseconds > 0) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
  }
}

function recordSimulatorVideo(udid, target, durationSeconds, args) {
  const duration = Math.max(1, Number(durationSeconds));
  const script = `
set -euo pipefail
rm -f ${shellQuote(target)}
xcrun simctl io ${shellQuote(udid)} recordVideo --codec=h264 ${shellQuote(target)} &
recorder_pid=$!
sleep ${duration}
kill -INT "$recorder_pid"
wait "$recorder_pid" || status=$?
status="\${status:-0}"
if [ "$status" -ne 0 ] && [ "$status" -ne 130 ]; then
  exit "$status"
fi
`;
  runShell(script, { dryRun: args.dryRun });
}

function promoDevice(config) {
  const screenshots = config.screenshots ?? {};
  const promo = promoVideoConfig(config);
  const devices = screenshots.devices?.length ? screenshots.devices : [{ name: "iPhone 16", os: "18.1", displayType: "APP_IPHONE_65" }];
  if (promo.deviceName) {
    const match = devices.find((device) => device.name === promo.deviceName);
    if (!match) {
      throw new Error(`Promo video device not found in screenshots.devices: ${promo.deviceName}`);
    }
    return { ...match };
  }
  return { ...(promo.device ?? devices.find((candidate) => candidate.displayType?.includes("IPHONE")) ?? devices[0]) };
}

function promoAppName(config) {
  return config.name ?? config.scheme ?? config.app;
}

function defaultPromoSegments(config, screenshots) {
  const scenarios = (screenshots.scenarios?.length ? screenshots.scenarios : [{ id: "home", filename: "01-home.png" }])
    .filter((scenario) => scenario.enabled !== false);
  const primary = scenarios.find((scenario) => ["progress", "mid-run", "level", "run-start"].some((id) => scenario.id.includes(id)))
    ?? scenarios[0];
  const secondary = scenarios.find((scenario) => ["win", "summary", "menu"].some((id) => scenario.id.includes(id)))
    ?? scenarios.find((scenario) => scenario !== primary)
    ?? primary;
  const storeLine = config.appStoreUrl ? "Available on the App Store" : "Coming soon on the App Store";
  return [
    { type: "title", durationSeconds: 1.2, title: promoAppName(config), subtitle: promoVideoConfig(config).subtitle ?? "A focused game." },
    { type: "capture", durationSeconds: 2.8, scenarioId: primary.id },
    { type: "card", durationSeconds: 1.2, title: "Short focused sessions", subtitle: "Clean boards, clear goals." },
    { type: "capture", durationSeconds: 3.2, scenarioId: secondary.id },
    { type: "cta", durationSeconds: 1.6, title: promoAppName(config), subtitle: storeLine }
  ];
}

function promoSegments(config, screenshots) {
  const promo = promoVideoConfig(config);
  const segments = promo.segments?.length ? promo.segments : defaultPromoSegments(config, screenshots);
  const total = segments.reduce((sum, segment) => sum + Number(segment.durationSeconds ?? 0), 0);
  if (Math.abs(total - 10) > 0.05) {
    throw new Error(`Promo video segments must total 10 seconds; got ${total}.`);
  }
  return segments;
}

function xmlEscape(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function cssColor(value, fallback) {
  const color = String(value ?? fallback);
  return color.startsWith("0x") ? `#${color.slice(2)}` : color;
}

function promoCardSvg(segment, width, height) {
  const bg = cssColor(segment.backgroundColor, "#F7F3EA");
  const titleColor = cssColor(segment.titleColor, "#1F1B16");
  const subtitleColor = cssColor(segment.subtitleColor, "#645B51");
  const titleSize = Math.round(width * 0.075);
  const subtitleSize = Math.round(width * 0.038);
  const titleY = Math.round(height * 0.45);
  const subtitleY = Math.round(height * 0.53);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
  <rect width="100%" height="100%" fill="${bg}"/>
  <text x="50%" y="${titleY}" text-anchor="middle" font-family="Helvetica Neue, Helvetica, Arial, sans-serif" font-size="${titleSize}" font-weight="700" letter-spacing="0" fill="${titleColor}">${xmlEscape(segment.title ?? "")}</text>
  <text x="50%" y="${subtitleY}" text-anchor="middle" font-family="Helvetica Neue, Helvetica, Arial, sans-serif" font-size="${subtitleSize}" font-weight="400" letter-spacing="0" fill="${subtitleColor}">${xmlEscape(segment.subtitle ?? "")}</text>
</svg>
`;
}

function createPromoCardClip(segment, target, width, height, args) {
  if (!commandExists("magick")) {
    throw new Error("promo-video card segments require ImageMagick because this FFmpeg build has no drawtext filter. Install it with Homebrew: brew install imagemagick");
  }
  const svg = target.replace(/\.mp4$/, ".svg");
  const png = target.replace(/\.mp4$/, ".png");
  if (!args.dryRun) {
    writeFileSync(svg, promoCardSvg(segment, width, height));
  }
  run("magick", [svg, png], { dryRun: args.dryRun });
  run("ffmpeg", [
    "-y",
    "-framerate", "30",
    "-loop", "1",
    "-i", png,
    "-t", String(segment.durationSeconds),
    "-pix_fmt", "yuv420p",
    "-r", "30",
    "-vf", `scale=${width}:${height},setsar=1`,
    target
  ], { dryRun: args.dryRun });
}

function promoCursorSvg(size = 52, color = "#111111", stroke = "#FFFFFF") {
  const s = Number(size);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${s}" height="${s}" viewBox="0 0 52 52">
  <path d="M11 7l29 27-15 2-7 13z" fill="${xmlEscape(color)}" stroke="${xmlEscape(stroke)}" stroke-width="4" stroke-linejoin="round"/>
</svg>
`;
}

function promoClickSvg(size = 96, color = "#2563EB") {
  const s = Number(size);
  const center = s / 2;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${s}" height="${s}" viewBox="0 0 ${s} ${s}">
  <circle cx="${center}" cy="${center}" r="${Math.round(s * 0.34)}" fill="${xmlEscape(color)}" fill-opacity="0.18"/>
  <circle cx="${center}" cy="${center}" r="${Math.round(s * 0.22)}" fill="none" stroke="${xmlEscape(color)}" stroke-width="${Math.max(4, Math.round(s * 0.06))}" stroke-opacity="0.82"/>
</svg>
`;
}

function ensurePromoOverlayAsset(tempDir, name, svg, args) {
  const svgPath = join(tempDir, `${name}.svg`);
  const pngPath = join(tempDir, `${name}.png`);
  if (!commandExists("magick")) {
    throw new Error("promo-video cursor and click overlays require ImageMagick. Install it with Homebrew: brew install imagemagick");
  }
  if (!args.dryRun) {
    writeFileSync(svgPath, svg);
  }
  run("magick", ["-background", "none", svgPath, pngPath], { dryRun: args.dryRun });
  return pngPath;
}

function normalizedPointValue(value, size) {
  const number = Number(value ?? 0);
  return Math.abs(number) <= 1 ? number * size : number;
}

function coordinateExpression(points, axis, size, offset = 0) {
  const sorted = points
    .filter((point) => point[axis] != null)
    .map((point) => ({ at: Number(point.at ?? point.time ?? 0), value: normalizedPointValue(point[axis], size) - offset }))
    .sort((a, b) => a.at - b.at);
  if (sorted.length === 0) {
    return String(Math.round(size / 2 - offset));
  }
  if (sorted.length === 1) {
    return String(Math.round(sorted[0].value));
  }

  let expression = String(Math.round(sorted[sorted.length - 1].value));
  for (let index = sorted.length - 2; index >= 0; index -= 1) {
    const from = sorted[index];
    const to = sorted[index + 1];
    const duration = Math.max(0.001, to.at - from.at);
    const interpolated = `${from.value.toFixed(2)}+(${(to.value - from.value).toFixed(2)})*(t-${from.at.toFixed(2)})/${duration.toFixed(2)}`;
    expression = `if(between(t\\,${from.at.toFixed(2)}\\,${to.at.toFixed(2)})\\,${interpolated}\\,${expression})`;
  }
  return `if(lt(t\\,${sorted[0].at.toFixed(2)})\\,${sorted[0].value.toFixed(2)}\\,${expression})`;
}

function renderVideoWithCursorOverlay(source, target, recording, width, height, tempDir, args) {
  const cursor = recording.cursor ?? {};
  const cursorMoves = cursor.moves?.length ? cursor.moves : recording.cursorPath ?? recording.pointerPath ?? [];
  const clicks = recording.clicks ?? cursor.clicks ?? [];
  const showCursor = cursor.enabled !== false;
  const baseFilter = recording.videoFilter
    ?? recording.filter
    ?? `scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2,setsar=1`;

  if (!showCursor && clicks.length === 0) {
    renderPromoSegment(source, target, recording.durationSeconds, width, height, args);
    return;
  }

  const clickSize = Number(cursor.clickSize ?? recording.clickSize ?? 96);
  const clickPng = ensurePromoOverlayAsset(tempDir, "click", promoClickSvg(clickSize, cursor.clickColor ?? recording.clickColor), args);
  const inputs = ["-i", source, "-i", clickPng];
  const filters = [`[0:v]${baseFilter}[base]`];
  let clickInputIndex = 1;
  let last = "base";

  if (showCursor) {
    const cursorSize = Number(cursor.size ?? 52);
    const cursorPng = ensurePromoOverlayAsset(tempDir, "cursor", promoCursorSvg(cursorSize, cursor.color, cursor.strokeColor), args);
    inputs.push("-i", cursorPng);
    clickInputIndex = 1;
    const cursorInputIndex = 2;
    const points = cursorMoves.length ? cursorMoves : [
      { at: 0, x: 0.5, y: 0.5 },
      { at: Number(recording.durationSeconds ?? 1), x: 0.5, y: 0.5 }
    ];
    const cursorX = coordinateExpression(points, "x", width, cursor.hotspotX ?? 6);
    const cursorY = coordinateExpression(points, "y", height, cursor.hotspotY ?? 6);
    filters.push(`[${last}][${cursorInputIndex}:v]overlay=x='${cursorX}':y='${cursorY}':enable='between(t,0,${Number(recording.durationSeconds ?? 1).toFixed(2)})'[v0]`);
    last = "v0";
  }

  clicks.forEach((click, index) => {
    const clickX = Math.round(normalizedPointValue(click.x, width) - clickSize / 2);
    const clickY = Math.round(normalizedPointValue(click.y, height) - clickSize / 2);
    const start = Number(click.at ?? click.time ?? 0);
    const end = start + Number(click.durationSeconds ?? click.duration ?? 0.55);
    const next = `v${index + (showCursor ? 1 : 0) + 1}`;
    filters.push(`[${last}][${clickInputIndex}:v]overlay=x=${clickX}:y=${clickY}:enable='between(t,${start.toFixed(2)},${end.toFixed(2)})'[${next}]`);
    last = next;
  });
  const duration = Number(recording.durationSeconds ?? 1);
  const output = "vout";
  filters.push(`[${last}]tpad=stop_mode=clone:stop_duration=${duration.toFixed(2)},trim=duration=${duration.toFixed(2)},setpts=PTS-STARTPTS[${output}]`);

  run("ffmpeg", [
    "-y",
    ...inputs,
    "-filter_complex", filters.join(";"),
    "-map", `[${output}]`,
    "-t", String(duration),
    "-pix_fmt", "yuv420p",
    "-r", String(recording.fps ?? 30),
    "-an",
    target
  ], { dryRun: args.dryRun });
}

function renderPromoSegment(source, target, durationSeconds, width, height, args) {
  run("ffmpeg", [
    "-y",
    "-stream_loop", "-1",
    "-i", source,
    "-t", String(durationSeconds),
    "-vf", `scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2,setsar=1`,
    "-pix_fmt", "yuv420p",
    "-r", "30",
    "-an",
    target
  ], { dryRun: args.dryRun });
}

function concatPromoClips(clips, target, tempDir, args) {
  const concatFile = join(tempDir, "concat.txt");
  const contents = clips.map((clip) => `file '${clip.replaceAll("'", "'\\''")}'`).join("\n");
  if (!args.dryRun) {
    writeFileSync(concatFile, `${contents}\n`);
  }
  run("ffmpeg", [
    "-y",
    "-f", "concat",
    "-safe", "0",
    "-i", concatFile,
    "-c:v", "libx264",
    "-pix_fmt", "yuv420p",
    "-r", "30",
    "-an",
    target
  ], { dryRun: args.dryRun });
}

function launchPromoScenario(config, screenshots, udid, segment, args) {
  const scenario = firstEnabledScenario(screenshots, segment.scenarioId);
  const locale = firstMatchingLocale(screenshots, scenario, segment.locale);
  const colorMode = firstMatchingColorMode(screenshots, scenario, segment.colorMode);
  const level = segment.level ?? (scenario.levels?.length ? scenario.levels[0] : null);
  const defaults = mergedUserDefaults(screenshots.userDefaults, colorMode.userDefaults, scenario.userDefaults, segment.userDefaults);
  const defaultKeys = Object.keys(defaults);
  clearUserDefaults(udid, config.bundleId, defaultKeys, args);
  applyUserDefaults(udid, config.bundleId, defaults, args);
  const context = { app: config.app, locale: locale.id, appLanguage: locale.appLanguage, colorMode, scenario, level, device: {} };
  const launchEnv = simctlChildEnv(expandObjectTemplate({
    ...screenshots.env,
    ...colorMode.env,
    ...scenario.env,
    ...segment.env
  }, context));

  const launchArgs = segment.launchArgs ?? expandLaunchArgs(config, locale, scenario, colorMode, level);
  run("xcrun", [
    "simctl", "launch", "--terminate-running-process", udid, config.bundleId, ...launchArgs
  ], { dryRun: args.dryRun, env: launchEnv });

  const waitSeconds = segment.startDelaySeconds ?? scenario.waitSeconds ?? screenshots.defaultWaitSeconds ?? 2;
  if (!args.dryRun) {
    waitMilliseconds(waitSeconds * 1000);
  }
}

function recordingDevice(config, recording) {
  const screenshots = config.screenshots ?? {};
  const devices = screenshots.devices?.length ? screenshots.devices : [{ name: "iPhone 16", os: "18.1", displayType: "APP_IPHONE_65" }];
  if (recording.deviceName) {
    const match = devices.find((device) => device.name === recording.deviceName);
    if (!match) {
      throw new Error(`Promo recording device not found in screenshots.devices: ${recording.deviceName}`);
    }
    return { ...match };
  }
  if (recording.device) {
    return { ...recording.device };
  }
  return { ...(devices.find((candidate) => candidate.displayType?.includes("IPHONE")) ?? devices[0]) };
}

function promoRecordingOutputPath(config, args, recording, device) {
  const outputDir = promoVideoOutputDir(config, args, device);
  const filename = recording.filename
    ?? `${config.app}-${slug(device.name ?? device.displayType ?? platformFor(config))}-${slug(recording.id ?? "promo")}.mp4`;
  return join(outputDir, filename);
}

function launchPromoRecordingIos(config, recording, udid, device, args) {
  const screenshots = config.screenshots ?? {};
  const locale = firstMatchingLocale(screenshots, recording, recording.locale);
  const colorMode = firstMatchingColorMode(screenshots, recording, recording.colorMode);
  const context = { app: config.app, locale: locale.id, appLanguage: locale.appLanguage, colorMode, scenario: recording, level: null, device };
  const defaults = mergedUserDefaults(screenshots.userDefaults, colorMode.userDefaults, recording.userDefaults);
  clearUserDefaults(udid, config.bundleId, Object.keys(defaults), args);
  applyUserDefaults(udid, config.bundleId, defaults, args);
  const launchEnv = simctlChildEnv(expandObjectTemplate({
    ...screenshots.env,
    ...colorMode.env,
    ...recording.env
  }, context));
  const launchArgs = [
    ...(recording.includeBaseLaunchArgs ? (screenshots.baseLaunchArgs ?? []) : []),
    ...(colorMode.launchArgs ?? []),
    ...(recording.launchArgs ?? [])
  ].map((value) => expandTemplate(value, context));

  run("xcrun", [
    "simctl", "launch", "--terminate-running-process", udid, config.bundleId, ...launchArgs
  ], { dryRun: args.dryRun, env: launchEnv });

  const waitSeconds = recording.startDelaySeconds ?? screenshots.defaultWaitSeconds ?? 1;
  if (!args.dryRun) {
    waitMilliseconds(waitSeconds * 1000);
  }
}

function capturePromoRecordingIos(config, recording, args) {
  const screenshots = config.screenshots ?? {};
  const device = recordingDevice(config, recording);
  const width = recording.width ?? promoVideoConfig(config).width ?? 1290;
  const height = recording.height ?? promoVideoConfig(config).height ?? 2796;
  const outputDir = promoVideoOutputDir(config, args, device);
  const tempDir = join(outputDir, ".tmp", `${config.app}-${slug(recording.id ?? device.name ?? "ios")}`);
  const raw = join(tempDir, `${slug(recording.id ?? device.name ?? "ios")}-raw.mp4`);
  const target = promoRecordingOutputPath(config, args, recording, device);

  if (!args.dryRun) {
    mkdirSync(outputDir, { recursive: true });
    rmSync(tempDir, { recursive: true, force: true });
    mkdirSync(tempDir, { recursive: true });
  }

  const udid = findSimulator(device, args);
  device.udidForBuild = udid;
  buildSimulatorApp(config, args, device);
  eraseSimulator(udid, recording.eraseBeforeCapture ?? promoVideoConfig(config).eraseBeforeCapture ?? screenshots.eraseBeforeCapture ?? false, args);
  bootSimulator(udid, args);
  setStatusBar(udid, screenshots.statusBar, args);
  run("xcrun", ["simctl", "install", udid, simulatorAppPath(config)], { dryRun: args.dryRun });
  launchPromoRecordingIos(config, recording, udid, device, args);
  recordSimulatorVideo(udid, raw, recording.durationSeconds, args);
  renderVideoWithCursorOverlay(raw, target, recording, width, height, tempDir, args);
  resetStatusBar(udid, screenshots.statusBar, args);
  return target;
}

function recordMacosVideo(target, durationSeconds, args) {
  run("screencapture", ["-x", "-v", "-V", String(durationSeconds), target], { dryRun: args.dryRun });
}

function capturePromoRecordingMacos(config, recording, args) {
  const screenshots = config.screenshots ?? {};
  const device = recording.device ?? { name: recording.deviceName ?? "mac", displayType: "mac" };
  const width = recording.width ?? promoVideoConfig(config).width ?? 1920;
  const height = recording.height ?? promoVideoConfig(config).height ?? 1200;
  const outputDir = promoVideoOutputDir(config, args, device);
  const tempDir = join(outputDir, ".tmp", `${config.app}-${slug(recording.id ?? "mac")}`);
  const raw = join(tempDir, `${slug(recording.id ?? "mac")}-raw.mov`);
  const target = promoRecordingOutputPath(config, args, recording, device);
  const colorModes = screenshots.colorModes?.length ? screenshots.colorModes : [{ id: "default" }];
  const colorMode = recording.colorMode ? colorModes.find((mode) => mode.id === recording.colorMode) ?? { id: recording.colorMode } : colorModes[0];
  const context = { app: config.app, locale: recording.locale ?? "en-US", appLanguage: recording.locale ?? "en-US", colorMode, scenario: recording, level: null, device };
  const launchEnv = expandObjectTemplate({
    ApplePersistenceIgnoreState: "YES",
    ...screenshots.env,
    ...colorMode.env,
    ...recording.env
  }, context);
  const launchArgs = (recording.launchArgs ?? []).map((value) => expandTemplate(value, context));

  if (!args.dryRun) {
    mkdirSync(outputDir, { recursive: true });
    rmSync(tempDir, { recursive: true, force: true });
    mkdirSync(tempDir, { recursive: true });
  }

  buildMacosApp(config, args);
  const pid = launchMacosApp(config, args, launchEnv, launchArgs);
  if (!args.dryRun) {
    waitMilliseconds((recording.startDelaySeconds ?? screenshots.defaultWaitSeconds ?? 1.5) * 1000);
  }
  recordMacosVideo(raw, recording.durationSeconds, args);
  quitMacosApp(config, args, pid);
  renderVideoWithCursorOverlay(raw, target, recording, width, height, tempDir, args);
  return target;
}

function capturePromoRecordings(config, args) {
  requireFields(config, ["app", "scheme", "project", "bundleId"]);
  const promo = promoVideoConfig(config);
  const recordings = promo.recordings ?? [];

  const targets = recordings.map((recording) => (
    platformFor(config) === "macos"
      ? capturePromoRecordingMacos(config, recording, args)
      : capturePromoRecordingIos(config, recording, args)
  ));

  console.log(`\nPromo video${targets.length === 1 ? "" : "s"} written:`);
  for (const target of targets) {
    console.log(`- ${target}`);
  }
}

function capturePromoVideo(config, args) {
  const promo = promoVideoConfig(config);
  if (promo.recordings?.length) {
    capturePromoRecordings(config, args);
    return;
  }

  requireFields(config, ["app", "scheme", "project", "bundleId"]);
  const screenshots = config.screenshots;
  if (!screenshots) {
    throw new Error("Missing screenshots config; promo-video reuses screenshot launch setup.");
  }
  if (!commandExists("ffmpeg")) {
    throw new Error("promo-video requires ffmpeg. Install it with Homebrew: brew install ffmpeg");
  }

  const device = promoDevice(config);
  const segments = promoSegments(config, screenshots);
  const width = promo.width ?? 1290;
  const height = promo.height ?? 2796;
  const outputDir = promoVideoOutputDir(config, args, device);
  const target = promoVideoTargetPath(config, args, device);
  const tempDir = join(outputDir, ".tmp", `${config.app}-${slug(device.name ?? device.displayType ?? "device")}`);

  if (!args.dryRun) {
    mkdirSync(outputDir, { recursive: true });
    rmSync(tempDir, { recursive: true, force: true });
    mkdirSync(tempDir, { recursive: true });
  }

  const udid = findSimulator(device, args);
  device.udidForBuild = udid;
  buildSimulatorApp(config, args, device);
  eraseSimulator(udid, promo.eraseBeforeCapture ?? screenshots.eraseBeforeCapture ?? false, args);
  bootSimulator(udid, args);
  setStatusBar(udid, screenshots.statusBar, args);
  run("xcrun", ["simctl", "install", udid, simulatorAppPath(config)], { dryRun: args.dryRun });

  const clips = [];
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index];
    const clip = join(tempDir, `${String(index + 1).padStart(2, "0")}-${segment.type}.mp4`);
    if (["title", "card", "cta"].includes(segment.type)) {
      createPromoCardClip(segment, clip, width, height, args);
      clips.push(clip);
      continue;
    }
    if (segment.type !== "capture") {
      throw new Error(`Unknown promo segment type: ${segment.type}`);
    }

    const raw = join(tempDir, `${String(index + 1).padStart(2, "0")}-capture-raw.mp4`);
    launchPromoScenario(config, screenshots, udid, segment, args);
    recordSimulatorVideo(udid, raw, segment.durationSeconds, args);
    renderPromoSegment(raw, clip, segment.durationSeconds, width, height, args);
    clips.push(clip);
  }

  concatPromoClips(clips, target, tempDir, args);
  resetStatusBar(udid, screenshots.statusBar, args);

  console.log(`\nPromo video written to ${target}`);
}

function archivePath(config) {
  return expandPath(config.archive?.archivePath ?? `/tmp/app-release-${config.app}/${config.scheme}.xcarchive`);
}

function exportDir(config) {
  return expandPath(config.archive?.exportPath ?? `/tmp/app-release-${config.app}/export`);
}

function exportedIpaPath(config) {
  const exportPath = exportDir(config);
  return config.archive?.ipaPath ? expandPath(config.archive.ipaPath) : join(exportPath, `${appProductName(config)}.ipa`);
}

// Extension written by `xcodebuild -exportArchive`: iOS always exports an `.ipa`,
// macOS exports a `.pkg` for App Store Connect and a bare `.app` for Developer ID.
function exportedArtifactExtension(config) {
  if (platformFor(config) !== "macos") { return "ipa"; }
  return archiveMethod(config) === "developer-id" ? "app" : "pkg";
}

function exportedArtifactPath(config) {
  if (platformFor(config) !== "macos") { return exportedIpaPath(config); }
  if (config.archive?.artifactPath) { return expandPath(config.archive.artifactPath); }
  return join(exportDir(config), `${appProductName(config)}.${exportedArtifactExtension(config)}`);
}

function uploadArtifactPath(config) {
  const upload = config.upload ?? {};
  return expandPath(upload.artifactPath ?? upload.ipaPath ?? config.archive?.ipaPath ?? exportedArtifactPath(config));
}

function uploadArtifactLabel(config) {
  return platformFor(config) === "macos" ? "PKG" : "IPA";
}

// Extra `KEY=VALUE` xcodebuild settings from `archive.buildSettings`, mirroring
// `screenshots.buildSettings`. Useful for pinning DEVELOPMENT_TEAM or a signing
// identity without editing the Xcode project.
function archiveBuildSettingArgs(config) {
  const settings = config.archive?.buildSettings;
  if (!settings) { return []; }
  return Object.entries(settings).map(([key, value]) => `${key}=${value}`);
}

function createArchive(config, args) {
  requireFields(config, ["app", "scheme", "project"]);
  const macos = platformFor(config) === "macos";
  // macOS configs are not required to define `iosDir`, and there is no XcodeGen
  // step for them, so the archive runs from the repo root like the macOS
  // screenshot build does.
  const cwd = macos ? repoRoot : iosDir(config);
  if (!macos) {
    runXcodegen(config, args);
  }
  run("xcodebuild", [
    "archive",
    "-project", projectPath(config),
    "-scheme", config.scheme,
    "-configuration", config.archive?.configuration ?? "Release",
    "-destination", macos ? "generic/platform=macOS" : "generic/platform=iOS",
    "-archivePath", archivePath(config),
    "-derivedDataPath", derivedPath(config, "archive-derived-data"),
    ...(config.archive?.allowProvisioningUpdates ? ["-allowProvisioningUpdates"] : []),
    ...archiveBuildSettingArgs(config)
  ], { cwd, dryRun: args.dryRun });

  if (config.archive?.exportOptionsPlist) {
    const exportPath = exportDir(config);
    rmSync(exportPath, { recursive: true, force: true });
    mkdirSync(exportPath, { recursive: true });
    run("xcodebuild", [
      "-exportArchive",
      "-archivePath", archivePath(config),
      "-exportPath", exportPath,
      "-exportOptionsPlist", pathFromRepo(config.archive.exportOptionsPlist),
      ...(config.archive?.allowProvisioningUpdates ? ["-allowProvisioningUpdates"] : [])
    ], { cwd, dryRun: args.dryRun });
  } else {
    console.log(`\nNo archive.exportOptionsPlist configured, so no ${macos ? exportedArtifactExtension(config).toUpperCase() : "IPA"} was exported.`);
  }
}

function packageFormat(config) {
  return String(config.archive?.package?.format ?? "none").toLowerCase();
}

function packagedArtifactPath(config) {
  const packaging = config.archive?.package ?? {};
  const format = packageFormat(config);
  if (format === "none") { return null; }
  if (packaging.outputPath) { return expandPath(packaging.outputPath); }
  return join(exportDir(config), `${appProductName(config)}.${format}`);
}

function packageSourcePath(config) {
  return expandPath(config.archive?.package?.sourcePath ?? exportedArtifactPath(config));
}

// Wraps the exported `.app` in an installer package. `productbuild` builds the
// App Store style `.pkg`; `hdiutil` builds the Developer ID style `.dmg`.
function packageBuild(config, args) {
  const format = packageFormat(config);
  if (format === "none") {
    console.log("\nNo archive.package.format configured, so no package was created.");
    return null;
  }
  if (platformFor(config) !== "macos") {
    throw new Error("archive.package is only supported for platform macos.");
  }

  const packaging = config.archive?.package ?? {};
  const source = packageSourcePath(config);
  const target = packagedArtifactPath(config);
  if (!existsSync(source) && !args.dryRun) {
    throw new Error(`Package source not found: ${source}`);
  }
  if (!args.dryRun) {
    mkdirSync(dirname(target), { recursive: true });
    rmSync(target, { force: true });
  }

  if (format === "pkg") {
    run("productbuild", [
      "--component", source, packaging.installLocation ?? "/Applications",
      ...(packaging.installerIdentity ? ["--sign", packaging.installerIdentity] : []),
      target
    ], { dryRun: args.dryRun });
  } else if (format === "dmg") {
    run("hdiutil", [
      "create",
      "-volname", packaging.volumeName ?? appProductName(config),
      "-srcfolder", source,
      "-ov",
      "-format", packaging.diskImageFormat ?? "UDZO",
      target
    ], { dryRun: args.dryRun });
  } else {
    throw new Error(`Unknown archive.package.format: ${format}`);
  }

  console.log(`\nPackage written to ${target}`);
  return target;
}

// The artifact handed to notarytool. Defaults to the package when one is
// configured, otherwise the exported artifact.
function notarizationTargetPath(config) {
  const notarization = config.notarization ?? {};
  if (notarization.artifactPath) { return expandPath(notarization.artifactPath); }
  return packagedArtifactPath(config) ?? exportedArtifactPath(config);
}

function notarizationStaplePath(config) {
  const notarization = config.notarization ?? {};
  return expandPath(notarization.staplePath ?? notarizationTargetPath(config));
}

function notarizationCredentialsError(passwordEnv) {
  return `Missing notarization credentials. Set notarization.keychainProfile, notarization.apiKeyPath, or notarization.appleId + notarization.teamId + ${passwordEnv}.`;
}

// Credentials come from config the same way the upload path takes them: literal
// identifiers in the config, secrets from named environment variables.
function notarizationAuthArgs(config) {
  const notarization = config.notarization ?? {};
  if (notarization.keychainProfile) {
    return { args: ["--keychain-profile", notarization.keychainProfile], redact: [] };
  }

  const apiKeyEnv = notarization.apiKeyEnv ?? "APP_STORE_CONNECT_API_KEY_ID";
  const apiIssuerEnv = notarization.apiIssuerEnv ?? "APP_STORE_CONNECT_API_ISSUER_ID";
  if (notarization.apiKeyPath) {
    const apiKey = process.env[apiKeyEnv];
    const issuer = process.env[apiIssuerEnv];
    if (!apiKey || !issuer) {
      throw new Error(`Missing App Store Connect API env vars: ${apiKeyEnv} and ${apiIssuerEnv}`);
    }
    return {
      args: ["--key", expandPath(notarization.apiKeyPath), "--key-id", apiKey, "--issuer", issuer],
      redact: []
    };
  }

  const passwordEnv = notarization.passwordEnv ?? "APP_RELEASE_NOTARY_PASSWORD";
  const password = process.env[passwordEnv];
  if (notarization.appleId && notarization.teamId && password) {
    return {
      args: ["--apple-id", String(notarization.appleId), "--team-id", String(notarization.teamId), "--password", password],
      redact: [password]
    };
  }
  throw new Error(notarizationCredentialsError(passwordEnv));
}

// notarytool only accepts .zip, .pkg, and .dmg, so a bare .app is zipped first.
// The ticket is still stapled onto the .app itself.
function zipForNotarization(config, args, appPath) {
  const zipPath = join(dirname(appPath), `${appProductName(config)}.zip`);
  if (!args.dryRun) {
    rmSync(zipPath, { force: true });
  }
  run("ditto", ["-c", "-k", "--keepParent", appPath, zipPath], { dryRun: args.dryRun });
  return zipPath;
}

function notarizeBuild(config, args) {
  if (platformFor(config) !== "macos") {
    throw new Error("notarize is only supported for platform macos.");
  }

  const notarization = config.notarization ?? {};
  const target = notarizationTargetPath(config);
  if (!existsSync(target) && !args.dryRun) {
    throw new Error(`Notarization artifact not found: ${target}`);
  }

  const submission = target.endsWith(".app") ? zipForNotarization(config, args, target) : target;
  const auth = notarizationAuthArgs(config);
  run("xcrun", [
    "notarytool",
    "submit", submission,
    ...auth.args,
    "--wait",
    ...(notarization.timeout ? ["--timeout", String(notarization.timeout)] : [])
  ], { dryRun: args.dryRun, redact: auth.redact });

  if (notarization.staple === false) {
    console.log("\nnotarization.staple is false, so no ticket was stapled.");
    return;
  }
  run("xcrun", ["stapler", "staple", notarizationStaplePath(config)], { dryRun: args.dryRun });
}

function uploadBuild(config, args) {
  const upload = config.upload ?? {};
  const apiKey = process.env[upload.apiKeyEnv ?? "APP_STORE_CONNECT_API_KEY_ID"];
  const issuer = process.env[upload.apiIssuerEnv ?? "APP_STORE_CONNECT_API_ISSUER_ID"];
  if (!apiKey || !issuer) {
    throw new Error(`Missing App Store Connect API env vars: ${upload.apiKeyEnv ?? "APP_STORE_CONNECT_API_KEY_ID"} and ${upload.apiIssuerEnv ?? "APP_STORE_CONNECT_API_ISSUER_ID"}`);
  }

  const artifact = uploadArtifactPath(config);
  if (!existsSync(artifact) && !args.dryRun) {
    throw new Error(`${uploadArtifactLabel(config)} not found: ${artifact}`);
  }

  run("xcrun", [
    "altool",
    "--upload-app",
    "-f", artifact,
    "-t", platformFor(config) === "macos" ? "macos" : "ios",
    "--apiKey", apiKey,
    "--apiIssuer", issuer
  ], { dryRun: args.dryRun });
}

const metadataFieldFiles = {
  name: "name.txt",
  subtitle: "subtitle.txt",
  promotional_text: "promotional_text.txt",
  description: "description.txt",
  keywords: "keywords.txt",
  release_notes: "release_notes.txt",
  support_url: "support_url.txt",
  privacy_url: "privacy_url.txt",
  marketing_url: "marketing_url.txt",
  copyright: "copyright.txt"
};

function metadataSourceDir(config) {
  return pathFromRepo(config.metadata?.sourceDir ?? `apps/${config.app}/release/app-store`);
}

function metadataDeliverDir(config) {
  return expandPath(config.metadata?.deliverDir ?? config.upload?.deliverDir ?? `artifacts/app-store/${config.app}`);
}

function metadataLocales(config) {
  return config.metadata?.locales?.length ? config.metadata.locales : ["en-US"];
}

function prepareMetadataForDeliver(config, args) {
  const sourceDir = metadataSourceDir(config);
  const deliverDir = metadataDeliverDir(config);
  const metadataRoot = join(deliverDir, "metadata");

  if (!args.dryRun) {
    rmSync(metadataRoot, { recursive: true, force: true });
  }

  for (const locale of metadataLocales(config)) {
    const source = join(sourceDir, `${locale}.json`);
    if (!existsSync(source) && !args.dryRun) {
      throw new Error(`Metadata JSON not found: ${source}`);
    }
    const data = args.dryRun ? {} : JSON.parse(readFileSync(source, "utf8"));
    const targetDir = join(metadataRoot, locale);
    if (!args.dryRun) {
      mkdirSync(targetDir, { recursive: true });
    }

    for (const [field, filename] of Object.entries(metadataFieldFiles)) {
      const value = data[field];
      if (value == null || String(value).trim() === "") { continue; }
      if (!args.dryRun) {
        writeFileSync(join(targetDir, filename), `${String(value).trim()}\n`);
      }
    }
  }

  console.log(`\nFastlane metadata folder prepared at ${metadataRoot}`);
  return metadataRoot;
}

function uploadMetadata(config, args) {
  const metadataRoot = prepareMetadataForDeliver(config, args);
  const upload = config.upload ?? {};
  const appleId = upload.appleId ?? config.appleId ?? config.appStoreId;
  if (!appleId) {
    throw new Error("Missing upload.appleId, appleId, or appStoreId in config.");
  }

  run("fastlane", [
    "deliver",
    "--app_identifier", config.bundleId,
    "--apple_id", String(appleId),
    "--metadata_path", metadataRoot,
    "--skip_binary_upload", "true",
    "--skip_screenshots", "true",
    "--skip_app_version_update", "true",
    "--submit_for_review", "false",
    "--force", "true"
  ], { cwd: repoRoot, dryRun: args.dryRun });
}

function prepareScreenshotsForDeliver(config, args) {
  const sourceDir = screenshotOutputDir(config, args);
  const deliverDir = expandPath(config.upload?.deliverDir ?? `artifacts/app-store/${config.app}`);
  const screenshotsRoot = join(deliverDir, "screenshots");
  const locales = normalizeLocales(config.screenshots?.locales?.length ? config.screenshots.locales : ["en-US"]);
  const devices = config.screenshots?.devices?.length ? config.screenshots.devices : [{ displayType: "APP_IPHONE_65" }];
  const colorModes = config.screenshots?.colorModes?.length ? config.screenshots.colorModes : [{ id: "default" }];
  const scenarios = (config.screenshots?.scenarios ?? []).filter((scenario) => scenario.enabled !== false);

  if (!args.dryRun) {
    rmSync(screenshotsRoot, { recursive: true, force: true });
  }

  for (const device of devices) {
    const displayType = device.displayType ?? device.name?.replaceAll(" ", "-") ?? "APP_IPHONE_65";
    for (let index = 0; index < scenarios.length; index += 1) {
      const scenario = scenarios[index];
      const scenarioLocales = normalizeLocales(scenario.locales?.length ? scenario.locales : locales);
      const scenarioColorModes = scenario.colorModes?.length
        ? colorModes.filter((colorMode) => scenario.colorModes.includes(colorMode.id))
        : colorModes;

      for (const locale of scenarioLocales) {
        const localeDir = join(screenshotsRoot, locale.id);
        if (!args.dryRun) {
          mkdirSync(localeDir, { recursive: true });
        }

        for (const colorMode of scenarioColorModes) {
          const levels = scenario.levels?.length ? scenario.levels : [null];
          for (const level of levels) {
            const context = { app: config.app, locale: locale.id, appLanguage: locale.appLanguage, colorMode, scenario, level, device };
            const filenameTemplate = scenario.filename ?? `${String(index + 1).padStart(2, "0")}-{scenario}{level}-{colorMode}.png`;
            const filename = expandTemplate(filenameTemplate, context).replace(/--+/g, "-");
            const source = join(sourceDir, slug(device.name ?? device.displayType ?? "device"), filename);
            if (!existsSync(source) && !args.dryRun) {
              throw new Error(`Screenshot not found: ${source}`);
            }
            const levelPart = level == null ? "" : `_level-${level}`;
            const target = join(localeDir, `${String(index + 1).padStart(2, "0")}_${displayType}_${colorMode.id}_${scenario.id}${levelPart}.png`);
            if (!args.dryRun) {
              copyFileSync(source, target);
            }
          }
        }
      }
    }
  }

  console.log(`\nFastlane screenshot folder prepared at ${screenshotsRoot}`);
  return screenshotsRoot;
}

function uploadScreenshots(config, args) {
  const screenshotsRoot = prepareScreenshotsForDeliver(config, args);
  const upload = config.upload ?? {};
  const appleId = upload.appleId ?? config.appleId;
  if (!appleId) {
    throw new Error("Missing upload.appleId or appleId in config.");
  }

  run("fastlane", [
    "deliver",
    "--app_identifier", config.bundleId,
    "--apple_id", String(appleId),
    "--screenshots_path", screenshotsRoot,
    "--skip_binary_upload", "true",
    "--skip_metadata", "true",
    "--skip_app_version_update", "true",
    "--overwrite_screenshots", "true",
    "--submit_for_review", "false",
    "--force", "true"
  ], { cwd: repoRoot, dryRun: args.dryRun });
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    usage();
    return;
  }
  if (!args.config) {
    usage();
    throw new Error("--config is required.");
  }

  const config = loadConfig(args.config);
  const mode = args.mode;
  if (mode !== "preflight") {
    assertModeRequirements(config, args, mode);
  }

  switch (mode) {
  case "preflight":
    preflight(config, args);
    break;
  case "validate":
  case "verify":
    runValidation(config, args);
    break;
  case "screenshots":
    captureScreenshots(config, args);
    break;
  case "site-screenshots":
    captureScreenshots(config, args, { outputDir: siteScreenshotOutputDir(config), cleanOutputDir: true });
    break;
  case "promo-video":
  case "promo-videos":
  case "videos":
    capturePromoVideo(config, args);
    break;
  case "archive":
    createArchive(config, args);
    break;
  case "package":
    packageBuild(config, args);
    break;
  case "notarize":
    notarizeBuild(config, args);
    break;
  case "upload-build":
    uploadBuild(config, args);
    break;
  case "prepare-metadata":
    prepareMetadataForDeliver(config, args);
    break;
  case "upload-metadata":
    uploadMetadata(config, args);
    break;
  case "prepare-screenshots":
    prepareScreenshotsForDeliver(config, args);
    break;
  case "upload-screenshots":
    uploadScreenshots(config, args);
    break;
  case "distribute":
    if (isMacosDeveloperId(config)) {
      packageBuild(config, args);
      notarizeBuild(config, args);
      break;
    }
    uploadBuild(config, args);
    uploadMetadata(config, args);
    uploadScreenshots(config, args);
    break;
  case "all":
    if (!args.skipValidate) {
      runValidation(config, args);
    }
    captureScreenshots(config, args);
    createArchive(config, args);
    prepareMetadataForDeliver(config, args);
    prepareScreenshotsForDeliver(config, args);
    if (args.upload) {
      if (isMacosDeveloperId(config)) {
        packageBuild(config, args);
        notarizeBuild(config, args);
        break;
      }
      uploadBuild(config, args);
      uploadMetadata(config, args);
      uploadScreenshots(config, args);
    }
    break;
  default:
    throw new Error(`Unknown mode: ${mode}`);
  }
}

try {
  main();
} catch (error) {
  console.error(`\nrelease failed: ${error.message}`);
  process.exit(1);
}
